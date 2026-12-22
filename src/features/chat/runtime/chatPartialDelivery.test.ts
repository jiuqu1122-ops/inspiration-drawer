import { expect, it } from 'vitest';
import type { ChatMessage, ChatToolCall } from '../model/chatTypes';
import { historicalDeliveryAnswer, partialDeliveryText, withDeliveryProgress } from './chatPartialDelivery';
import { upsertChatThinkingStep } from './chatThinkingRuntime';

const output = (id: string, toolName: string, result: object): ChatToolCall => ({
  id, toolName, messageId: 'reply', status: 'completed', createdAt: 1, argumentsJson: '{}', resultJson: JSON.stringify(result),
});
const answer = (toolCalls: ChatToolCall[], content = '渲染超时。'): ChatMessage => ({
  id: 'reply', conversationId: 'test', createdAt: 2, role: 'assistant', status: 'error', attachments: [], toolCalls, content,
});
const model = { name: '外壳.3dm', path: 'C:/fixture/design.3dm', format: '3dm' };
const draft = (readback: object) => output('archive', 'rhino_headless_export',
  { draft: true, readback, files: [model], target: { documentId: 6 } });

it('pairs only the old terminal partial report with its original answer and a confirmed native file', () => {
  const content = '已保留附件「part.pdf」。\n\n未交付：all.pdf。已完成结果保留；没有自动重新发起付费任务。';
  const summary = '已整理数据，建议进一步检验。';
  const present = output('file', 'present', { source: 'dsh-native', nativeTool: 'present',
    files: [{ name: 'part.pdf', path: 'output/part.pdf', sourcePath: 'work/part.pdf' }] });
  const finish = { ...output('end', 'finish_task', { incomplete: true, summary: content }),
    argumentsJson: JSON.stringify({ summary }) };
  const message = answer([present, finish], content);
  const original = JSON.stringify(message);
  expect(historicalDeliveryAnswer(message)).toBe(summary);
  expect(JSON.stringify(message)).toBe(original);
  const changed = (patch: Partial<ChatToolCall>) => answer([present, { ...finish, ...patch }], content);
  for (const invalid of [
    { ...message, role: 'user' as const }, { ...message, status: 'completed' as const },
    { ...message, status: 'cancelled' as const }, { ...message, content: content + '。' },
    answer([finish], content), answer([finish, present], content),
    answer([{ ...present, messageId: 'other' }, finish], content),
    answer([{ ...present, status: 'error' }, finish], content),
    answer([{ ...present, resultJson: '{"files":[{"path":"part.pdf"}]}' }, finish], content),
    answer([present, draft({ verified: true }), finish], content),
    changed({ toolName: 'write' }), changed({ messageId: 'other' }), changed({ status: 'error' }),
    changed({ resultJson: JSON.stringify({ summary: content, incomplete: false }) }),
    changed({ resultJson: JSON.stringify({ summary: content, incomplete: true, pendingRhinoReview: true }) }),
    changed({ argumentsJson: JSON.stringify({ summary, command: 'other' }) }),
    upsertChatThinkingStep(message, 'delivery-answer', { type: 'context', status: 'completed', title: '已保留答复', detail: '新答复' }),
    upsertChatThinkingStep(message, 'interruption', { type: 'context', status: 'completed', title: '其他错误' }),
  ]) expect(historicalDeliveryAnswer(invalid)).toBeUndefined();
  for (const text of ['', ' \u200b', '文'.repeat(4001), 'call:default_api:web_search {"query":"test"}',
    '<tool_call>write', '请看 C:\\private\\app', '请看 /Users/alice/notes', '查看 .env', 'api_key=HIDDEN', '密钥 HIDDEN']) {
    expect(historicalDeliveryAnswer(changed({ argumentsJson: JSON.stringify({ summary: text }) }))).toBeUndefined();
  }
  for (const text of ['已完成结果保留', '未交付：all.pdf']) {
    const end = { ...finish, resultJson: JSON.stringify({ summary: text, incomplete: true }) };
    expect(historicalDeliveryAnswer(answer([present, end], text))).toBeUndefined();
  }
});

it('shows the actual export phase without overwriting stored results or another active session', () => {
  const message = answer([], '之前的验收提示');
  const other = { ...message, id: 'another' };
  const stages = new Map([[message.id, '正在导出 3DM']]);
  const messages = [message, other];
  const visible = withDeliveryProgress(messages, stages);
  expect(visible[0]).toMatchObject({ status: 'streaming', content: '正在导出 3DM' });
  expect(visible[1]).toBe(other);
  expect(withDeliveryProgress([{ ...message, status: 'cancelled' }], stages)[0].status).toBe('cancelled');
  expect(withDeliveryProgress(messages, new Map())).toBe(messages);
  expect(message).toMatchObject({ status: 'error', content: '之前的验收提示' });
});

