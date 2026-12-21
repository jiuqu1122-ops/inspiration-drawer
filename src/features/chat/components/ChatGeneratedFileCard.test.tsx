import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (p: string) => `asset:${p}` }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn() }));
import { ChatGeneratedFileCard } from './ChatGeneratedFileCard';
import { ChatMessageList } from './ChatMessageList';
import type { ChatDocumentSource } from './ChatDocumentPreview';
import { getGeneratedFilesFromToolCall, type ChatGeneratedFile, type ChatToolCall } from '../model/chatTypes';
import { SKETCH_EXPORT_NOTICE, SKETCH_EXPORT_LIMITATIONS } from '../prototypes/prototypeSketchCopy';

const render = (format: string, props: Partial<ChatGeneratedFile> = {}, onPreview?: () => void, onPreviewDocument?: (source: ChatDocumentSource) => void) => renderToStaticMarkup(
  <ChatGeneratedFileCard file={{ id:'f', name:`设计.${format}`, path:`C:/generated/design.${format}`, format, ...props }}
    onPreview={onPreview} onPreviewDocument={onPreviewDocument} />);

describe('生成文件交付行', () => {
  it('opens verified direct 3DM geometry in chat without mounting the Rhino viewport image loader', () => {
    const path = 'C:/generated/solid.3dm';
    const directPlan = { objects: [{ type: 'box', size: [20, 15, 3] }] };
    const [file] = getGeneratedFilesFromToolCall({
      id: 'receipt', messageId: 'message', createdAt: 1, argumentsJson: '{}', toolName: 'rhino_headless_export',
      status: 'completed', resultJson: JSON.stringify({
        source: 'rhino3dm', readback: { verified: true }, directPlan,
        files: [{ name: 'solid.3dm', path, format: '3dm' }],
      }),
    });
    const html = renderToStaticMarkup(<ChatGeneratedFileCard file={file} conversationId="owner" />);
    expect(html).toContain('aria-label="solid.3dm 交互模型"');
    expect(html).toContain('收起预览');
    expect(html).not.toContain('chat-rhino-preview');
    expect(html).not.toContain('data-model-view');
    expect(html).toContain('更多文件操作');
  });
  it('preserves native arbitrary file metadata and shows playback only for declared local media', () => {
    for (const [name, mediaType, tag] of [['record.wav','audio/wav','audio'],['movie.mp4','video/mp4','video']] as const) {
      const call = { toolName:'present',status:'completed',resultJson:JSON.stringify({ source:'dsh-native',nativeTool:'present',
        files:[{path:`E:/delivered/${name}`,name,mediaType,bytes:2048}] }) } as ChatToolCall;
      const [file] = getGeneratedFilesFromToolCall(call);
      expect(file).toMatchObject({name,mimeType:mediaType,size:2048});
      const html = renderToStaticMarkup(<ChatGeneratedFileCard file={file} conversationId="owner" />);
      expect(html).toContain(`<${tag}`); expect(html).toContain('controls=""'); expect(html).toContain('preload="none"');
      expect(html).toContain(`asset:E:/delivered/${name}`); expect(html).not.toContain('autoplay');
      expect(html).toContain('更多文件操作');
    }
    expect(render('mp4',{mimeType:'application/octet-stream'})).not.toContain('<video');
    expect(render('wav',{mimeType:'audio/wav',path:'https://external.example/track.wav'})).not.toContain('<audio');
    expect(render('wav',{mimeType:'audio/wav',path:'\\\\external-host\\share\\track.wav'})).not.toContain('<audio');
    expect(render('wav',{mimeType:'audio/wav',path:'//external-host/share/track.wav'})).not.toContain('<audio');
    expect(render('vendor-format')).toContain('VENDOR-FORMAT');
    expect(render('zip')).toContain('ZIP 压缩包');
  });
  it('显示两个版本的独立 GLB 附件和静态封面，保留原文件操作', () => {
    const messages = [1, 2].map(revision => {
      const dir = 'C:/generated/plate/' + revision;
      const call = { id: 'build-' + revision, toolName: 'create_forma_model', status: 'completed',
        resultJson: JSON.stringify({ modelId: 'plate', revision, sourcePath: dir + '/source.js',
          files: [{ id: 'plate-glb', name: '安装板.glb', format: 'glb', path: dir + '/part.glb', previewPath: dir + '/view.png' }] }) } as ChatToolCall;
      return { id: 'reply-' + revision, role: 'assistant' as const, status: 'completed' as const, conversationId: 'chat',
        createdAt: revision, content: '', attachments: [], toolCalls: [call] };
    });
    const html = renderToStaticMarkup(<ChatMessageList messages={messages} visible loading={false} loadingOlder={false}
      hasMore={false} onLoadOlder={vi.fn()} onRetry={vi.fn()} />);
    for (const revision of [1, 2]) {
      expect(html).toContain('版本 ' + revision);
      expect(html).toContain('asset:C:/generated/plate/' + revision + '/view.png');
    }
    expect(html.match(/aria-label="交互预览 安装板.glb"/g)).toHaveLength(2);
    expect(html.match(/title="打开文件"/g)).toHaveLength(2);
    expect(html.match(/aria-label="更多文件操作"/g)).toHaveLength(2);
    expect(html).not.toMatch(/<canvas|source\.js/);
    expect(render('glb', { format: undefined })).toContain('交互预览');
  });
  it('保留演示稿的真实文件和页数，附加说明默认收起', () => {
    const call = { toolName: 'create_file', status: 'completed', resultJson: JSON.stringify({ files: [{ id: 'file-ppt', name: '设计方案.pptx', format: 'pptx', path: 'C:/generated/deck.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', size: 12000, slideCount: 8 }], warnings: ['长内容已自动分页'] }) } as ChatToolCall;
    const [file] = getGeneratedFilesFromToolCall(call);
    expect(file).toMatchObject({ format: 'pptx', slideCount: 8, warnings: ['长内容已自动分页'] });
    const html = renderToStaticMarkup(<ChatGeneratedFileCard file={file} />);
    for (const v of ['设计方案.pptx', 'PowerPoint 演示文稿 · 8 页 · 11.7 KB', '打开文件', '更多文件操作']) expect(html).toContain(v);
    expect(html).toMatch(/class="chat-file-attachment__notes" hidden=""><p>长内容已自动分页/);
  });
  it('未成功生成文件时，不把大纲或失败回执当成附件', () => {
    expect(getGeneratedFilesFromToolCall({ toolName: 'create_file', status: 'error', resultJson: '{"files":[{"path":"fake.pptx"}]}' } as ChatToolCall)).toEqual([]);
    expect(getGeneratedFilesFromToolCall({ toolName: 'create_file', status: 'completed', resultJson: '{"content":"outline only"}' } as ChatToolCall)).toEqual([]);
  });
  it('HTML 预览和更多按钮保持紧凑，文件位置操作紧邻文件信息', () => {
    const html = render('html', {}, vi.fn());
    expect(html).toContain('预览 HTML'); expect(html).toContain('HTML 网页');
    expect(html.split('chat-file-attachment__actions')[1].match(/<button\b/g)).toHaveLength(2);
    expect(html).toContain('定位文件 · C:/generated/design.html');
    expect(html).toContain('复制路径 · C:/generated/design.html');
    expect(html).not.toContain('role="menu"');
    expect(render('html', { path: 'https://example.com/index.html' })).not.toContain('复制路径');
    expect(render('html', { path: '//remote/share/index.html' })).not.toContain('复制路径');
  });
  it('Sketch 的导入说明折叠、去重，保留导出限制而非当作错误', () => {
    const html = render('sketch',{warnings:[SKETCH_EXPORT_NOTICE,SKETCH_EXPORT_LIMITATIONS,'请核对字体','请核对字体']},vi.fn());
    for (const v of ['Figma 可导入设计','导入说明','预览交互原型','更多文件操作']) expect(html).toContain(v);
    expect(html).toMatch(/class="chat-file-attachment__notes" hidden=""/);
    expect(html.match(/拖入 Figma 文件列表/g)).toHaveLength(1); expect(html.match(/请核对字体/g)).toHaveLength(1);
    expect(html).toContain(SKETCH_EXPORT_LIMITATIONS); expect(html).not.toContain('role="alert"');
    expect(render('sketch', {warnings:['复杂交互请在 Figma 中重新连接。']}).match(/复杂交互请在 Figma 中重新连接。/g)).toHaveLength(1);
  });
  it('无预览的 Sketch 主操作是另存为，不把定位当作打开或显示不可用的预览', () => {
    for (const html of [render('sketch'), render('file', {name:'旧稿.SKETCH'})]) {
      expect(html).toContain('title="另存为"'); expect(html).not.toContain('预览交互原型');
    }
  });
  it('保留 Rhino 的缩略图以及 SVG 的内置预览', () => {
    expect(render('3dm',{previewPath:'C:/generated/preview.png'})).toContain('alt="Rhino 模型预览"');
    const svg = render('svg',{svgSource:'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle cx="5" cy="5" r="4"/></svg>'});
    expect(svg).toContain('放大预览 SVG'); expect(svg).toContain('预览 SVG 矢量图');
  });
  it.each(['pdf', 'DOCX', 'PPTX', 'ppt', 'md', 'markdown', 'txt'])('为 %s 提供文档预览，缺少回调时仍可打开原文件', format => {
    expect(render(format, {}, undefined, vi.fn())).toContain('title="预览文档"');
    expect(render(format)).toContain('title="打开文件"');
  });
  it('保留 HTML 和其他格式原有的文件动作', () => {
    expect(render('html', {}, vi.fn(), vi.fn())).toContain('title="预览 HTML"');
    expect(render('xlsx', {}, undefined, vi.fn())).toContain('title="打开文件"');
  });
  it('在聊天生成的插件包卡片上提供安装动作', () => {
    const archiveId = '46adb4d92dd037631ed0';
    const file = { id: `plugin-draft-${archiveId}`, name: 'cmf-0.1.0.tgz', path: `C:/generated/dsh-plugins/${archiveId}/cmf-0.1.0.tgz` };
    expect(render('tgz', file)).toContain('安装并启用此插件');
    const revision = { ...file, name: file.name.replace('0.1.0', '0.1.1'), path: file.path.replace('0.1.0', '0.1.1') };
    expect(render('tgz', revision)).toContain('安装并启用此插件');
    expect(render('tgz', { ...file, path: 'C:/downloads/cmf-0.1.0.tgz' })).not.toContain('安装并启用此插件');
    expect(render('tgz', { ...file, pluginInstallation: '已安装并启用' })).toContain('已安装并启用');
  });
  it('通过消息列表为真实交付文件显示文档预览', () => {
    const file = { id: 'report', path: 'C:/generated/report.pdf', name: '审阅.pdf', format: 'pdf' };
    const call = { toolName: 'present', status: 'completed', resultJson: JSON.stringify({ files: [file] }) } as ChatToolCall;
    const html = renderToStaticMarkup(<ChatMessageList
      messages={[{ id: 'reply', conversationId: 'chat-A', role: 'assistant', createdAt: 1, status: 'completed',
        content: '已生成审阅文件。', attachments: [], toolCalls: [call] }]}
      visible loading={false} loadingOlder={false} hasMore={false} onLoadOlder={() => {}} onRetry={() => {}}
      onPreviewDocument={vi.fn()} />);
    expect(html).toContain('审阅.pdf');
    expect(html).toContain('title="预览文档"');
  });
});
