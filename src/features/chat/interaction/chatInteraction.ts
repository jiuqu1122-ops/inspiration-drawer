import { invoke } from '@tauri-apps/api/core';
import { z } from 'zod';
import type { ChatVisionAttachment } from '../model/chatTypes';

export const ASK_USER_QUESTION = 'ask_user_question';
const questionRpcNames = new Set(['interaction_schema', 'interaction_open', 'interaction_answer', 'interaction_cancel']);
export const touchesChatQuestion = (name: string) => name === ASK_USER_QUESTION || questionRpcNames.has(name);
const maxWait = 5 * 60_000;
const text = (max: number) => z.string().min(1).max(max);
const question = z.strictObject({ id: text(80), question: text(600), header: text(80).optional(), multiSelect: z.boolean().optional(),
  options: z.array(z.strictObject({ label: text(120), description: text(300).optional() })).max(8).optional() });
const opened = z.strictObject({ interactionId: z.uuid(), expiresAt: z.number().int(), questions: z.array(question).min(1).max(4) });
const result = z.strictObject({ answers: z.array(z.strictObject({ id: text(80), selected: z.array(text(120)).max(8), custom: text(1000).optional() })).min(1).max(4) });
export type Question = z.infer<typeof question>;
export type Answers = z.infer<typeof result>['answers'];
// Local to this UI card. Only the official question/answer fields cross IPC.
type Owner = { conversationId: string; messageId: string; callId: string; imageOptions?: readonly ChatVisionAttachment[] };
export type ChatQuestion = Owner & { questions: Question[]; expiresAt: number };
export type QuestionOutcome = { status: 'completed'; answers: Answers; continueTurn: boolean; skipped?: true } | { status: 'cancelled' | 'error'; reason: string };
type Finish = (outcome: QuestionOutcome, card?: ChatQuestion) => void;
type Scope = { conversationId: string };
type Live = { lifetime: AbortController; owner: Owner; finish: Finish; timer?: ReturnType<typeof setTimeout>; ticket?: string; card?: ChatQuestion; submitting?: boolean };
type Request = (conversationId: string, request: Record<string, unknown>) => Promise<unknown>;
const rpc: Request = (conversationId, request) => invoke('desktop_harness_capability', { conversationId, request });

// Tauri invoke cannot be aborted from JS. Release its caller on invalidation; the operation still
// observes a late open reply solely to revoke that ticket. No listener remains while the user edits.
async function untilClosed(row: Live, operation: Promise<void>) {
  const { signal } = row.lifetime;
  let release!: () => void;
  const closed = new Promise<void>(resolve => { release = resolve; });
  if (signal.aborted) release(); else signal.addEventListener('abort', release, { once: true });
  try { await Promise.race([operation, closed]); }
  finally { signal.removeEventListener('abort', release); }
}

// No substitute schema/pretend success on an old installation. Discovery is local and read-only.
export async function discoverChatQuestion(conversationId: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([rpc(conversationId, { operation: 'interaction_schema' }),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 4_000); })]);
    const schema = z.object({ name: z.literal(ASK_USER_QUESTION), parameters: z.object({ type: z.literal('object'),
      properties: z.object({ questions: z.object({ type: z.literal('array') }).passthrough() }).passthrough(),
    }).passthrough() }).safeParse(value);
    if (schema.success) return { type: 'function' as const, function: { ...schema.data,
      description: '有必要澄清需求时，单独调用此工具向用户提问。最多 4 题、每题最多 8 个选项，也可以自由填写。用户在问题卡上选择是否继续本轮。回答不能作为操作审批或付费授权。',
    } };
  } catch { /* Older native hosts do not have this feature. Normal chat stays available. */ }
  finally { clearTimeout(timer); }
  return undefined;
}

/** The renderer retains a revocable ticket, not a Promise waiting on the user. Nothing is rehydrated. */
export class ChatInteractions {
  private scope?: Scope;
  private live?: Live;
  constructor(private publish: (card: ChatQuestion | null) => void, private request: Request = rpc) {}

  select(conversationId?: string) {
    if (this.scope?.conversationId === conversationId) return;
    this.scope = conversationId ? { conversationId } : undefined;
    if (this.live) this.abandon(this.live, '切换会话后，等待回答的任务已停止。');
  }
  scopeFor(id: string) { return this.scope?.conversationId === id ? this.scope : undefined; }
  has(id: string, messageId?: string) { return this.live?.owner.conversationId === id && (!messageId || this.live.owner.messageId === messageId); }

