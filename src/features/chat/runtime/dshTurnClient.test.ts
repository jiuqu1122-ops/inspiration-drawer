import { Channel } from '@tauri-apps/api/core';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_INLINE_VISION_BYTES } from '../context/chatRequestSize';
import type { ChatProviderResult, ChatProviderToolCall } from './chatStream';
import { runDshTurn, type DshToolResult, type DshTurnOptions, type DshTurnRequest } from './dshTurnClient';

const invoke = vi.fn();

const conversationId = 'drawer-conversation-1';
const requestId = 'chat-request-1';
const scope = { conversationId, requestId };
const image = { id: 'call-image', name: 'generate_image', arguments: '{"prompt":"茶杯"}' };
const search = { id: 'call-search', name: 'search_assets', arguments: '{"query":"tea"}' };
const request: DshTurnRequest = {
  requestId, usageContext: 'chat', model: 'selected-model',
  messages: [{ role: 'user', content: 'Create an image' }],
  tools: [image, search].map(call => ({ type: 'function', function: { name: call.name, parameters: { type: 'object' } } })),
};
const receipt = (providerId: string, ...toolCalls: ChatProviderToolCall[]): ChatProviderResult => ({
  requestId: providerId, content: toolCalls.length ? '' : 'done', reasoning: 'reasoning', toolCalls,
  finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { input_tokens: 12, output_tokens: 8 },
});
const roundFrame = (round: number, result: ChatProviderResult) => ({ type: 'round', requestId, round, result });
const toolFrame = (round: number, call: ChatProviderToolCall) => ({
  type: 'tool', requestId, round, callId: call.id, name: call.name, arguments: call.arguments,
});
function deferred<T = void>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const invocations = (command: string) => invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

function simulatedIpc() {
  const native = deferred<unknown>();
  const ack = vi.fn().mockResolvedValue(undefined);
  const reply = vi.fn().mockResolvedValue(undefined);
  const cancel = vi.fn().mockResolvedValue(undefined);
  const onRound = vi.fn<DshTurnOptions['onRound']>();
  const onTool = vi.fn<DshTurnOptions['onTool']>().mockResolvedValue({ output: { ok: true }, isError: false });
  let channel!: Channel<unknown>, index = 0;
  const packet = (index: number, message: unknown) => {
    // Exercise the installed Tauri Channel, not a synchronous stand-in for its wire protocol.
    const host = window as unknown as { __TAURI_INTERNALS__: { runCallback(id: number, packet: unknown): void } };
    host.__TAURI_INTERNALS__.runCallback(channel.id, { index, message });
  };
  invoke.mockImplementation((cmd, args) => {
    switch (cmd) {
      case 'desktop_dsh_turn': channel = args.events; return native.promise;
      case 'desktop_dsh_tool_result': return reply(args);
      case 'desktop_dsh_cancel': return cancel(args);
      case 'agent_ack_wallet_task': return ack(args);
      default: throw new Error(`unexpected IPC: ${cmd}`);
    }
  });
  return {
    native, ack, reply, cancel, onRound, onTool,
    start: (overrides: Partial<DshTurnOptions> = {}) => runDshTurn({ conversationId, request, onRound, onTool, ...overrides }),
    packet, send: (frame: unknown) => packet(index++, frame),
  };
}

