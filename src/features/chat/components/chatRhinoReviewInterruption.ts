import { parseChatToolResult, type ChatMessage, type ChatToolCall } from '../model/chatTypes';
import { CHAT_TASK_PLAN_TOOL } from '../tools/chatTaskPlan';
import { bindRhinoVisualFidelityAssessment, rhinoQualityIncompleteMessage, RHINO_REFERENCE_FIDELITY_ASSESSMENT_TOOL,
  type RhinoReferenceFidelityAssessment } from '../../rhino/rhinoVisualFidelity';
import { isRhinoViewportTool, rhinoStepPreviewCount } from './ChatRhinoStepPreview';

const inspect = 'rhino_native_headless_inspect';
const viewport = 'rhino_review_viewport';
const assess = 'rhino_assess_reference_view';
const legacyReason = '缺少当前几何版本的原生验收证据。';
const build = 'rhino_native_headless_build';
const reviewTools = new Set([assess, RHINO_REFERENCE_FIDELITY_ASSESSMENT_TOOL]);
const staleView = '后台 Rhino 工作件或视口已变化，请重新获取四视图并验收。';
const reviewReasons = new Set([legacyReason,
  '当前几何版本尚未通过参考图外观验收，需要本次写入后的视口图像及对应的只读评审。',
  '当前几何版本尚未通过参考图外观验收，需要该版本的新视口图像及对应的只读评审。',
  '当前外观评审未授权这项几何修改。',
  staleView,
  '后台 Rhino 四视图缺少工作件修订，请重新取景。',
  '后台 Rhino 未返回有效的四视图图像，请重新取景。',
]);
const passiveTools = new Set(['search_tools', 'finish_task', CHAT_TASK_PLAN_TOOL, 'rhino_get_context', 'rhino_read_modeling_skill_resource']);
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function inventoryText(objects: unknown, committed = false) {
  if (!Array.isArray(objects) || !objects.every(o => record(o) && typeof o.id === 'string' && o.id.trim())
    || new Set(objects.map(o => o.id)).size !== objects.length) return;
  if (!objects.length) return '已检查后台 Rhino 的几何清单，检查时清单为空。';
  const counts = [
    objects.every(o => typeof o.valid === 'boolean') && `${objects.filter(o => o.valid).length} 个有效`,
    objects.every(o => typeof o.closed === 'boolean') && `${objects.filter(o => o.closed).length} 个闭合`,
  ].filter(Boolean);
  return `${committed ? 'Rhino 最后一次建模提交保留了' : '已检查后台 Rhino 的'} ${objects.length} 个几何对象${counts.length ? '（' + counts.join('，') + '）' : ''}。`;
}

type ReviewInterruption = { summary: string; preview?: ChatToolCall; diagnostic: string; committed?: true };

function reviewReason(text: string, assessment?: RhinoReferenceFidelityAssessment) {
  if (reviewReasons.has(text)) return text;
  if (!assessment || assessment.status === 'complete') return;
  const reason = text.split('\n\n').find(line => reviewReasons.has(line) || /^已用完 \d+ 轮自动完善。$/u.test(line));
  if (reason && text === rhinoQualityIncompleteMessage(assessment, reason)) return reason;
}

