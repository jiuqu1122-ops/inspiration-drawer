import { chatDshFileReference, readableChatAttachmentName } from '../attachments/chatAttachmentPages';
import { chatLocalAttachmentName } from '../attachments/chatLocalFileAttachments';
import type { ChatMessage, ChatMessagePage } from '../model/chatTypes';

const reset = /(?:新话题|换个话题|另一个任务|从头开始|(?:不要|不用|忽略|别)(?:再)?(?:参考|使用|沿用)?(?:原|旧|上次|之前|刚才|历史)?(?:的)?(?:附件|文件|文档)|\b(?:new topic|start over|ignore (?:the )?(?:file|attachment))\b)/iu;
const reference = /附件|文件|文档|源码|原稿|原件|上传|(?:前面|上次|之前|刚才|上面).{0,8}(?:那|这)[份个]|(?:\.[a-z][a-z0-9]{0,8}|\b(?:attachment|document|file|upload))\b/iu;
const continuation = /这个|这[份段个]|它|刚才|上述|继续|接着|上面|之前|\b(?:this|that|it|continue|previous)\b/iu;
const revision = /修复|修正|修好|解决|改[好动写进]|修改|调整|优化|完善|编辑|补充|另存|(?:帮我|给我|请|再|重新|继续)改|改成|\b(?:repair|fix|edit|modify|update|revise|patch|debug|improve)\b/iu;
const readOnly = /(?:只|仅)(?:要|需|用)?(?:看|读|检查|分析|解释)|(?:不必|不要|不用|先别|禁止)(?:再|实际)?(?:修改|改动|修复|编辑|写入|优化|改(?!原件))|\b(?:read.only|do not (?:edit|modify|change))\b/iu;
const resumeOnly = /^(?:请\s*)?(?:继续(?:吧|处理|上次的?任务|刚才的?任务)?|接着(?:做|处理)?|再试(?:试|一下|一次)?|重试|continue|resume|try again|retry)[\s。！.!]*$/iu;

function userFiles(message: ChatMessage, latest: ChatMessage) {
  return message.role === 'user' && message.conversationId === latest.conversationId && message.createdAt <= latest.createdAt
    ? message.attachments.filter(a => a.messageId === message.id && a.type === 'file' && readableChatAttachmentName(a)) : [];
}

function isNamed(message: ChatMessage, latest: ChatMessage) {
  const text = latest.content.toLowerCase();
  return userFiles(message, latest).some(file => text.includes(readableChatAttachmentName(file)!.toLowerCase())
    || text.includes(chatLocalAttachmentName(file).toLowerCase())
    || text.includes((chatDshFileReference(file) || file.id).toLowerCase()));
}

// Bare continuations have no action verb. Resolve the nearest actual user
// request, keeping its read-only, explicit execution and confirmation limits.
// Never inherit a model's proposed action or treat a new upload as a resume.
export function documentTask(history: readonly ChatMessage[], latest?: ChatMessage) {
  if (!latest || latest.role !== 'user') return;
  let request = latest;
  if (!latest.attachments.length && resumeOnly.test(latest.content.trim())) {
    const at = history.findIndex(m => m.id === latest.id);
    for (let i = (at < 0 ? history.length : at) - 1; i >= 0; i--) {
      const previous = history[i];
      if (previous.conversationId !== latest.conversationId || previous.createdAt > latest.createdAt) continue;
      if (previous.status === 'cancelled') return;
      if (previous.role !== 'user') continue;
      if (!previous.attachments.length && resumeOnly.test(previous.content.trim())) continue;
      request = previous;
      break;
    }
  }
  const action = classifyDocumentWork(history, request);
  if (action) return { action, text: request.content };
}

export function documentWork(history: readonly ChatMessage[], latest?: ChatMessage) {
  return documentTask(history, latest)?.action;
}

// A selector for preloading authorized tools only. Never grant permissions,
// choose among ambiguous inputs or attach historical bytes automatically.
function classifyDocumentWork(history: readonly ChatMessage[], latest: ChatMessage): 'read' | 'edit' | undefined {
  if (!latest || latest.role !== 'user' || reset.test(latest.content)) return;
  const action = revision.test(latest.content) && !readOnly.test(latest.content) ? 'edit' : 'read';
  if (userFiles(latest, latest).length) return action;
  const at = history.findIndex(m => m.id === latest.id);
  let near = latest.attachments.length === 0;
  for (let i = (at < 0 ? history.length : at) - 1; i >= 0; i--) {
    const message = history[i];
    if (message.conversationId !== latest.conversationId || message.role !== 'user' || message.createdAt > latest.createdAt) continue;
    if (userFiles(message, latest).length) {
      if (isNamed(message, latest) || reference.test(latest.content)
        || (near && (action === 'edit' || continuation.test(latest.content)))) return action;
      near = false;
    }
    if (reset.test(message.content)) break;
    if (!continuation.test(message.content) && !revision.test(message.content)) near = false;
  }
}