beforeEach(() => {
  invoke.mockReset();
  vi.stubGlobal('window', Object.assign(new EventTarget(), { crypto: globalThis.crypto }));
  mockIPC(invoke);
});
afterEach(() => { clearMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('DSH Channel turn', () => {
  it('serializes acceptance, real wallet acks and tool effects across rounds; exact duplicates never replay', async () => {
    const ipc = simulatedIpc();
    const persisted = deferred(), acked = deferred(), replied = deferred();
    const first = receipt(requestId, image, search);
    // Provider IDs are opaque. In particular the client may not derive this second ID from the turn ID.
    const last = receipt('native-issued-followup');
    ipc.onRound.mockImplementationOnce(async (value, round) => {
      expect(round).toBe(1);
      // Consumer-owned data must not be reused for authorizing tools, returning or acknowledging the receipt.
      value.requestId = 'not-a-receipt'; value.toolCalls[0].arguments = 'changed';
      await persisted.promise;
    });
    ipc.ack.mockImplementationOnce(() => acked.promise);
    ipc.onTool.mockImplementationOnce(async call => {
      expect(call).toEqual({ round: 1, callId: image.id, name: image.name, arguments: image.arguments });
      call.callId = 'not-the-paid-call';
      return { output: { assetId: 'paid-once' }, isError: false };
    }).mockResolvedValueOnce({ output: ['denied'], isError: true });
    ipc.reply.mockImplementationOnce(() => replied.promise);
    const turn = ipc.start({ request: { ...request, stream: false, toolChoice: 'auto' } });
    expect(invoke.mock.calls[0]).toEqual(['desktop_dsh_turn', {
      conversationId, request: { ...request, stream: false, toolChoice: 'auto' }, events: expect.objectContaining({ onmessage: expect.any(Function) }),
    }]);
    ipc.send(roundFrame(1, first)); ipc.send(roundFrame(1, first));
    ipc.send(toolFrame(1, image)); ipc.send(toolFrame(1, image)); ipc.send(toolFrame(1, search));
    expect(ipc.onRound).toHaveBeenCalledTimes(1);
    expect(ipc.ack).not.toHaveBeenCalled(); expect(ipc.onTool).not.toHaveBeenCalled();
    persisted.resolve(); await flush();
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
    expect(ipc.onTool).not.toHaveBeenCalled();
    acked.resolve(); await flush();
    expect(ipc.onTool).toHaveBeenCalledTimes(1);
    expect(ipc.reply).toHaveBeenCalledExactlyOnceWith({ ...scope, round: 1, callId: image.id, output: { assetId: 'paid-once' }, isError: false });
    replied.resolve(); await flush();
    expect(ipc.reply.mock.calls[1]).toEqual([{ ...scope, round: 1, callId: search.id, output: ['denied'], isError: true }]);
    ipc.send(roundFrame(2, last)); ipc.send(roundFrame(2, last));
    ipc.send(roundFrame(1, first)); ipc.send(toolFrame(1, image));
    ipc.native.resolve({ ...last, usage: { output_tokens: 8, input_tokens: 12 } });
    expect(await turn).toEqual(last);
    expect(ipc.onRound).toHaveBeenCalledTimes(2); expect(ipc.onRound).toHaveBeenLastCalledWith(last, 2);
    expect(ipc.onTool).toHaveBeenCalledTimes(2); expect(ipc.reply).toHaveBeenCalledTimes(2);
    expect(invocations('agent_ack_wallet_task')).toEqual([{ requestId }, { requestId: last.requestId }]);
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['desktop_dsh_turn', 'agent_ack_wallet_task', 'desktop_dsh_tool_result', 'desktop_dsh_tool_result', 'agent_ack_wallet_task']);
  });

  it('settles a text round once and waits for its accepted supplement even when the final invoke arrives first', async () => {
    const ipc = simulatedIpc();
    const onSteering = vi.fn();
    const turn = ipc.start({ onSteering });
    const first = { ...roundFrame(1, receipt(requestId)), continueWithSteering: true };
    const final = receipt('supplement-reply');
    ipc.native.resolve(final);
    await flush();
    ipc.send(first);
    ipc.send(first);
    ipc.send({ type: 'steering', ...scope, round: 2, ids: ['addendum'] });
    ipc.send(roundFrame(2, final));
    expect(await turn).toEqual(final);
    expect(onSteering).toHaveBeenCalledExactlyOnceWith(['addendum'], 2);
    expect(ipc.onRound.mock.calls.map(([r, n]) => [r.requestId, n])).toEqual([[requestId, 1], [final.requestId, 2]]);
    expect(ipc.ack).toHaveBeenCalledTimes(2);
    expect(ipc.onTool).not.toHaveBeenCalled();
  });

  it('checks a new host restriction against the whole paid batch after steering', async () => {
    const ipc = simulatedIpc();
    const web = { ...search, name: 'web_search' };
    const tools = [...request.tools, { type: 'function', function: { name: web.name, parameters: { type: 'object' } } }];
    let online = true;
    const turn = ipc.start({ request: { ...request, tools }, onSteering: () => { online = false; },
      isToolEnabled: name => name !== web.name || online });
    ipc.send({ ...roundFrame(1, receipt(requestId)), continueWithSteering: true });
    ipc.send({ type: 'steering', ...scope, round: 2, ids: ['offline-addendum'] });
    ipc.send(roundFrame(2, receipt('next', image, web)));
    ipc.send(toolFrame(2, image));
    await expect(turn).rejects.toThrow('（web_search）');
    expect(ipc.ack).toHaveBeenCalledTimes(2);
    expect(ipc.onTool).not.toHaveBeenCalled();
    expect(ipc.reply).not.toHaveBeenCalled();
  });

  it('identifies the stage and field without exposing malformed provider data', async () => {
    const ipc = simulatedIpc();
    const turn = ipc.start();
    ipc.send({ ...roundFrame(1, receipt(requestId)), result: { ...receipt(requestId), usage: 'private diagnostic' } });
    await expect(turn).rejects.toThrow(/^DSH turn: 第 1 轮模型回执：模型回执的用量字段格式异常$/);
    expect(ipc.ack).not.toHaveBeenCalled();
  });

  it('rejects a continuation without a native steering receipt', async () => {
    const ipc = simulatedIpc();
    const turn = ipc.start({ onSteering: vi.fn() });
    ipc.send({ ...roundFrame(1, receipt(requestId)), continueWithSteering: true });
    ipc.send(roundFrame(2, receipt('unexpected', image)));
    await expect(turn).rejects.toThrow('missing steering receipt');
    expect(ipc.onTool).not.toHaveBeenCalled();
  });

  it('passes a serializable Tauri Channel and respects its packet order, not native arrival order', async () => {
    const ipc = simulatedIpc(); const turn = ipc.start();
    const envelope = invocations('desktop_dsh_turn')[0];
    expect(envelope.events).toBeInstanceOf(Channel);
    expect(JSON.parse(JSON.stringify(envelope)).events).toBe(`__CHANNEL__:${envelope.events.id}`);
    ipc.packet(1, toolFrame(1, image));
    expect(ipc.onTool).not.toHaveBeenCalled();
    ipc.packet(0, roundFrame(1, receipt(requestId, image))); await flush();
    expect(ipc.onTool).toHaveBeenCalledOnce(); expect(ipc.reply).toHaveBeenCalledOnce();
    const last = receipt('final-native-id'); ipc.packet(2, roundFrame(2, last)); ipc.native.resolve(last);
    expect(await turn).toEqual(last);
  });

  it('waits for the final Channel receipt if the invoke returns first, and handles serde nulls', async () => {
    const ipc = simulatedIpc();
    const result = { requestId, content: 'finished', reasoning: '', toolCalls: [], usage: null, finishReason: null };
    const turn = ipc.start();
    ipc.native.resolve(result); await flush();
    expect(ipc.ack).not.toHaveBeenCalled(); expect(ipc.onRound).not.toHaveBeenCalled();
    ipc.send({ type: 'round', requestId, round: 1, result });
    const normalized = { requestId, content: 'finished', reasoning: '', toolCalls: [] };
    expect(await turn).toEqual(normalized);
    expect(ipc.onRound).toHaveBeenCalledExactlyOnceWith(normalized, 1);
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
    ipc.send(roundFrame(2, receipt('late')));
    expect(ipc.onRound).toHaveBeenCalledTimes(1);
  });

  it('retains inline image protection, the selected model and default stream; does not retry a failed native turn', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ipc = simulatedIpc();
    const url = `data:image/png;base64,${'A'.repeat(Math.ceil((MAX_INLINE_VISION_BYTES + 2) * 4 / 3))}`;
    const turn = ipc.start({ request: { ...request, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }] } });
    expect(invocations('desktop_dsh_turn')[0].request).toMatchObject({ requestId, model: request.model, usageContext: 'chat', stream: true,
      messages: [{ role: 'user', content: [{ type: 'text', text: expect.any(String) }] }] });
    ipc.native.reject('HTTP 503 connection reset');
    await expect(turn).rejects.toThrow('503');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('preserves the /compact system_internal usage classification and acknowledges its actual receipt once', async () => {
    const ipc = simulatedIpc();
    const compact: DshTurnRequest = { ...request, requestId: 'chat-summary-01', usageContext: 'system_internal', stream: false, tools: [] };
    const turn = ipc.start({ request: compact }); const result = receipt(compact.requestId);
    expect(invocations('desktop_dsh_turn')[0].request).toEqual(compact);
    ipc.send({ type: 'round', requestId: compact.requestId, round: 1, result }); ipc.native.resolve(result);
    expect(await turn).toEqual(result); expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId: compact.requestId });
  });

  it('rejects other usage classifications before invoking native code', async () => {
    const ipc = simulatedIpc();
    await expect(ipc.start({ request: { ...request, usageContext: 'workflow' } as unknown as DshTurnRequest })).rejects.toThrow(/invalid turn scope/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps the native wallet limit of 100 tool schemas before submission', async () => {
    const ipc = simulatedIpc();
    const tools = Array.from({ length: 101 }, (_, i) => ({ type: 'function', function: { name: 'tool_' + i } }));
    await expect(ipc.start({ request: { ...request, tools } })).rejects.toThrow(/tool count/);
    expect(invoke).not.toHaveBeenCalled();
    const turn = ipc.start({ request: { ...request, tools: tools.slice(0, 100) } });
    const final = receipt(requestId);
    ipc.send(roundFrame(1, final)); ipc.native.resolve(final);
    expect(await turn).toEqual(final);
  });

  it.each(['canvas_text_agent', 'prompt_optimization'] as const)('preserves tool-free %s billing and requires an accepted native receipt for ACK', async usageContext => {
    const ipc = simulatedIpc();
    const id = usageContext === 'canvas_text_agent' ? 'canvas_text_agent_fixture' : 'prompt-optimize-fixture';
    const internal: DshTurnRequest = { ...request, requestId: id, usageContext, tools: [], stream: false };
    await expect(ipc.start({ request: { ...internal, tools: request.tools } })).rejects.toThrow(/tool count/);
    expect(invoke).not.toHaveBeenCalled();
    const turn = ipc.start({ request: internal });
    expect(invocations('desktop_dsh_turn')[0].request).toEqual(internal);
    const result = receipt(internal.requestId);
    ipc.send({ type: 'round', requestId: internal.requestId, round: 1, result });
    ipc.native.resolve(result);
    expect(await turn).toEqual(result);
    expect(ipc.onTool).not.toHaveBeenCalled();
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId: internal.requestId });
  });

  it.each([
    ['canvas_text_agent', true, 'image_url'], ['canvas_text_agent', false, 'text'], ['prompt_optimization', true, 'text'],
  ] as const)('protects inline images by default and preserves explicitly prepared canvas input (%s, %s)', async (usageContext, preservePreparedMessages, expectedType) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ipc = simulatedIpc();
    const url = 'data:image/png;base64,' + 'A'.repeat(Math.ceil((MAX_INLINE_VISION_BYTES + 3) * 4 / 3));
    const messages = [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }];
    const turn = ipc.start({ preservePreparedMessages, request: { ...request, tools: [], usageContext, messages } });
    const wire = invocations('desktop_dsh_turn')[0].request;
    expect(wire.messages[0].content[0].type).toBe(expectedType);
    if (expectedType === 'image_url') expect(wire.messages[0].content[0].image_url.url === url).toBe(true);
    expect(wire).not.toHaveProperty('preservePreparedMessages');
    const result = receipt(requestId);
    ipc.send(roundFrame(1, result)); ipc.native.resolve(result);
    await turn;
  });

  it('keeps the IPC byte limit on prepared canvas messages', async () => {
    const ipc = simulatedIpc();
    await expect(ipc.start({ preservePreparedMessages: true, request: { ...request, usageContext: 'canvas_text_agent', tools: [],
      messages: [{ role: 'user', content: 'x'.repeat(32 * 1024 * 1024) }] } })).rejects.toThrow(/IPC limit/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('rejects a concurrent duplicate without sending a second request or cancelling the original', async () => {
    const ipc = simulatedIpc(); const turn = ipc.start();
    await expect(ipc.start()).rejects.toThrow(/already active/);
    const result = receipt(requestId);
    ipc.send(roundFrame(1, result)); ipc.native.resolve(result);
    expect(await turn).toEqual(result);
    expect(invocations('desktop_dsh_turn')).toHaveLength(1); expect(ipc.cancel).not.toHaveBeenCalled();
  });

  it('forwards only the DSH request contract and never retries wallet rejection on another route', async () => {
    const ipc = simulatedIpc();
    // Extra properties on a JS caller must not select an endpoint or credential source.
    const input = { ...request, apiProvider: 'external', apiCredentialSource: 'custom', apiBaseUrl: 'https://example.invalid', apiKey: 'fixture-only' };
    const turn = ipc.start({ request: input });
    expect(invocations('desktop_dsh_turn')[0].request).toEqual({ ...request, stream: true });
    ipc.native.reject(new Error('wallet request rejected'));
    await expect(turn).rejects.toThrow(/wallet request rejected/);
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['desktop_dsh_turn']);
    expect(ipc.ack).not.toHaveBeenCalled();
  });

  it('does not discard an accepted answer when the legacy best-effort wallet cleanup rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ipc = simulatedIpc(); const result = receipt(requestId);
    ipc.ack.mockRejectedValueOnce(new Error('wallet state unavailable'));
    const turn = ipc.start(); ipc.send(roundFrame(1, result)); ipc.native.resolve(result);
    expect(await turn).toEqual(result); expect(ipc.ack).toHaveBeenCalledTimes(1); expect(warn).toHaveBeenCalledOnce();
  });
});

