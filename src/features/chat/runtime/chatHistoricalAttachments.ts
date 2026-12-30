import { isChatSvg } from '../attachments/chatLocalFileAttachments';
import { isChatFileImageCandidate, recoverChatFileImage } from '../attachments/chatFileImage';
import { getGeneratedFilesFromToolCall, getGeneratedMediaFromToolCall, type ChatAttachment, type ChatMessage, type ChatMessagePage, type ChatVisionAttachment } from '../model/chatTypes';
import { MAX_CHAT_VISION_IMAGES } from '../context/chatRequestSize';
import {
  explicitlyResetsVisualContext,
  isShortVisualFollowup,
  isVisualEditFollowup,
  isVisualCreationIntent,
  isVisualRevisionFollowup,
} from '../context/chatVisualIntent';
import { isBatchPlanConfirmation } from './chatBatchPlanReply';

const HISTORICAL_IMAGE_CONTINUATION = /(?:开始(?:做|执行|生成|制作|处理)?(?:吧|了)?|可以开始|继续(?:(?:做|执行|生成|制作|处理|优化|修改)(?:吧|了)?|吧|了|下去)?|(?:就)?(?:这|那)(?:[一二三四五六七八九十两\d]+|几|些)张(?:图|图片)?(?:吧)?|就按(?:这个|上面|刚才|之前|前面)|按(?:这个|上面|刚才|之前|前面).{0,12}(?:做|执行|生成|制作|处理|来)|照(?:这个|上面|刚才|之前|前面).{0,8}(?:做|来)|刚才(?:那些|这些|上传|说的)|之前(?:那些|这些|上传|说的)|前面(?:那些|这些|上传|说的)|(?:这些|那些|那几张|它们).{0,12}(?:继续|再|都|全部|生成|制作|处理|修改|优化)|就这样(?:做|来)?|没问题.{0,6}(?:开始|做|生成)?)/i;

const HISTORICAL_VARIANT_EXECUTION = /(?:[一二两三四五六七八九十\d]+|这些|上述|前述)?\s*(?:个|种|套|组)?\s*(?:方案|方向|版本).{0,12}(?:都|分别|各自|每个|全部).{0,12}(?:出图|生图|做图|生成|制作|渲染)/i;

// A message that only supplies the references belongs to the preceding visual
// request. Keep this deliberately narrow so a new, self-contained image task
// never inherits an unrelated older instruction.
const CURRENT_IMAGE_REFERENCE_ONLY = /^(?=.{1,100}$)(?:(?:这|这些)是|这里是|给你|补充(?:一下)?|重新上传(?:一下)?|我(?:再)?发(?:一下)?|已上传)?[\s，,:：]*(?:参考图|原图|图片|图|附件)(?:在这里|在这|如下|给你)?[。！!，,\s]*$/i;

// Keep the latest visual reference active when the user refers to an earlier
// object, analysis or proposal without repeating an exact "continue" phrase.
// These expressions are intentionally domain-neutral: they cover products,
// illustrations, layouts, characters and any other visual subject.
const HISTORICAL_VISUAL_REFERENCE = /(?:(?:按|照|根据|基于|依照).{0,8}(?:你|你们|助手)?(?:刚才|之前|前面|上面|先前)?(?:的)?(?:想法|建议|分析|判断|方案|方向|思路|结论)|(?:这个|这款|这些|这组|上述|前述|原来(?:的)?|当前(?:的)?|刚才(?:的)?|之前(?:的)?|前面(?:的)?)(?:产品|物体|对象|主体|设计|外观|造型|结构|图片|图像|图|方案|方向|版本|角色|人物|场景|页面|海报|包装|作品)|(?:它|它们|该产品|该设计|该对象|该主体).{0,18}(?:生成|制作|处理|修改|优化|调整|改进|换|改|做|出图|渲染|设计|分析|评价)|(?:保持|保留|沿用|延续|不要改变|别改变).{0,18}(?:原|之前|刚才|产品|对象|主体|造型|结构|比例|视角|构图|风格))/i;

export function imageAttachments(message: ChatMessage): ChatVisionAttachment[] {
  if (message.role === 'user') return message.attachments.filter(item => item.path.trim() && (item.type === 'image' || (item.type === 'file' && isChatSvg(item)))).map(item => ({ ...item, type: 'image' }));
  if (message.role !== 'assistant') return [];
  return message.toolCalls.filter(call => call.status === 'completed').flatMap(call => [
    ...getGeneratedMediaFromToolCall(call).filter(media => media.type === 'image').map(media => ({
      id: media.id, assetId: media.assetId, messageId: message.id, type: 'image' as const, path: media.path || media.url!,
      thumbnailPath: media.thumbnail, createdAt: message.createdAt, generated: true, generatedBy: call.toolName,
    })),
    ...getGeneratedFilesFromToolCall(call).filter(file => file.format === 'svg' || isChatSvg(file)).map(file => ({
      id: file.id, messageId: message.id, type: 'image' as const, path: file.path, mimeType: 'image/svg+xml',
      createdAt: message.createdAt, generated: true,
    })),
  ]);
}

