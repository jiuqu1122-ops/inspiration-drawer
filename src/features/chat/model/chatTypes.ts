import { isInspectionMedia } from '../tools/dshObservationLimits';
import { getStableAiImageResultSource } from '../../aiImageResultRecovery';

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';
export type ChatMessageStatus = 'streaming' | 'completed' | 'error' | 'cancelled';
export type ChatToolCallStatus = 'pending' | 'awaiting-approval' | 'running' | 'completed' | 'cancelled' | 'declined' | 'error';
export type ChatReasoningStatus = 'idle' | 'streaming' | 'completed' | 'unavailable';
export type ChatThinkingStepType =
  | 'queued'
  | 'reasoning'
  | 'context'
  | 'progress'
  | 'tool'
  | 'search'
  | 'attachment'
  | 'finalizing';
export type ChatThinkingStepStatus =
  | 'pending'
  | 'running'
  | 'awaiting-approval'
  | 'completed'
  | 'cancelled'
  | 'error';

export type ChatThinkingStep = {
  id: string;
  type: ChatThinkingStepType;
  title: string;
  detail?: string;
  previewCallIds?: string[];
  status: ChatThinkingStepStatus;
  startedAt?: number;
  completedAt?: number;
};

export type ChatAttachment = {
  id: string;
  messageId: string;
  type: 'image' | 'video' | 'file' | string;
  path: string;
  thumbnailPath?: string | null;
  mimeType?: string | null;
  metadataJson?: string | null;
  createdAt: number;
};

export type ChatVisionAttachment = ChatAttachment & {
  generated?: boolean;
  generatedOrdinal?: number;
  assetId?: string;
  generatedBy?: string;
};

export type ChatToolCall = {
  id: string;
  messageId: string;
  toolName: string;
  argumentsJson: string;
  resultJson?: string | null;
  status: ChatToolCallStatus;
  createdAt: number;
  completedAt?: number | null;
};

export type ChatGeneratedMedia = {
  id: string;
  type: 'image' | 'video';
  path?: string;
  url?: string;
  thumbnail?: string;
  assetId?: string;
  prompt?: string;
  name?: string;
  /** The gallery receives a decoded thumbnail. Save the verified original via the file-copy command. */
  originalFile?: { conversationId: string; path: string };
};

export type ChatGeneratedFile = {
  /** Validated millimetre geometry used to write and read back an offline 3DM. */
  directPlan?: unknown;
  studioView?: 'product' | 'exploded';
  /** Native present's source path can be linked to the delivered copy in this reply. */
  sourcePath?: string;
  id: string;
  name: string;
  path: string;
  previewPath?: string;
  modelId?: string;
  revision?: string | number;
  format: string;
  mimeType?: string;
  size?: number;
  slideCount?: number;
  svgSource?: string;
  svgReceipt?: { messageId: string; callId: string };
  imageReceipt?: { messageId: string; callId: string; sha256?: string };
  warnings?: string[];
  pluginInstallation?: string;
};

export type ChatImageModelOption = {
  value: string;
  label: string;
  hint?: string;
  meta?: string;
  supportsMask?: boolean;
};

export type ChatMessage = {
  id: string;
  /** Original native turn registered for this assistant generation. */
  dshTurnId?: string;
  conversationId: string;
  role: ChatRole;
  content: string;
  status: ChatMessageStatus;
  createdAt: number;
  attachments: ChatAttachment[];
  toolCalls: ChatToolCall[];
  /** Ephemeral, non-executing view of streamed HTML tool arguments. */
  htmlDrafts?: { id: string; name: string; source: string }[];
  reasoning?: string;
  reasoningStatus?: ChatReasoningStatus;
  thinkingSteps?: ChatThinkingStep[];
  visionGeneratedIds?: string[];
  generationStartedAt?: number;
  generationCompletedAt?: number;
  reasoningStartedAt?: number;
  reasoningCompletedAt?: number;
  usage?: ChatUsage;
};

export type ChatConversation = {
  id: string;
  title: string;
  /** Read-only derived opening message; not a document/conversation identifier. */
  firstUserMessage?: string | null;
  model: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
};

export type ChatSummary = {
  conversationId: string;
  summary: string;
  throughMessageId?: string | null;
  updatedAt: number;
  /** Derived from the conversation's saved tool receipts up to the summary boundary. */
  interruptedSearchSources?: Array<{ title: string; url: string; content: string }>;
};

export type ChatMessagePage = {
  messages: ChatMessage[];
  hasMore: boolean;
  nextBeforeCreatedAt?: number | null;
  nextBeforeId?: string | null;
};

export type ChatTokenCounts = {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
};

