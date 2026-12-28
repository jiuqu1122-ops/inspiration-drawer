import { ASK_USER_QUESTION, type ChatInteractions, type ChatQuestion, type QuestionOutcome } from './chatInteraction';
import type { ChatExecutionSource, ChatToolCall, ChatToolExecutor } from '../model/chatTypes';
import type { ChatProviderToolCall } from '../runtime/chatStream';
import { routeChatToolCall } from '../tools/chatToolRouter';

type Input = {
  executionSource?: ChatExecutionSource;
  imageOptions?: ChatQuestion['imageOptions'];
  calls: ChatProviderToolCall[]; conversationId: string; messageId: string; productCallId?: string; offered: boolean;
  interactions: ChatInteractions; scope: ReturnType<ChatInteractions['scopeFor']>; executor: ChatToolExecutor;
  finish: (outcome: QuestionOutcome, call?: ChatToolCall) => void;
};

// Persist only the official answers. The live card's continuation choice goes to the owning turn.
export async function openChatQuestionTurn({ executionSource = 'desktop', calls, conversationId, messageId, productCallId, offered, scope, interactions, executor, finish, imageOptions }: Input) {
  if (!offered || calls.length !== 1 || calls[0].name !== ASK_USER_QUESTION) {
    finish({ status: 'error', reason: '澄清题必须是本轮已提供的独立调用；未执行这批工具。' }); return;
  }
  if (!scope || interactions.scopeFor(conversationId) !== scope) {
    finish({ status: 'cancelled', reason: '切换会话后，本轮已停止，问题卡未打开。' }); return;
  }
  const createdAt = Date.now();
  // Provider-controlled ids must not collide with / overwrite a product approval receipt in storage.
  const callId = productCallId ?? `chat-question-${crypto.randomUUID()}`;
  const settle = (outcome: QuestionOutcome, card?: ChatQuestion) => {
    const call: ChatToolCall | undefined = card && {
      id: callId, messageId, toolName: ASK_USER_QUESTION, createdAt, completedAt: Date.now(), status: outcome.status,
      argumentsJson: JSON.stringify({ questions: card.questions.map(({ multiSelect, ...q }) => ({ ...q, multi_select: multiSelect })) }),
      resultJson: JSON.stringify(outcome.status === 'completed' ? (outcome.skipped ? { skipped: true } : { answers: outcome.answers })
        : outcome.status === 'cancelled' ? { cancelled: true } : { error: outcome.reason }),
    };
    finish(outcome, call);
  };
  try {
    await routeChatToolCall({ name: ASK_USER_QUESTION, args: JSON.parse(calls[0].arguments), executor,
      context: { executionSource, conversationId, messageId, toolCallId: callId, recentMessages: [], userText: '' },
      openInteraction: args => interactions.open(scope, { conversationId, messageId, callId, imageOptions }, args, settle),
    });
  } catch { finish({ status: 'error', reason: '澄清调用无效，未执行后续操作。' }); }
}
