import { publicFailureDetail, toolFailureReason } from '../model/chatFailureReason';
import { getChatToolLabel } from '../tools/chatToolLabels';
import { isChatImageCreationTool } from '../tools/canvasImageApproval';
import { pendingImageSummary } from '../tools/chatImageOutputOperation';
import { illustratedFileWasWritten, documentNotDelivered, resolveDocumentGoal, type DocumentGoal } from '../office/illustratedDocument';
import { isDeliveryFilename } from '../model/chatRequestedFileDelivery';
import { isChatFileDeliveryRequest, isChatPresentationRequest } from '../presentations/chatPresentation';
import { resolvePrototypeDelivery } from '../prototypes/prototypeDeliveryPolicy';
import {
  isDocumentPreview,
  isGeneratedMediaTool,
  getGeneratedMediaFromToolCall,
  getPublishedVideoFiles,
  parseChatToolResult,
  type ChatMessage,
  type ChatToolCall,
} from '../model/chatTypes';
import { assessFileDelivery, deliveredFiles, deliveryTarget, isLocalFileWriter } from './chatDeliveryLedger';
import { finalizeChatMessageState, upsertChatThinkingStep } from './chatThinkingRuntime';
import type { RendererExit } from './chatAutoResume';
import { pausedWorkSummary } from '../context/chatWorkArchive';
import { presentationInterruptedMessage, shouldContinuePresentationAfterMedia } from '../presentations/presentationTurn';

export type ChatVisibleToolCompletion = {
  content: string;
  mediaCount: number;
  fileCount: number;
  incomplete?: boolean;
  /** Separate receipt status for a real final answer. Recovery without a final still uses content. */
  fileNotice?: string;
  imageNotice?: string;
};

/** Goals resolved for this turn only. History may establish a requirement, never supply its receipt. */
export type ChatDeliveryContext = {
  finalText?: string;
  mediaCopies?: ReadonlyMap<string, string>;
  presentationText?: string | null;
  documentGoal?: DocumentGoal;
  /** Each format needs a current file receipt, e.g. ['pdf', 'docx']. */
  requiredFileFormats?: readonly string[];
  /** A verified Rhino draft is queued for native export and independent file verification. */
  native3dmExportPending?: boolean;
  /** An existing source is an input, not a second output. */
  convertingExisting?: boolean;
};

