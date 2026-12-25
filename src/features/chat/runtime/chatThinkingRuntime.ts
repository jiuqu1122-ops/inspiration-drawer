import type {
  ChatMessage,
  ChatMessageStatus,
  ChatThinkingStepStatus,
  ChatThinkingStepType,
} from '../model/chatTypes';

const STEP_LIMIT = 24;
const PROGRESS_LIMIT = 64;
// The native driver admits at most 12 supplements per request. Keep these
// boundaries inside the existing limit even across a long sequence of tools.
const STEERING_LIMIT = 12;

export const chatSteeringStepKey = (supplementMessageId: string) => `steering-applied:${supplementMessageId}`;
export const chatSteeringStepId = (assistantMessageId: string, supplementMessageId: string) =>
  createChatThinkingStepId(assistantMessageId, chatSteeringStepKey(supplementMessageId));

// Tool and provider bookkeeping can produce several events per public update.
// Keep the opening update, the first response after each admitted supplement
// and the most recent milestones. Several supplements may share one response.
function boundThinkingSteps(messageId: string, steps: NonNullable<ChatMessage['thinkingSteps']>) {
  if (steps.length <= STEP_LIMIT) return steps;
  const milestones = steps.filter(step => step.type === 'progress');
  const other = steps.filter(step => step.type !== 'progress');
  if (other.length <= STEP_LIMIT && milestones.length <= PROGRESS_LIMIT) return steps;
  const prefix = chatSteeringStepId(messageId, '');
  const boundaries = new Set(other.filter(step => step.id.startsWith(prefix)).slice(-STEERING_LIMIT));
  const replies = new Set<typeof steps[number]>();
  let keepNext = true;
  for (const step of steps) {
    if (boundaries.has(step)) keepNext = true;
    if (keepNext && step.type === 'progress') {
      replies.add(step);
      keepNext = false;
    }
  }
  const retained = new Set([
    ...boundaries, ...other.filter(step => !step.id.startsWith(prefix)).slice(boundaries.size - STEP_LIMIT),
    ...replies, ...milestones.filter(step => !replies.has(step)).slice(replies.size - PROGRESS_LIMIT),
  ]);
  return steps.filter(step => retained.has(step));
}
const TERMINAL_STEP_STATUSES = new Set<ChatThinkingStepStatus>([
  'completed',
  'cancelled',
  'error',
]);

export type ChatThinkingStepPatch = {
  type: ChatThinkingStepType;
  title: string;
  detail?: string;
  previewCallIds?: string[];
  status?: ChatThinkingStepStatus;
  startedAt?: number;
  completedAt?: number;
};

export const createChatThinkingStepId = (messageId: string, key: string) => (
  `${messageId}:thinking:${key}`
);

export const upsertChatThinkingStep = (
  message: ChatMessage,
  key: string,
  patch: ChatThinkingStepPatch,
  now = Date.now(),
): ChatMessage => {
  const id = createChatThinkingStepId(message.id, key);
  const steps = [...(message.thinkingSteps || [])];
  const index = steps.findIndex(step => step.id === id);
  if (index < 0) {
    const status = patch.status || 'running';
    steps.push({
      id,
      type: patch.type,
      title: patch.title,
      detail: patch.detail,
      ...(patch.previewCallIds?.length && { previewCallIds: patch.previewCallIds }),
      status,
      startedAt: patch.startedAt ?? now,
      completedAt: patch.completedAt
        ?? (TERMINAL_STEP_STATUSES.has(status) ? now : undefined),
    });
  } else {
    const current = steps[index];
    const status = patch.status || current.status;
    steps[index] = {
      ...current,
      type: patch.type,
      title: patch.title,
      detail: patch.detail ?? current.detail,
      ...(patch.previewCallIds && { previewCallIds: patch.previewCallIds }),
      status,
      startedAt: patch.startedAt ?? current.startedAt ?? now,
      completedAt: patch.completedAt
        ?? (TERMINAL_STEP_STATUSES.has(status) ? current.completedAt || now : current.completedAt),
    };
  }
  return { ...message, thinkingSteps: boundThinkingSteps(message.id, steps) };
};