function committedReview(message: ChatMessage, calls: ChatToolCall[]): ReviewInterruption | undefined {
  const checkpoint = message.content.startsWith('已保留当前 Rhino 工作模型。') && message.thinkingSteps?.some(step =>
    step.id === message.id + ':thinking:rhino-review-checkpoint' && step.type === 'context' && step.status === 'completed');
  let write: ChatToolCall | undefined, inventory: string | undefined, view: ChatToolCall | undefined;
  let assessment: RhinoReferenceFidelityAssessment | undefined;
  let previewError: string | undefined, guardError: string | undefined;
  for (const call of calls) {
    const r = parseChatToolResult(call.resultJson);
    if (call.toolName === 'rhino_headless_export' && call.status === 'completed' && record(r)
      && r.draft === true && record(r.readback) && r.readback.verified === true) continue;
    if (checkpoint && call.status === 'error' && record(r) && r.kind === 'dsh_rhino_guard' && r.dispatched === false
      && (call.toolName === build || reviewTools.has(call.toolName) || isRhinoViewportTool(call.toolName) || call.toolName === 'finish_task')) {
      if (typeof r.error !== 'string' || r.cancelled || /取消|用户停止|\bcancel(?:led|ed)\b|\baborted\b/i.test(r.error)) return;
      guardError = r.error;
      if (r.error === staleView || typeof r.error === 'string' && r.error.includes('视口图像与当前版本不匹配')) {
        view = undefined;
        assessment = undefined;
      }
      continue;
    }
    if (isRhinoViewportTool(call.toolName) && call.status === 'error' && record(r) && typeof r.error === 'string' && r.error.trim()
      && !r.cancelled && !/取消|停止|\bcancel(?:led|ed)\b|\baborted\b/i.test(r.error)) {
      view = undefined;
      assessment = undefined;
      previewError = r.error;
      continue;
    }
    if (call.status === 'error' && record(r) && typeof r.error === 'string' && reviewReason(r.error, assessment)) {
      if (r.error === staleView) { view = undefined; assessment = undefined; }
      if (r.kind === 'dsh_rhino_guard' && r.dispatched === false
        && (call.toolName === build || reviewTools.has(call.toolName))) continue;
    }
    if (call.status !== 'completed') return;
    if (passiveTools.has(call.toolName) || call.toolName === inspect) {
      if (record(r) && (r.error || r.isError || r.cancelled)) return;
      if (call.toolName === 'finish_task' && record(r) && r.incomplete === true && !(checkpoint && r.pendingRhinoReview === true)
        && !(typeof r.summary === 'string' && reviewReason(r.summary, assessment))) return;
      continue;
    }
    if (!record(r) || r.error || r.isError || r.cancelled || r.reusedCompletedReceipt) return;
    if (call.toolName === build) {
      const args = parseChatToolResult(call.argumentsJson);
      if (r.committed !== true || !record(args) || typeof r.operation !== 'string' || r.operation !== args.operation
        || !Array.isArray(r.objects) || !r.objects.length || !r.objects.every(obj => record(obj) && (checkpoint || obj.valid === true)
          && typeof obj.id === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(obj.id))) return;
      inventory = inventoryText(r.objects, true);
      write = call;
      view = undefined;
      assessment = undefined;
      previewError = undefined;
      guardError = undefined;
    } else if (isRhinoViewportTool(call.toolName)) {
      view = write && r.source === 'rhino' && r.documentId === 0 && r.viewportImageCount === 1 && !r.transientRhinoImages ? call : undefined;
      assessment = undefined;
      previewError = undefined;
    } else if (reviewTools.has(call.toolName)) {
      assessment = undefined;
      if (typeof r.reviewedWriteId === 'string' && r.reviewedWriteId !== write?.id) view = undefined;
      if (view && write && r.reviewedWriteId === write.id) {
        try { assessment = bindRhinoVisualFidelityAssessment(r, write.id); } catch { /* Unbound or malformed history. */ }
      }
    } else return; // Unknown side effects or a separate delivery need their own account.
  }
  if (!write || !inventory || assessment?.status === 'complete') return;
  const original = message.content.trim();
  const preview = view && rhinoStepPreviewCount(view) === 1 ? view : undefined;
  if (checkpoint) return { committed: true, summary: message.content, preview, diagnostic: previewError ?? guardError ?? '' };
  const paragraphs = original.split('\n\n');
  const wrapped = paragraphs[0] === '任务未完成。以下是中途记录，最终状态以工具回执为准。' && paragraphs[paragraphs.length - 1] === '已执行的工具步骤已保留。';
  const terminal = (wrapped ? paragraphs[paragraphs.length - 2] : original).replace(/^请求未完成[：:]\s*/, '')
    .replace(/^rhino_review_viewport 未完成。具体原因[：:]\s*/, '');
  const reason = reviewReason(terminal, assessment) ?? (terminal === previewError ? previewError : undefined);
  if (!reason) return;
  const issues = assessment?.status === 'needs_improvement' ? assessment.issues : [];
  const blocked = assessment?.blockedReason;
  const next = issues.length ? '本轮外观复核发现以下问题，模型仍待完善。\n' + issues.map(s => '• ' + s).join('\n')
    : blocked ? '外观复核受阻。' + blocked : previewError ? '最后一次视口取景失败，当前模型的外观验收尚未完成。' : '当前模型的参考图外观验收尚未完成。';
  return { committed: true, summary: [inventory, view && '已取得这次提交的四视图。', next, reason.startsWith('已用完') && reason].filter(Boolean).join('\n\n'),
    preview, diagnostic: original };
}

/** Summarize observations on the display copy only. The guard never certifies a model or a deliverable. */
export function readRhinoReviewInterruption(message: ChatMessage): ReviewInterruption | undefined {
  if (message.role !== 'assistant' || message.status !== 'error') return;
  const local = message.toolCalls.filter(c => c.messageId === message.id);
  const hasCommittedInventory = local.some(c => {
    if (c.toolName !== build || c.status !== 'completed') return false;
    const r = parseChatToolResult(c.resultJson);
    return record(r) && r.committed === true && Array.isArray(r.objects);
  });
  if (hasCommittedInventory) return committedReview(message, local);
  const calls = local.filter(c => !passiveTools.has(c.toolName));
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
