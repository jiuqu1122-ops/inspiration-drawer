import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatMessage as Message, ChatToolCall } from '../model/chatTypes';
import { ChatMessage } from './ChatMessage';
import { readRhinoReviewInterruption } from './chatRhinoReviewInterruption';
import { rhinoQualityIncompleteMessage } from '../../rhino/rhinoVisualFidelity';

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
  it('describes the retained 3DM and the unfinished attribute update from older receipts without changing history', () => {
    const error = "RhinoNativeMcpToolError: 'ObjectAttributes' object has no attribute 'CommitChanges'";
    const partial = row('write', 'rhino_native_run_python', { error, partialWriteEvidence: {
      version: 1, toolCallId: 'write', documentId: 16, beforeObjectCount: 24, afterObjectCount: 25,
      addedCount: 1, changedCount: 0, deletedCount: 0,
    } }, 'error');
    const draft = row('export', 'rhino_headless_export', {
      draft: true, target: { documentId: 16 }, documentId: 0,
      readback: { verified: true, objectCount: 25,
        objects: Array.from({ length: 25 }, (_, i) => ({ id: String(i), valid: true, closed: true, type: 'Brep' })) },
      files: [{ format: '3dm', name: 'Rhino 工作稿.3dm', path: 'C:/fixture/draft.3dm' }],
    });
    const original = message([partial, draft], 'Rhino 定向修正未通过。\n' + error
      + '\n\n3DM 导出或重读未完成：Error: 交付结果尚未通过宿主回读核验，请先查询原文件或对象。');
    const copy = structuredClone(original);
    const body = render(original).split('class="chat-generated-file')[0];
    expect(body).toContain('已附上 3DM 工作稿「Rhino 工作稿.3dm」');
    expect(body).toContain('25 个对象，均为有效闭合实体，本次新增 1 个');
    expect(body).toContain('Rhino 未能提交对象属性');
    expect(body).toContain('桌面端独立核验未通过');
    expect(body).not.toMatch(/完成建模|3DM 导出或重读未完成|CommitChanges|RhinoNativeMcpToolError/);
    expect(original).toEqual(copy);
  });

  it('renders the downloadable working 3DM while the modeling result remains incomplete', () => {
    const draft = row('draft', 'rhino_headless_export', {
      draft: true, readback: { verified: true },
      files: [{ format: '3dm', name: 'Rhino 工作稿.3dm', path: 'C:/fixture/draft.3dm' }],
    });
    const html = render(message([inventory, draft], '删除操作未执行。已另存当前模型。'));
    expect(html).toContain('aria-label="生成文件：Rhino 工作稿.3dm"');
    expect(html).toContain('更多文件操作');
    expect(html).toContain('删除操作未执行');
  });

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

const writeGate = '当前几何版本尚未通过参考图外观验收，需要本次写入后的视口图像及对应的只读评审。';
const buildTool = 'rhino_native_headless_build';
const parts = Array.from({ length: 7 }, (_, i) => ({
  id: 'ea98203a-93f4-4000-9000-00000000000' + i, valid: true, closed: true, geometryType: i ? 'Brep' : 'SubD',
}));
const commit = (id: string) => ({ ...row(id, buildTool, { committed: true, operation: 'subd', objects: parts }),
  argumentsJson: JSON.stringify({ operation: 'subd' }) });
const deniedEdit = row('denied', buildTool, { kind: 'dsh_rhino_guard', dispatched: false, error: writeGate }, 'error');
const newView = { ...view, id: 'after-last-write' };
const issues = ['底壳在掌托两侧和尾端局部穿出。', '侧键、箭形灯标和细纹尚未还原。'];
const review = (tool: string, writeId: string, findings: string[]) => row('verdict-' + writeId, tool, {
  status: 'needs_improvement', issues: findings, correctionPlan: '局部修整', blockedReason: '', reviewedWriteId: writeId,
});
const renderWithRetry = (m: Message) => renderToStaticMarkup(<ChatMessage message={m} onRetry={() => {}} />);