// Retain the newest groups within the vision budget, in the order the user saw them.
// The model can refer to any of these IDs; a tool's default inputs remain a single group.
export function collectTurnImages(messages: ChatMessage[]) {
  const images: ChatVisionAttachment[] = [];
  const seen = new Set<string>();
  let newest: ChatMessage | undefined;
  for (let index = messages.length - 1; index >= 0 && images.length < MAX_CHAT_VISION_IMAGES; index--) {
    const message = messages[index];
    const group = imageAttachments(message).filter(item => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
    if (group.length) {
      newest ??= message;
      images.unshift(...group.slice(0, MAX_CHAT_VISION_IMAGES - images.length));
    }
    if (message.role === 'user' && explicitlyResetsVisualContext(message.content)) return { images, newest, complete: true };
  }
  return { images, newest, complete: images.length >= MAX_CHAT_VISION_IMAGES };
}

// Reopening a conversation loads only its newest page in the UI. Read back
// to the visual boundary without adding older pages to the visible chat.
export async function readEarlierImageMessages(
  recent: ChatMessage[],
  cursor: { beforeCreatedAt: number; beforeId?: string },
  readPage: (cursor: { beforeCreatedAt: number; beforeId?: string }) => Promise<ChatMessagePage>,
) {
  const known = new Set(recent.map(message => message.id));
  let older: ChatMessage[] = [];
  let window = collectTurnImages(recent);
  while (!window.complete) {
    const page = await readPage(cursor);
    const candidates = page.messages.filter(message => !known.has(message.id) && (
      (message.role === 'user' && (explicitlyResetsVisualContext(message.content)
        || message.attachments.some(isChatFileImageCandidate))) || imageAttachments(message).length > 0
    ));
    older = [...candidates, ...older];
    window = collectTurnImages([...older, ...recent]);
    if (!page.hasMore || page.nextBeforeCreatedAt == null) break;
    if (cursor.beforeCreatedAt === page.nextBeforeCreatedAt && cursor.beforeId === page.nextBeforeId) break;
    cursor = { beforeCreatedAt: page.nextBeforeCreatedAt, beforeId: page.nextBeforeId ?? undefined };
  }
  const sourceIds = new Set(window.images.map(image => image.messageId));
  // Retain only the nearest candidate's metadata, never inspect its contents on page load.
  for (let i = older.length - 1; i >= 0; i--) {
    const message = older[i];
    if (message.role !== 'user') continue;
    if (message.attachments.some(isChatFileImageCandidate)) {
      sourceIds.add(message.id);
      break;
    }
    if (explicitlyResetsVisualContext(message.content)) break;
  }
  return older.filter(message => sourceIds.has(message.id));
}

// A direct reference can cross text-only turns. A short continuation can only
// use the immediately preceding user input. Never probe more than one group.
export async function recoverReferencedFileImages(history: ChatMessage[], current: ChatMessage) {
  const text = current.content.trim();
  if (current.attachments.length || explicitlyResetsVisualContext(text)) return;
  const reference = /(?:上[一面]?|刚才|之前|前面|我发|这|那|参考|按照|根据|对照).{0,12}(?:图|照片|截图|原稿)|(?:原图|参考图)|\b(?:previous|earlier|original|reference|uploaded|this|that)\s+(?:image|photo|picture)\b/i.test(text);
  if (!reference && !/^(?:继续|接着|再来|重试|按上次|就按刚才|基于刚才|continue\b|try again\b)/i.test(text)
      && !isShortVisualFollowup(text) && !isVisualRevisionFollowup(text)) return;
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i];
    if (message.conversationId !== current.conversationId || message.id === current.id || message.createdAt > current.createdAt) continue;
    if (message.role !== 'user') {
      if (!reference && imageAttachments(message).length) return;
      continue;
    }
    if (message.attachments.some(isChatFileImageCandidate)) {
      const attachments = [...message.attachments];
      let changed = false;
      for (let j = 0; j < attachments.length; j++) {
        const file = attachments[j];
        if (file.messageId !== message.id || !isChatFileImageCandidate(file)) continue;
        attachments[j] = await recoverChatFileImage(file);
        changed ||= attachments[j] !== file;
      }
      return changed ? { ...message, attachments } : undefined;
    }
    if (!reference || explicitlyResetsVisualContext(message.content) || imageAttachments(message).length) return;
  }
}