const exampleRequest = /(?:给我|提供|展示).{0,24}(?:的示例|的例子|的教程)[。！？!?\s]*$|^(?:show|give) me an example of\b/i;
function unquotedText(text: string, keepFilename = false) {
  return text.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/^[ \t]*>[^\n]*/gm, ' ')
    .replace(/`([^`\n]*)`|“([^”]*)”|"([^"\n]*)"|「([^」]*)」/g, (quoted, ...groups) => {
      const value = groups.slice(0, 4).find((v): v is string => typeof v === 'string');
      return keepFilename && value && isDeliveryFilename(value) ? quoted : ' ';
    });
}
// A file mentioned in a tutorial, example or reference transcript is not an output instruction.
const discussion = /^(?:(?:请问|请|麻烦|please)\s*)?(?:如何|怎么|怎样|为什么|能否解释|能不能教|教我|解释|讲解|假设|如果|例如|比如|举例|示例|只(?:问|想了解|想知道|需说明)|不要|别|先不|先别|不用|无需|不需要|取消|how\b|what\b|why\b|can i\b|explain\b|suppose\b|if\b|for example\b|example\b|do not\b|don['’]t\b)/i;
function deliveryRequestText(text: string) {
  const own = text.split(/(?:^|\n)参考会话「[^\n]*」最近的对话，仅作背景资料|\n\n\[Rhino /, 1)[0];
  return unquotedText(own, true).split(/(?<=[。；;！？!?])|\n/).map(s => s.trim())
    .filter(s => s && !discussion.test(s) && !exampleRequest.test(s) && !/(?:吗|么)[？?]$/.test(s))
    .map(s => s.replace(/[。；;！？!?]$/, '')).join('\n');
}

const deliveryClaim = /已(?:经)?(?:为[你您]|成功|全部)?(?:生成|制作|完成|创建|保存|导出|交付|附上)|(?:请|可)(?:直接|点击)?下载|\b(?:i(?:['’]ve| have)? (?:created|saved|attached|exported)|(?:file|document|deck) is ready|ready for download|download here)\b/i;

// A terminal prose answer to a delivery request needs evidence regardless of its phrasing.
// A clarification, example or refusal can stand alone. If the reply separately claims a
// successful delivery, that claim still needs a receipt.
export function needsReceiptForReply(text: string) {
  const prose = unquotedText(text).replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  const sentences = prose.split(/(?<=[。！？!?；;\n])|(?<=\.)\s+/).map(s => s.trim()).filter(Boolean);
  const dialogue = (s: string) => discussion.test(s) || /[?？]$/.test(s)
    || /^(?:当前)?需要(?:先)?[^。！？]{0,40}(?:运行|执行)环境[。.]?$/.test(s)
    || /(?:未能|尚未|无法|不能|没有|不支持|做不到|未生成|未创建|请(?:先)?(?:确认|选择|补充|说明|提供)|\b(?:cannot|can['’]t|unable to|not|please (?:clarify|confirm|specify))\b)/i.test(s);
  const assertions = sentences.filter(s => !dialogue(s));
  if (assertions.length === sentences.length) return assertions.length > 0;
  return assertions.some(s => deliveryClaim.test(s));
}

// A bare success announcement cannot supersede the ledger. Preserve a
// substantive reply intact, including its discussion of individual files.
function onlyDeliveryClaim(text = '') {
  const clauses = text.split(/[，,。！？!?；;\n]|(?<=\.)\s+/).map(s => s.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every(s => s.length <= 48 && !/[\d:：]/.test(s) && deliveryClaim.test(s));
}

// Only a direct output operand can bind a lone filename. The ledger handles lists and counts.
const outputVerb = /^(?:(?:请|帮我|麻烦|然后|还需(?:要)?|另外|同时|please|also\b)\s*)*(?:交付|生成|创建|制作|导出|输出|给我|保存为?|做成|写成|deliver\b|generate\b|export\b|create\b|make\b|save(?: as)?\b)\s*(.+)$/i;
function outputOperands(request: string) {
  return request.split(/[，,\n]/).flatMap(clause => {
    const operand = clause.trim().match(outputVerb)?.[1].trim().replace(/[.]$/, '');
    return operand ? [operand] : [];
  });
}
function singleFilename(operand: string) {
  operand = operand.replace(/^(?:(?:一个|一份)?名为\s*|(?:a |the )?file (?:named|called)\s+)/i, '').replace(/的文件$/, '').trim();
  const quoted = operand.match(/^(?:`([^`]+)`|"([^"]+)"|“([^”]+)”|「([^」]+)」)$/);
  const name = quoted ? quoted.slice(1).find(Boolean) : operand;
  return name && isDeliveryFilename(name) && (quoted || !/\s/.test(name)) ? name : undefined;
}

function explicitFormat(operand: string) {
  const format = operand.match(/^(?:(?:为|成|一份|一个|可下载的?|as\s+|a\s+|an\s+|the\s+|downloadable\s+)\s*)*\.?(docx|word|xlsx|excel|pdf|csv|json|html|markdown|md|txt|svg|psd|3dm|3mf|blend|stp|step|stl|obj|fbx|glb|gltf|mp4|mov|webm|exe|zip|7z)\s*(?:文件|报告|文档|表格|格式|工程|模型|视频|file|report|document|spreadsheet|video)?$/i)?.[1].toLowerCase();
  return format === 'word' ? 'docx' : format === 'excel' ? 'xlsx' : format === 'markdown' ? 'md' : format;
}

export const isChatGeneratedImageTool = (name: string) => name !== 'generate_video' && isGeneratedMediaTool(name);

const canvasInsertionClaim = /(?:已(?:经)?[^，。；\n]{0,14}|自动)(?:加入|添加到?|发送到?|放(?:入|到)|插入)[^，。；\n]{0,8}画布|\b(?:automatically )?(?:added|inserted|placed|sent) (?:them |the images? )?(?:to|into|on) (?:the |your )?canvas\b/i;
const unconfirmedPlacement = /(?:未能|尚未|未自动|没有|不会|无法|可以|可手动)[^。；\n]{0,16}(?:加入|添加|发送|放入|插入)|\b(?:not|never|can|could)\b[^.\n]{0,24}\b(?:added?|insert(?:ed)?)\b/i;