// Some model calls omit the required ID on the first page or on resume.
// Resolve only a unique user file in this turn, or an unambiguous continuation.
// The native host must still authorize that ID against the conversation.
export function documentToolArguments(
  tool: 'read_chat_attachment' | 'import_attachment', args: Record<string, unknown>,
  conversationId: string, history: readonly ChatMessage[], incompleteHistory = false,
) {
  const allowed = tool === 'read_chat_attachment' ? ['cursor', 'encoding', 'archiveEntry'] : [];
  const keys = Object.keys(args);
  const identifiers = keys.filter(key => ['attachmentId', 'attachment_id', 'id'].includes(key));
  const id = args[identifiers[0]];
  const invalidKeys = identifiers.length > 1 || keys.some(key => !identifiers.includes(key) && !allowed.includes(key));
  const missing = !identifiers.length || id == null || id === '';
  const normalized: Record<string, unknown> = {};
  for (const key of allowed) {
    if (args[key] != null) normalized[key] = args[key];
  }
  if (!invalidKeys && typeof id === 'string' && id.trim() && id.length <= 256 && !/[\\/\p{Cc}]/u.test(id)) {
    return { ...normalized, attachmentId: id.trim() };
  }
  const users = history.filter(m => m.conversationId === conversationId && m.role === 'user');
  const latest = users[users.length - 1];
  const choices = latest && (!incompleteHistory || latest.attachments.length) && documentWork(users, latest)
    ? users.flatMap(m => userFiles(m, latest)) : [];
  const total = users.reduce((count, message) => count + message.attachments.length, 0);
  const ids = choices.map(a => chatDshFileReference(a) || a.id).filter(Boolean);
  if (!invalidKeys && missing && total === 1 && ids.length === 1
    && !/[\\/\p{Cc}]/u.test(ids[0]) && ids[0].length <= 256) {
    return { ...normalized, attachmentId: ids[0] };
  }
  const sample = total === 1 && ids.length === 1 ? JSON.stringify({ attachmentId: ids[0] }) : '{"attachmentId":"<附件索引中的完整 ID>"}';
  throw new Error('请使用当前对话的 attachmentId。不要传路径、文件名、文件名前缀或偏移量。'
    + (total > 1 ? '有多个附件，请按用户要求和附件索引选择一个。' : '')
    + '参数示例 ' + sample);
}

// Reopened chats normally have only one page. A direct reference can reach
// older pages, but keep only document metadata for a bounded index. Never
// append these messages to chat history or replay old instructions.
export async function earlierDocumentIndex(
  recent: readonly ChatMessage[], latest: ChatMessage,
  cursor: { beforeCreatedAt: number; beforeId?: string },
  read: (cursor: { beforeCreatedAt: number; beforeId?: string }) => Promise<ChatMessagePage>,
  deliveries?: { visit(message: ChatMessage): boolean; finish(): void },
) {
  if (reset.test(latest.content) || userFiles(latest, latest).length) return [];
  const explicitName = /\.[a-z][a-z0-9]{0,8}\b/iu.test(latest.content);
  const matches = (message: ChatMessage) => explicitName ? isNamed(message, latest) : userFiles(message, latest).length > 0;
  const known = reference.test(latest.content) && recent.some(matches);
  let findDocument = reference.test(latest.content) && !known;
  if (!findDocument && !deliveries) return [];
  const documents: ChatMessage[] = [];
  const seen = new Set(recent.map(m => m.id));
  for (let n = 0; n < 8; n++) {
    const page = await read(cursor);
    for (const message of [...page.messages].reverse()) {
      if (seen.has(message.id) || message.conversationId !== latest.conversationId || message.createdAt >= latest.createdAt) continue;
      seen.add(message.id);
      if (message.role === 'user' && reset.test(message.content)) return documents;
      if (findDocument && matches(message)) {
        documents.push({ ...message, content: '', toolCalls: [], attachments: userFiles(message, latest) });
        findDocument = false;
      }
      // Keep checking for a same-named output even after an attachment hit.
      if (deliveries && !deliveries.visit(message)) deliveries = undefined;
      if (!findDocument && !deliveries) return documents;
    }
    if (!page.hasMore) {
      // A same-named upload and output still require the model to identify
      // the intended one, even after reaching the first page.
      if (!known && !documents.length) deliveries?.finish();
      break;
    }
    if (page.nextBeforeCreatedAt == null
      || (page.nextBeforeCreatedAt === cursor.beforeCreatedAt && page.nextBeforeId === cursor.beforeId)) break;
    cursor = { beforeCreatedAt: page.nextBeforeCreatedAt, beforeId: page.nextBeforeId ?? undefined };
  }
  return documents;
}