export type ChatUsage = ChatTokenCounts & {
  settledCredits?: string;
  charges?: Record<string, string>;
  /** Image wallet receipts use the client request ID, independent of LLM calls and output count. */
  imageCharges?: Record<string, string>;
  imageCredits?: string;
  /** Native provider request IDs, independent of the wallet's settlement IDs. An empty row means no counts were reported. */
  tokensByRequest?: Record<string, ChatTokenCounts>;
  raw?: Record<string, unknown>;
};

export type PendingChatAttachment = Omit<ChatAttachment, 'messageId' | 'createdAt'> & {
  messageId?: string;
  createdAt?: number;
  droppedFile?: File;
};

export type ChatExecutionSource = 'desktop' | 'rhino';

export type ChatToolExecutionContext = {
  userText: string;
  executionSource?: ChatExecutionSource;
  productProfile?: 'chat' | 'canvas';
  canvasId?: string;
  /** Set only by the desktop verifier, never from model tool arguments. */
  hostReadback?: { nodeIds: readonly string[] } | { workflowId: string };
  conversationId: string;
  messageId: string;
  toolCallId?: string;
  recentMessages: ChatMessage[];
  currentUserAttachments?: ChatAttachment[];
  workspacePermission?: import('../runtime/chatWorkspace').WorkspacePermission;
  approvedLayeredPsd?: import('../tools/chatLayeredPsd').LayeredPsdProposal;
  approvedPluginDraftRoot?: string;
  /** Host-prepared draft in a full-access turn, independent of a one-time user approval. */
  preparedPluginDraftRoot?: string;
  installPluginDraft?: boolean;
  signal?: AbortSignal;
  onImageCharge?: (clientRequestId: string, credits: string) => void;
  onProgress?: (value: unknown) => void | Promise<void>;
};

export type ChatToolExecutor = (
  name: string,
  args: Record<string, unknown>,
  context: ChatToolExecutionContext,
) => Promise<unknown>;

export const createChatId = (prefix: string) => (
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
);

// A continuation has its own request key, but keeps the original turn prefix
// for wallet summaries. Repeated recovery must not grow the key indefinitely.
export function createDshRequestId(previous?: string) {
  const root = previous?.match(/^((?:dsh-turn|dsh-verification-repair)-[a-z0-9]{1,12}-[a-z0-9]{1,8})(?:\.step-[a-z0-9]+-[a-z0-9]+)?$/)?.[1];
  return createChatId(root ? root + '.step' : 'dsh-turn');
}

export const parseChatToolResult = (value?: string | null): unknown => {
  if (!value) return undefined;
  try { return JSON.parse(value); } catch (_) { return value; }
};

export { isDocumentPreview } from '../tools/dshObservationLimits';

export const fileCardKey = (file: ChatGeneratedFile) =>
  JSON.stringify([file.id, file.path, file.modelId, file.revision]);

const generatedMediaTools = new Set(['generate_image', 'generate_image_variants', 'edit_image', 'generate_video', 'batch_image_operation']);
export const isGeneratedMediaTool = (name: string) => generatedMediaTools.has(name);

// Read and repair exactly the same entries, including older batch receipts.
export function generatedMediaEntries(record: Record<string, unknown>, confirmedBatchOnly = false): unknown[] {
  const entries = (group: Record<string, unknown>) =>
    Array.isArray(group.media) ? group.media : Array.isArray(group.outputs) ? group.outputs : undefined;
  const direct = entries(record);
  // Flat legacy receipts remain viewable but have no per-child confirmation.
  if (direct) return confirmedBatchOnly ? [] : direct;
  if (!Array.isArray(record.results)) return [];
  return record.results.flatMap(group => {
    if (!group || typeof group !== 'object') return [];
    const items = entries(group) ?? [];
    if (!confirmedBatchOnly) return items;
    // Successful children survive a cancelled batch. Leave holes for rejected
    // entries so a later sibling's legacy call:media:index ID never shifts.
    const delivered = group.status === 'completed' || group.status === 'partial';
    return items.map(item => delivered && isSuccessfulFileResult(item)
      && (!item.status || item.status === 'completed') ? item : undefined);
  });
}

export const getGeneratedMediaFromToolCall = (call: ChatToolCall) => readGeneratedMedia(call, false);

export const getReferenceMediaFromToolCall = (call: ChatToolCall) => {
  if (call.status === 'completed') return getGeneratedMediaFromToolCall(call);
  if (call.toolName !== 'batch_image_operation' || (call.status !== 'cancelled' && call.status !== 'error')) return [];
  return readGeneratedMedia(call, true);
};