describe('DSH receipt validation', () => {
  it.each([
    ['JSON text rather than a Channel object', JSON.stringify(roundFrame(1, receipt(requestId)))],
    ['another turn', { ...roundFrame(1, receipt(requestId)), requestId: 'foreign' }],
    ['another conversation', { ...roundFrame(1, receipt(requestId)), conversationId: 'foreign' }],
    ['a skipped round', roundFrame(2, receipt('follow-up'))],
    ['a non-integer round', roundFrame(1.5, receipt(requestId))],
    ['a fictitious first receipt ID', roundFrame(1, receipt('fake-wallet-id'))],
    ['worker tool before its receipt', toolFrame(1, image)],
    ['an unknown frame', { type: 'done', requestId, round: 1 }],
    ['malformed receipt', { type: 'round', requestId, round: 1, result: { requestId, content: '', toolCalls: null } }],
  ])('rejects %s without an ack, callback or reply', async (_label, frame) => {
    const ipc = simulatedIpc(); const turn = ipc.start(); ipc.send(frame);
    await expect(turn).rejects.toThrow(/DSH turn/);
    expect(ipc.cancel).toHaveBeenCalledExactlyOnceWith(scope);
    expect(ipc.onRound).not.toHaveBeenCalled(); expect(ipc.onTool).not.toHaveBeenCalled();
    expect(ipc.ack).not.toHaveBeenCalled(); expect(ipc.reply).not.toHaveBeenCalled();
  });

  it.each([
    ['an unoffered tool', receipt(requestId, { ...image, name: 'unoffered' })],
    ['duplicate call IDs', receipt(requestId, image, image)],
    ['arguments that are not an object', receipt(requestId, { ...image, arguments: 'null' })],
    ['invalid JSON arguments', receipt(requestId, { ...image, arguments: '{' })],
  ])('persists and acks a real settlement but never executes %s', async (_label, value) => {
    const ipc = simulatedIpc(); const turn = ipc.start(); ipc.send(roundFrame(1, value)); ipc.send(toolFrame(1, value.toolCalls[0]));
    await expect(turn).rejects.toThrow();
    expect(ipc.onRound).toHaveBeenCalledExactlyOnceWith(value, 1); expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
    expect(ipc.onTool).not.toHaveBeenCalled(); expect(ipc.reply).not.toHaveBeenCalled(); expect(ipc.cancel).toHaveBeenCalledExactlyOnceWith(scope);
  });

  it.each([
    ['different arguments, even for the same function and call ID', { ...toolFrame(1, image), arguments: '{ "prompt": "茶杯" }' }],
    ['different name, even if also offered', { ...toolFrame(1, image), name: search.name }],
    ['different call ID', { ...toolFrame(1, image), callId: 'forged-call' }],
    ['different tool round', toolFrame(2, image)],
    ['a round with changed contents replayed', roundFrame(1, { ...receipt(requestId, image), content: 'forged' })],
    ['missing the previous tool result', roundFrame(2, receipt('native-followup'))],
  ])('fails closed on %s', async (_label, frame) => {
    const ipc = simulatedIpc(); const turn = ipc.start();
    ipc.send(roundFrame(1, receipt(requestId, image))); ipc.send(frame);
    await expect(turn).rejects.toThrow(/DSH turn/);
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId }); expect(ipc.cancel).toHaveBeenCalledExactlyOnceWith(scope);
    expect(ipc.onTool).not.toHaveBeenCalled(); expect(ipc.reply).not.toHaveBeenCalled();
  });

  it.each([
    ['call ID', receipt('new-provider-id', image)], ['wallet receipt ID', receipt(requestId)],
  ])('does not reuse a %s on the following round', async (kind, next) => {
    const ipc = simulatedIpc(); const turn = ipc.start();
    ipc.send(roundFrame(1, receipt(requestId, image))); ipc.send(toolFrame(1, image)); ipc.send(roundFrame(2, next));
    await expect(turn).rejects.toThrow(/reused/);
    expect(ipc.onTool).toHaveBeenCalledTimes(1); expect(ipc.reply).toHaveBeenCalledTimes(1);
    // A new native model receipt still needs an ACK. A replay of the wallet ID does not.
    expect(invocations('agent_ack_wallet_task')).toEqual(kind === 'call ID' ? [{ requestId }, { requestId: next.requestId }] : [{ requestId }]);
  });

  it.each([
    ['usage', { usage: { output_tokens: 0 } }], ['ID', { requestId: 'fake-final' }], ['answer', { content: 'not native' }],
  ])('rejects an invoke result that disagrees with the accepted receipt on %s', async (_label, override) => {
    const ipc = simulatedIpc(); const turn = ipc.start(); const result = receipt(requestId);
    ipc.send(roundFrame(1, result)); ipc.native.resolve({ ...result, ...override });
    await expect(turn).rejects.toThrow(/does not match/);
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
  });

  it.each(['before delivery', 'during persistence'])('drains the real receipt when native rejects %s, but no tool may run', async timing => {
    const ipc = simulatedIpc(); const write = deferred(); ipc.onRound.mockReturnValueOnce(write.promise);
    const failed = new Error('worker closed after provider settled'); const result = receipt(requestId, image);
    const turn = ipc.start();
    if (timing === 'before delivery') { ipc.native.reject(failed); await flush(); }
    ipc.send(roundFrame(1, result)); ipc.send(toolFrame(1, image));
    if (timing === 'during persistence') { ipc.native.reject(failed); await flush(); }
    expect(ipc.ack).not.toHaveBeenCalled(); write.resolve();
    await expect(turn).rejects.toBe(failed);
    expect(ipc.onRound).toHaveBeenCalledExactlyOnceWith(result, 1);
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId }); expect(ipc.onTool).not.toHaveBeenCalled();
    expect(ipc.reply).not.toHaveBeenCalled(); expect(ipc.cancel).not.toHaveBeenCalled();
  });

  it('drains a final real receipt after Rust accepted a tool reply whose IPC promise never returned', async () => {
    const ipc = simulatedIpc(); ipc.reply.mockReturnValueOnce(deferred().promise);
    const turn = ipc.start(); const last = receipt('last-native-wallet-id');
    ipc.send(roundFrame(1, receipt(requestId, image))); ipc.send(toolFrame(1, image)); await flush();
    expect(ipc.reply).toHaveBeenCalledOnce();
    ipc.send(roundFrame(2, last)); ipc.native.reject(new Error('worker died after last native result'));
    await expect(turn).rejects.toThrow(/worker died/);
    expect(ipc.onTool).toHaveBeenCalledOnce(); expect(ipc.onRound).toHaveBeenLastCalledWith(last, 2);
    expect(invocations('agent_ack_wallet_task')).toEqual([{ requestId }, { requestId: last.requestId }]);
  });

  it('cannot finish or ack from the invoke alone; missing Channel delivery times out', async () => {
    vi.useFakeTimers(); const ipc = simulatedIpc(); const turn = ipc.start();
    const failed = expect(turn).rejects.toThrow(/missing final round receipt/);
    ipc.native.resolve(receipt('untrusted-final')); await vi.advanceTimersByTimeAsync(15_000); await failed;
    expect(ipc.onRound).not.toHaveBeenCalled(); expect(ipc.ack).not.toHaveBeenCalled();
  });
});

