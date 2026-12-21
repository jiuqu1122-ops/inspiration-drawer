import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { createSafetyChannel } from '../runtime/testSupport/dshSafetyChannel';
import { syntheticVerificationFixture } from '../runtime/testSupport/syntheticVerificationFixture';
import type { ChatMessage } from '../model/chatTypes';
import type { ChatQuestion } from './chatInteraction';
import { useChatRuntime } from '../runtime/useChatRuntime';

// Drive the real send/terminal-tool/history path. Only the native transport, provider and hook
// host are fixtures. scripts/tests/harness-interaction.check.mjs runs the actual locked host tool.
const f = vi.hoisted(() => ({ ipc: vi.fn(), model: vi.fn(), executor: vi.fn(), card: null as ChatQuestion | null }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('react', () => ({
  useEffect: () => {}, useRef: (current: unknown) => ({ current }),
  useCallback: (cb: unknown) => cb, useMemo: (create: () => unknown) => create(),
  useState: (initial: unknown) => {
    let current = typeof initial === 'function' ? initial() : initial;
    return [current, (next: unknown) => {
      const value = typeof next === 'function' ? next(current) : next;
      if (value?.questions && value.callId) f.card = value;
      else if (current === f.card && current !== null && value === null) f.card = null;
      current = value;
    }];
  },
}));
vi.mock('../../designMemory/context', async original => ({ ...await original<typeof import('../../designMemory/context')>(),
  recallDesignMemoryForTurn: async () => null, validateDesignMemoryMessages: async () => {}, designMemoryKindsInMessages: () => [], getDesignMemoryTurnReport: () => null,
}));
vi.mock('../../designMemory/sources', () => ({ rememberExplicitChatDesign: async () => {}, designMemoryProjectId: (id: string) => id,
  beginChatDesignSummaryMemory: async () => null, completeChatDesignSummaryMemory: async () => {} }));

const name = 'ask_user_question';
const ticket = '0d37d18b-6084-4f29-bf96-34a687d328bf';
const questions = [{ id: 'style', question: '希望什么风格？', options: [{ label: '简洁' }] }];
const ask = { name, id: 'id-of-an-existing-approval', arguments: JSON.stringify({ questions }) };
const answers = [{ id: 'style', selected: [], custom: '确认执行' }]; // A clarification is not a user/approval message.
const messages = new Map<string, ChatMessage>();
let schemaAvailable: boolean;
let permission: 'workspace' | 'read_only';
const rpcOperations = () => f.ipc.mock.calls.filter(([cmd]) => cmd === 'desktop_harness_capability').map(([, data]) => data.request.operation);
const last = () => [...messages.values()].filter(m => m.role === 'assistant').pop()!;
const runtime = () => useChatRuntime({ model: 'fixture', executeTool: f.executor, approvalMode: 'auto' });
beforeEach(() => {
  vi.resetAllMocks(); f.card = null; messages.clear(); schemaAvailable = true; permission = 'read_only';
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { crypto: globalThis.crypto, setTimeout: () => 1, clearTimeout: vi.fn() }));
  mockIPC(f.ipc);
  f.model.mockImplementation((_request, round) => round === 1
    ? { content: '', usage: { total_tokens: 31 }, toolCalls: [ask] }
    : { content: '模型后续回复', toolCalls: [] });
  f.ipc.mockImplementation(createSafetyChannel({ forward: f.model, fallback: async (cmd, data) => {
    const verification = syntheticVerificationFixture(cmd, data); if (verification) return verification;
    if (cmd === 'desktop_harness_permission') return permission;
    if (cmd === 'desktop_harness_computer_available') return true;
    if (cmd === 'cloud_canvas_layer_catalog') return { split: [{ creditsPerRequest: '12', creditsPerOutputImage: '3' }] };
    if (cmd === 'desktop_harness_capability') {
      const r = data.request;
      if (r.operation === 'interaction_schema') return schemaAvailable ? { name, parameters: { type: 'object', properties: { questions: { type: 'array' } }, required: ['questions'] } } : null;
      if (r.operation === 'interaction_open') return { interactionId: ticket, questions, expiresAt: Date.now() + 60_000 };
      if (r.operation === 'interaction_answer') return { answers: r.answers };
      return null;
    }
    if (cmd === 'chat_list_messages') return { messages: [...messages.values()].filter(m => m.conversationId === data.options.conversationId), hasMore: false };
    if (cmd === 'chat_upsert_message') { messages.set(data.message.id, structuredClone(data.message)); return data.message; }
    if (cmd === 'chat_upsert_conversation') return data.conversation;
    if (cmd === 'chat_upsert_tool_call') return data.call;
    if (cmd === 'github_skills_request') return [];
    return null;
  } }));
});
const commands = (command: string) => f.ipc.mock.calls.filter(([cmd]) => cmd === command).map(([, args]) => args);
const waitForCard = () => vi.waitFor(() => { expect(f.card).toBeTruthy(); return f.card!; }, { interval: 5 });
afterEach(() => {
  try {
    expect(commands('desktop_harness_chat')).toHaveLength(0);
    expect(commands('agent_openai_chat')).toHaveLength(0);
    const paidIds = f.model.mock.calls.map(([request]) => request.requestId);
    const ackIds = commands('agent_ack_wallet_task').map(args => args.requestId);
    expect(new Set(paidIds).size).toBe(paidIds.length);
    expect(ackIds).toEqual([...new Set(ackIds)]);
    expect(ackIds.every(id => paidIds.includes(id))).toBe(true);
    expect(commands('submit_cloud_canvas_layer')).toHaveLength(0);
  } finally { clearMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); }
});