it('shows a later verified review of an existing draft instead of an outdated local denial', () => {
  const waiting = '当前几何版本尚未通过参考图外观验收，需要该版本的新视口图像及对应的只读评审。';
  const target = { pid: 123, processToken: 'token', documentId: 6, slotId: 'draft', port: 50 };
  const guard = { ...output('probe', 'rhino_native_run_python',
    { kind: 'dsh_rhino_guard', dispatched: false, error: waiting }), status: 'error' as const };
  const view = output('capture', 'rhino_native_get_viewport_image', { officialTarget: target });
  const review = output('review', 'rhino_assess_reference_view', {
    reviewedWriteId: 'reply:rhino-workspace', status: 'needs_improvement', issues: ['侧面的曲线偏平', '面盖少一道槽'],
  });
  const exported = output('delivery', 'rhino_headless_export', {
    target, desktopVerification: 'passed', readback: { verified: true, objectCount: 3 }, files: [model], draft: true,
  });
  const message = answer([guard, view, review, exported], waiting);
  const result = partialDeliveryText(message);
  expect(result).toContain('已交付 3DM 工作稿');
  expect(result).toContain('侧面的曲线偏平');
  expect(result).toContain('面盖少一道槽');
  expect(result).not.toContain(waiting);
  expect(partialDeliveryText({ ...message, content: result })).toBe(result);
  for (const prior of [[guard, review], [view, guard, review], [guard, view, review, guard],
    [guard, { ...view, messageId: 'another' }, review],
    [guard, output('other', view.toolName, { officialTarget: { ...target, pid: 999 } }), review]]) {
    expect(partialDeliveryText(answer([...prior, exported], waiting))).toContain(waiting);
  }
});

it('shows a partial delivery only once including saved files and generated media', () => {
  const files = [{ path: 'C:/project/part.step' }, { path: 'C:/project/scene.blend' }];
  const message = answer([output('copy', 'present', { source: 'dsh-native', nativeTool: 'present', files }),
    output('image', 'generate_image', { media: [{ path: 'C:/project/view.png' }] }),
    output('preview', 'read_image', { media: [{ path: 'C:/project/helper.png' }] }),
    output('video', 'generate_video', { media: [{ path: 'C:/project/clip.mp4', type: 'video' }] })]);
  const body = partialDeliveryText(message);
  expect(body).toContain('「part.step」、「scene.blend」、1 张图片、1 个视频');
  expect(body).toContain('渲染超时');
  expect(partialDeliveryText({ ...message, content: body })).toBe(body);
});

it('keeps an upstream rejection visible when no file was actually delivered', () => {
  const failed = { ...draft({ verified: true }), status: 'error' as const };
  const message = answer([failed, { ...failed, status: 'completed', messageId: 'another-turn' },
    output('bad', 'present', { outcomeUnknown: true, files: [model] })], '未交付模型文件，导出失败。');
  expect(partialDeliveryText(message)).toBe(message.content);
  expect(partialDeliveryText(answer([draft({ verified: false, objectCount: 10 })]))).not.toMatch(/已附上|已交付|10 个对象/);
});

it('does not derive added objects across documents or inflate an unverified object inventory', () => {
  const write = { ...output('write', 'rhino_native_run_csharp', { partialWriteEvidence: {
    version: 1, toolCallId: 'write', beforeObjectCount: 3, afterObjectCount: 4, addedCount: 1, deletedCount: 0, documentId: 55,
  } }), status: 'error' as const };
  const message = answer([write, draft({ verified: true, objectCount: 4 })]);
  const body = partialDeliveryText(message);
  expect(body).toContain('4 个对象');
  expect(body).not.toMatch(/新增|实体|独立核验已通过/);
  expect(partialDeliveryText(answer([draft({ verified: true, objectCount: 4, objects: [{}] })]))).not.toContain('4 个对象');
});

it('does not call a successfully recovered archive a finished model', () => {
  const result = output('archive', 'rhino_live_document_export', {
    draft: true, desktopVerification: 'passed', readback: { verified: true, objectCount: 3 }, files: [model],
  });
  const message = answer([result], '仍缺少侧视图验收。');
  const body = partialDeliveryText(message);
  expect(body).toContain('已交付 3DM 工作稿「外壳.3dm」');
  expect(body).toContain('独立核验已通过');
  expect(body).toContain('仍缺少侧视图验收');
  expect(partialDeliveryText({ ...message, content: body })).toBe(body);
  expect(message.status).toBe('error');
});

