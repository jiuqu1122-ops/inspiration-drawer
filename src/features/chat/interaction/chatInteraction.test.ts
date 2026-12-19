import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatInteractions, type ChatQuestion } from './chatInteraction';
import { openChatQuestionTurn } from './chatInteractionTurn';

const owner = { conversationId: 'one', messageId: 'assistant', callId: 'local-call' };
const args = { questions: [{ id: 'scope', question: '范围？', options: [{ label: '局部' }] }] };
const answers = [{ id: 'scope', selected: ['局部'] }];
const ticket = '6ca70a4e-c3c1-4641-b46b-b573406ecab7';
const view = () => ({ interactionId: ticket, expiresAt: Date.now() + 60_000, ...args });
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const make = () => {
  const publish = vi.fn<(card: ChatQuestion | null) => void>();
  const finish = vi.fn();
  const rpc = vi.fn<(id: string, request: Record<string, unknown>) => Promise<unknown>>().mockResolvedValue(null);
  const c = new ChatInteractions(publish, rpc);
  c.select('one');
  return { c, publish, rpc, finish, open: () => c.open(c.scopeFor('one')!, owner, args, finish), card: () => publish.mock.calls[0][0]! };
};
afterEach(() => vi.useRealTimers());

describe('live clarification ownership', () => {
  it('only opens a standalone Rhino question while its original conversation scope is live', async () => {
    const h = make();
    const question = { id: 'q', name: 'ask_user_question', arguments: JSON.stringify(args) };
    const input = { executionSource: 'rhino' as const, calls: [question], conversationId: owner.conversationId,
      messageId: owner.messageId, productCallId: owner.callId, scope: h.c.scopeFor(owner.conversationId),
      offered: true, interactions: h.c, executor: vi.fn(), finish: h.finish };
    await openChatQuestionTurn({ ...input, calls: [question, { id: 'write', name: 'rhino_native_run_python', arguments: '{}' }] });
    expect(h.finish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    expect(h.rpc).not.toHaveBeenCalled();
    h.rpc.mockResolvedValueOnce(view()).mockResolvedValueOnce({ answers });
    await openChatQuestionTurn(input);
    await h.c.answer(h.card(), answers, true);
    expect(h.finish).toHaveBeenLastCalledWith({ status: 'completed', answers, continueTurn: true }, expect.objectContaining({ id: owner.callId }));
    h.c.select('two');
    await openChatQuestionTurn(input);
    expect(h.finish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'cancelled' }));
    expect(h.rpc).toHaveBeenCalledTimes(2);
    expect(input.executor).not.toHaveBeenCalled();
  });
  it.each([['仅保存回答', undefined], ['回答并继续', true]] as const)('%s binds the first choice to the live product card and verified answers', async (_label, choice) => {
    const h = make();
    const reply = view();
    h.rpc.mockResolvedValueOnce(reply);
    await openChatQuestionTurn({
      calls: [{ id: 'provider-call', name: 'ask_user_question', arguments: JSON.stringify(args) }],
      conversationId: owner.conversationId, messageId: owner.messageId, productCallId: owner.callId,
      offered: true, interactions: h.c, scope: h.c.scopeFor(owner.conversationId), executor: vi.fn(), finish: h.finish,
    });
    expect(h.card()).toEqual({ ...owner, ...args, expiresAt: reply.expiresAt }); expect(h.finish).not.toHaveBeenCalled();
    const receipt = deferred<unknown>(); h.rpc.mockReturnValueOnce(receipt.promise);
    await h.c.answer({ ...h.card() }, answers, true); // A reconstructed history card has no authority.
    const first = h.c.answer(h.card(), answers, choice);
    await h.c.answer(h.card(), answers, !choice);
    expect(h.finish).not.toHaveBeenCalled();
    expect(h.rpc.mock.calls[1]).toEqual(['one', { operation: 'interaction_answer', messageId: owner.messageId, callId: owner.callId, interactionId: ticket, answers }]);
    receipt.resolve({ answers }); await first;
    expect(h.finish).toHaveBeenCalledExactlyOnceWith({ status: 'completed', answers, continueTurn: choice === true },
      expect.objectContaining({ id: owner.callId, messageId: owner.messageId, resultJson: JSON.stringify({ answers }) }));
    expect(h.c.has('one')).toBe(false); expect(h.publish).toHaveBeenLastCalledWith(null);
    await h.c.answer(h.card(), answers); h.c.cancel(h.card()); expect(h.rpc).toHaveBeenCalledTimes(2);
  });
  it('generates a local card ID for callers that have not allocated one', async () => {
    const h = make();
    h.rpc.mockResolvedValueOnce(view());
    await openChatQuestionTurn({
      calls: [{ id: 'external-call', name: 'ask_user_question', arguments: JSON.stringify(args) }],
      conversationId: owner.conversationId, messageId: owner.messageId, offered: true,
      interactions: h.c, scope: h.c.scopeFor(owner.conversationId), executor: vi.fn(), finish: h.finish,
    });
    const card = h.card();
    expect(card.callId).toMatch(/^chat-question-/);
    expect(h.rpc.mock.calls[0][1].callId).toBe(card.callId);
    h.c.cancel(card);
    expect(h.finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'cancelled' }), expect.objectContaining({ id: card.callId }));
  });
  it('shows the renderer deadline when the host offers a longer lease', async () => {
    vi.useFakeTimers();
    const h = make();
    h.rpc.mockResolvedValueOnce({ ...view(), expiresAt: Date.now() + 600_000 });
    await h.open();
    expect(h.card().expiresAt).toBe(Date.now() + 300_000);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.finish.mock.calls[0][0]).toMatchObject({ status: 'cancelled', reason: expect.stringContaining('等待回答超时') });
  });
  it('distinguishes opening the panel too late from waiting for an answer', async () => {
    vi.useFakeTimers();
    const h = make();
    h.rpc.mockReturnValueOnce(deferred<unknown>().promise);
    const opening = h.open();
    await vi.advanceTimersByTimeAsync(15_000);
    await opening;
    expect(h.finish.mock.calls[0][0]).toMatchObject({ status: 'cancelled', reason: expect.stringContaining('问题卡打开超时') });
  });
  it('revokes an opening request on navigation, closes a late host ticket, and does not resurrect it on return', async () => {
    const h = make(); const pending = deferred<unknown>(); const oldScope = h.c.scopeFor('one')!;
    h.rpc.mockReturnValueOnce(pending.promise); const opening = h.open();
    h.c.select('two'); h.c.select('one'); await opening; // No wait for a lost IPC response.
    pending.resolve(view()); await Promise.resolve();
    expect(h.finish.mock.calls[0][0].status).toBe('cancelled'); expect(h.finish).toHaveBeenCalledTimes(1);
    expect(h.publish.mock.calls.flat()).toEqual([null]); expect(h.rpc.mock.calls[1][1]).toMatchObject({ operation: 'interaction_cancel', interactionId: ticket });
    const late = vi.fn(); await h.c.open(oldScope, owner, args, late);
    expect(late.mock.calls[0][0].status).toBe('cancelled'); expect(h.rpc).toHaveBeenCalledTimes(2);
  });
  it.each(['cancel', 'stop', 'unmount', 'timeout'] as const)('%s closes the ticket, never submits an empty or positive answer', async mode => {
    vi.useFakeTimers(); const h = make(); h.rpc.mockResolvedValueOnce(view()); await h.open();
    if (mode === 'cancel') h.c.cancel(h.card());
    if (mode === 'stop') { expect(h.c.stop('two')).toBe(false); expect(h.c.stop('one')).toBe(true); }
    if (mode === 'unmount') h.c.select();
    if (mode === 'timeout') await vi.advanceTimersByTimeAsync(60_001);
    expect(h.finish.mock.calls[0][0].status).toBe('cancelled'); expect(h.c.has('one')).toBe(false);
    await h.c.answer(h.card(), answers); expect(h.rpc.mock.calls.map(c => c[1].operation)).toEqual(['interaction_open', 'interaction_cancel']);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('discards a late answer after switching during submit; an uncertain receipt is not retried', async () => {
    const h = make(); h.rpc.mockResolvedValueOnce(view()); await h.open(); const pending = deferred<unknown>();
    h.rpc.mockReturnValueOnce(pending.promise); const first = h.c.answer(h.card(), answers, true);
    h.c.select('two'); await first; pending.resolve({ answers }); await Promise.resolve();
    expect(h.finish).toHaveBeenCalledTimes(1); expect(h.finish.mock.calls[0][0].status).toBe('error');
    expect(h.rpc.mock.calls.filter(c => c[1].operation === 'interaction_answer')).toHaveLength(1);
  });
  it.each([
    { approved: true }, { answers, continueTurn: true }, { answers: [{ id: 'unrelated', selected: ['局部'] }] }, { answers: [{ id: 'scope', selected: [], custom: '允许' }] },
  ])('rejects an invalid/mismatched host receipt without falling back to local input: %j', async receipt => {
    const h = make(); h.rpc.mockResolvedValueOnce(view()); await h.open(); h.rpc.mockResolvedValueOnce(receipt);
    await h.c.answer(h.card(), answers); await h.c.answer(h.card(), answers);
    expect(h.finish.mock.calls[0][0].status).toBe('error'); expect(h.rpc.mock.calls.filter(c => c[1].operation === 'interaction_answer')).toHaveLength(1);
  });
});