export const finishChatThinkingSteps = (
  message: ChatMessage,
  status: Extract<ChatThinkingStepStatus, 'completed' | 'cancelled' | 'error'>,
  now = Date.now(),
  detail?: string,
): ChatMessage => ({
  ...message,
  thinkingSteps: message.thinkingSteps?.map(step => (
    TERMINAL_STEP_STATUSES.has(step.status)
      ? step
      : {
        ...step,
        status,
        detail: detail ?? step.detail,
        completedAt: step.completedAt || now,
      }
  )),
});

export const createStreamingAssistantState = (
  message: ChatMessage,
  now = Date.now(),
): ChatMessage => {
  let next: ChatMessage = {
    ...message,
    reasoning: '',
    reasoningStatus: 'idle',
    generationStartedAt: now,
    generationCompletedAt: undefined,
    reasoningStartedAt: now,
    reasoningCompletedAt: undefined,
    thinkingSteps: [],
  };
  next = upsertChatThinkingStep(next, 'request', {
    type: 'queued',
    title: '请求已发送',
    status: 'completed',
    startedAt: now,
    completedAt: now,
  }, now);
  return upsertChatThinkingStep(next, 'analysis', {
    type: 'reasoning',
    title: '正在分析问题',
    status: 'running',
  }, now);
};

export type ChatStreamBuffers = { content?: string; reasoning?: string };

export const appendChatStreamBuffers = (
  message: ChatMessage,
  buffers: ChatStreamBuffers,
  now = Date.now(),
): ChatMessage => {
  const content = buffers.content || '';
  const reasoning = buffers.reasoning || '';
  if (!content && !reasoning) return message;
  let next: ChatMessage = {
    ...message,
    content: `${message.content}${content}`,
    reasoning: `${message.reasoning || ''}${reasoning}`,
    status: 'streaming',
  };
  next = upsertChatThinkingStep(next, 'analysis', {
    type: 'reasoning',
    title: '分析问题',
    status: 'completed',
  }, now);
  if (reasoning) {
    next = {
      ...next,
      reasoningStatus: 'streaming',
      reasoningStartedAt: message.reasoningStartedAt || now,
    };
    next = upsertChatThinkingStep(next, 'reasoning', {
      type: 'reasoning',
      title: '正在接收公开推理摘要',
      detail: '内容由上游模型明确返回',
      status: 'running',
    }, now);
  }
  if (content) {
    if (next.reasoningStatus === 'streaming') {
      next = {
        ...next,
        reasoningStatus: 'completed',
        reasoningCompletedAt: next.reasoningCompletedAt || now,
      };
      next = upsertChatThinkingStep(next, 'reasoning', {
        type: 'reasoning',
        title: '公开推理摘要已接收',
        detail: '内容由上游模型明确返回',
        status: 'completed',
      }, now);
    }
    next = upsertChatThinkingStep(next, 'answer', {
      type: 'finalizing',
      title: '正在生成回答',
      status: 'running',
    }, now);
  }
  return next;
};

export const finalizeChatMessageState = (
  message: ChatMessage,
  status: ChatMessageStatus,
  now = Date.now(),
  detail?: string,
): ChatMessage => {
  const stepStatus = status === 'completed'
    ? 'completed'
    : status === 'cancelled'
      ? 'cancelled'
      : 'error';
  const reasoningStatus = message.reasoning?.trim()
    ? 'completed'
    : 'unavailable';
  return finishChatThinkingSteps({
    ...message,
    status,
    reasoningStatus,
    ...(message.htmlDrafts && status !== 'streaming' ? { htmlDrafts: undefined } : {}),
    generationCompletedAt: message.generationCompletedAt || now,
    reasoningCompletedAt: message.reasoningCompletedAt || now,
  }, stepStatus, now, detail);
};

export const formatChatDuration = (startedAt?: number, completedAt?: number, now = Date.now()) => {
  if (!startedAt) return '0 秒';
  const elapsed = Math.max(0, (completedAt || now) - startedAt);
  if (elapsed < 1_000) return '<1 秒';
  const seconds = Math.round(elapsed / 1_000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  return seconds % 60 ? `${minutes} 分 ${seconds % 60} 秒` : `${minutes} 分`;
};
