import { parseChatToolResult, type ChatMessage, type ChatToolCall } from '../model/chatTypes';
import { CHAT_TASK_PLAN_TOOL } from '../tools/chatTaskPlan';
import { rhinoStepPreviewCount } from './ChatRhinoStepPreview';

const inspect = 'rhino_native_headless_inspect';
const viewport = 'rhino_review_viewport';
const assess = 'rhino_assess_reference_view';
const legacyReason = '缺少当前几何版本的原生验收证据。';
const passiveTools = new Set(['search_tools', 'finish_task', CHAT_TASK_PLAN_TOOL, 'rhino_get_context', 'rhino_read_modeling_skill_resource']);
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function inventoryText(objects: unknown) {
  if (!Array.isArray(objects) || !objects.every(o => record(o) && typeof o.id === 'string' && o.id.trim())
    || new Set(objects.map(o => o.id)).size !== objects.length) return;
  if (!objects.length) return '已检查后台 Rhino 的几何清单，检查时清单为空。';
  const counts = [
    objects.every(o => typeof o.valid === 'boolean') && `${objects.filter(o => o.valid).length} 个有效`,
    objects.every(o => typeof o.closed === 'boolean') && `${objects.filter(o => o.closed).length} 个闭合`,
  ].filter(Boolean);
  return `已检查后台 Rhino 的 ${objects.length} 个几何对象${counts.length ? '（' + counts.join('，') + '）' : ''}。`;
}

/** Summarize observations on the display copy only. The guard never certifies a model or a deliverable. */
export function readRhinoReviewInterruption(message: ChatMessage) {
  if (message.role !== 'assistant' || message.status !== 'error') return;
  const calls = message.toolCalls.filter(c => c.messageId === message.id && !passiveTools.has(c.toolName));
  const last = calls[calls.length - 1];
  if (!last) return;
  const receipt = parseChatToolResult(last.resultJson);
  const guardReason = last.toolName === assess && last.status === 'error' && record(receipt)
    && receipt.kind === 'dsh_rhino_guard' && receipt.dispatched === false && typeof receipt.error === 'string'
    && (receipt.error === legacyReason || receipt.missingReviewRevision === true) ? receipt.error.trim() : '';
  const reason = guardReason || legacyReason;
  const lines = message.content.trim().split(/\r?\n/).filter(Boolean);
  const diagnosticOnly = lines.length > 0 && lines.some(line => line.endsWith(reason)) && lines.every(line =>
    line.replace(/^请求未完成[：:]\s*/, '') === reason || /^最后完成的步骤是“[^”]+”。$/u.test(line)
    || (/^停在“[^”]+”。/u.test(line) && line.replace(/^停在“[^”]+”。/u, '') === reason));
  // Some histories retained the terminal reason and read receipts but no guard tool row.
  if (!guardReason && !(diagnosticOnly && (last.toolName === inspect || last.toolName === viewport))) return;

  let inventory: string | undefined;
  let viewDocument: number | undefined;
  let fourViews = false;
  let preview: ChatToolCall | undefined;
  for (const call of guardReason ? calls.slice(0, -1) : calls) {
    const r = parseChatToolResult(call.resultJson);
    if (call.toolName === assess && record(r) && r.kind === 'dsh_rhino_guard' && r.dispatched === false) continue;
    const observed = call.status === 'completed' && record(r) && !r.error && !r.isError && !r.cancelled && !r.reusedCompletedReceipt;
    if (call.toolName === inspect) {
      if (observed) inventory = inventoryText(r.objects) ?? inventory;
    } else if (call.toolName === viewport) {
      if (!observed || r.source !== 'rhino' || typeof r.documentId !== 'number' || !Number.isSafeInteger(r.documentId)
        || r.documentId < 0 || !(r.viewportImageCount === 1 || r.viewportImageCount === 2) || r.transientRhinoImages) continue;
      if (viewDocument !== r.documentId) preview = undefined;
      viewDocument = r.documentId;
      fourViews = r.documentId === 0 && r.viewportImageCount === 1;
      const cachedCount = rhinoStepPreviewCount(call);
      if (cachedCount && cachedCount <= r.viewportImageCount) preview = call;
    } else {
      // A write or an unknown operation may have changed the geometry since the observation.
      inventory = undefined;
      viewDocument = undefined;
      preview = undefined;
    }
  }
  const captured = viewDocument !== undefined && (fourViews
    ? '已取得正视、斜视、右视和顶视的四视图。' : '已取得 Rhino 视口图像。');
  // Historical assistant prose can claim acceptance before the guard fired.
  // Retain that text in the disclosure; only receipts describe the outcome in the body.
  const original = message.content.trim();
  return {
    summary: [inventory, captured, '参考图外观评审尚未完成。',
      guardReason && reason.match(/请.+$/u)?.[0]].filter(Boolean).join('\n\n'),
    preview,
    diagnostic: original.includes(reason) ? original : [reason, original].filter(Boolean).join('\n\n'),
  };
}