export const isHistoricalImageContinuation = (text: string) => {
  const normalized = text.trim();
  if (explicitlyResetsVisualContext(normalized)) return false;
  return HISTORICAL_IMAGE_CONTINUATION.test(normalized)
    || HISTORICAL_VARIANT_EXECUTION.test(normalized)
    || HISTORICAL_VISUAL_REFERENCE.test(normalized)
    || isShortVisualFollowup(normalized)
    || isVisualRevisionFollowup(normalized)
    || isVisualEditFollowup(normalized)
    || isVisualCreationIntent(normalized);
};

const followsBatchPlanRevision = (messages: ChatMessage[], currentUser: ChatMessage) => {
  const previousAssistant = messages
    .filter(message => message.role === 'assistant' && message.createdAt < currentUser.createdAt)
    .sort((left, right) => right.createdAt - left.createdAt)[0];
  return Boolean(previousAssistant?.toolCalls.some(call => {
    if (call.toolName !== 'batch_image_operation' || call.status !== 'declined') return false;
    try {
      const result = JSON.parse(call.resultJson || '{}') as Record<string, unknown>;
      return result.revisionRequested === true;
    } catch (_) {
      return false;
    }
  }));
};

export type ChatImageAttachmentSelection = {
  attachments: ChatAttachment[];
  visionAttachments: ChatVisionAttachment[];
  /** Session-scoped lookup only. Never send the entire gallery as visual input. */
  historyCatalog?: ChatVisionAttachment[];
  sourceMessage?: ChatMessage;
  reusedFromHistory: boolean;
  toolIntentText: string;
  referencedTarget?: 'selected' | 'ambiguous';
};

// Both model rounds use the same chronological grouping. Never put local
// filenames, remote URLs, prompts or arbitrary receipt text in a tool schema.
export function describeChatImages(images: readonly ChatVisionAttachment[]) {
  const groups = new Map<string, number>();
  return images.map((image, index) => {
    const group = groups.get(image.messageId) ?? groups.size + 1;
    groups.set(image.messageId, group);
    return {
      index: index + 1, group,
      source: image.generated ? 'generated' as const : 'upload' as const,
      ...(image.generatedBy === 'edit_image' && { edited: true }),
    };
  });
}

