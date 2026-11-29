import { invoke } from '@tauri-apps/api/core';
import { collectChatDocumentAttachments } from '../attachments/chatAttachmentPages';
import type { ChatToolExecutionContext } from '../model/chatTypes';
import type { ChatSkill } from './chatSkills';

export const CHAT_AGENT_KNOWLEDGE_MAX_FILES = 12;
export const CHAT_AGENT_KNOWLEDGE_EXTENSIONS = ['md', 'markdown', 'txt', 'csv', 'tsv', 'json', 'pdf', 'docx', 'xlsx', 'xls', 'ods', 'pptx'];
export const SEARCH_CHAT_AGENT_KNOWLEDGE = 'search_agent_knowledge';
const MAX_TURN_FILES = 24;
const MAX_QUERY_LENGTH = 256;
const MAX_EXCERPT_LENGTH = 1_300;

export type ChatAgentKnowledgeFile = {
  id: string;
  name: string;
  sizeBytes: number;
  textBytes: number;
  warnings?: string[];
};

type KnowledgeMatch = {
  fileId: string;
  fileName: string;
  excerpt: string;
  lineStart: number;
  lineEnd: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const positiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const truncateText = (value: string, length: number) => value.slice(0, length).replace(/[\uD800-\uDBFF]$/u, '');

function knowledgeFile(value: unknown): value is ChatAgentKnowledgeFile {
  // Keep the native store's ID unchanged so it can be used for search, open, and removal.
  return isRecord(value) && typeof value.id === 'string' && /^[a-f0-9]{32}$/.test(value.id)
    && typeof value.name === 'string' && !!value.name.trim()
    && positiveInteger(value.sizeBytes) && positiveInteger(value.textBytes)
    && (value.warnings === undefined || Array.isArray(value.warnings) && value.warnings.every(warning => typeof warning === 'string'));
}

export function normalizeChatAgentKnowledgeFiles(files: unknown): ChatAgentKnowledgeFile[] {
  if (!Array.isArray(files)) return [];
  return [...new Map(files.filter(knowledgeFile).map(file => [file.id, file])).values()].slice(0, CHAT_AGENT_KNOWLEDGE_MAX_FILES);
}

export async function importChatAgentKnowledgeFile(path: string): Promise<ChatAgentKnowledgeFile> {
  const file = await invoke<unknown>('chat_agent_knowledge_import', { path });
  if (!knowledgeFile(file)) throw new Error('知识库没有返回有效的文件回执。');
  return file;
}

export async function importChatAgentKnowledgeAttachment(conversationId: string, attachmentId: string): Promise<ChatAgentKnowledgeFile> {
  const file = await invoke<unknown>('chat_agent_knowledge_import_attachment', { conversationId, attachmentId });
  if (!knowledgeFile(file)) throw new Error('知识库没有返回有效的附件回执。');
  return file;
}

export async function openChatAgentKnowledgeFile(fileId: string) {
  await invoke('chat_agent_knowledge_open', { fileId });
}

export function resolveAgentKnowledgeAttachments(value: unknown, context: ChatToolExecutionContext) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > CHAT_AGENT_KNOWLEDGE_MAX_FILES
    || value.some(id => typeof id !== 'string') || new Set(value).size !== value.length) {
    throw new Error(`请选择本对话中最多 ${CHAT_AGENT_KNOWLEDGE_MAX_FILES} 个不同的文档附件。`);
  }
  if (!value.length) return [];
  if (context.executionSource !== 'desktop') throw new Error('请在桌面聊天中添加知识库文件。');
  const available = new Map(collectChatDocumentAttachments(context.recentMessages.filter(message => message.conversationId === context.conversationId))
    .map(file => [file.attachmentId, file]));
  return value.map(id => {
    const file = available.get(id);
    if (!file) throw new Error('知识库附件必须来自当前对话，且为可读取的文档。');
    return file;
  });
}

export function agentKnowledgeAttachmentIntent(text: string) {
  const requests = text.split(/[，,。；;！？!?\n]/).filter(clause => /知识库|知识文件|长期参考|knowledge (?:base|files)|reference library/i.test(clause));
  if (requests.some(clause => /不要|先别|先不|无需|不用|不必|不需要|don.t|do not|without/i.test(clause))) return 'exclude';
  return requests.some(clause => /添加|加入|放进|放入|保存|用作|作为|当作?|导入|附上|关联|绑定|attach|add|save|include|use as|store/i.test(clause))
    ? 'include' : 'unspecified';
}

export async function removeChatAgentKnowledgeFiles(fileIds: string[]) {
  if (fileIds.length) await invoke('chat_agent_knowledge_remove', { fileIds });
}

export function getTurnKnowledgeFiles(skills: readonly ChatSkill[]) {
  const files = skills.filter(skill => skill.source !== 'github' && skill.sourceFile !== 'project:SKILL.md')
    .flatMap(skill => normalizeChatAgentKnowledgeFiles(skill.knowledgeFiles));
  return [...new Map(files.map(file => [file.id, file])).values()].slice(0, MAX_TURN_FILES);
}

export const chatAgentKnowledgeTool = {
  type: 'function' as const,
  function: {
    name: SEARCH_CHAT_AGENT_KNOWLEDGE,
    description: 'Search the files attached to the selected Chat agent by a specific keyword, identifier, phrase, or topic. Returns excerpts and source filename with extracted-text line ranges. Only this agent’s knowledge is in scope.',
    parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
      query: { type: 'string', minLength: 1, maxLength: MAX_QUERY_LENGTH },
    } },
  },
};

export function parseKnowledgeQuery(args: Record<string, unknown>) {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (Object.keys(args).length !== 1 || !query || query.length > MAX_QUERY_LENGTH) throw new Error('请只提供长度有效的知识库搜索词。');
  return query;
}

export async function searchChatAgentKnowledge(files: readonly ChatAgentKnowledgeFile[], query: string, limit: 3 | 5, signal: AbortSignal) {
  signal.throwIfAborted();
  const search = truncateText(query.trim(), MAX_QUERY_LENGTH);
  if (!files.length || !search) return { matches: [], unavailableFiles: [] };
  const fileNames = new Map(files.map(file => [file.id, file.name]));
  const result = await invoke<unknown>('chat_agent_knowledge_search', { fileIds: [...fileNames.keys()], query: search, limit });
  signal.throwIfAborted();
  if (!isRecord(result) || !Array.isArray(result.matches)) throw new Error('无法读取智能体知识库。');
  const matches = result.matches.flatMap((value: unknown): KnowledgeMatch[] => {
    if (!isRecord(value) || typeof value.fileId !== 'string' || !fileNames.has(value.fileId)
      || typeof value.excerpt !== 'string' || !value.excerpt.trim() || !positiveInteger(value.lineStart)
      || !positiveInteger(value.lineEnd) || value.lineEnd < value.lineStart) return [];
    return [{ fileId: value.fileId, fileName: fileNames.get(value.fileId)!, excerpt: truncateText(value.excerpt, MAX_EXCERPT_LENGTH),
      lineStart: value.lineStart, lineEnd: value.lineEnd }];
  }).slice(0, limit);
  const unavailableFiles = Array.isArray(result.unavailableFileIds)
    ? [...new Set(result.unavailableFileIds.flatMap(id => typeof id === 'string' && fileNames.has(id) ? [fileNames.get(id)!] : []))] : [];
  return { matches, unavailableFiles };
}