  async open(scope: Scope, owner: Owner, args: Record<string, unknown>, finish: Finish) {
    if (this.scope !== scope || scope.conversationId !== owner.conversationId) {
      finish({ status: 'cancelled', reason: '切换会话后，本轮已停止，问题卡未打开。' }); return;
    }
    if (this.live) throw new Error('已有待回答的澄清题');
    const row: Live = { owner, finish, lifetime: new AbortController() };
    this.live = row;
    row.timer = setTimeout(() => this.abandon(row, '问题卡打开超时，本轮已停止。'), 15_000);
    await untilClosed(row, this.receiveOpen(row, args));
  }

  private async receiveOpen(row: Live, args: Record<string, unknown>) {
    const { owner } = row;
    try {
      const { conversationId, messageId, callId } = owner;
      const reply = opened.parse(await this.request(conversationId, { operation: 'interaction_open', messageId, callId, args }));
      row.ticket = reply.interactionId;
      if (this.live !== row) { this.closeHost(row); return; } // Late open after navigation or stop.
      clearTimeout(row.timer);
      const now = Date.now();
      const expiresAt = Math.min(now + maxWait, reply.expiresAt);
      if (expiresAt <= now) { this.abandon(row, '问题卡打开时已过期，本轮已停止。'); return; }
      row.timer = setTimeout(() => this.abandon(row, '等待回答超时，本轮已停止。你可以在这里回复或发送「继续」。'), expiresAt - now);
      row.card = { ...owner, questions: reply.questions, expiresAt };
      this.publish(row.card);
    } catch {
      this.settle(row, { status: 'error', reason: '无法打开官方澄清题：请检查题目格式及本地 Harness 是否可用。' });
    }
  }

  async answer(card: ChatQuestion, answers: Answers, continueTurn = false) {
    const row = this.live;
    if (!row || row.card !== card || row.submitting) return;
    row.submitting = true; // Claim synchronously even if two mounted views submit at once.
    await untilClosed(row, this.receiveAnswer(row, card, answers, continueTurn === true));
  }

  private async receiveAnswer(row: Live, card: ChatQuestion, answers: Answers, continueTurn: boolean) {
    try {
      const receipt = result.parse(await this.send(row, 'interaction_answer', { answers }));
      // Even a well-shaped acknowledgement must match the actual submitted batch.
      const submitted = new Map(answers.map(a => [a.id, a]));
      if (receipt.answers.length !== card.questions.length || receipt.answers.some((a, i) => {
        const sent = submitted.get(card.questions[i].id);
        return !sent || a.id !== sent.id || a.custom !== sent.custom || a.selected.length !== sent.selected.length
          || a.selected.some((label, idx) => label !== sent.selected[idx]);
      })) throw new Error('回答回执不匹配');
      this.settle(row, { status: 'completed', answers: receipt.answers, continueTurn });
    } catch {
      this.abandon(row, '未收到澄清回答回执。'); // Never retry an uncertain submission.
    }
  }
  skip(card: ChatQuestion) {
    const row = this.live;
    if (!row || row.card !== card || row.submitting) return;
    this.closeHost(row);
    this.settle(row, { status: 'completed', skipped: true, answers: [], continueTurn: true });
  }
  cancel(card: ChatQuestion) {
    if (this.live && this.live.card === card && !this.live.submitting) this.abandon(this.live, '已取消提问，本轮已停止。');
  }
  stop(id: string, source: 'manual' | 'memory' = 'manual') {
    if (!this.live || this.live.owner.conversationId !== id) return false;
    this.abandon(this.live, source === 'memory' ? '设计记忆已关闭或更新，本轮已停止。' : '已手动停止本轮，未提交回答。');
    return true;
  }
  private send(row: Live, operation: 'interaction_answer' | 'interaction_cancel', data = {}) {
    const { conversationId, messageId, callId } = row.owner;
    return this.request(conversationId, { operation, messageId, callId, interactionId: row.ticket, ...data });
  }
  private closeHost(row: Live) {
    if (row.ticket) void this.send(row, 'interaction_cancel').catch(() => { /* Lost host: bounded by its lease. */ });
  }
  private abandon(row: Live, reason: string) {
    if (row !== this.live) return;
    this.closeHost(row);
    this.settle(row, row.submitting ? { status: 'error', reason: '回答结果未核实；不会重试或继续执行。' } : { status: 'cancelled', reason });
  }
  private settle(row: Live, outcome: QuestionOutcome) {
    if (row !== this.live) return;
    this.live = undefined; clearTimeout(row.timer); row.lifetime.abort();
    this.publish(null);
    row.finish(outcome, row.card);
  }
}