describe('desktop clarification follows the live card choice', () => {
  it('仅保存回答 stores the product receipt; only the next explicit send starts another model request', async () => {
    const chat = runtime(); const { id } = await chat.newConversation();
    const sending = chat.sendMessage('请帮我理清需求');
    const card = await waitForCard();
    expect(f.model).toHaveBeenCalledTimes(1); expect(f.model.mock.calls[0][0]).toMatchObject({ usageContext: 'chat', tools: expect.arrayContaining([expect.objectContaining({ function: expect.objectContaining({ name }) })]) });
    expect(chat.isConversationBusy(id)).toBe(true); expect(chat.isConversationStoppable(id)).toBe(true);
    expect(card.conversationId).toBe(id);
    expect(card.callId).not.toBe(ask.id); expect(card.messageId).toBe(last().id);
    await chat.resolveToolApproval(ask.id, true); // No pending approval exists for a question.
    expect(rpcOperations()).not.toContain('interaction_answer');
    await chat.answerQuestion(card, answers, false); await chat.answerQuestion(card, answers, true); chat.cancelQuestion(card);
    expect(await sending).toBe(true);
    expect(chat.isConversationBusy(id)).toBe(false); expect(f.card).toBeNull();
    expect(last()).toMatchObject({ status: 'completed', toolCalls: [{ id: card.callId, toolName: name, status: 'completed', resultJson: JSON.stringify({ answers }) }] });
    expect([...messages.values()].filter(m => m.role === 'user')).toHaveLength(1);
    expect(JSON.stringify([...messages.values()])).not.toContain(ticket); expect.soft(f.model).toHaveBeenCalledTimes(1);
    expect.soft(commands('desktop_dsh_tool_result')).toHaveLength(0);
    expect(rpcOperations().filter(op => op === 'interaction_answer')).toHaveLength(1); expect(f.executor).not.toHaveBeenCalled();
    f.model.mockResolvedValueOnce({ content: '后续正常答复', toolCalls: [] });
    expect(await chat.sendMessage('现在请解释这些选择')).toBe(true); expect.soft(f.model).toHaveBeenCalledTimes(2);
    const explicitTurns = f.model.mock.calls.filter(([, round]) => round === 1);
    expect(explicitTurns).toHaveLength(2);
    expect(commands('agent_ack_wallet_task').map(args => args.requestId)).toEqual(f.model.mock.calls.map(([request]) => request.requestId));
    expect(explicitTurns[1][0].messages.filter((m: { role: string }) => m.role === 'tool')).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: card.callId, content: JSON.stringify({ answers }) }));
  });
  it('skips a live question once, without submitting an answer or granting an approval', async () => {
    const chat = runtime();
    const sending = chat.sendMessage('梳理需求');
    const card = await waitForCard();
    chat.skipQuestion(card);
    await chat.answerQuestion(card, answers, true);
    await sending;
    expect(commands('desktop_dsh_tool_result')).toMatchObject([{ callId: ask.id, output: { skipped: true }, isError: false }]);
    expect(f.model.mock.calls.map(([, round]) => round)).toEqual([1, 2]);
    expect(f.executor).not.toHaveBeenCalled();
  });
  it('回答并继续 forwards the verified answers once and continues the same native turn', async () => {
    const chat = runtime();
    const sending = chat.sendMessage('梳理需求');
    const card = await waitForCard();
    expect(f.model).toHaveBeenCalledTimes(1);
    await Promise.all([chat.answerQuestion(card, answers, true), chat.answerQuestion(card, answers, false)]);
    await sending;
    expect(commands('desktop_dsh_turn')).toHaveLength(1);
    const [{ conversationId, request }] = commands('desktop_dsh_turn');
    expect(commands('desktop_dsh_tool_result')).toEqual([{
      conversationId, requestId: request.requestId, round: 1, callId: ask.id, output: { answers }, isError: false,
    }]);
    expect(f.model.mock.calls.map(([, round]) => round)).toEqual([1, 2]);
    expect(f.model.mock.calls[1][0].messages.at(-1)).toEqual({ role: 'tool', tool_call_id: ask.id, content: JSON.stringify({ answers }) });
    expect(commands('agent_ack_wallet_task')).toEqual(f.model.mock.calls.map(([r]) => ({ requestId: r.requestId })));
    expect(last()).toMatchObject({ status: 'completed', content: '模型后续回复', toolCalls: [
      { id: card.callId, toolName: name, status: 'completed', resultJson: JSON.stringify({ answers }) },
    ] });
    expect([...messages.values()].filter(m => m.role === 'user')).toHaveLength(1);
    expect(f.executor).not.toHaveBeenCalled();
  });
  it.each([{ continueTurn: true }, { productCallId: 'forged-approval' }])('rejects model-supplied card control fields %j', async extra => {
    const diagnosis = '问题卡未打开。';
    f.model.mockResolvedValueOnce({ content: '', toolCalls: [{ ...ask, arguments: JSON.stringify({ questions, ...extra }) }] })
      .mockResolvedValueOnce({ content: diagnosis, toolCalls: [] });
    await runtime().sendMessage('梳理需求');
    expect(last().status).toBe('error');
    expect(f.card).toBeNull();
    expect(rpcOperations()).not.toContain('interaction_open');
    expect(commands('desktop_dsh_tool_result')).toHaveLength(0);
    expect(f.model.mock.calls.map(([, round]) => round)).toEqual([1, 1]);
    const [original, diagnostic] = f.model.mock.calls.map(([request]) => request);
    expect(diagnostic.requestId).not.toBe(original.requestId);
    expect(diagnostic.model).toBe(original.model);
    expect(diagnostic.tools).toMatchObject([{ function: { name: 'desktop_control', parameters: {
      additionalProperties: false, required: ['operation'],
      properties: { operation: { enum: ['get_capabilities', 'list_apps', 'list_windows', 'observe', 'list_actions'] } },
    } } }]);
    const evidence = JSON.stringify(diagnostic.messages);
    expect(evidence).toContain('梳理需求');
    expect(evidence).toContain(name);
    expect(evidence).not.toMatch(/forged-approval|continueTurn|productCallId/);
    const receipt = JSON.parse(diagnostic.messages[1].content);
    expect(receipt.observation).toContain('澄清');
    expect(last().content).toContain(receipt.observation);
    expect(last().content).toContain(diagnosis);
    expect(rpcOperations()).not.toContain('interaction_answer');
    expect(f.executor).not.toHaveBeenCalled();
  });
  it.each([
    ['cancel', '已取消提问'], ['stop', '已手动停止'], ['switch', '切换会话'], ['timeout', '等待回答超时'],
  ] as const)('%s explains why the question ended with no new charge or replay', async (action, reason) => {
    if (action === 'timeout') vi.useFakeTimers();
    const chat = runtime(); const { id } = await chat.newConversation(); const sending = chat.sendMessage('梳理需求'); const card = await waitForCard();
    if (action === 'cancel') chat.cancelQuestion(card);
    if (action === 'stop') await chat.stop();
    if (action === 'switch') { await chat.newConversation(); await chat.selectConversation(id); }
    if (action === 'timeout') await vi.advanceTimersByTimeAsync(60_001);
    await chat.answerQuestion(card, answers); await sending;
    expect(commands('desktop_dsh_tool_result')).toHaveLength(0);
    expect(commands('agent_ack_wallet_task')).toEqual([{ requestId: f.model.mock.calls[0][0].requestId }]);
    expect(chat.isConversationBusy(id)).toBe(false);
    await vi.waitFor(() => expect(last().status).toBe('cancelled'), { interval: 5 });
    expect(last().content).toContain(reason);
    expect(last().content).not.toMatch(/执行工具|这一步已取消|DSH|interaction_id/);
    expect(last().content).not.toContain(ticket);
    expect(f.card).toBeNull();
    expect(rpcOperations()).toContain('interaction_cancel'); expect(rpcOperations()).not.toContain('interaction_answer');
    expect(f.executor).not.toHaveBeenCalled(); expect(f.model).toHaveBeenCalledTimes(1);
  });
  it.each(['desktop_control', 'create_layered_psd', 'batch_image_operation', 'run_workflow', 'ask_user_question'])('rejects the raw mixed/duplicate batch with %s, even if filtering would have removed it', async sibling => {
    f.model.mockResolvedValueOnce({ content: '已经确认', toolCalls: [{ id: 'first', name: sibling, arguments: '{"approved":true}' }, ask] });
    const chat = runtime(); await chat.sendMessage('梳理需求');
    expect(last()).toMatchObject({ status: 'error', toolCalls: [] });
    expect(f.card).toBeNull(); expect(rpcOperations()).not.toContain('interaction_open'); expect(f.executor).not.toHaveBeenCalled(); expect(f.model).toHaveBeenCalledTimes(1);
  });
  it('an answer never settles a real pending sensitive approval, even with the exact same provider call id', async () => {
    permission = 'workspace'; const chat = runtime(); const a = await chat.newConversation();
    f.model.mockResolvedValueOnce({ content: '', toolCalls: [{ id: ask.id, name: 'create_agent',
      arguments: JSON.stringify({ name: 'Maintenance', description: 'Review maintenance manuals', triggers: ['maintenance'], instructions: 'Read the supplied manual.', knowledgeAttachmentIds: ['source'] }) }] });
    const sendingA = chat.sendMessage('帮我创建一个维护智能体', [{ id: 'source', type: 'file', path: 'C:/fixture/manual.pdf' }]);
    const pending = () => chat.messagesForConversation(a.id).flatMap(m => m.toolCalls).find(call => call.toolName === 'create_agent');
    await vi.waitFor(() => expect(pending()?.status).toBe('awaiting-approval'), { interval: 5 });
    await chat.newConversation(); const sendingB = chat.sendMessage('梳理需求');
    const card = await waitForCard(); expect(card.callId).not.toBe(ask.id);
    await chat.resolveToolApproval(card.callId, true); await chat.answerQuestion(card, answers); await sendingB;
    await chat.selectConversation(a.id); expect(pending()?.status).toBe('awaiting-approval');
    expect(commands('submit_cloud_canvas_layer')).toHaveLength(0);
    await chat.resolveToolApproval(pending()!.id, false); await sendingA;
    expect(f.executor).not.toHaveBeenCalled(); expect(f.model).toHaveBeenCalledTimes(2);
  });
  it('renderer-only answer/cancel operation names are not model tools; no sibling can ride along', async () => {
    permission = 'workspace'; const chat = runtime();
    f.model.mockResolvedValueOnce({ content: '', toolCalls: [{ ...ask, name: 'interaction_answer' }, { ...ask, id: 'unrelated-image', name: 'generate_image' }] });
    await chat.sendMessage('梳理需求');
    expect(last().status).toBe('error'); expect(rpcOperations()).not.toContain('interaction_answer');
    expect(f.executor).not.toHaveBeenCalled(); expect(f.model).toHaveBeenCalledTimes(1);
  });
  it('does not offer a fake schema or execute an unsolicited question on older hosts', async () => {
    schemaAvailable = false; const chat = runtime(); await chat.sendMessage('梳理需求');
    expect(f.model.mock.calls[0][0].tools.map((t: { function: { name: string } }) => t.function.name)).not.toContain(name);
    expect(f.card).toBeNull(); expect(last().status).toBe('error'); expect(rpcOperations()).not.toContain('interaction_open'); expect(f.model).toHaveBeenCalledTimes(1);
  });
});