function readGeneratedMedia(call: ChatToolCall, confirmedBatchOnly: boolean): ChatGeneratedMedia[] {
  // Check the purpose before reading any historical media/outputs/results mirrors.
  // Model posters still travel on the file receipt through previewPath.
  if (isInspectionMedia(call.toolName)) return [];
  const parsed = parseChatToolResult(call.resultJson);
  if (!parsed || typeof parsed !== 'object') return [];
  const record = parsed as Record<string, unknown>;
  return generatedMediaEntries(record, confirmedBatchOnly).flatMap((value, index) => {
    if (!value || typeof value !== 'object') return [];
    const item = value as Record<string, unknown>;
    const type = String(item.type || item.mediaType || 'image') === 'video' ? 'video' : 'image';
    const path = String(item.path || '').trim() || undefined;
    const url = (type === 'image' && getStableAiImageResultSource(String(item.sourceUrl || '')))
      || String(item.url || item.sourceUrl || '').trim() || undefined;
    if (!path && !url) return [];
    return [{
      id: String(item.id || `${call.id}:media:${index}`),
      type,
      path,
      url,
      thumbnail: String(item.thumbnail || '').trim() || undefined,
      assetId: String(item.assetId || item.drawerItemId || '').trim() || undefined,
      prompt: String(item.prompt || record.prompt || '').trim() || undefined,
      name: String(item.name || '').trim() || undefined,
    } satisfies ChatGeneratedMedia];
  });
}

// Replayed rows can carry an attempted path even if the host did not
// confirm the operation. Cards and delivery checks must agree on these.
export function isSuccessfulFileResult(result: unknown): result is Record<string, unknown> {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  const data = result as Record<string, unknown>;
  return !data.error && !data.outcomeUnknown && data.ok !== false && data.success !== false
    && data.dispatched !== false && !data.notDispatched && !data.cancelled && !data.pending
    && data.code !== 'NATIVE_EXECUTION_OUTCOME_UNKNOWN'
    && !data.timedOut && !data.aborted && !(typeof data.exitCode === 'number' && data.exitCode !== 0);
}

export function isStoredFilePath(value: unknown): value is string {
  // Older local writers also used relative paths. A URL is not a file card.
  return typeof value === 'string' && !!value.trim() && !/\p{Cc}|^(?:[a-z][\w+.-]+:|\/\/)/iu.test(value.trim());
}

// Some older receipts store only the path with a host-generated ID prefix.
// Never strip a prefix merely because it looks like an ID.
export function receiptName(file: { id?: unknown; name?: unknown; path: string }) {
  const base = (value: string) => value.split(/[\\/]/).pop()?.trim() || '';
  const display = typeof file.name === 'string' && base(file.name);
  if (display) return display;
  const basename = base(file.path);
  const prefix = typeof file.id === 'string' && [file.id, file.id.replace(/^file-/, '')].find(id => id && basename.startsWith(id + '-'));
  return prefix ? basename.slice(prefix.length + 1) : basename;
}

// local_video publishes a checked MP4 as inline media. Let it satisfy file
// requirements without adding a second attachment card for the same video.
export function getPublishedVideoFiles(call: Pick<ChatToolCall, 'toolName' | 'status' | 'argumentsJson' | 'resultJson'>) {
  if (call.toolName !== 'local_video' || call.status !== 'completed') return [];
  const args = parseChatToolResult(call.argumentsJson) as { operation?: unknown; path?: unknown } | null;
  const result = parseChatToolResult(call.resultJson);
  if (args?.operation !== 'publish' || !isStoredFilePath(args.path) || !isSuccessfulFileResult(result)
    || result.source !== 'local-render' || !Array.isArray(result.media) || result.media.length !== 1) return [];
  const item = result.media[0];
  if (item?.type !== 'video' || !isStoredFilePath(item.path)) return [];
  const path = item.path.trim();
  if (!/^(?:[a-z]:[\\/]|\/(?!\/)).+\.mp4$/i.test(path)) return [];
  const name = receiptName({ path });
  if (name.toLowerCase() !== receiptName({ path: args.path }).toLowerCase()) return [];
  return [{ name, path, format: 'mp4' }];
}