it('keeps a reply that already accounts for delivered files and the missing step', () => {
  const report = output('report', 'create_file', { files: [{ path: 'C:/project/report.txt' }] });
  const message = answer([report], '已交付 report.txt。图表未能导出。');
  expect(partialDeliveryText(message)).toBe(message.content);
});

it('separates an exported draft from its failed appearance check even for a saved old reply', () => {
  const target = { pid: 123, processToken: 'token', documentId: 6, slotId: 'draft', port: 50 };
  const build = output('body', 'rhino_native_run_python', { officialTarget: target });
  const view = output('capture', 'rhino_native_get_viewport_image', { officialTarget: target });
  const review = output('review', 'rhino_assess_reference_view', {
    reviewedWriteId: build.id, status: 'needs_improvement', issues: ['侧面内收缺失'],
  });
  const guard = { ...output('guard', 'rhino_assess_reference_view', { dispatched: false }), status: 'error' as const };
  const saved = output('saved', 'rhino_headless_export', {
    draft: true, desktopVerification: 'passed', files: [model], target, readback: { verified: true, objectCount: 14 },
  });
  const message = answer([build, view, review, guard, saved],
    '已交付 3DM 工作稿「外壳.3dm」。Rhino 已重读文件，共 14 个对象。桌面端独立核验已通过。\n\n未完成修正。');
  const text = partialDeliveryText(message);
  expect(text).toContain('外观验收未通过');
  expect(text).toContain('侧面内收缺失');
  expect(text).not.toContain('已交付');
  expect(partialDeliveryText(message, text)).toBe(text);
  const passed = output('new', review.toolName, { status: 'complete', issues: [] });
  expect(partialDeliveryText(answer([build, view, review, passed, saved]))).not.toContain('侧面内收缺失');
});

it('renders a previously summarized working file once and retains the reason a read-only check stopped', () => {
  const detail = "'Layer' object has no attribute 'RenderMaterialInstanceId'";
  const failure = { ...output('inspect', 'rhino_native_run_python', {
    error: 'RhinoDocumentGeometryWriteError: RhinoNativeMcpToolError: ' + detail,
  }), status: 'error' as const };
  const archive = output('saved', 'rhino_headless_export', {
    draft: true, desktopVerification: 'passed', files: [model],
    readback: { verified: true, objectCount: 25, objects: Array.from({ length: 25 }, () => ({ type: 'Brep', valid: true, closed: true })) },
  });
  const summary = '已交付 3DM 工作稿「外壳.3dm」。Rhino 已重读文件，共 25 个对象，均为有效闭合实体。桌面端独立核验已通过。';
  const reason = 'Rhino 只读检查未完成。\n' + detail + '。原草稿的 25 个对象几何未变，修正前需核对当前属性。';
  const message = answer([failure, archive], reason);
  const body = partialDeliveryText(message);
  expect(body).toBe(summary + '\n\nRhino 只读检查未完成。\n当前对象不支持 Rhino 脚本调用的属性或方法。原草稿的几何未变，修正前需核对当前属性。');
  expect(partialDeliveryText(message, summary + '\n\n' + reason)).toBe(body);
  expect(partialDeliveryText(message, body)).toBe(body);
  expect(failure.resultJson).toContain(detail);
});

it.each([
  ["type object 'Geometry' has no attribute 'Extrude'", '不支持 Rhino 脚本调用的属性或方法'],
  ["'CustomAttributes' object has no attribute 'ApplyToDoc'", '未能提交对象属性'],
  ["'NoneType' object has no attribute 'Name'", '脚本取得了空值'],
])('translates matching script exceptions only with this reply’s error receipt (%s)', (detail, expected) => {
  const error = 'RhinoNativeMcpToolError: AttributeError: ' + detail;
  const call = { ...output('write', 'rhino_native_run_python', { error }), status: 'error' as const };
  const message = answer([call], 'Rhino 定向修正未通过。\n' + error);
  const body = partialDeliveryText(message);
  expect(body).toContain(expected);
  expect(body).not.toMatch(/has no attribute|AttributeError|RhinoNativeMcpToolError/);
  expect(partialDeliveryText(answer([{ ...call, messageId: 'older' }], error))).toBe(error);
  expect(partialDeliveryText(answer([{ ...call, resultJson: '{"error":"timeout"}' }], error))).toBe(error);
});