export function groundGeneratedImageCanvasClaim(text: string, calls: ChatToolCall[]) {
  const imageCalls = calls.filter(call => isChatGeneratedImageTool(call.toolName));
  if (!imageCalls.length || !canvasInsertionClaim.test(text)) return text;
  const images = imageCalls.filter(call => call.status === 'completed').flatMap(call => {
    const receipt = parseChatToolResult(call.resultJson) as { canvasInsertion?: { canvasId?: string; nodes?: unknown[] } } | undefined;
    const insertion = receipt?.canvasInsertion;
    const inserted = new Set(insertion?.canvasId && Array.isArray(insertion.nodes) ? insertion.nodes.flatMap(value => {
      const node = value as { mediaId?: string; nodeId?: string } | null;
      return typeof node?.mediaId === 'string' && typeof node.nodeId === 'string' && node.nodeId ? [node.mediaId] : [];
    }) : []);
    return getGeneratedMediaFromToolCall(call).map(media => inserted.has(media.id));
  });
  if (images.length && images.every(Boolean)) return text;
  const explicitPlacement = calls.some(call => {
    if (call.toolName !== 'add_to_canvas' || call.status !== 'completed') return false;
    const receipt = parseChatToolResult(call.resultJson) as { added?: number; existing?: number } | undefined;
    return (Number(receipt?.added) || 0) + (Number(receipt?.existing) || 0) > 0;
  });
  const insertedCount = images.filter(Boolean).length;
  const verified = images.length
    ? `已生成 ${images.length} 张图片，结果保留在对话中。${insertedCount ? `其中 ${insertedCount} 张已加入画布。` : ''}`
    : '本轮暂未收到图片生成结果。';
  const unsupported = (sentence: string) => canvasInsertionClaim.test(sentence) && !unconfirmedPlacement.test(sentence)
    && (!explicitPlacement || /自动|automatically/i.test(sentence));
  const sentences = text.split(/(?<=[。！？.!?；;\n])/u);
  if (!sentences.some(unsupported)) return text;
  return [sentences.filter(sentence => !unsupported(sentence)).join('').trim(), verified].filter(Boolean).join('\n\n');
}

// Receiving a real cloud request ID completes submission, not generation.
// A receipt that also reports failed outputs must keep its failure state.
export function waitingForChatImages(call: ChatToolCall) {
  if (call.status !== 'completed' || !isChatImageCreationTool(call.toolName)) return '';
  const receipt = parseChatToolResult(call.resultJson) as Record<string, unknown> | undefined;
  if (!receipt || receipt.cancelled || receipt.failed || (Array.isArray(receipt.failures) && receipt.failures.length)
    || (receipt.outputCounts as { failed?: number } | undefined)?.failed) return '';
  return pendingImageSummary(receipt);
}

export const completedMediaToolIsMissingVisibleResult = (call: ChatToolCall) => (
  call.status === 'completed'
  && (isGeneratedMediaTool(call.toolName) || ['enhance_image', 'enhance_video', 'interpolate_video', 'fuse_images'].includes(call.toolName))
  && getGeneratedMediaFromToolCall(call).length === 0
  && !waitingForChatImages(call)
);

export function missingMediaResultReason(result: Record<string, unknown>) {
  const details = [result.error, ...[result.failures, result.results].flatMap(rows =>
    Array.isArray(rows) ? rows.map(row => row?.error) : [])];
  return details.map(publicFailureDetail).find(Boolean) || '媒体工具未返回有效的图片或视频结果';
}