export const getGeneratedFilesFromToolCall = (call: ChatToolCall): ChatGeneratedFile[] => {
  const playback = call.toolName === 'local_video';
  if ((!playback && !['create_file', 'create_layered_psd', 'create_svg', 'create_ui_prototype', 'animate_ui_prototype', 'rhino_headless_export', 'rhino_live_document_export',
    'present', 'document_convert', 'document_recalculate', 'document_render', 'office_convert', 'office_recalculate', 'office_render', 'create_dsh_plugin', 'create_forma_model'].includes(call.toolName)) || call.status !== 'completed') return [];
  const parsed = parseChatToolResult(call.resultJson);
  if (!isSuccessfulFileResult(parsed)) return [];
  if (playback && (parsed.nativeRhino !== true || getPublishedVideoFiles(call).length !== 1
    || !Array.isArray(parsed.files) || parsed.files.length !== 1)) return [];
  if (call.toolName === 'rhino_live_document_export' && (parsed.readback as { verified?: boolean } | undefined)?.verified !== true) return [];
  const files: unknown[] = Array.isArray(parsed.files) ? parsed.files : [];
  const forma = call.toolName === 'create_forma_model' ? parsed : undefined;
  return files.flatMap((value, index) => {
    if (!value || typeof value !== 'object') return [];
    const file = value as Record<string, unknown>;
    if (!isStoredFilePath(file.path)) return [];
    const path = file.path.trim();
    const name = receiptName({ id: file.id, name: file.name, path }) || 'AI 生成文件';
    const format = typeof file.format === 'string' && file.format.trim() || name.match(/[^./\\]\.([^./\\]+)$/)?.[1];
    if (playback && (typeof file.id !== 'string' || !/^[a-f0-9]{32}$/.test(file.id)
      || !/^(?:[a-z]:[\\/]|\/(?!\/)).+[\\/][a-f0-9]{32}\.py$/i.test(path)
      || receiptName({ path }) !== file.id + '.py' || format !== 'py' || !/^Rhino-(motion|steps)\.py$/.test(name))) return [];
    const modelId = forma && (file.modelId ?? forma.modelId);
    const revision = forma && (file.revision ?? forma.revision);
    return [{
      id: String(file.id || (call.id + ':file:' + index)),
      ...(call.toolName === 'present' && parsed.source === 'dsh-native' && parsed.nativeTool === 'present'
        && isStoredFilePath(file.sourcePath) && { sourcePath: file.sourcePath }),
      name,
      path,
      ...(call.toolName === 'rhino_headless_export' && format === '3dm' && parsed.source === 'rhino'
        && parsed.desktopVerification === 'passed' && !parsed.draft && (parsed.readback as { verified?: boolean } | undefined)?.verified === true
        && (parsed.studioView === 'product' || parsed.studioView === 'exploded') && { studioView: parsed.studioView }),
      ...(call.toolName === 'rhino_headless_export' && format === '3dm' && parsed.source === 'rhino3dm'
        && (parsed.readback as { verified?: boolean } | undefined)?.verified === true && { directPlan: parsed.directPlan }),
      previewPath: typeof file.previewPath === 'string' && (call.toolName === 'rhino_headless_export'
        || call.toolName === 'create_forma_model' || /\.glb$/i.test(path)) ? file.previewPath : undefined,
      modelId: typeof modelId === 'string' ? modelId.trim() || undefined : undefined,
      revision: typeof revision === 'number' || typeof revision === 'string' ? revision : undefined,
      format: format?.toLowerCase() || '',
      mimeType: String(file.mimeType || file.mediaType || '').trim() || undefined,
      size: Number.isFinite(Number(file.size ?? file.bytes)) ? Number(file.size ?? file.bytes) : undefined,
      slideCount: Number.isSafeInteger(file.slideCount) && Number(file.slideCount) > 0 ? Number(file.slideCount) : undefined,
      pluginInstallation: call.toolName === 'create_dsh_plugin' && 'installation' in parsed
        && parsed.installation && typeof parsed.installation === 'object'
        && 'installed' in parsed.installation && parsed.installation.installed === true
        && 'message' in parsed.installation && typeof parsed.installation.message === 'string' ? parsed.installation.message : undefined,
      svgSource: format?.toLowerCase() === 'svg' && typeof parsed.svgSource === 'string' ? parsed.svgSource : undefined,
      ...(format?.toLowerCase() === 'svg' && call.toolName === 'present' && parsed.source === 'dsh-native'
        && parsed.nativeTool === 'present' && call.messageId && call.id
        && { svgReceipt: { messageId: call.messageId, callId: call.id } }),
      ...(call.toolName === 'present' && parsed.source === 'dsh-native' && parsed.nativeTool === 'present'
        && call.messageId && call.id && /^[a-z]:[\\/].+\.(?:png|jpe?g|webp|gif)$/i.test(path)
        && { imageReceipt: { messageId: call.messageId, callId: call.id,
          sha256: typeof file.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(file.sha256) ? file.sha256.toLowerCase() : undefined } }),
      warnings: Array.isArray(parsed.warnings)
        ? parsed.warnings.filter((value): value is string => typeof value === 'string').slice(0, 8)
        : undefined,
    } satisfies ChatGeneratedFile];
  });
};
