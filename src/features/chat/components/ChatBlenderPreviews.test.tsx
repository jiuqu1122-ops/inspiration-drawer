import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../model/chatTypes';
import { blenderPreviewReceipts, ChatBlenderPreviews, splitBlenderPreviews, type BlenderPreview } from './ChatBlenderPreviews';
import { ChatThinkingPanel } from './ChatThinkingPanel';
import { readChatInterruption } from './chatInterruption';

const message: ChatMessage = {
  role: 'assistant', id: 'reply', conversationId: 'local', createdAt: 1, content: '',
  status: 'streaming', toolCalls: [], attachments: [],
};
const batch = (call: string, names: string[]): BlenderPreview[] => names.map((name, i) => ({
  id: call + ':blender:' + i, renderCallId: call, type: 'image', name, url: 'asset://localhost/' + name,
}));
const latest = batch('job:2', ['metal_hero.png', 'ortho_top.png', 'ortho_side.png', 'ortho_front.png', 'render_5.png']);
const previous = batch('job:1', ['a.png', 'b.png', 'c.png', 'd.png', 'e.png']);
const render = (media = latest, fields: Partial<ChatMessage> = {}) => renderToStaticMarkup(
  <ChatBlenderPreviews media={media} message={{ ...message, ...fields }} onPreview={() => {}} />,
);
const commentary = { id: 'public', type: 'progress', status: 'completed', title: '进展', detail: '我会检查**边缘轮廓**。' } as const;

