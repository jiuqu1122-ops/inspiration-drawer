import {
  getGeneratedFilesFromToolCall, getGeneratedMediaFromToolCall, isSuccessfulFileResult, parseChatToolResult, receiptName,
  type ChatMessage, type ChatToolCall,
} from '../model/chatTypes';
import { deliveredFiles, presentDeliveryHistory } from './chatDeliveryLedger';
import { createChatThinkingStepId } from './chatThinkingRuntime';
import { normalizeVisibleChatText } from './chatVisibleText';
import { inspectGeminiPseudoToolText } from './geminiPseudoToolText';

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const label = (name: string) => '「' + name.slice(0, 160).replace(/\p{Cc}/gu, ' ').replace(/[\\*<>\x60[\]]/gu, '\\$&') + '」';
const rhinoExport = (c: ChatToolCall) => c.toolName === 'rhino_headless_export' || c.toolName === 'rhino_live_document_export';

// Old clients replaced a final answer with a partial file report. Only the
// exact terminal exchange can pair those two texts. The recovered prose is
// for display and quoted history only, never another receipt or a retry.
export function historicalDeliveryAnswer(message: ChatMessage) {
  if (message.role !== 'assistant' || message.status !== 'error' || !message.content.includes('未交付：')
    || !message.content.includes('已完成结果保留') || message.thinkingSteps?.some(step =>
      step.id === createChatThinkingStepId(message.id, 'delivery-answer')
      || step.id === createChatThinkingStepId(message.id, 'interruption'))) return;
  const calls = message.toolCalls;
  const final = calls[calls.length - 1];
  if (final?.toolName !== 'finish_task' || final.status !== 'completed'
    || calls.some(call => call.messageId !== message.id || rhinoExport(call)
      || ['rhino_assess_reference_view', 'rhino_reference_fidelity_assessment'].includes(call.toolName))) return;
  const report = parseChatToolResult(final.resultJson);
  if (!record(report) || Object.keys(report).length !== 2 || report.incomplete !== true || report.summary !== message.content) return;
  const args = parseChatToolResult(final.argumentsJson);
  if (!record(args) || Object.keys(args).length !== 1 || typeof args.summary !== 'string' || args.summary.length > 4000) return;
  const answer = normalizeVisibleChatText(args.summary);
  if (!answer || message.content.includes(answer) || inspectGeminiPseudoToolText(answer, { phase: 'final' }).detected
    || /call:default_api:|<\/?(?:tool_call|function_call|invoke)\b|["'](?:tool_calls?|function_call)["']\s*:|[\u202a-\u202e\u2066-\u2069]/iu.test(answer)
    || /\\|(?<!https?:)\/\/|(?:^|[^\w/])\/(?![/\s])|\.\.\/|(?:file|sandbox|data):|\.env\b|\.ssh\b|\.aws\b|\.git\/|\.(?:pem|pfx|key)\b/iu.test(answer)
    || /bearer|authorization|cookie|password|passwd|token|secret|api[ _-]?key|credential|密码|密钥|令牌|凭证|口令|[\w-]{28,}/iu.test(answer)) return;
  if (presentDeliveryHistory(calls).delivered.length) return answer;
}

// The model can finish well before a native save. Do not persist transient
// progress or replace the terminal status used by recovery and cancellation.
export function withDeliveryProgress(messages: ChatMessage[], stages: ReadonlyMap<string, string>) {
  if (!stages.size) return messages;
  return messages.map(message => {
    const stage = stages.get(message.id);
    if (!stage || message.role !== 'assistant' || message.status === 'cancelled') return message;
    return { ...message, status: 'streaming' as const, content: stage };
  });
}

// Older clients persisted a local, pre-dispatch denial even after the same
// revision was captured, reviewed and exported. Replace only that line.
function historicalReview(body: string, calls: ChatToolCall[], target: unknown) {
  const waiting = '当前几何版本尚未通过参考图外观验收，需要该版本的新视口图像及对应的只读评审。';
  if (!body.endsWith(waiting) || !record(target) || !target.processToken || !target.documentId || !target.pid) return body;
  const review = calls[calls.length - 1];
  if (review?.toolName !== 'rhino_assess_reference_view' || review.status !== 'completed') return body;
  const result = parseChatToolResult(review.resultJson);
  if (!record(result) || result.reviewedWriteId !== review.messageId + ':rhino-workspace'
    || result.status !== 'needs_improvement' || !Array.isArray(result.issues) || !result.issues.length
    || result.issues.length > 12 || result.issues.some(issue => typeof issue !== 'string' || !issue.trim() || issue.length > 600)) return body;
  const denial = calls.findIndex(call => {
    if (call.status !== 'error' || !/^rhino_native_run_(python|csharp)$/.test(call.toolName)) return false;
    const error = parseChatToolResult(call.resultJson);
    return record(error) && error.kind === 'dsh_rhino_guard' && error.dispatched === false && error.error === waiting;
  });
  if (denial < 0) return body;
  const views = calls.slice(denial + 1, -1);
  if (!views.length || !views.every(call => {
    if (call.toolName !== 'rhino_native_get_viewport_image' || call.status !== 'completed') return false;
    const image = parseChatToolResult(call.resultJson);
    if (!record(image) || image.error || image.reusedCompletedReceipt) return false;
    const bound = image.officialTarget;
    return record(bound) && ['pid', 'processToken', 'documentId', 'slotId', 'port'].every(key => bound[key] === target[key]);
  })) return body;
  const details = result.issues.map((issue: string) => '- ' + issue.trim().replace(/\p{Cc}/gu, ' ').replace(/[\\*<>\x60[\]]/gu, '\\$&'));
  return body.slice(0, -waiting.length) + ['已对照参考图检查当前工作稿。外观验收未通过，仍有以下差异。', '', ...details].join('\n');
}

// The independent 3DM check verifies a file. Keep the last actual visual
// verdict visible if work stopped before a correction could be reviewed.
function priorVisualDefects(calls: ChatToolCall[], target: unknown) {
  if (!record(target) || !target.processToken || !target.documentId || !target.pid) return;
  const review = [...calls].reverse().find(c => c.status === 'completed'
    && ['rhino_assess_reference_view', 'rhino_reference_fidelity_assessment'].includes(c.toolName));
  if (!review) return;
  const index = calls.indexOf(review);
  const result = parseChatToolResult(review.resultJson);
  if (!record(result) || result.status !== 'needs_improvement' || !Array.isArray(result.issues)
    || !result.issues.length || result.issues.length > 12
    || result.issues.some(text => typeof text !== 'string' || !text.trim() || text.length > 600)) return;
  const write = calls.findIndex(c => c.id === result.reviewedWriteId && c.status === 'completed'
    && /^rhino_native_run_(python|csharp)$/.test(c.toolName));
  if (write < 0 || write >= index) return;
  const bound = (call: ChatToolCall) => {
    const r = parseChatToolResult(call.resultJson);
    const t = record(r) && r.officialTarget;
    return record(t) && ['pid', 'processToken', 'documentId', 'slotId', 'port'].every(k => t[k] === target[k]);
  };
  if (!bound(calls[write]) || !calls.slice(write + 1, index).some(c =>
    c.toolName === 'rhino_native_get_viewport_image' && c.status === 'completed' && bound(c))) return;
  return result.issues.map((issue: string) => '- ' + issue.trim().replace(/\p{Cc}/gu, ' ').replace(/[\\*<>\x60[\]]/gu, '\\$&')).join('\n');
}

// Translate only exceptions reported by this turn. Keep the surrounding
// readback and recovery details, and leave the original tool log intact.
function scriptFailureText(calls: ChatToolCall[], content: string) {
  if (!content.includes('has no attribute')) return content;
  const errors = calls.filter(c => c.status === 'error' && c.toolName.startsWith('rhino_native_run_'))
    .map(c => parseChatToolResult(c.resultJson))
    .map(result => record(result) && typeof result.error === 'string' ? result.error : '');
  const missingMember = /(?:\w{0,64}Error:[ \t]*){0,4}((?:(?:type object|module) )?['"]?([\w.]{1,180})['"]?(?: object)? has no attribute ['"](\w+)['"])[。.]?/gu;
  const body = content.replace(missingMember, (match, detail: string, type: string, member: string) => {
    if (!errors.some(error => error.includes(detail))) return match;
    if (type === 'NoneType') return '脚本取得了空值，无法读取属性或调用方法。';
    if (/Attributes?$/iu.test(type) && /^(Commit|Apply|Update|Save)/iu.test(member))
      return 'Rhino 未能提交对象属性，当前对象不支持脚本调用的方法。';
    return '当前对象不支持 Rhino 脚本调用的属性或方法。';
  });
  return body === content ? content : body.replace(/^Rhino 定向修正未通过。\r?\n/mu, '');
}

// A failed script may have added geometry before the exception. Count only
// changes tied to the same native document and confirmed by the saved archive.
function addedObjects(calls: ChatToolCall[], result: Record<string, unknown>, total: number) {
  const write = calls.slice().reverse().find(c => /^rhino_native_run_(?:python|csharp|command)$/.test(c.toolName));
  if (write?.status !== 'error') return;
  const raw = parseChatToolResult(write.resultJson);
  const evidence = record(raw) && raw.partialWriteEvidence;
  const doc = record(result.target) ? result.target.documentId : result.documentId;
  if (!record(evidence) || evidence.version !== 1 || evidence.toolCallId !== write.id || !count(doc) || !doc
    || evidence.documentId !== doc || evidence.afterObjectCount !== total || !count(evidence.beforeObjectCount)
    || !count(evidence.addedCount) || !evidence.addedCount || evidence.deletedCount !== 0
    || evidence.beforeObjectCount + evidence.addedCount !== total) return;
  return evidence.addedCount;
}

function inventory(calls: ChatToolCall[], result: Record<string, unknown>, read: Record<string, unknown>, checkpoint: string) {
  const objects = Array.isArray(read.objects) ? read.objects : undefined;
  const total = read.objectCount ?? objects?.length;
  if (!count(total) || (objects && (objects.length !== total || !objects.every(record)))) return '';
  const solids = total && objects?.every(o => o.type === 'Brep' && o.valid === true && o.closed === true);
  const added = addedObjects(calls, result, total);
  if (!added && checkpoint.includes('含 ' + total + ' 个几何对象')) return '';
  return '，共 ' + total + ' 个对象' + (solids ? '，均为有效闭合实体' : '') + (added ? '，本次新增 ' + added + ' 个' : '');
}

/** Use the same per-message ledger as the cards. This is display text only,
 * never evidence that a task succeeded or that a failed write can be retried. */
export function partialDeliveryText(message: Pick<ChatMessage, 'id' | 'role' | 'status' | 'toolCalls' | 'content' | 'thinkingSteps'>, content = message.content) {
  if (message.role !== 'assistant' || (message.status !== 'error' && message.status !== 'cancelled')) return content;
  if (message.thinkingSteps?.some(step => step.id === createChatThinkingStepId(message.id, 'delivery-answer')
    && step.type === 'context' && step.status === 'completed')) return content;
  return deliveryReport(message, content);
}

export function deliveryReport(message: Pick<ChatMessage, 'id' | 'status' | 'toolCalls' | 'content'>, content = message.content) {
  const calls = message.toolCalls.filter(c => c.messageId === message.id);
  const files = deliveredFiles(calls);
  const lines: string[] = [];
  const covered = new Set<string>();
  // Keep the review checkpoint at the start so its pinned view remains visible.
  const checkpoint = content.startsWith('已保留当前 Rhino 工作模型。');
  let body = scriptFailureText(calls, content);
  for (const call of calls.filter(rhinoExport).reverse()) {
    const result = parseChatToolResult(call.resultJson);
    if (call.status !== 'completed' || !isSuccessfulFileResult(result)) continue;
    const file = getGeneratedFilesFromToolCall(call).find(f => f.format === '3dm'
      && !covered.has(f.path) && files.some(other => other.path === f.path && other.id === f.id));
    if (!file) continue;
    covered.add(file.path);
    const name = label(receiptName(file));
    if (!record(result.readback) || result.readback.verified !== true) {
      lines.push(name + '缺少有效的 3DM 重读结果，无法确认交付。');
      continue;
    }
    const before = calls.slice(0, calls.indexOf(call));
    const legacyFailure = /3DM 导出或重读未完成[：:]\s*(?:Error:\s*)?交付结果尚未通过宿主回读核验[^\n]*/u;
    const passed = result.desktopVerification === 'passed';
    if (passed && result.draft === true) body = historicalReview(body, before, result.target);
    const kind = result.draft === true ? '3DM 工作稿' : '3DM 文件';
    const defects = passed && result.draft === true && message.status === 'error'
      ? priorVisualDefects(before, result.target) : undefined;
    const verification = defects ? '3DM 文件核验通过，外观验收未通过。' : passed ? '桌面端独立核验已通过。'
      : !body.includes('独立核验') && (legacyFailure.test(body) || ['failed', 'unverified'].includes(String(result.desktopVerification)))
        ? '桌面端独立核验未通过。' : '';
    const inventoryText = inventory(before, result, result.readback, checkpoint ? body : '');
    if (inventoryText && count(result.readback.objectCount))
      body = body.replace('原草稿的 ' + result.readback.objectCount + ' 个对象几何未变', '原草稿的几何未变');
    const archive = kind + name + '。Rhino 已重读文件' + inventoryText + '。';
    lines.push((defects ? '已保存 ' : passed ? '已交付 ' : '已附上 ') + archive + verification);
    if (defects) {
      const old = '已交付 ' + archive + '桌面端独立核验已通过。';
      if (body.startsWith(old)) body = body.slice(old.length).trim();
      if (!body.includes('仍未通过本次需求的外观验收')) lines.push('上次对照参考图时发现的差异\n\n' + defects);
    }
    body = body.replace(legacyFailure, '')
      .replace('已另存 Rhino 最后保存的 3DM 工作稿，并重新读取验证。可从下方打开或另存。', '');
  }

  const names = files.filter(f => !covered.has(f.path)).map(receiptName).filter(name => !body.includes(name));
  const media = new Map<string, 'image' | 'video'>();
  for (const call of calls) {
    if (call.status !== 'completed' || !isSuccessfulFileResult(parseChatToolResult(call.resultJson))) continue;
    for (const item of getGeneratedMediaFromToolCall(call)) {
      const path = item.path || item.url;
      if (path && !files.some(f => f.path === path || f.sourcePath === path)) media.set(path, item.type);
    }
  }
  const videos = [...media.values()].filter(type => type === 'video').length;
  const images = media.size - videos;
  const items = [
    names.length ? names.slice(0, 12).map(label).join('、')
      + (names.length > 12 ? '等 ' + names.length + ' 个文件' : '') : '',
    images && !body.includes(images + ' 张图片') && images + ' 张图片',
    videos && !body.includes(videos + ' 个视频') && videos + ' 个视频',
  ].filter(Boolean);
  if (items.length) lines.push('已保留附件 ' + items.join('、') + '。');
  if (!lines.length) return body;
  const summary = lines.join('\n\n');
  if (body.startsWith(summary) || body.endsWith(summary)) return body;
  if (checkpoint) return body.trim() + '\n\n' + summary;
  body = body.replace(/^\*\*部分生成完成\*\*\s*(?:已保留 \d+ 个可下载文件。)?/u, '').trim();
  if (files.length) body = body.replace(/^\*\*没有可确认交付的文件\*\*\s*/u, '');
  const fallback = message.status === 'completed' ? '' : message.status === 'cancelled' ? '任务已停止。' : '本轮任务尚未完成。';
  return [summary, body || fallback].filter(Boolean).join('\n\n');
}