describe('interrupted committed headless model in history', () => {
  it('retains host checkpoint prose and pairs it only with the applicable local viewport', () => {
    const content = '已保留当前 Rhino 工作模型。最后一次提交含 7 个几何对象，其中 7 个已确认有效且闭合。\n\n当前版本的外观验收仍待完成。';
    const step = { id: 'reply:thinking:rhino-review-checkpoint', type: 'context' as const, status: 'completed' as const, title: '已保留当前 Rhino 工作模型' };
    const m = { ...message([commit('old'), view, commit('last'), newView], content), thinkingSteps: [step] };
    expect(readRhinoReviewInterruption(m)).toMatchObject({ summary: content, preview: newView, committed: true });
    for (const marker of [{ ...step, id: 'foreign:thinking:rhino-review-checkpoint' }, { ...step, status: 'running' as const }]) {
      expect(readRhinoReviewInterruption({ ...m, thinkingSteps: [marker] })).toBeUndefined();
    }
    const stale = row('stale', guard.toolName, { kind: 'dsh_rhino_guard', dispatched: false, error: '后台 Rhino 工作件或视口已变化，请重新获取四视图并验收。' }, 'error');
    expect(readRhinoReviewInterruption({ ...m, toolCalls: [...m.toolCalls, stale] })?.preview).toBeUndefined();
    const unknown = row('unconfirmed', buildTool, { error: '结果未知' }, 'error');
    expect(readRhinoReviewInterruption({ ...m, toolCalls: [...m.toolCalls, unknown] })).toBeUndefined();
    expect(readRhinoReviewInterruption({ ...m, status: 'cancelled' })).toBeUndefined();
  });

  it.each(['rhino_assess_reference_view', 'rhino_reference_fidelity_assessment'])(
    'uses native commits and the last revision seen by %s despite a denied edit after inspection', tool => {
      const m = message([commit('first'), view, review(tool, 'first', ['旧问题']), deniedEdit, commit('last'), newView,
        review(tool, 'last', issues), row('inspect-part', inventory.toolName, { vertices: 48 }), { ...deniedEdit, id: 'final-denial' }], writeGate);
      const original = structuredClone(m);
      const report = readRhinoReviewInterruption(m);
      expect(report?.preview).toBe(newView);
      const [body, details] = renderWithRetry(m).split('<details class="chat-message__status">');
      expect(body).toContain('7 个几何对象（7 个有效，7 个闭合）');
      expect(body).toContain('这次提交的四视图');
      for (const issue of issues) expect(body).toContain(issue);
      expect(body).not.toMatch(/旧问题|已导出|验收通过|重新生成/);
      expect(details).toContain(writeGate);
      expect(renderWithRetry(m)).not.toContain('重新生成');
      expect(m).toEqual(original);
    });

  it('shows the current commit even if its final viewport or local pixels are missing', () => {
    const previous = [commit('first'), view, review('rhino_assess_reference_view', 'first', ['旧问题'])];
    for (const calls of [[...previous, commit('next')], [...previous, commit('next'), row('no-pixels', view.toolName, capture)],
      [...previous, commit('next'), { ...newView, messageId: 'foreign' }]]) {
      const report = readRhinoReviewInterruption(message(calls, writeGate));
      expect(report?.summary).toContain('7 个几何对象');
      expect(report?.summary).not.toContain('旧问题');
      expect(report?.preview).toBeUndefined();
    }
    const stale = '后台 Rhino 工作件或视口已变化，请重新获取四视图并验收。';
    const rejected = row('stale', guard.toolName, { kind: 'dsh_rhino_guard', dispatched: false, error: stale }, 'error');
    expect(readRhinoReviewInterruption(message([...previous, rejected], stale))?.preview).toBeUndefined();
    const wrongRevision = readRhinoReviewInterruption(message([commit('latest'), newView, review(guard.toolName, 'old', issues)], writeGate));
    expect(wrongRevision?.summary).not.toContain(issues[0]);
    expect(wrongRevision?.preview).toBeUndefined();
  });

  it('shows a current refinement-limit guard with the exact verdict, and preserves any independent failure', () => {
    const reason = '已用完 3 轮自动完善。';
    const full = rhinoQualityIncompleteMessage({ status: 'needs_improvement', issues, blockedReason: '',
      correctionPlan: '局部修整', reviewedWriteId: 'last' }, reason);
    const calls = [commit('last'), newView, review('rhino_reference_fidelity_assessment', 'last', issues),
      row('denied', buildTool, { kind: 'dsh_rhino_guard', dispatched: false, error: full }, 'error')];
    const report = readRhinoReviewInterruption(message(calls, full));
    expect(report?.summary).toContain(reason);
    expect(report?.summary).toContain(issues[0]);
    expect(report?.preview).toBe(newView);
    expect(readRhinoReviewInterruption(message(calls, full + '\n\n文件保存失败。'))).toBeUndefined();
  });

  it('keeps confirmed geometry when the final capture fails, without substituting a prior image', () => {
    const error = 'Rhino 插件返回了空的视口图像。';
    const failed = row('failed-view', view.toolName, { error }, 'error');
    const calls = [commit('first'), view, commit('last'), failed];
    const terminal = 'rhino_review_viewport 未完成。具体原因：' + error;
    const wrapped = ['任务未完成。以下是中途记录，最终状态以工具回执为准。', '已经导出。', terminal, '已执行的工具步骤已保留。'].join('\n\n');
    for (const content of [terminal, wrapped]) {
      const report = readRhinoReviewInterruption(message(calls, content));
      expect(report?.summary).toContain('最后一次视口取景失败');
      expect(report?.summary).not.toContain('已经导出');
      expect(report?.preview).toBeUndefined();
      expect(report?.diagnostic).toContain(error);
    }
    expect(readRhinoReviewInterruption(message(calls, '文件保存失败。'))).toBeUndefined();
    const cancelled = row('cancelled', view.toolName, { error: '已取消', cancelled: true }, 'error');
    expect(readRhinoReviewInterruption(message([commit('last'), cancelled], '已取消'))).toBeUndefined();
  });

  it('leaves cancellation, unrelated failures and uncertain writes on their own presentation paths', () => {
    const base = [commit('last'), newView, deniedEdit];
    for (const m of [{ ...message(base, writeGate), status: 'cancelled' as const }, message(base, '用户已停止生成。'),
      message(base, '账户余额不足。'), message([...base, row('other', 'finish_task', { error: 'other' }, 'error')], writeGate),
      message([...base, row('uncertain', buildTool, { error: '连接中断，写入结果未知' }, 'error')], writeGate),
      message([...base, row('other', 'local_project', {})], writeGate)]) {
      expect(readRhinoReviewInterruption(m)).toBeUndefined();
      expect(renderWithRetry(m)).toContain('重新生成');
    }
  });

  it('renders model-reported issues as plain text, including filenames, Markdown and image URLs', () => {
    const finding = '缺口仍在 ![图](https://example.invalid/x.png) [交付](C:/fake.3dm)';
    const m = message([commit('last'), newView, review(guard.toolName, 'last', [finding]), deniedEdit], writeGate);
    const body = renderWithRetry(m).split('<details')[0];
    expect(body).toContain(finding);
    expect(body).not.toMatch(/<img|href=|生成文件/);
  });
});