const uniqueByIdentity = <T extends { id?: string }>(
  values: T[],
  fallbackIdentity: (value: T) => string,
) => {
  const seen = new Set<string>();
  return values.filter(value => {
    const identity = fallbackIdentity(value) || value.id;
    if (!identity || seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
};

/**
 * Summarize actual outputs. At turn end, compare them with the requested deliverables.
 * No model calls or writes belong in receipt verification.
 */
export const summarizeCompletedVisibleToolCalls = (
  calls: ChatToolCall[], userText = '', terminal = false, context: ChatDeliveryContext = {},
): ChatVisibleToolCompletion | null => {
  const completedCalls = calls.filter(call => call.status === 'completed');
  const media = uniqueByIdentity(
    completedCalls.flatMap(getGeneratedMediaFromToolCall),
    value => value.path || value.url || '',
  );
  // Office page captures remain visible as previews. They cannot replace the
  // requested document or count towards a minimum number of deliverables.
  const receiptedCalls = completedCalls.filter(call => !isDocumentPreview(call.toolName));
  const files = deliveredFiles(receiptedCalls);
  const delivered = [...files, ...completedCalls.flatMap(getPublishedVideoFiles)];
  const request = deliveryRequestText(userText);
  const hasGoal = !!(context.documentGoal || context.presentationText || context.requiredFileFormats?.length);
  const checkRequest = context.native3dmExportPending || !terminal || files.length > 0 || media.length > 0 || calls.some(c => isLocalFileWriter(c.toolName))
    || (context.finalText !== undefined ? needsReceiptForReply(context.finalText) : hasGoal);
  const delivery = assessFileDelivery(calls, checkRequest ? request : '', context.mediaCopies);
  const missing = new Set(delivery.missing);
  const formats = new Set<string>();
  let missingDocument = false;
  let missingFile = false;
  if (terminal && (request || (!userText.trim() && hasGoal)) && checkRequest) {
    const goal = context.convertingExisting ? undefined : context.documentGoal ?? resolveDocumentGoal(request, [], '', '');
    missingDocument = !!goal && !illustratedFileWasWritten(receiptedCalls, goal);
    const required = new Set(context.requiredFileFormats?.map(f => f.trim().toLowerCase().replace(/^\./, '')).filter(Boolean));
    if (!context.convertingExisting && (context.presentationText || isChatPresentationRequest(request))) required.add('pptx');
    const prototype = resolvePrototypeDelivery(request);
    if (prototype) required.add(prototype.format);
    const operands = outputOperands(request);
    for (const operand of operands) {
      const formats = operand.split(/\s*(?:、|和|与|及|&|\band\b)\s*/i).map(explicitFormat);
      if (formats.every(Boolean)) for (const format of formats) {
        if (context.native3dmExportPending && format === '3dm') continue;
        required.add(format!);
      }
      const name = singleFilename(operand);
      if (!name) continue;
      const key = name.toLowerCase();
      if (!delivered.some(f => f.name.toLowerCase() === key)) missing.add(name);
    }
    const deliveredFormats = new Set(delivered.map(f => f.format));
    for (const format of required) if (!deliveredFormats.has(format)) formats.add(format);
    // "导出 3DM 文件" is also a generic file request. Keep every other
    // clause, including any named .3dm output, subject to normal checks.
    const fileRequest = context.native3dmExportPending ? request.split(/[，,\n]/)
      .filter(clause => explicitFormat(clause.trim().match(outputVerb)?.[1] ?? '') !== '3dm').join('\n') : request;
    missingFile = !delivered.length && (isChatFileDeliveryRequest(fileRequest)
      || operands.some(s => /^(?:一[份个]|an?\s+)?(?:可下载的?|downloadable\s+)?(?:文件|file)$/i.test(s)));
  }
  const missingDetails = [
    missing.size ? '未交付：' + [...missing].join('、') : '',
    delivery.shortfall > missing.size ? `按本轮要求还缺 ${delivery.shortfall} 份文件` : '',
    formats.size ? '未收到所需格式的文件回执：' + [...formats].join('、') : '',
    missingDocument ? documentNotDelivered : '',
  ].filter(Boolean);
  const waitingByCall = completedCalls.map(waitingForChatImages);
  const waiting = waitingByCall.filter(Boolean);
  const imageNotice = waiting.length ? waiting.join('；') + '。' : '';
  const waitingSummary = imageNotice
    ? { content: imageNotice, imageNotice, mediaCount: media.length, fileCount: files.length }
    : null;
  if (media.length === 0 && files.length === 0) {
    // A normal tool round can still repair a failed write. Once the provider
    // stops, disconnects, or the app restarts, prose cannot certify delivery.
    const attempts = calls.filter(call => {
      if (call.toolName !== 'write' && call.toolName !== 'edit') return isLocalFileWriter(call.toolName)
        || ['present', 'document_convert', 'document_recalculate'].includes(call.toolName);
      // Scratch files used to calculate the model do not create a separate
      // delivery requirement. Explicit user requests are checked above.
      if (!context.native3dmExportPending || call.status !== 'completed') return true;
      const r = parseChatToolResult(call.resultJson) as Record<string, unknown> | undefined;
      return r?.source !== 'dsh-native' || r.nativeTool !== call.toolName || r.dispatched === false
        || r.outcomeUnknown || r.cancelled || r.error || !r.path;
    });
    if (!terminal || (!attempts.length && !missingFile && !missingDetails.length)) return waitingSummary;
    const failures = new Map<string, string>();
    for (const call of attempts) {
      let detail = ''; let target = call.toolName;
      try { const args = JSON.parse(call.argumentsJson); target = deliveryTarget(call.toolName, args) || (typeof args.file_path === 'string' ? args.file_path : target); } catch { /* invalid args */ }
      try { const error = JSON.parse(call.resultJson || '{}').error; if (typeof error === 'string') detail = error; } catch { /* no structured receipt */ }
      if (detail || ['error', 'declined', 'cancelled'].includes(call.status)) failures.set(target, toolFailureReason(call));
    }
    const lastStep = [...calls].reverse().find(call => call.toolName !== 'finish_task');
    const stage = !attempts.length
      ? ['本轮尚未调用文件写入工具。', lastStep && (lastStep.status === 'completed' ? '最后完成了“' + getChatToolLabel(lastStep.toolName) + '”。'
        : getChatToolLabel(lastStep.toolName) + '：' + toolFailureReason(lastStep))].filter(Boolean).join('')
      : !failures.size ? '已调用文件工具，但没有收到可验证的保存结果。' : '';
    const drafts = new Set<string>();
    for (const call of attempts) {
      if (call.status !== 'completed' || !['write','edit'].includes(call.toolName)) continue;
      const receipt = parseChatToolResult(call.resultJson) as Record<string, unknown> | undefined;
      if (receipt?.source !== 'dsh-native' || receipt.nativeTool !== call.toolName || receipt.dispatched === false
        || receipt.outcomeUnknown || receipt.error || receipt.cancelled || typeof receipt.path !== 'string') continue;
      const name = receipt.path.split(/[\\/]/).pop();
      if (name && name.length <= 160 && !/[\p{Cc}<>*\x60[\]]/u.test(name)) drafts.add('「' + name + '」');
    }
    const saved = drafts.size ? '已在工作区写入' + [...drafts].slice(0, 5).join('、') + '。这些文件尚未确认为可交付的成品。' : '';
    const lines = ['**没有可确认交付的文件**', saved, stage, ...missingDetails,
      ...Array.from(failures, ([name, detail]) => `${name}：${detail}`)];
    return { mediaCount: 0, fileCount: 0, incomplete: true, content: lines.filter(Boolean).join('\n\n') };
  }

  const imageCount = media.filter(value => value.type === 'image').length;
  const videoCount = media.filter(value => value.type === 'video').length;
  const parts = [
    imageCount > 0 ? `${imageCount} 张图片` : '',
    videoCount > 0 ? `${videoCount} 个视频` : '',
    files.length > 0 ? `${files.length} 个文件` : '',
  ].filter(Boolean);
  const pendingImages = [...waiting];
  const partial = completedCalls.flatMap((call, index) => {
    if (waitingByCall[index]) return [];
    try {
      const record = JSON.parse(call.resultJson || '{}');
      if (isChatImageCreationTool(call.toolName) && record.partial === true) {
        const pending = pendingImageSummary(record);
        if (pending) {
          pendingImages.push(pending);
          return [pending];
        }
      }
      return record.partial === true && Number(record.requestedCount) > 0
        ? [record.succeeded + '/' + record.requestedCount + ' 张（部分任务失败或取消）'] : [];
    } catch { return []; }
  });
  partial.push(...missingDetails);
  if (missingFile && !missingDetails.length) partial.push('没有收到本轮要求的文件回执');
  if (delivery.conflicts) partial.push('同名文件的内容冲突，保留先前版本，后一个版本未写入');
  if (waitingSummary && !partial.length) return waitingSummary;
  partial.unshift(...waiting);
  if (files.length && !partial.length) return {
    fileCount: files.length, mediaCount: media.length,
    content: '**已生成文件**\n\n' + parts.join('、') + '已生成，结果已保留。',
  };
  const fileNotice = files.length && missing.size && partial.length === 1 && !onlyDeliveryClaim(context.finalText)
    ? ['**附件核对** 已确认 ' + files.length + ' 个文件，请以实际文件卡为准。',
      missing.size ? '未确认交付：' + [...missing].slice(0, 8).map(name =>
        '「' + name.slice(0, 120).replace(/\p{Cc}/gu, ' ').replace(/[\\*<>\x60[\]]/gu, '\\$&') + '」'
      ).join('、') + (missing.size > 8 ? '等 ' + missing.size + ' 个文件' : '') + '。' : '',
    ].filter(Boolean).join('') : undefined;
  return {
    ...(partial.length ? { incomplete: true } : {}),
    ...(fileNotice && { fileNotice }),
    ...(pendingImages.length && pendingImages.length === partial.length && !missingFile
      && { imageNotice: pendingImages.join('；') + '。' }),
    content: partial.length ? '**部分生成完成**\n\n' + (files.length ? `已保留 ${files.length} 个可下载文件。` : '') + partial.join('；') + '。已完成结果保留；没有自动重新发起付费任务。' : '**生成完成**\n\n' + parts.join('、') + '已生成，结果已保留。',
    mediaCount: media.length,
    fileCount: files.length,
  };
};


const RHINO_NATIVE_SUCCESS_PREFIX = 'Rhino MCP \u6267\u884c\u5b8c\u6210\uff1a';

const isTransientRhinoCommandOutput = (line: string) => (
  /^(?:\u6b63\u5728\u5efa\u7acb\u7f51\u683c|creating meshes).*?(?:\u6309\s*Esc\s*\u53d6\u6d88|press\s+Esc.*?cancel|Esc\s+to\s+cancel)[.\s\u3002]*$/i.test(line)
);

const rhinoNativeResultDetail = (call: ChatToolCall) => {
  let detail = call.resultJson || '';
  try {
    const parsed: unknown = JSON.parse(detail);
    if (parsed && typeof parsed === 'object' && 'content' in parsed && typeof parsed.content === 'string') detail = parsed.content;
  } catch { /* Preserve an unstructured tool receipt. */ }
  if (call.toolName !== 'rhino_native_run_command') return detail.trim().slice(0, 12_000);
  return detail.trim().split(/\r?\n/).filter(line => !isTransientRhinoCommandOutput(line.trim())).join('\n').trim().slice(0, 12_000);
};

export const summarizeCompletedRhinoNativeCalls = (calls: ChatToolCall[]) => {
  const completed = calls.filter(call => call.toolName.startsWith('rhino_native_') && call.status === 'completed');
  if (completed.length === 0) return '';
  const lines = completed.map(call => {
    const toolName = call.toolName.slice('rhino_native_'.length);
    const detail = rhinoNativeResultDetail(call);
    return `- ${toolName}\uff1a${detail || '\u5df2\u6267\u884c\u5b8c\u6210\u3002'}`;
  });
  return `${RHINO_NATIVE_SUCCESS_PREFIX}\n${lines.join('\n')}`;
};

/** Normalize only legacy success display text. Keep original receipts and failed turns intact. */
export const normalizeCompletedRhinoNativeMessage = (message: ChatMessage): ChatMessage => {
  if (message.role !== 'assistant' || message.status !== 'completed' || message.toolCalls.length === 0
    || !message.toolCalls.every(call => call.toolName.startsWith('rhino_native_') && call.status === 'completed')) return message;
  const marker = message.content.indexOf(RHINO_NATIVE_SUCCESS_PREFIX);
  if (marker < 0) return message;
  const summary = summarizeCompletedRhinoNativeCalls(message.toolCalls);
  const prefix = message.content.slice(0, marker).trim();
  const content = [prefix, summary].filter(Boolean).join('\n\n');
  return content === message.content ? message : { ...message, content };
};

export const DSH_MISSING_END_RECEIPT = '未收到 DSH 结束回执';

export const finalizeOrphanedStreamingChatMessage = (
  message: ChatMessage,
  now = Date.now(),
  presentationText: string | null = null,
  userText = '',
  documentGoal?: DocumentGoal,
  rendererExit?: RendererExit,
): ChatMessage => {
  if (message.role !== 'assistant' || message.status !== 'streaming') return message;
  const dsh = !!message.dshTurnId || message.thinkingSteps?.some(step => step.id.endsWith(':thinking:dsh-session'))
    || message.toolCalls.some(call => /^dsh-r\d+-t\d+-/.test(call.id));
  const mappedCalls = message.toolCalls.map(call => {
    if (!['pending', 'running', 'awaiting-approval'].includes(call.status)) return call;
    if (dsh) {
      const partial = parseChatToolResult(call.resultJson);
      const receipt = partial && typeof partial === 'object' && !Array.isArray(partial) ? partial : {};
      const running = call.status === 'running' && !('dispatched' in receipt && receipt.dispatched === false);
      return { ...call, status: 'cancelled' as const, completedAt: call.completedAt || now,
        resultJson: JSON.stringify({ ...receipt, taskPaused: true, ...(running ? { outcomeUnknown: true } : {}) }) };
    }
    return {
      ...call,
      status: 'error' as const,
      resultJson: call.resultJson || JSON.stringify(rendererExit && call.status === 'running'
        ? { error: '窗口意外退出，尚未确认本次操作结果。', outcomeUnknown: true }
        : { error: 'The tool call was interrupted before the app restarted.' }),
      completedAt: call.completedAt || now,
    };
  });
  const interruptedCalls = mappedCalls.some((call, index) => call !== message.toolCalls[index])
    ? mappedCalls
    : message.toolCalls;
  const recovered = { ...message, toolCalls: interruptedCalls };
  // A partial receipt never certifies turn/end. Hydrating history must not
  // rerun an action, including when there was no renderer-exit diagnostic.
  if (dsh) {
    const reason = rendererExit === 'out_of_memory' ? '桌面窗口因内存不足退出'
      : rendererExit ? '桌面窗口意外退出' : '';
    let paused = finalizeChatMessageState(recovered, 'cancelled', now);
    if (reason) paused = upsertChatThinkingStep(paused, 'renderer-exit',
      { type: 'context', title: '窗口退出原因', status: 'completed', detail: reason }, now);
    paused = upsertChatThinkingStep(paused, 'task-paused',
      { type: 'context', title: '任务已暂停', status: 'completed' }, now);
    const sourceRead = message.thinkingSteps?.some(step => step.id.endsWith(':thinking:public-page-read') && step.status === 'completed');
    let draft = '';
    if (message.content.trim()) {
      const delivery = !sourceRead && summarizeCompletedVisibleToolCalls([], userText, true, {
        finalText: message.content, presentationText, documentGoal,
      });
      if (delivery && delivery.incomplete) {
        if (!interruptedCalls.length) draft = presentationText || isChatPresentationRequest(userText)
          ? '待核对演示文稿（pptx）的交付情况。' : '文件交付情况待核对。';
      } else if (sourceRead || !interruptedCalls.length || !onlyDeliveryClaim(message.content)) {
        draft = '已保存的回复片段\n\n' + message.content;
      }
    }
    const summary = pausedWorkSummary(paused);
    const content = ['上次任务已暂停，可在此对话中继续。', summary, draft].filter(Boolean).join('\n\n');
    return { ...paused, content };
  }

  if (shouldContinuePresentationAfterMedia(presentationText, interruptedCalls)) return finalizeChatMessageState({
    ...recovered, content: presentationInterruptedMessage(interruptedCalls),
  }, 'error', now, 'PPT \u751f\u6210\u4e2d\u65ad\uff0c\u5df2\u6709\u914d\u56fe\u5df2\u4fdd\u7559');
  if(documentGoal && !illustratedFileWasWritten(interruptedCalls,documentGoal)) return finalizeChatMessageState({...recovered, content:documentNotDelivered}, 'error', now);
  const completion = summarizeCompletedVisibleToolCalls(interruptedCalls, userText, true);
  if (!completion) {
    return finalizeChatMessageState({
      ...recovered,
      content: message.content.trim() || '\u4e0a\u6b21\u751f\u6210\u610f\u5916\u4e2d\u65ad\uff0c\u8bf7\u5148\u68c0\u67e5\u72b6\u6001\u518d\u91cd\u8bd5\u3002',
    }, 'error', now, '\u5e94\u7528\u5173\u95ed\u6216\u8fde\u63a5\u4e2d\u65ad');
  }
  return finalizeChatMessageState({
    ...recovered,
    content: completion.incomplete ? completion.content : message.content.includes(completion.content)
      ? message.content
      : [message.content.trim(), completion.content].filter(Boolean).join('\n\n'),
    thinkingSteps: message.thinkingSteps?.filter(step => (
      !step.id.endsWith(':thinking:connection')
      && !step.id.endsWith(':thinking:provider-status')
    )),
  }, completion.incomplete ? 'error' : 'completed', now);
};
