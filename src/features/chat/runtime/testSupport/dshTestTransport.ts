import { normalizeVisibleChatText } from '../chatVisibleText';
import type { ChatProviderResult } from '../chatStream';
import type { DshToolCall, DshToolResult, DshTurnRequest } from '../dshTurnClient';

/** Tauri mock: production dshTurnClient installs/clears onmessage itself. No production IPC. */
export class DshTestChannel<T = unknown> {
  constructor(public onmessage: (value: T) => void = () => {}) {}
}

export type DshTestModelResult = Omit<ChatProviderResult, 'requestId'> & { requestId?: string };
type IpcArgs = Record<string, any>;
type MaybePromise<T> = Promise<T> | T;
type Scope = { requestId: string; conversationId: string };
type Turn = Scope & {
  stop(): void;
  pending?: { frame: Scope & DshToolCall; resolve(reply: DshToolResult): void };
};
const error = (detail: string) => new Error(`DSH test transport: ${detail}`);
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const encoder = new TextEncoder();
function finishSummary(value: unknown) {
  if (!isObject(value) || Object.keys(value).length !== 1 || typeof value.summary !== 'string' ||
      !normalizeVisibleChatText(value.summary) || encoder.encode(value.summary).length > 32 * 1024) {
    throw error('invalid finish_task summary');
  }
  return value.summary;
}

/** Test substitute for the native coordinator, NOT the renderer loop, executor, permission or wallet.
 * Each fake model invocation gets a detached snapshot of the native-style provider transcript.
 * A real renderer reply (including any real approval handler) is required for each tool call.
 * Completion needs a final model answer or an explicit model finish_task with a successful product receipt.
 * Pass SQLite, host discovery, approvals and wallet ACKs through to the test's ordinary IPC fake. */
export function createDshTestTransport(options: {
  forward(request: DshTurnRequest, round: number): MaybePromise<DshTestModelResult | undefined>;
  fallback(command: string, args: IpcArgs): MaybePromise<unknown>;
}) {
  const active = new Map<string, Turn>();

  async function drive({ conversationId, request, events }: {
    conversationId: string;
    request: DshTurnRequest;
    events: DshTestChannel;
  }) {
    const { requestId } = request;
    if (!conversationId || !requestId || active.has(requestId) || !(events instanceof DshTestChannel)) throw error('invalid turn');
    const scope = { requestId, conversationId };
    let stop!: () => void;
    const stopped = new Promise<never>((_, reject) => { stop = () => reject(error('turn cancelled')); });
    const turn: Turn = { ...scope, stop };
    active.set(requestId, turn);
    try {
      if (request.usageContext === 'chat') events.onmessage({ type: 'steering_ready', ...scope, round: 1 });
      const messages = structuredClone(request.messages);
      const offered = new Set(request.tools.map(t => (t.function as { name: string }).name));
      const ids = new Set<string>();
      for (let round = 1; ; round++) {
        const id = round === 1 ? requestId : `${requestId}.dsh-r${round}`;
        const snapshot = structuredClone({ ...request, requestId: id, messages });
        const response = await Promise.race([stopped, options.forward(snapshot, round)]);
        if (!response || typeof response.content !== 'string' || !Array.isArray(response.toolCalls)) throw error(`no model receipt for round ${round}`);
        if (response.requestId !== undefined && response.requestId !== id) throw error('wrong model receipt ID');
        const result = structuredClone({ ...response, requestId: id });
        events.onmessage({ ...scope, type: 'round', round, result: structuredClone(result) });
        const calls = result.toolCalls;
        if (!calls.length) {
          if (!normalizeVisibleChatText(result.content) || (result.finishReason != null && !['completed', 'stop'].includes(result.finishReason))) {
            throw error('no final model answer');
          }
          return result;
        }
        const lastCall = calls[calls.length - 1];
        if (result.finishReason != null && !['completed', 'stop', 'tool_calls'].includes(result.finishReason)) {
          throw error('incomplete tool round');
        }
        // Native validates the whole receipt before forwarding any effect, including the first sibling.
        for (const call of calls) {
          if (!call.id?.trim() || call.id.trim() !== call.id || ids.has(call.id) || !offered.has(call.name) || typeof call.arguments !== 'string') {
            throw error('unoffered, duplicate or invalid call');
          }
          const args: unknown = JSON.parse(call.arguments);
          if (!isObject(args)) throw error('invalid tool arguments');
          if (call.name === 'finish_task') {
            if (call !== lastCall) throw error('finish_task must be the last tool');
            finishSummary(args);
          }
          ids.add(call.id);
        }
        messages.push({
          role: 'assistant',
          content: result.content || null,
          ...(result.reasoning && { reasoning_content: result.reasoning }),
          tool_calls: calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })),
        });
        for (const call of calls) {
          const frame = { ...scope, round, callId: call.id, name: call.name, arguments: call.arguments };
          const handoff = new Promise<DshToolResult>(resolve => { turn.pending = { frame, resolve }; });
          events.onmessage({ ...frame, type: 'tool' });
          const reply = await Promise.race([handoff, stopped]);
          const output = reply.isError ? { isError: true, output: reply.output } : reply.output;
          messages.push({ role: 'tool', tool_call_id: call.id,
            content: typeof output === 'string' ? output : JSON.stringify(output) });
          // The last tool's actual product reply may replace an optimistic summary with verified
          // missing/failed outputs. The model arguments, file receipts alone and ACKs cannot close a turn.
          if (call.name === 'finish_task' && reply.isError && isObject(reply.output)
            && reply.output.kind === 'runtime_verification' && reply.output.nextAction === 'reconcile') {
            throw error('RUNTIME_VERIFICATION_BLOCKED');
          }
          if (call.name === 'finish_task' && !reply.isError) {
            const summary = finishSummary(reply.output);
            events.onmessage({ type: 'local_done', requestId, round, summary });
            return { requestId: id, completionSource: 'product', content: summary, toolCalls: [] };
          }
        }
      }
    } finally {
      active.delete(requestId);
    }
  }

  return {
    /** Provider IDs, not approval-card IDs. Wait for the UI's own awaiting-approval call before answering it. */
    get pendingTools() {
      return [...active.values()].flatMap(turn => turn.pending ? [{ ...turn.pending.frame }] : []);
    },
    async invoke(command: string, args: IpcArgs = {}): Promise<unknown> {
      if (command === 'desktop_dsh_turn') return drive({ conversationId: args.conversationId, request: args.request, events: args.events });
      if (command === 'desktop_dsh_tool_result') {
        const turn = active.get(args.requestId);
        const pending = turn?.pending;
        if (!turn || !pending || turn.conversationId !== args.conversationId || pending.frame.round !== args.round
          || pending.frame.callId !== args.callId || typeof args.isError !== 'boolean' || args.output === undefined) {
          throw error('unmatched tool result');
        }
        delete turn.pending;
        pending.resolve(structuredClone({ isError: args.isError, output: args.output }));
        return;
      }
      if (command === 'desktop_dsh_cancel') {
        const turn = active.get(args.requestId);
        if (turn && turn.conversationId === args.conversationId) turn.stop();
        return;
      }
      if (command === 'desktop_harness_chat' || command === 'agent_openai_chat') throw error(`legacy model IPC: ${command}`);
      return options.fallback(command, args);
    },
  };
}