describe('DSH free product completion', () => {
  const finishCall = { id: 'finish', name: 'finish_task', arguments: '{"summary":"model suggestion"}' };
  const summary = '  实际保存了一个文件。\n';
  const productRequest = { ...request, tools: [...request.tools, { type: 'function', function: { name: 'finish_task' } }] };
  const marker = (round = 1) => ({ type: 'local_done', ...scope, round, summary });
  const product = (id = requestId) => ({ completionSource: 'product', requestId: id, toolCalls: [], content: summary });
  const setup = () => {
    const ipc = simulatedIpc();
    ipc.onTool.mockResolvedValue({ isError: false, output: { summary } });
    const start = (signal?: AbortSignal) => ipc.start({ request: productRequest, signal });
    const round = (n = 1, id = requestId, calls = [finishCall]) => {
      ipc.send(roundFrame(n, receipt(id, ...calls)));
      for (const call of calls) ipc.send(toolFrame(n, call));
    };
    return { ...ipc, start, round };
  };

  it.each(['command first', 'channel first'])('requires both final messages (%s) and only ACKs the actual paid receipts', async order => {
    const ipc = setup(); const turn = ipc.start();
    const done = vi.fn(); void turn.then(done);
    ipc.round(1, requestId, [image]); await flush();
    const provider = 'opaque-second-provider-receipt';
    ipc.round(2, provider, [search, finishCall]); await flush();
    if (order === 'command first') ipc.native.resolve(product(provider));
    else ipc.send(marker(2));
    await flush(); expect(done).not.toHaveBeenCalled();
    ipc.send(marker(2)); ipc.send(marker(2)); ipc.native.resolve(product(provider));
    expect(await turn).toEqual(product(provider));
    expect(ipc.onTool).toHaveBeenCalledTimes(3);
    expect(ipc.reply).toHaveBeenCalledTimes(3);
    expect(ipc.onRound).toHaveBeenCalledTimes(2);
    expect(invocations('agent_ack_wallet_task')).toEqual([{ requestId }, { requestId: provider }]);
  });

  it('checks the dispatched JSON before accepting synchronous native completion, even if the callback mutates its arguments', async () => {
    const ipc = setup(); const handoff = deferred();
    const output = { summary };
    ipc.onTool.mockImplementation(async call => { call.callId = 'mutated'; call.name = 'other'; return { isError: false, output }; });
    ipc.reply.mockImplementation(args => {
      expect(args).toMatchObject({ callId: finishCall.id, output: { summary } });
      output.summary = 'changed after dispatch';
      ipc.send(marker()); ipc.native.resolve(product());
      return handoff.promise;
    });
    const turn = ipc.start(); const done = vi.fn(); void turn.then(done);
    ipc.round(); await flush(); expect(done).not.toHaveBeenCalled();
    handoff.resolve(); expect(await turn).toEqual(product());
    expect(ipc.onRound).toHaveBeenCalledOnce(); expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
  });

  it.each(['round callback', 'tool callback', 'premature command'])('cannot preschedule a free result during %s', async point => {
    const ipc = setup(); const tool = deferred<DshToolResult>(); const write = deferred();
    if (point === 'round callback') ipc.onRound.mockReturnValue(write.promise);
    ipc.onTool.mockReturnValue(tool.promise);
    const turn = ipc.start(); ipc.round(); await flush();
    if (point === 'premature command') ipc.native.resolve(product()); else ipc.send(marker());
    await expect(turn).rejects.toThrow(/product completion|local_done/);
    write.resolve(); tool.resolve({ isError: false, output: { summary } }); await flush();
    expect(ipc.reply).not.toHaveBeenCalled(); expect(ipc.cancel).toHaveBeenCalledOnce();
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
  });

  it.each([
    ['another tool', [image], false], ['a failed finish_task', [finishCall], true],
  ] as const)('rejects a local_done based on %s even if its output contains the same summary', async (_case, calls, isError) => {
    const ipc = setup(); ipc.onTool.mockResolvedValue({ output: { summary }, isError });
    const turn = ipc.start(); ipc.round(1, requestId, [...calls]); await flush();
    ipc.send(marker()); await expect(turn).rejects.toThrow(/local_done/);
    expect(ipc.reply).toHaveBeenCalledOnce(); expect(ipc.onRound).toHaveBeenCalledOnce(); expect(ipc.ack).toHaveBeenCalledOnce();
  });

  it.each([
    ['finish not last', [finishCall, image]], ['unreplied preceding tool', [image, finishCall]],
  ] as const)('cannot dispatch an out-of-order finish_task (%s)', async (_case, calls) => {
    const ipc = setup(); const turn = ipc.start();
    ipc.send(roundFrame(1, receipt(requestId, ...calls))); ipc.send(toolFrame(1, finishCall));
    await expect(turn).rejects.toThrow(/finish_task/);
    expect(ipc.onTool).not.toHaveBeenCalled(); expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
  });

  it.each([
    { summary: 'model suggestion' }, { summary: summary.trim() }, { summary: 42 },
    { round: 2 }, { requestId: 'other turn' }, { conversationId: 'other conversation' }, { usage: {} },
  ])('rejects a forged local_done %j', async mismatch => {
    const ipc = setup(); const turn = ipc.start(); ipc.round(); await flush();
    ipc.send({ ...marker(), ...mismatch });
    await expect(turn).rejects.toThrow(); expect(ipc.ack).toHaveBeenCalledOnce(); expect(ipc.onRound).toHaveBeenCalledOnce();
  });

  it.each([
    { requestId: 'invented' }, { content: summary.trim() }, { toolCalls: [finishCall] }, { usage: {} },
    { usage: null }, { completionSource: 'unrecognized' }, { completionSource: undefined },
  ])('rejects a mismatched product return %j', async mismatch => {
    const ipc = setup(); const turn = ipc.start(); ipc.round(); await flush();
    ipc.send(marker()); ipc.native.resolve({ ...product(), ...mismatch });
    await expect(turn).rejects.toThrow();
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId }); expect(ipc.onRound).toHaveBeenCalledOnce();
  });

  it.each(['missing local_done', 'missing return'])('times out on %s and ignores its late arrival', async missing => {
    vi.useFakeTimers(); const ipc = setup(); const turn = ipc.start(); ipc.round();
    await vi.advanceTimersByTimeAsync(0);
    const failed = expect(turn).rejects.toThrow(/missing/);
    if (missing === 'missing return') ipc.send(marker()); else ipc.native.resolve(product());
    await vi.advanceTimersByTimeAsync(11_000); await failed;
    ipc.native.resolve(product()); ipc.send(marker());
    expect(ipc.onRound).toHaveBeenCalledOnce(); expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
  });

  it.each(['empty', 'invisible', 'oversized', 'extra fields'])('rejects %s finish output before handoff', async form => {
    const ipc = setup();
    const output = form === 'extra fields' ? { summary, usage: {} } :
      { summary: form === 'oversized' ? '界'.repeat(11_000) : form === 'invisible' ? '\u200B\u0085' : '' };
    ipc.onTool.mockResolvedValue({ output, isError: false });
    const turn = ipc.start(); ipc.round(); await expect(turn).rejects.toThrow(/finish_task output/);
    expect(ipc.reply).not.toHaveBeenCalled(); expect(ipc.ack).toHaveBeenCalledOnce();
  });

  it('rejects a synthetic product round without persistence or wallet ACK', async () => {
    const ipc = setup(); const turn = ipc.start();
    ipc.send({ type: 'round', requestId, round: 1, result: product() });
    await expect(turn).rejects.toThrow(); expect(ipc.onRound).not.toHaveBeenCalled(); expect(ipc.ack).not.toHaveBeenCalled();
  });

  it('rejects a new purported paid round after finish_task without acknowledging it', async () => {
    const ipc = setup(); const turn = ipc.start(); ipc.round(); await flush();
    ipc.send(roundFrame(2, receipt('fictitious-final-id')));
    await expect(turn).rejects.toThrow(); expect(ipc.onRound).toHaveBeenCalledOnce(); expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
  });

  it('revokes a verified marker when interrupted before the final command response', async () => {
    const ipc = setup(); const c = new AbortController(); const turn = ipc.start(c.signal); ipc.round(); await flush();
    ipc.send(marker()); c.abort(); ipc.native.resolve(product());
    await expect(turn).rejects.toMatchObject({ name: 'AbortError' });
    expect(ipc.ack).toHaveBeenCalledOnce(); expect(ipc.onRound).toHaveBeenCalledOnce();
  });

  it('preserves legacy untagged model completions with status after an unsuccessful finish_task', async () => {
    const ipc = setup(); ipc.onTool.mockResolvedValueOnce({ output: { summary }, isError: true });
    const turn = ipc.start(); ipc.round(); await flush();
    const last = receipt('paid-explanation');
    const legacy = { ...last, status: 'completed' };
    ipc.send(roundFrame(2, legacy)); ipc.native.resolve(legacy);
    expect(await turn).toEqual(last); expect(ipc.onRound).toHaveBeenCalledTimes(2);
    expect(invocations('agent_ack_wallet_task')).toEqual([{ requestId }, { requestId: last.requestId }]);
  });

  it('rejects a finish handoff failure even if local_done and the product return crossed it', async () => {
    const ipc = setup(); const handoff = deferred();
    ipc.reply.mockReturnValueOnce(handoff.promise);
    const turn = ipc.start(); ipc.round(); await flush(); ipc.send(marker()); ipc.native.resolve(product());
    await flush(); handoff.reject(new Error('finish handoff failed'));
    await expect(turn).rejects.toThrow(/finish handoff failed/);
    expect(ipc.reply).toHaveBeenCalledOnce(); expect(ipc.ack).toHaveBeenCalledOnce();
  });

  it('only offers product completion for chat requests', async () => {
    const ipc = simulatedIpc();
    await expect(ipc.start({ request: { ...productRequest, usageContext: 'system_internal' } })).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('can finish on the sixteenth actual model receipt without buying a seventeenth', async () => {
    const ipc = setup(); const turn = ipc.start();
    for (let n = 1; n < 16; n++) {
      ipc.round(n, n === 1 ? requestId : 'paid-' + n, [{ ...search, id: 'search-' + n }]);
      await flush();
    }
    ipc.round(16, 'paid-16'); await flush();
    ipc.send(marker(16)); ipc.native.resolve(product('paid-16'));
    expect(await turn).toEqual(product('paid-16'));
    expect(ipc.onRound).toHaveBeenCalledTimes(16); expect(ipc.ack).toHaveBeenCalledTimes(16);
  });
});

