import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { getGeneratedMediaFromToolCall, type ChatMessage as Message, type ChatToolCall } from '../model/chatTypes';
import { deliveredFiles } from '../runtime/chatDeliveryLedger';
import { ChatMessage } from './ChatMessage';
import { deliveryPreviews } from './ChatDeliveryPreviews';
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

const clip = { type: 'video', name: 'Rhino-motion-1.mp4', path: 'D:/录像/Rhino-motion-1.mp4' };
const published = { source: 'local-render', nativeRhino: true, media: [clip] };
const recording = { ...receipt('local_video', published), argumentsJson: JSON.stringify({ operation: 'publish', path: clip.name }) };

function renderWithMediaActions(...toolCalls: ChatToolCall[]) {
  const message: Message = { id: 'reply', role: 'assistant', conversationId: 'model', createdAt: 1,
    status: 'completed', content: '录像完成。', attachments: [], toolCalls };
  return renderToStaticMarkup(<ChatMessage message={message} onRegenerateMedia={vi.fn()} />);
}

describe('model deliveries in completed replies', () => {
  it('shows multi-batch pictures without inline duplicates and keeps every distinct downloadable file', () => {
    const present = (id: string, files: object[]) => ({ ...receipt('present', { source: 'dsh-native', nativeTool: 'present', files }), id });
    const image = (dir: string, digit: string) => ({ id: dir, path: 'D:/delivery/' + dir + '/render.png',
      sourcePath: 'C:/work/' + dir + '/render.png', mediaType: 'image/png', bytes: 515, sha256: digit.repeat(64) });
    const first = present('first', [image('a', 'a'), { path: 'D:/delivery/product.blend' }]);
    const second = present('second', [image('b', 'b'), image('copy', 'a'), { path: 'D:/delivery/shot.fbx' },
      { path: 'D:/delivery/project.c4d' }, { path: 'D:/delivery/shot.mp4', mediaType: 'video/mp4' }]);
    const message: Message = { id: 'reply', role: 'assistant', status: 'streaming', conversationId: 'model', createdAt: 1,
      content: '', attachments: [], toolCalls: [first, second] };
    const previews = deliveryPreviews(message, deliveredFiles(message.toolCalls), []);
    expect(previews.items.map(item => [item.callId, item.path])).toEqual([
      ['first', 'D:/delivery/a/render.png'], ['second', 'D:/delivery/b/render.png'],
    ]);
    const live = renderToStaticMarkup(<ChatMessage message={message} />);
    expect(live.match(/class="chat-delivery-previews__item"/g)).toHaveLength(2);
    expect(live.match(/title="另存为 · /g)).toHaveLength(4);
    expect(live.match(/title="定位文件 · /g)).toHaveLength(4);
    expect(live).toContain('展开全部 7 个文件');
    expect(live.match(/<video\b/g)).toHaveLength(1);
    const modelCards = render(present('models', [{ path: 'D:/delivery/shot.fbx' }, { path: 'D:/delivery/project.c4d' }]));
    expect(modelCards).toContain('Cinema 4D 工程');
    expect(modelCards).toContain('FBX 交换文件');
    expect(live).not.toMatch(/asset:D:\/delivery\/.*?render\.png"/);
    const done = renderToStaticMarkup(<ChatMessage message={{ ...message, status: 'completed',
      content: '![效果](<C:/work/a/render.png>)' }} />);
    expect(done).toContain('#reveal-file=');
    expect(done).not.toContain('chat-reply-image');
    expect(done.match(/<video\b/g)).toHaveLength(1);
    expect(done.match(/class="chat-delivery-previews__item"/g)).toHaveLength(2);
  });
  it('keeps the original video player and the published copy actions, without replaying media generation', () => {
    const copy = receipt('present', { source: 'dsh-native', nativeTool: 'present',
      files: [{ path: 'D:/delivery/shot.mp4', sourcePath: 'D:\\work\\shot.mp4', mediaType: 'video/mp4' }] });
    const video = receipt('generate_video', { media: [{ type: 'video', path: 'D:/work/shot.mp4' }] });
    const html = render(video, copy);
    expect(html.match(/<video\b/g)).toHaveLength(1);
    expect(html).toContain('定位文件 · D:/delivery/shot.mp4');
  });
  it('does not preview a photo from a stale, unrelated or rejected receipt', () => {
    const files = [{ path: 'D:/output/image.jpg', bytes: 290 }];
    const presented = { source: 'dsh-native', nativeTool: 'present', files };
    for (const call of [
      { ...receipt('present', presented), messageId: 'other' }, receipt('present', { files }),
      receipt('present', { ...presented, outcomeUnknown: true }), receipt('present', { ...presented, cancelled: true }),
      receipt('present', { ...presented, files: [{ path: 'D:/large.png', bytes: 16 * 1024 * 1024 + 1 }] }),
      receipt('present', { ...presented, files: [{ path: 'https://example.org/photo.png' }] }),
      receipt('read_image', { ...presented, nativeTool: 'read_image' }),
    ]) expect(render(call)).not.toContain('chat-delivery-previews');
  });
  it('plays a verified native Rhino recording once with direct file actions and no paid media retry', () => {
    const mirror = { ...clip, path: 'd:\\录像\\rhino-motion-1.mp4', mimeType: 'video/mp4' };
    const html = renderWithMediaActions(receipt('generate_video', { media: [mirror] }), recording,
      { ...recording, id: 'same-output' }, receipt('present', { files: [mirror] }));
    expect(html.match(/<video\b/g)).toHaveLength(1);
    expect(html).toContain('src="asset:' + clip.path + '"');
    expect(html).toContain('aria-label="播放视频：' + clip.name + '"');
    expect(html).toContain('preload="metadata"');
    expect(html).toContain('打开文件');
    expect(html).toContain('定位文件 · ' + clip.path);
    expect(html).not.toMatch(/重新生成|更多文件操作|另存为/);
  });

  it('keeps the interactive script beside the single player after reloading the native recording', () => {
    const id = 'a'.repeat(32);
    const script = { id, name: 'Rhino-motion.py', format: 'py', path: 'D:/chat/model/rhino-official/ws/' + id + '.py' };
    const html = renderWithMediaActions({ ...recording, resultJson: JSON.stringify({ ...published, files: [script] }) });
    expect(html.match(/<video\b/g)).toHaveLength(1);
    expect(html.match(/aria-label="生成文件：[^"]+"/g)).toEqual([
      'aria-label="生成文件：' + clip.name + '"', 'aria-label="生成文件：Rhino-motion.py"',
    ]);
    expect(html.match(/aria-label="更多文件操作"/g)).toHaveLength(1);
    expect(html).not.toContain('重新生成');
  });

  it.each([
    { status: 'error' as const },
    { messageId: 'other' },
    { argumentsJson: JSON.stringify({ operation: 'publish', path: 'other.mp4' }) },
    { resultJson: JSON.stringify({ ...published, source: 'cloud' }) },
    { resultJson: JSON.stringify({ ...published, media: [{ ...clip, path: 'https://example.org/' + clip.name }] }) },
    { resultJson: JSON.stringify({ ...published, cancelled: true }) },
  ])('never promotes an invalid Rhino receipt to a playable or regenerable attachment (%j)', patch => {
    expect(renderWithMediaActions({ ...recording, ...patch })).not.toMatch(/<video\b|打开文件|定位文件|重新生成/);
  });

  it('preserves normal video actions for unmarked local recordings and unrelated generated videos', () => {
    const old = { ...recording, resultJson: JSON.stringify({ source: 'local-render', media: [clip] }) };
    expect(renderWithMediaActions(old)).toContain('重新生成');
    const other = receipt('generate_video', { media: [{ type: 'video', path: 'C:/other.mp4' }] });
    const html = renderWithMediaActions(recording, other);
    expect(html.match(/<video\b/g)).toHaveLength(2);
    expect(html.match(/重新生成/g)).toHaveLength(1);
  });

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