describe('Blender render previews', () => {
  it.each(['background', 'promoted'])('wakes the native reader only on success, including consumed %s output', kind => {
    const command = 'blender.exe -b scene.blend';
    const stdout = "Saved: 'D:/renders/frame.png'";
    const start = { id: 'launch', toolName: 'run_command', messageId: message.id, createdAt: 1,
      argumentsJson: JSON.stringify({ command }), status: 'completed' as const,
      resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: 'run_command', kind, jobId: 'j',
        ...(kind === 'promoted' && { output: stdout }) }) };
    const poll = (pending: boolean, exitCode = 0, id = 'j') => ({ ...start, toolName: 'job_output',
      argumentsJson: JSON.stringify({ job_id: id }), id: pending ? 'running' : 'done',
      resultJson: JSON.stringify({ pending, source: 'dsh-native', nativeTool: 'job_output',
        text: pending && kind === 'background' ? stdout : '', job: { id, status: pending ? 'running' : 'completed', exitCode } }) });
    const running = [start, poll(true)];
    expect(blenderPreviewReceipts({ ...message, toolCalls: running }).receipts).toEqual([]);
    for (const final of [poll(false, 1), poll(false, 0, 'other'), { ...poll(false), messageId: 'other' }]) {
      expect(blenderPreviewReceipts({ ...message, toolCalls: [...running, final] }).receipts).toEqual([]);
    }
    expect(blenderPreviewReceipts({ ...message, toolCalls: [poll(false), ...running, poll(false)] }))
      .toEqual({ receipts: ['launch'], includeNative: true });
    expect(blenderPreviewReceipts({ ...message, toolCalls: [{ ...start, argumentsJson: '{"command":"other"}' }, poll(false)] })
      .receipts).toEqual([]);
  });
  it('keeps only the latest model batch outside the trace, including projects from older local links', () => {
    const completed = { ...message, status: 'completed' as const };
    const renders = [...latest, ...previous];
    const blend = { name: 'model.blend', path: 'C:/made/model.blend', format: 'blend', id: 'project' };
    const expected = { model: latest, checks: previous };
    expect(splitBlenderPreviews(completed, [blend], renders)).toEqual(expected);
    expect(splitBlenderPreviews({ ...completed, content: '[工程](C:/out/model.blend)' }, [], renders)).toEqual(expected);
    const checksOnly = { model: [], checks: renders };
    expect(splitBlenderPreviews(completed, [], renders)).toEqual(checksOnly);
    expect(splitBlenderPreviews(completed, [{ ...blend, name: 'clip.mp4', format: 'mp4' }], renders)).toEqual(checksOnly);
    for (const status of ['error', 'cancelled', 'streaming'] as const) {
      expect(splitBlenderPreviews({ ...message, status }, [blend], renders)).toEqual(checksOnly);
    }
  });

  it('separates the latest views from older batches without inventing camera labels', () => {
    const [visible, older] = render([...latest, ...previous]).split('<details>');
    expect(visible).toContain('最新一组 · 5 张');
    expect(visible.match(/<img /g)).toHaveLength(5);
    expect(visible).not.toContain('/a.png');
    for (const name of ['主视角', '俯视图', '侧视图', '正视图', '视图 5']) expect(visible).toContain(name);
    expect(older).toContain('上一组 · 5 张');
    expect(older.match(/<img /g)).toHaveLength(5);
    expect(older).not.toContain('metal_hero');
  });

  it('supports legacy ids and multiple earlier render commands', () => {
    const views = [...latest, ...previous, ...batch('job:0', ['top_front.png'])];
    const html = render(views.map(image => ({ ...image, renderCallId: undefined })));
    expect(html).toContain('较早的渲染 · 6 张');
    expect(html.match(/class="chat-blender-previews__strip"/g)).toHaveLength(3);
    expect(html).toContain('aria-label="放大查看视图 1" title="top_front.png"');
  });

  it('shows only the latest public progress and strips paths, unsupported delivery claims and internal text', () => {
    const html = render(latest, { reasoning: 'Internal summary', thinkingSteps: [
      { ...commentary, id: 'earlier', detail: '第一轮。' },
      { ...commentary, detail: commentary.detail + '\n已保存文件到 C:\\tmp\\part.blend。' },
      { ...commentary, type: 'reasoning', detail: 'Inspecting model geometry' },
    ] });
    expect(html).toContain('我会检查边缘轮廓。');
    expect(html).not.toMatch(/第一轮|已保存|part\.blend|Internal summary|Inspecting|\*\*/);
    expect(render(latest, { thinkingSteps: [{ ...commentary, detail: '已生成成品。' }] })).toContain('任务仍在进行中');
  });

  it('keeps final prose separate from progress and labels progress on an interrupted reply as historical', () => {
    const fields = { thinkingSteps: [commentary] };
    const completed = render(latest, { ...fields, status: 'completed', content: '工程文件及说明' });
    expect(completed).not.toMatch(/边缘轮廓|任务仍在进行中/);
    expect(render(latest, { ...fields, status: 'error', content: '未交付' })).toContain('上次进展');
    expect(render(latest, { status: 'cancelled' })).toContain('任务中断前');
    expect(render(latest, { status: 'completed' })).not.toContain('进行中');
  });

  it('handles empty, single and unavailable images without blank action rows', () => {
    expect(render([])).toBe('');
    expect(render(latest.slice(0, 1))).not.toMatch(/<details|figcaption/);
    expect(render([{ ...latest[0], url: '' }])).toContain('无法预览');
  });

  it('keeps a readable collapsed trace without hiding a request for approval', () => {
    const trace = (status: 'completed' | 'awaiting-approval') => renderToStaticMarkup(
      <ChatThinkingPanel renderChecks={<span>过程渲染</span>} message={{ ...message, reasoning: '**Inspecting model geometry****Reviewing hero render**',
        toolCalls: [{ id: 'render', messageId: 'reply', toolName: 'blender_review_render', argumentsJson: '{}', createdAt: 1, status }] }} />,
    );
    expect(trace('completed')).toContain('正在分析 Blender 渲染图');
    expect(trace('completed')).not.toMatch(/Inspecting|Reviewing|过程渲染/);
    expect(trace('awaiting-approval')).toContain('aria-expanded="true"');
    expect(trace('awaiting-approval')).toContain('过程渲染');
  });

  it('explains a rejected file path while keeping the original diagnostic available', () => {
    const detail = 'present：请求未完成：Office requires a regular file inside the bound project or this conversation’s deliverables.';
    const alert = readChatInterruption('未交付：part.blend\n\n' + detail);
    expect(alert?.body).toContain('未交付：part.blend');
    expect(alert?.body).toContain('未能核实文件的保存位置');
    expect(alert?.body).not.toContain('Office');
    expect(alert?.detail).toBe(detail);
  });
});