const confirmsProposal = /^(?:好的?[，, ]*)?(?:确认(?:修改|执行|生成)?|确定(?:修改)?|是的?|对(?:的)?|可以|好(?:的)?|没问题|就这样(?:改|做)?|就按(?:这个|你说的|刚才说的)(?:改|做|来)?|按你说的(?:改|做)|go ahead|yes|confirmed|ok(?:ay)?)[。.!！\s]*$/i;
const generatedNumbers = (text: string) => [...new Set(Array.from(
  text.matchAll(/历史生成图(?:片)?\s*[#＃]?\s*([1-9]\d*|[一二三四五六七八九])|第\s*([1-9]\d*|[一二三四五六七八九])\s*张(?:历史)?生成图/gu),
  match => Number(match[1] || match[2]) || '一二三四五六七八九'.indexOf(match[1] || match[2]) + 1,
).filter(Boolean))];

function resolveGeneratedTarget(turn: ChatMessage[], current: ChatMessage, images: ChatVisionAttachment[]): ChatImageAttachmentSelection | undefined {
  const previous = turn[turn.length - 2];
  if (!previous || previous.role !== 'assistant' || explicitlyResetsVisualContext(current.content)) return;
  const confirming = confirmsProposal.test(current.content.trim());
  const proposal = confirming ? previous.content.split(/(?:请确认|是否(?:要)?|要不要|would you like to)/i).pop()!.trim() : current.content;
  const ordinals = generatedNumbers(proposal);
  if (!ordinals.length) return;
  const available = previous.visionGeneratedIds ?? collectTurnImages(turn.slice(0, -2)).images.filter(image => image.generated).map(image => image.id);
  const selected = ordinals.map(n => {
    const source = images.find(image => image.id === available[n - 1]);
    return source && { ...source, generatedOrdinal: n };
  }).filter((item): item is NonNullable<typeof item> => !!item);
  // A confirmation of alternatives or a reference outside the loaded history has no default edit target.
  if (selected.length !== ordinals.length || (confirming && selected.length !== 1)) return {
    referencedTarget: 'ambiguous', attachments: [], visionAttachments: selected, reusedFromHistory: true, toolIntentText: current.content,
  };
  return { referencedTarget: 'selected', attachments: selected, visionAttachments: selected, sourceMessage: turn.find(m => m.id === selected[0].messageId),
    reusedFromHistory: true, toolIntentText: confirming ? [proposal, current.content].join('\n') : current.content };
}

export const selectChatImageAttachments = (
  messages: ChatMessage[],
  currentUserText: string,
  selectedHistoryIds?: readonly string[],
): ChatImageAttachmentSelection => {
  const chronological = [...messages].sort((left, right) => left.createdAt - right.createdAt);
  const currentUser = [...chronological].reverse().find(message => message.role === 'user');
  if (!currentUser) {
    return { attachments: [], visionAttachments: [], reusedFromHistory: false, toolIntentText: currentUserText };
  }
  const turn = chronological.slice(0, chronological.indexOf(currentUser) + 1)
    .filter(message => message.conversationId === currentUser.conversationId);
  const userMessages = turn.filter(message => message.role === 'user');
  const { images, newest } = collectTurnImages(turn);
  const currentImages = images.filter(image => image.messageId === currentUser.id);
  if (selectedHistoryIds !== undefined) {
    // Desktop DSH: the first model chooses which pixels to inspect. The main
    // model can still name eligible originals by ID when editing or generating.
    const selected = new Set(selectedHistoryIds);
    const historyCatalog = images.filter(image => image.messageId !== currentUser.id);
    const history = historyCatalog.filter(image => selected.has(image.id));
    return {
      historyCatalog, visionAttachments: [...history, ...currentImages],
      attachments: currentImages.length ? currentImages : history,
      reusedFromHistory: !currentImages.length && !!history.length,
      toolIntentText: currentUserText,
    };
  }
  if (!currentImages.length) {
    const target = resolveGeneratedTarget(turn, currentUser, images);
    if (target) return target;
  }
  const batch = followsBatchPlanRevision(turn, currentUser)
    || (isBatchPlanConfirmation(currentUserText) && turn[turn.length - 2]?.toolCalls.some(call =>
      call.toolName === 'batch_image_operation' && call.status === 'awaiting-approval'));
  const continuation = batch || isHistoricalImageContinuation(currentUserText);
  // Without an explicit model choice (older clients, image-only turns or a
  // failed decision), use a focused fallback. Never send the whole gallery
  // merely because there are still free image slots.
  const compare = /(?:对比|比较|差别|区别|和.{0,6}比|[左右]边|这[两几些]张|\b(?:compare|both|difference)\b)/iu.test(currentUserText);
  const reference = /(?:原图|参考图|上[一面]?张|之前的图|\b(?:original|previous|reference) (?:image|photo)\b)/iu.test(currentUserText);
  const recent = new Set<string>();
  if (compare || reference) {
    for (const item of [...images].reverse()) {
      if (item.messageId !== currentUser.id && (!reference || compare || !item.generated)) recent.add(item.messageId);
      if (recent.size >= (compare ? 2 : 1)) break;
    }
  } else if (continuation && !currentImages.length && newest
    && (batch || !isVisualCreationIntent(currentUserText) || HISTORICAL_IMAGE_CONTINUATION.test(currentUserText)
      || HISTORICAL_VARIANT_EXECUTION.test(currentUserText) || isShortVisualFollowup(currentUserText)
      || HISTORICAL_VISUAL_REFERENCE.test(currentUserText) || isVisualRevisionFollowup(currentUserText))) {
    recent.add(newest.id);
  }
  const visionAttachments = images.filter(image => image.messageId === currentUser.id || recent.has(image.messageId));
  const sourceMessage = turn.find(message => message.id === visionAttachments[visionAttachments.length - 1]?.messageId);
  if (currentImages.length > 0) {
    const recentUserContext = CURRENT_IMAGE_REFERENCE_ONLY.test(currentUserText.trim())
      ? userMessages
          .slice(0, -1)
          .slice(-3)
          .map(message => message.content.trim())
          .filter(Boolean)
      : [];
    return {
      attachments: currentImages,
      visionAttachments,
      sourceMessage: currentUser,
      reusedFromHistory: false,
      toolIntentText: [...recentUserContext, currentUserText.trim()].filter(Boolean).join('\n'),
    };
  }
  if (!sourceMessage || !continuation) {
    return { attachments: [], visionAttachments, reusedFromHistory: visionAttachments.length > 0, toolIntentText: currentUserText };
  }
  const toolIntentText = userMessages.filter(message => message.createdAt >= sourceMessage.createdAt)
    .map(message => message.content.trim())
    .filter(Boolean)
    .join('\n');
  return {
    attachments: visionAttachments.filter(image => image.messageId === sourceMessage.id),
    visionAttachments,
    sourceMessage,
    reusedFromHistory: true,
    toolIntentText: toolIntentText || `${sourceMessage.content}\n${currentUserText}`.trim(),
  };
};
