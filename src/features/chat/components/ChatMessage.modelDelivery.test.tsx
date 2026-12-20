import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { getGeneratedMediaFromToolCall, type ChatMessage as Message, type ChatToolCall } from '../model/chatTypes';
import { deliveredFiles } from '../runtime/chatDeliveryLedger';
import { ChatMessage } from './ChatMessage';
import { rhinoStepPreviewCount } from './ChatRhinoStepPreview';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => 'asset:' + path }));

function receipt(toolName: string, result: object): ChatToolCall {
  return {
    id: 'call-' + toolName, toolName, messageId: 'reply', status: 'completed', createdAt: 1, completedAt: 2,
    argumentsJson: '{}', resultJson: JSON.stringify(result),
  };
}

function render(...toolCalls: ChatToolCall[]) {
  const message: Message = {
    id: 'reply', role: 'assistant', status: 'completed', conversationId: 'model', createdAt: 1,
    content: '已完成。', attachments: [], toolCalls,
  };
  return renderToStaticMarkup(<ChatMessage message={message} onPreviewMedia={vi.fn()} />);
}

const check = { id: 'check', type: 'image', name: 'check.png', path: 'C:/checks/check.png' };
const viewport = {
  source: 'rhino', documentId: 0, viewportImageCount: 1, headlessPreviewId: 'view-1',
  rhinoStepPreview: { version: 1, count: 1 },
};
const model = {
  id: 'body', name: 'body.3dm', format: '3dm', path: 'C:/exports/body.3dm', size: 32768,
  previewPath: 'C:/exports/four-view.png',
};
const forma = {
  modelId: 'base', revision: 2, modelPath: 'C:/forma/2/scene.glb',
  previewPath: 'C:/forma/2/preview.png', sourcePath: 'C:/forma/2/source.js',
};

describe('model deliveries in completed replies', () => {
  it('names the available files and media in an older interrupted reply without promoting previews or rejected outputs', () => {
    const deck = receipt('create_file', { files: [{ name: '提案.pdf', path: 'C:/fixture/提案.pdf', format: 'pdf' }] });
    const failed = { ...receipt('create_svg', { files: [{ name: '错误.svg', path: 'C:/bad.svg' }] }), status: 'error' as const };
    const image = receipt('generate_image', { media: [{ type: 'image', path: 'C:/out/cover.png' }] });
    const video = receipt('generate_video', { media: [{ type: 'video', path: 'C:/out/demo.mp4' }] });
    const inspection = receipt('blender_review_render', { media: [check] });
    const result: Message = { id: 'reply', conversationId: 'chat', createdAt: 1, role: 'assistant', status: 'error',
      content: '未交付配音文件，语音合成失败。', attachments: [], toolCalls: [deck, failed, image, video, inspection] };
    const body = renderToStaticMarkup(<ChatMessage message={result} />).split('class="chat-generated-media"')[0];
    expect(body).toContain('已保留附件 「提案.pdf」、1 张图片、1 个视频');
    expect(body).toContain(result.content);
    expect(body).not.toMatch(/check\.png|错误\.svg|全部完成/);
  });

  it.each([
    'read_image', 'view_image', 'inspect_cad', 'read_media', 'rhino_review_viewport',
    'rhino_native_get_viewport_image', 'blender_review_render',
  ])('keeps %s inspection captures out of both generated media and file cards', tool => {
    for (const mirror of [{ media: [check] }, { outputs: [check] }, { results: [{ media: [check] }] }]) {
      const call = receipt(tool, { ...mirror, files: [check], ...(tool.startsWith('rhino_') ? viewport : {}) });
      const html = render(call);
      expect(html).not.toContain('class="chat-generated-media"');
      expect(html).not.toContain('aria-label="生成文件：check.png"');
      expect(getGeneratedMediaFromToolCall(call)).toEqual([]);
      if (tool.startsWith('rhino_')) expect(rhinoStepPreviewCount(call)).toBe(1);
    }
  });

  it('retains one Rhino four-view sheet and the interactive GLB poster on the delivered model cards', () => {
    const calls = [
      receipt('rhino_review_viewport', viewport),
      receipt('rhino_headless_export', { readback: { verified: true }, files: [model] }),
      receipt('create_forma_model', {
        source: 'forma-model', operation: 'build', ...forma,
        files: [{ id: 'base-r2', name: 'base.glb', format: 'glb', path: forma.modelPath, ...forma }],
      }),
    ];
    const html = render(...calls);
    expect(deliveredFiles(calls).map(file => file.name)).toEqual(['body.3dm', 'base.glb']);
    expect(html.match(/aria-label="生成文件：[^"]+"/g)).toEqual(['aria-label="生成文件：body.3dm"', 'aria-label="生成文件：base.glb"']);
    expect(html.match(/alt="Rhino 模型预览"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="放大预览 body.3dm"');
    expect(html).toContain('aria-label="交互预览 base.glb"');
    for (const path of [model.previewPath, forma.previewPath]) expect(html.split('src="asset:' + path + '"')).toHaveLength(2);
    expect(html).not.toContain('class="chat-generated-media"');
  });

  it('still shows a generated image and an explicitly presented inspection PNG', () => {
    const calls = [
      receipt('read_image', { media: [check] }),
      receipt('generate_image', { media: [{ id: 'cover', type: 'image', name: 'cover.png', path: 'C:/exports/cover.png' }] }),
      receipt('present', { source: 'dsh-native', nativeTool: 'present',
        files: [{ ...check, id: 'present-1', sourcePath: check.path, path: 'C:/exports/check.png', mediaType: 'image/png' }] }),
    ];
    const html = render(...calls);
    expect(html.match(/class="chat-generated-media"/g)).toHaveLength(1);
    expect(html).toContain('src="asset:C:/exports/cover.png"');
    expect(html).toContain('aria-label="生成文件：check.png"');
    expect(calls.flatMap(getGeneratedMediaFromToolCall).map(media => media.id)).toEqual(['cover']);
  });
});