describe('DSH transient Rhino observation images', () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mNgYPgPAAEDAQA2dBFAAAAAAElFTkSuQmCC';
  const jpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCOALiMf//Z';
  const webp = 'data:image/webp;base64,UklGRjoAAABXRUJQVlA4IC4AAACQAQCdASoBAAEAAUAmJaACdLoAA5gA/vtV4/+lwf/S4P/pcH/pcH8bss4bpAAA';
  const metadata = { source: 'rhino', documentId: 12, viewportImageCount: 1 };
  const capture = { id: 'viewport', name: 'rhino_review_viewport', arguments: '{}' };
  const schema = (name: string) => ({ type: 'function', function: { name } });
  const start = (ipc: ReturnType<typeof simulatedIpc>, call = capture) =>
    ipc.start({ request: { ...request, tools: [schema(call.name)] } });
  const sendTool = (ipc: ReturnType<typeof simulatedIpc>, call = capture, round = 1) => {
    ipc.send(roundFrame(round, receipt(round === 1 ? requestId : 'provider-' + round, call)));
    ipc.send(toolFrame(round, call));
  };

  it.each([
    ['rhino_review_viewport', [png, jpeg]], ['rhino_native_get_viewport_image', [webp]],
  ] as const)('hands off only fresh %s images in a scoped IPC reply and preserves the metadata receipt', async (name, images) => {
    const ipc = simulatedIpc(), call = { ...capture, name };
    const live = [...images];
    const output = { ...metadata, viewportImageCount: live.length };
    ipc.onTool.mockResolvedValueOnce({ output, isError: false, observationImages: live });
    const turn = start(ipc, call); sendTool(ipc, call); ipc.send(toolFrame(1, call)); await flush();
    live.length = 0;
    expect(ipc.reply).toHaveBeenCalledExactlyOnceWith({ ...scope, round: 1, callId: call.id, output, isError: false, observationImages: images });
    const final = receipt('next-model-actual-id');
    ipc.send(roundFrame(2, final)); ipc.native.resolve(final);
    expect(await turn).toEqual(final);
    expect(JSON.stringify(ipc.onRound.mock.calls)).not.toContain('data:image/');
    expect(invocations('agent_ack_wallet_task')).toEqual([{ requestId }, { requestId: final.requestId }]);
  });

  it.each([
    ['URL', 'https://example.org/snapshot.png'], ['path', 'C:/rhino/snapshot.png'], ['SVG', 'data:image/svg+xml;base64,PHN2Zy8+'],
    ['invalid base64', 'data:image/png;base64,===='], ['wrong signature', png.replace('image/png', 'image/jpeg')],
    ['non-image bytes', 'data:image/png;base64,UElYRUxT'], ['noncanonical padding', png + 'AB=='],
    ['oversized URI', png + 'A'.repeat(3_300_000)],
  ])('rejects %s on a successful real viewport tool before replying', async (_case, uri) => {
    const ipc = simulatedIpc();
    ipc.onTool.mockResolvedValueOnce({ output: metadata, isError: false, observationImages: [uri] });
    const turn = start(ipc); sendTool(ipc);
    await expect(turn).rejects.toThrow(/observation image/);
    expect(ipc.reply).not.toHaveBeenCalled(); expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
  });

  it.each(['search_assets', 'rhino_native_run_python', 'rhino_capture_viewport', 'rhino_review_viewport_alias', 'rhino_review_viewport'])('checks the original tool and successful outcome for %s', async name => {
    const ipc = simulatedIpc(), call = { ...capture, name };
    ipc.onTool.mockImplementation(async frame => {
      frame.name = capture.name;
      return { output: metadata, observationImages: [png], isError: name === capture.name };
    });
    const turn = start(ipc, call); sendTool(ipc, call);
    await expect(turn).rejects.toThrow(/successful Rhino/); expect(ipc.reply).not.toHaveBeenCalled();
  });

  it('sends an authorized desktop screenshot separately from the persisted metadata', async () => {
    const ipc = simulatedIpc();
    const args = { operation: 'screenshot', appId: 'fixture-app', windowId: '22' };
    const call = { ...capture, name: 'desktop_control', arguments: JSON.stringify(args) };
    const output = { source: 'desktop', appId: args.appId, windowId: args.windowId, screenshotCount: 1 };
    ipc.onTool.mockResolvedValueOnce({ output, isError: false, observationImages: [png] });
    const turn = start(ipc, call); sendTool(ipc, call); await flush();
    expect(ipc.reply).toHaveBeenCalledExactlyOnceWith({ ...scope, round: 1, callId: call.id, output,
      isError: false, observationImages: [png] });
    const final = receipt('desktop-next-model');
    ipc.send(roundFrame(2, final)); ipc.native.resolve(final);
    expect(await turn).toEqual(final);
    expect(JSON.stringify(ipc.onRound.mock.calls)).not.toContain('data:image/');
  });

  it.each([
    ['read operation', { operation: 'read', modelId: 'p' }, {}, png],
    ['different model', { operation: 'build', modelId: 'q', expectedRevision: 1 }, {}, png],
    ['wrong revision', { operation: 'build', modelId: 'p', expectedRevision: 2 }, {}, png],
    ['reused receipt', { operation: 'build', modelId: 'p', expectedRevision: 1 }, { reusedCompletedReceipt: true }, png],
    ['JPEG', { operation: 'build', modelId: 'p', expectedRevision: 1 }, {}, jpeg],
  ] as const)('rejects Forma preview with %s', async (_label, args, extra, image) => {
    const ipc = simulatedIpc(), call = { ...capture, name: 'create_forma_model', arguments: JSON.stringify(args) };
    ipc.onTool.mockResolvedValueOnce({ output: { source: 'forma-model', operation: 'build', modelId: 'p', revision: 2, imageCount: 1, ...extra },
      isError: false, observationImages: [image] });
    const turn = start(ipc, call); sendTool(ipc, call);
    await expect(turn).rejects.toThrow(/Forma build receipt|image type/);
    expect(ipc.reply).not.toHaveBeenCalled();
  });

  it.each([true, false])('only forwards Blender pixels with a matching render receipt (%s)', async valid => {
    const ipc = simulatedIpc();
    const call = { ...capture, name: 'blender_review_render' };
    const output = { source: 'blender-render', imageCount: 1, names: valid ? ['detail.png'] : [] };
    ipc.onTool.mockResolvedValueOnce({ output, isError: false, observationImages: [png] });
    const turn = start(ipc, call);
    sendTool(ipc, call);
    if (!valid) {
      await expect(turn).rejects.toThrow(/Blender render receipt/);
      expect(ipc.reply).not.toHaveBeenCalled();
      return;
    }
    await flush();
    expect(ipc.reply).toHaveBeenCalledExactlyOnceWith({ ...scope, round: 1, callId: call.id, output,
      isError: false, observationImages: [png] });
    const final = receipt('blender-next-model');
    ipc.send(roundFrame(2, final)); ipc.native.resolve(final);
    expect(await turn).toEqual(final);
  });

  it('rejects image injection from a native event before invoking the product tool', async () => {
    const ipc = simulatedIpc(); const turn = start(ipc); ipc.send(roundFrame(1, receipt(requestId, capture)));
    ipc.send({ ...toolFrame(1, capture), observationImages: [png] });
    await expect(turn).rejects.toThrow(); expect(ipc.onTool).not.toHaveBeenCalled(); expect(ipc.reply).not.toHaveBeenCalled();
  });

  it.each([
    { source: 'model' }, { documentId: '12' }, { documentId: -1 }, { viewportImageCount: 2 },
    { reusedCompletedReceipt: true }, { cancelled: true }, { transientRhinoImages: [] },
  ])('rejects an observation without matching fresh document metadata %j', async extra => {
    const ipc = simulatedIpc();
    ipc.onTool.mockResolvedValueOnce({ output: { ...metadata, ...extra }, isError: false, observationImages: [png] });
    const turn = start(ipc); sendTool(ipc); await expect(turn).rejects.toThrow(/fresh viewport receipt/);
    expect(ipc.reply).not.toHaveBeenCalled();
  });

  it('a native decode failure cannot authorize another model round or replay the capture', async () => {
    const ipc = simulatedIpc();
    ipc.onTool.mockResolvedValueOnce({ output: metadata, isError: false, observationImages: ['data:image/png;base64,iVBORw0KGgo='] });
    ipc.reply.mockRejectedValueOnce(new Error('invalid raster data'));
    const turn = start(ipc); sendTool(ipc);
    await expect(turn).rejects.toThrow(/invalid raster data/);
    ipc.send(toolFrame(1, capture)); ipc.send(roundFrame(2, receipt('late'))); await flush();
    expect(ipc.onTool).toHaveBeenCalledOnce(); expect(ipc.reply).toHaveBeenCalledOnce();
    expect(invocations('agent_ack_wallet_task')).toEqual([{ requestId }]);
  });

  it('discards pixels returned by a pending product callback after cancellation', async () => {
    const c = new AbortController(); const ipc = simulatedIpc(); const pending = deferred<DshToolResult>();
    ipc.onTool.mockReturnValueOnce(pending.promise);
    const turn = ipc.start({ request: { ...request, tools: [schema(capture.name)] }, signal: c.signal });
    sendTool(ipc); await flush(); expect(ipc.onTool).toHaveBeenCalledOnce();
    c.abort(); pending.resolve({ output: metadata, isError: false, observationImages: [png] });
    await expect(turn).rejects.toMatchObject({ name: 'AbortError' });
    expect(ipc.reply).not.toHaveBeenCalled(); expect(ipc.ack).toHaveBeenCalledOnce();
  });

  it('does not promote tool arguments or output properties into observation images', async () => {
    const ipc = simulatedIpc(); const call = { ...capture, arguments: JSON.stringify({ observationImages: [png] }) };
    const output = { note: 'ordinary JSON', observationImages: ['not a viewport'] };
    ipc.onTool.mockResolvedValueOnce({ output, isError: false });
    const turn = start(ipc, call); sendTool(ipc, call); await flush();
    expect(ipc.reply).toHaveBeenCalledExactlyOnceWith({ ...scope, round: 1, callId: call.id, output, isError: false });
    const final = receipt('legacy-final'); ipc.send(roundFrame(2, final)); ipc.native.resolve(final); await turn;
  });

  it.each(['per reply', 'total count', 'total bytes'])('enforces the %s observation budget before IPC', async limit => {
    const ipc = simulatedIpc(); const turn = start(ipc);
    // PNG signature plus enough valid base64 to exercise the ASCII wire-size boundary.
    const uri = limit === 'total bytes' ? png + 'A'.repeat(2_700_000) : png;
    const batches = limit === 'per reply' ? [[uri, uri, uri]] :
      limit === 'total count' ? [[uri, uri], [uri, uri], [uri, uri], [uri, uri], [uri]] : [[uri, uri], [uri]];
    const failed = expect(turn).rejects.toThrow(/observation image/);
    for (const [idx, observationImages] of batches.entries()) {
      ipc.onTool.mockResolvedValueOnce({ output: { ...metadata, viewportImageCount: observationImages.length }, isError: false, observationImages });
      sendTool(ipc, { ...capture, id: 'view-' + idx }, idx + 1);
      await flush();
    }
    await failed; expect(ipc.reply).toHaveBeenCalledTimes(batches.length - 1);
    expect(ipc.ack).toHaveBeenCalledTimes(batches.length);
  });
});

