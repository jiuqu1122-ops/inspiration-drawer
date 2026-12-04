import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatMessage as Message, ChatToolCall } from '../model/chatTypes';
import { ChatMessage } from './ChatMessage';
import { readRhinoReviewInterruption } from './chatRhinoReviewInterruption';

const reason = '缺少当前几何版本的原生验收证据。';
const row = (id: string, toolName: string, result: unknown, status: ChatToolCall['status'] = 'completed'): ChatToolCall => ({
  id, toolName, messageId: 'reply', createdAt: 1, status, argumentsJson: '{}', resultJson: JSON.stringify(result),
});
const inventory = row('inspect', 'rhino_native_headless_inspect', {
  units: 'Millimeters', objects: [{ id: 'part-A', geometryType: 'Brep', valid: true, closed: true },
    { id: 'part-B', geometryType: 'SubD', valid: true, closed: false }],
});
const capture = { source: 'rhino', documentId: 0, content: '', viewportImageCount: 1 };
const marker = { version: 1, count: 1 };
const view = row('view', 'rhino_review_viewport', { ...capture, rhinoStepPreview: marker });
const guard = row('review', 'rhino_assess_reference_view', { kind: 'dsh_rhino_guard', dispatched: false, error: reason }, 'error');
const message = (toolCalls: ChatToolCall[], content = reason): Message => ({
  id: 'reply', conversationId: 'rhino-ticket', createdAt: 1, role: 'assistant', status: 'error', content, attachments: [], toolCalls,
});
const render = (m: Message) => renderToStaticMarkup(<ChatMessage message={m} />);

describe('Rhino reference review interruption in the shared message body', () => {
  it('reports actual inspection counts and a four-view sheet, retaining the original error and diagnosis', () => {
    const m = message([inventory, view, { ...guard, argumentsJson: '{"status":"complete","issues":[]}' }]);
    const original = structuredClone(m);
    const [body, detail] = render(m).split('<details class="chat-message__status">');
    expect(body).toContain('2 个几何对象（2 个有效，1 个闭合）');
    expect(body).toContain('正视、斜视、右视和顶视的四视图');
    expect(body).toContain('参考图外观评审尚未完成');
    expect(body).not.toContain(reason);
    expect(detail).toContain(reason);
    expect(detail).toContain('执行记录 · 3 步');
    expect(detail).not.toContain('aria-label="Rhino 视口预览"');
    expect(body).not.toMatch(/生成文件|参考图验收通过|已导出/);
    expect(m).toEqual(original);
  });

  it('also recognizes old reason-only history with local read receipts and no cached pixels', () => {
    const m = message([inventory, row('view', 'rhino_review_viewport', capture)], '请求未完成：' + reason);
    expect(render(m)).toContain('四视图');
    expect(readRhinoReviewInterruption(m)?.preview).toBeUndefined();
    expect(render(m)).not.toContain('<img');
  });

  it('shows the latest marked local capture only once and ignores a replay', () => {
    const latest = { ...view, id: 'second-view' };
    const replay = row('third-view', view.toolName, { ...capture, rhinoStepPreview: marker, reusedCompletedReceipt: true });
    const result = readRhinoReviewInterruption(message([inventory, view, latest, replay, guard]));
    expect(result?.preview).toBe(latest);
    expect(result?.summary.match(/四视图/g)).toHaveLength(1);
  });

  it.each([
    { ...view, messageId: 'previous-message' },
    { ...view, status: 'error' as const },
    row('fake', view.toolName, { ...capture, rhinoStepPreview: marker, reusedCompletedReceipt: true }),
    row('fake', view.toolName, { ...capture, rhinoStepPreview: marker, isError: true }),
    row('fake', view.toolName, { ...capture, viewportImageCount: 0, rhinoStepPreview: marker }),
    row('fake', view.toolName, { viewportImageCount: 1, rhinoStepPreview: marker, media: [{ type: 'image', url: 'https://example.org/untrusted.png' }] }),
  ])('never promotes a foreign, failed, replayed or unsupported viewport receipt', untrusted => {
    const m = message([{ ...inventory, status: 'cancelled' }, untrusted, guard]);
    const report = readRhinoReviewInterruption(m);
    expect(report?.summary).toBe('参考图外观评审尚未完成。');
    expect(report?.preview).toBeUndefined();
    expect(render(m)).not.toMatch(/<img|untrusted\.png/);
  });

  it('discards observations from before a possible write or from a different document', () => {
    const write = row('write', 'rhino_native_headless_build', { committed: true });
    expect(readRhinoReviewInterruption(message([inventory, view, write, guard]))?.summary).toBe('参考图外观评审尚未完成。');
    const otherDoc = row('doc-12', view.toolName, { ...capture, documentId: 12 });
    const report = readRhinoReviewInterruption(message([view, otherDoc, guard]));
    expect(report?.preview).toBeUndefined();
    expect(report?.summary).not.toContain('四视图');
  });

  it('preserves specific guidance in current guards and independent content from the reply', () => {
    const error = '当前没有可绑定的原生几何版本。请核对本会话绑定的工作件。';
    const current = row('guard', guard.toolName, { kind: 'dsh_rhino_guard', dispatched: false, missingReviewRevision: true, error }, 'error');
    const [body, detail] = render(message([inventory, view, current], error)).split('<details class="chat-message__status">');
    expect(body).toContain('请核对本会话绑定的工作件。');
    expect(detail).toContain(error);
    expect(render(message([inventory, view, guard], '侧面轮廓仍需核对。'))).toContain('侧面轮廓仍需核对。');
  });

  it('does not reinterpret completed turns, unrelated failures, or a superseded guard', () => {
    expect(readRhinoReviewInterruption({ ...message([inventory, view, guard]), status: 'completed' })).toBeUndefined();
    expect(readRhinoReviewInterruption(message([view], '模型连接超时。'))).toBeUndefined();
    expect(readRhinoReviewInterruption(message([inventory, view, guard, row('accepted', 'rhino_reference_fidelity_assessment', { status: 'complete' })]))).toBeUndefined();
  });

  it('keeps narrated progress in the original diagnostic, without presenting it as a verified outcome', () => {
    const report = '任务未完成。以下是中途记录，最终状态以工具回执为准。\n\n已完成参考图评审。\n\n' + reason + '\n\n已执行的工具步骤已保留。';
    const [body, detail] = render(message([inventory, view, guard], report)).split('<details class="chat-message__status">');
    expect(body).toContain('参考图外观评审尚未完成。');
    expect(body).not.toContain('已完成参考图评审。');
    expect(detail).toContain(report);
  });

  it('keeps an unwrapped model claim out of the body even when the stored reply omits the guard reason', () => {
    const claim = '三张参考图均已验收通过，文件已导出。';
    const plan = row('plan', 'todo_write', { todos: [{ content: '参考图验收', status: 'completed' }] });
    const [body, detail] = render(message([inventory, view, guard, plan], claim)).split('<details class="chat-message__status">');
    expect(body).toContain('参考图外观评审尚未完成。');
    expect(body).not.toContain(claim);
    expect(body).not.toContain('aria-label="任务清单"');
    expect(detail).toContain(reason);
    expect(detail).toContain(claim);
  });
});
