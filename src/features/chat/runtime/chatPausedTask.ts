import type { ChatMessage, ChatToolCall } from '../model/chatTypes';
import { createChatThinkingStepId } from './chatThinkingRuntime';

// An ordinary user stop is also persisted as cancelled. Only the recovery
// marker issued for this exact assistant message denotes a resumable pause.
export function isPausedChatTask(message?: ChatMessage | null) {
  return message?.role === 'assistant' && message.status === 'cancelled'
    && !!message.thinkingSteps?.some(step => step.id === createChatThinkingStepId(message.id, 'task-paused')
      && step.type === 'context' && step.status === 'completed');
}

export function unconfirmedCall(call: ChatToolCall) {
  const result = call.resultJson;
  if (!result || !/outcomeUnknown|NATIVE_EXECUTION_OUTCOME_UNKNOWN/.test(result)) return false;
  if (result.length > 2_000_000) return true;
  try {
    const receipt = JSON.parse(result);
    return receipt?.outcomeUnknown === true || receipt?.code === 'NATIVE_EXECUTION_OUTCOME_UNKNOWN';
  } catch { return false; }
}