describe('DSH cancellation and transport failures', () => {
  it('does not submit or cancel a pre-aborted turn', async () => {
    const ipc = simulatedIpc(); const c = new AbortController(); c.abort();
    await expect(ipc.start({ signal: c.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([true, false])('aborts immediately; a crossed acceptance is acknowledged only if it persisted (%s)', async persistedAfterAbort => {
    const ipc = simulatedIpc(); const c = new AbortController(); const persisted = deferred();
    ipc.onRound.mockReturnValueOnce(persisted.promise); ipc.cancel.mockReturnValueOnce(deferred().promise);
    const turn = ipc.start({ signal: c.signal });
    ipc.send(roundFrame(1, receipt(requestId, image))); ipc.send(toolFrame(1, image));
    c.abort(); await expect(turn).rejects.toMatchObject({ name: 'AbortError' });
    ipc.native.reject(new Error('late rejection'));
    if (persistedAfterAbort) persisted.resolve(); else persisted.reject(new Error('unmounted before write'));
    ipc.send(toolFrame(1, image)); await flush();
    expect(invocations('agent_ack_wallet_task')).toEqual(persistedAfterAbort ? [{ requestId }] : []);
    expect(ipc.onTool).not.toHaveBeenCalled(); expect(ipc.reply).not.toHaveBeenCalled();
    expect(ipc.cancel).toHaveBeenCalledExactlyOnceWith(scope);
  });

  it('detaches on pagehide, and never sends or retries a late result of an already-started tool', async () => {
    const page = window;
    const ipc = simulatedIpc(); const c = new AbortController(); const tool = deferred<DshToolResult>();
    ipc.onTool.mockReturnValueOnce(tool.promise);
    const turn = ipc.start({ signal: c.signal }); ipc.send(roundFrame(1, receipt(requestId, image)));
    ipc.send(toolFrame(1, image)); ipc.send(toolFrame(1, image)); await flush();
    expect(ipc.onTool).toHaveBeenCalledOnce();
    page.dispatchEvent(new Event('pagehide')); c.abort(); await expect(turn).rejects.toMatchObject({ name: 'AbortError' });
    tool.resolve({ output: 'already generated', isError: false }); ipc.native.resolve(receipt('late')); await flush();
    expect(ipc.onTool).toHaveBeenCalledOnce(); expect(ipc.reply).not.toHaveBeenCalled(); expect(ipc.cancel).toHaveBeenCalledExactlyOnceWith(scope);
  });

  it('a rejected round leaves its real receipt recoverable and cancels pending tools', async () => {
    const ipc = simulatedIpc(); const error = new Error('could not persist'); ipc.onRound.mockRejectedValueOnce(error);
    const turn = ipc.start(); ipc.send(roundFrame(1, receipt(requestId, image))); ipc.send(toolFrame(1, image));
    await expect(turn).rejects.toBe(error); expect(ipc.ack).not.toHaveBeenCalled(); expect(ipc.onTool).not.toHaveBeenCalled();
    expect(ipc.cancel).toHaveBeenCalledExactlyOnceWith(scope);
  });

  it.each(['tool callback', 'tool reply IPC'])('cancels on rejected %s rather than retrying a possibly charged action', async point => {
    const ipc = simulatedIpc(); const error = new Error('effect outcome unknown');
    if (point === 'tool callback') ipc.onTool.mockRejectedValueOnce(error); else ipc.reply.mockRejectedValueOnce(error);
    const turn = ipc.start(); ipc.send(roundFrame(1, receipt(requestId, image))); ipc.send(toolFrame(1, image)); ipc.send(toolFrame(1, image));
    await expect(turn).rejects.toBe(error);
    expect(ipc.onTool).toHaveBeenCalledOnce(); expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
    expect(ipc.reply).toHaveBeenCalledTimes(point === 'tool callback' ? 0 : 1); expect(ipc.cancel).toHaveBeenCalledExactlyOnceWith(scope);
  });

  it.each([['unrepresentable', undefined], ['oversized UTF-8', '界'.repeat(800_000)]])('does not send %s tool output', async (_label, output) => {
    const ipc = simulatedIpc(); ipc.onTool.mockResolvedValueOnce({ output, isError: false });
    const turn = ipc.start(); ipc.send(roundFrame(1, receipt(requestId, image))); ipc.send(toolFrame(1, image));
    await expect(turn).rejects.toThrow(/tool output/); expect(ipc.reply).not.toHaveBeenCalled(); expect(ipc.cancel).toHaveBeenCalledOnce();
  });

  it.each([65, 130])('drains a burst of %i Responses tool calls in order and settles each receipt once', async count => {
    const ipc = simulatedIpc();
    const write = deferred();
    ipc.onRound.mockReturnValueOnce(write.promise);
    const calls = Array.from({ length: count }, (_, i) => ({ ...search, id: 'search-' + i, arguments: JSON.stringify({ query: String(i) }) }));
    const first = { ...receipt(requestId, ...calls), finishReason: 'completed' };
    const turn = ipc.start();
    ipc.send(roundFrame(1, first));
    ipc.send(roundFrame(1, first));
    for (const call of calls) ipc.send(toolFrame(1, call));
    ipc.send(toolFrame(1, calls[count - 1]));
    expect(ipc.onRound).toHaveBeenCalledExactlyOnceWith(first, 1);
    expect(ipc.ack).not.toHaveBeenCalled(); expect(ipc.onTool).not.toHaveBeenCalled();
    write.resolve();
    await vi.waitFor(() => expect(ipc.reply).toHaveBeenCalledTimes(count));
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
    expect(ipc.onTool.mock.calls.map(([call]) => call.callId)).toEqual(calls.map(call => call.id));
    expect(ipc.reply.mock.calls.map(([reply]) => reply.callId)).toEqual(calls.map(call => call.id));
    const final = receipt(requestId + '.dsh-r2');
    ipc.send(roundFrame(2, final)); ipc.native.resolve(final);
    await expect(turn).resolves.toEqual(final);
    expect(ipc.onRound).toHaveBeenCalledTimes(2);
    expect(ipc.ack.mock.calls.flat()).toEqual([{ requestId }, { requestId: final.requestId }]);
    expect(ipc.cancel).not.toHaveBeenCalled();
  });

  it('bounds queued events behind a stalled callback by their cumulative wire bytes', async () => {
    const ipc = simulatedIpc(); const paused = deferred(); ipc.onRound.mockReturnValueOnce(paused.promise);
    const turn = ipc.start(); ipc.send(roundFrame(1, receipt(requestId, image)));
    const frame = { ...toolFrame(1, image), arguments: 'x'.repeat(4 * 1024 * 1024 - 1024) };
    for (let i = 0; i < 17; i++) ipc.send(frame);
    await expect(turn).rejects.toThrow(/turn exceeds channel byte budget/); paused.reject(new Error('write cancelled')); await flush();
    expect(ipc.onTool).not.toHaveBeenCalled(); expect(ipc.ack).not.toHaveBeenCalled(); expect(ipc.cancel).toHaveBeenCalledOnce();
  });

  it('does not lose an accepted answer or send another ACK when the wallet cleanup IPC hangs', async () => {
    vi.useFakeTimers(); vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ipc = simulatedIpc(); ipc.ack.mockReturnValueOnce(deferred().promise);
    const turn = ipc.start(); const value = receipt(requestId); ipc.send(roundFrame(1, value)); ipc.native.resolve(value);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await turn).toEqual(value); expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
  });

  it('times out an ambiguous tool reply without resending the effect or the output', async () => {
    vi.useFakeTimers(); const ipc = simulatedIpc(); ipc.reply.mockReturnValueOnce(deferred().promise);
    const turn = ipc.start(); const failed = expect(turn).rejects.toThrow(/tool reply timed out/);
    ipc.send(roundFrame(1, receipt(requestId, image))); ipc.send(toolFrame(1, image)); ipc.send(toolFrame(1, image));
    await vi.advanceTimersByTimeAsync(20_000); await failed;
    expect(ipc.onTool).toHaveBeenCalledOnce(); expect(ipc.reply).toHaveBeenCalledOnce(); expect(ipc.cancel).toHaveBeenCalledExactlyOnceWith(scope);
  });

  it('settles on a hung native transport even without an AbortSignal', async () => {
    vi.useFakeTimers(); const ipc = simulatedIpc(); const turn = ipc.start();
    const failed = expect(turn).rejects.toThrow(/60 分钟运行上限/);
    await vi.runAllTimersAsync(); await failed;
    expect(ipc.cancel).toHaveBeenCalledExactlyOnceWith(scope); expect(invocations('desktop_dsh_turn')).toHaveLength(1);
  });
});

describe('native DSH child settlement', () => {
  const child = { id: 'delegated', name: 'subagent', arguments: '{"prompt":"Review the evidence","description":"Evidence review"}' };
  const delegatedRequest = { ...request, tools: [{ type: 'function', function: { name: child.name, parameters: { type: 'object' } } }] };
  const answer = receipt(requestId + '.dsh-r-child-1');
  const childFrame = { type: 'child_round', requestId, round: 1, callId: child.id, childName: 'reviewer', result: answer };

  it('acknowledges the exact child wallet receipt only after persistence and before parent completion', async () => {
    const ipc = simulatedIpc();
    const accepted = deferred();
    const onChildRound = vi.fn().mockImplementation(() => accepted.promise);
    const onLocalToolReceipt = vi.fn();
    ipc.onTool.mockResolvedValueOnce({ output: { dshLocalGrant: true }, isError: false });
    const turn = ipc.start({ request: delegatedRequest, onChildRound, onLocalToolReceipt });
    ipc.send(roundFrame(1, receipt(requestId, child)));
    ipc.send(toolFrame(1, child));
    ipc.send(childFrame);
    ipc.send({ type: 'local_tool', requestId, round: 1, callId: child.id, output: 'Child reviewed the evidence.', isError: false });
    const final = receipt(requestId + '.dsh-r2');
    ipc.send(roundFrame(2, final));
    await flush();
    expect(onChildRound).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ callId: child.id }), 'reviewer', answer);
    expect(ipc.ack).toHaveBeenCalledTimes(1);
    expect(onLocalToolReceipt).not.toHaveBeenCalled();
    accepted.resolve();
    await flush();
    ipc.native.resolve(final);
    await expect(turn).resolves.toEqual(final);
    expect(onLocalToolReceipt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ callId: child.id }), 'Child reviewed the evidence.', false);
    expect(ipc.ack.mock.calls.flat()).toEqual([{ requestId }, { requestId: answer.requestId }, { requestId: final.requestId }]);
  });

  it('does not accept or acknowledge a child receipt without a granted tool', async () => {
    const ipc = simulatedIpc();
    const onChildRound = vi.fn();
    const turn = ipc.start({ request: delegatedRequest, onChildRound, onLocalToolReceipt: vi.fn() });
    ipc.send(roundFrame(1, receipt(requestId, child)));
    ipc.send(childFrame);
    await expect(turn).rejects.toThrow('ungranted local tool receipt');
    expect(onChildRound).not.toHaveBeenCalled();
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
  });
});
