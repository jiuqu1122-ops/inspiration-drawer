import { Channel } from '@tauri-apps/api/core';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_INLINE_VISION_BYTES } from '../context/chatRequestSize';
import { composeRuntimeContext } from '../context/runtimeContextEngine';
import type { RuntimeContextManifest } from '../context/runtimeContextEngine';
import type { ChatProviderResult, ChatProviderToolCall } from './chatStream';
import { hashDshContextValue, runDshTurn, splitMcpObservation, type DshToolResult, type DshTurnOptions, type DshTurnRequest } from './dshTurnClient';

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
const providerId = (round: number) => round === 1 ? requestId : `${requestId}.dsh-r${round}`;
const retryFrame = (round = 1, retry = 1) => ({ type: 'provider_retry', requestId, round, retry: {
  source: 'dsh-native', code: 'UPSTREAM_RESULT_UNKNOWN', providerRequestId: providerId(round), taskId: `old-task-${round}`, queries: 6, retry,
} });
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
  const active = vi.fn().mockResolvedValue(true);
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
      case 'desktop_dsh_turn_active': return active(args);
      case 'agent_ack_wallet_task': return ack(args);
      default: throw new Error(`unexpected IPC: ${cmd}`);
    }
  });
  return {
    native, ack, reply, cancel, active, onRound, onTool,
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

describe('typed-json-v1 context provenance', () => {
  // Fixed values were independently encoded with Buffer.writeDoubleBE and Node createHash.
  // Keep these vectors identical to the Rust tests, including UTF-8 versus UTF-16 key order.
  it.each([
    ['null', null, '1b16b1df538ba12dc3f97edbb85caa7050d46c148134290feba80f8236c83db9'],
    ['true', true, 'e3b98a4da31a127d4bde6e43033f66ba274cab0eb7eb1c70ec41402bf6273dd8'],
    ['false', false, '252f10c83610ebca1a059c0bae8255eba2f95be4d1d7bcfa89d7248a82d9f111'],
    ['zero', 0, '019f76127757f5d29dd33fbdca211fdc0ece9b093995fdb2706a5a8805c0e2b9'],
    ['numbers', { finite: 1e21, small: 1e-7, negativeZero: -0 }, '10d3c9fc01afcfa4700e460da4d041fd54535d7d8d05fd4b194bc90904d81065'],
    ['unicode', { z: [null, true, false, -0, 1, 1e21, 1e-7, '中文😀'], '𐀀': { b: 2, a: 'x' }, '\uE000': 'private' }, '9bea58cab5c0057bb266ff12075c7bd99985e476810b6fa1f7ec513550737623'],
    ['numeric keys', { '10': 'ten', '2': 'two', a: '中文' }, 'a59cd057c8ad652deae4360631d3ccbf47aae090361d04e961833f42056f28b4'],
    ['padding 50', 'a'.repeat(50), 'e87e79bc1d922352707b3537c6e424cc2904604f5a78751965669143e992eaca'],
    ['padding 51', 'a'.repeat(51), 'd039a58a61adbc48ecce55ae2a8a735b225db9f6d9173985999ef528c117646c'],
    ['padding 59', 'a'.repeat(59), '70f6ae0e4ff36a4c3a2a00997ff6eb07a9f9229daf5ca9b9d8ef28df28fc268b'],
    ['padding 60', 'a'.repeat(60), 'd556b7f13dfbee29c6732e5143d8435cea199f2e54112ee1c78a1bee76666861'],
    ['multiple blocks', '文'.repeat(1000), 'f73ec6a3545a7d3cad16befd7f41cb3cf2609f9edfeceb082d931c93f20ec6c3'],
  ])('matches the independent typed-tree SHA-256 fixture for %s', (_name, value, hash) => {
    expect(hashDshContextValue(value)).toBe(hash);
  });

  it('uses actual JSON semantics before hashing and keeps types and array order distinct', () => {
    expect(hashDshContextValue([NaN, Infinity, undefined, { omitted: undefined, zero: -0 }]))
      .toBe(hashDshContextValue([null, null, null, { zero: 0 }]));
    expect(hashDshContextValue({ b: 2, a: 1 })).toBe(hashDshContextValue({ a: 1, b: 2 }));
    expect(hashDshContextValue(0)).not.toBe(hashDshContextValue('0'));
    expect(hashDshContextValue([0, 1])).not.toBe(hashDshContextValue([1, 0]));
    const cyclic: Record<string, unknown> = { private: 'must not leak' }; cyclic.self = cyclic;
    expect(() => hashDshContextValue(cyclic)).toThrow(/^DSH turn: invalid context hash input$/);
  });

  async function prepared(content: unknown = 'Continue the saved task') {
    const context = await composeRuntimeContext({ entries: [],
      latestUser: { source: { id: 'user-message', revision: 'r1', kind: 'conversation-log', trust: 'user' }, message: { role: 'user', content } },
      task: { source: { id: 'task-journal', revision: 'r1', kind: 'task-journal', trust: 'data' },
        state: { goals: ['Complete the task'], decisions: [], completed: [], failures: [], unfinished: [], nextSteps: [] } },
      budget: { maxTokens: 8_000 } });
    return { contextManifest: context.manifest, request: { ...request, messages: context.messages, tools: [] } };
  }

  it('sends immutable source provenance as a separate Native argument and leaves the wallet request clean', async () => {
    const options = await prepared(); const ipc = simulatedIpc();
    const initial = structuredClone(options.contextManifest), messages = structuredClone(options.request.messages);
    const turn = ipc.start({ ...options, expectedContextAccountKey: 'c'.repeat(64) });
    const wire = invocations('desktop_dsh_turn')[0];
    options.contextManifest.sources[0].source.revision = 'consumer mutation';
    expect(wire.contextManifest).toEqual({ version: 1, hashAlgorithm: 'typed-json-v1', initial,
      initialMessagesHash: hashDshContextValue(messages), protectedMessagesHash: hashDshContextValue(messages), protection: 'unchanged' });
    expect(wire.request).not.toHaveProperty('contextManifest'); expect(wire.request).not.toHaveProperty('initial');
    expect(wire.expectedContextAccountKey).toBe('c'.repeat(64)); expect(wire.request).not.toHaveProperty('expectedContextAccountKey');
    const final = receipt(requestId); ipc.send(roundFrame(1, final)); ipc.native.resolve(final); await turn;
  });

  it('rejects a raw or malformed context account binding before Native submission', async () => {
    const ipc = simulatedIpc();
    for (const key of ['raw-account-subject', 'A'.repeat(64), 'c'.repeat(63)]) {
      await expect(ipc.start({ expectedContextAccountKey: key })).rejects.toThrow('invalid context account binding');
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([false, true])('retains the original source hashes while recording actual image protection (prepared=%s)', async preserve => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const uri = 'data:image/png;base64,' + 'A'.repeat(Math.ceil((MAX_INLINE_VISION_BYTES + 12) / 3) * 4);
    const options = await prepared([{ type: 'image_url', image_url: { url: uri } }]);
    const initial = structuredClone(options.contextManifest), original = structuredClone(options.request.messages);
    const ipc = simulatedIpc();
    const turn = ipc.start({ ...options, preservePreparedMessages: preserve,
      request: { ...options.request, usageContext: preserve ? 'canvas_text_agent' : 'chat' } });
    const wire = invocations('desktop_dsh_turn')[0];
    expect(wire.contextManifest.initial).toEqual(initial);
    expect(wire.contextManifest.initialMessagesHash).toBe(hashDshContextValue(original));
    expect(wire.contextManifest.protectedMessagesHash).toBe(hashDshContextValue(wire.request.messages));
    expect(wire.contextManifest.protection).toBe(preserve ? 'unchanged' : 'inline-image-protection');
    expect(wire.request.messages.at(-1).content[0].type).toBe(preserve ? 'image_url' : 'text');
    if (!preserve) expect(wire.contextManifest.initialMessagesHash).not.toBe(wire.contextManifest.protectedMessagesHash);
    const final = receipt(requestId); ipc.send(roundFrame(1, final)); ipc.native.resolve(final); await turn;
  });

  it('rejects malformed or oversized provenance before Native submission without reserving the request ID', async () => {
    const options = await prepared(), ipc = simulatedIpc();
    await expect(ipc.start({ ...options, contextManifest: { ...options.contextManifest, version: 2 } as unknown as RuntimeContextManifest }))
      .rejects.toThrow('invalid context manifest');
    const large = { ...options.contextManifest, extra: 'x'.repeat(2 * 1024 * 1024) };
    await expect(ipc.start({ ...options, contextManifest: large })).rejects.toThrow('context manifest exceeds');
    expect(invocations('desktop_dsh_turn')).toHaveLength(0);
    const turn = ipc.start(options), final = receipt(requestId);
    ipc.send(roundFrame(1, final)); ipc.native.resolve(final); await turn;
  });
});

describe('DSH trusted read concurrency over the real Channel', () => {
  const read = (n: number) => ({ id: `read-${n}`, name: 'app_get_context', arguments: JSON.stringify({ section: n }) });
  const parallel = (call: ChatProviderToolCall) => ({ ...toolFrame(1, call), parallel: true });
  const withTools = (...calls: ChatProviderToolCall[]): DshTurnRequest => ({ ...request,
    tools: [...new Set(calls.map(call => call.name))].map(name => ({ type: 'function', function: { name, parameters: { type: 'object' } } })) });

  it('starts four reads, queues the fifth during reply IPC, retains out-of-order failures and waits before writes and finish', async () => {
    const ipc = simulatedIpc();
    const reads = Array.from({ length: 6 }, (_, n) => read(n));
    const finish = { id: 'finish-concurrent', name: 'finish_task', arguments: '{"summary":"Verified delivery"}' };
    const pending = reads.map(() => deferred<DshToolResult>());
    const handoff = deferred();
    let active = 0, peak = 0;
    ipc.reply.mockReturnValueOnce(handoff.promise);
    ipc.onTool.mockImplementation(call => {
      if (call.name === 'generate_image') return Promise.resolve({ output: { assetId: 'saved' }, isError: false });
      if (call.name === 'finish_task') return Promise.resolve({ output: { summary: 'Verified delivery' }, isError: false });
      active++; peak = Math.max(peak, active);
      return pending[Number(JSON.parse(call.arguments).section)].promise.finally(() => { active--; });
    });
    const calls = [...reads, image, finish];
    const turn = ipc.start({ request: withTools(...calls) });
    ipc.send(roundFrame(1, receipt(requestId, ...calls)));
    for (const call of reads) ipc.send(parallel(call));
    ipc.send(toolFrame(1, image)); ipc.send(toolFrame(1, finish));
    await flush();
    expect(ipc.onTool).toHaveBeenCalledTimes(4); expect(peak).toBe(4);
    pending[3].resolve({ output: 'four', isError: false }); await flush();
    expect(ipc.reply).toHaveBeenCalledExactlyOnceWith({ ...scope, round: 1, callId: reads[3].id, output: 'four', isError: false });
    expect(ipc.onTool).toHaveBeenCalledTimes(4); // Native may already have granted read five while the handoff is returning.
    handoff.resolve(); await flush(); expect(ipc.onTool).toHaveBeenCalledTimes(5);
    pending[1].resolve({ output: 'two', isError: false }); await flush(); expect(ipc.onTool).toHaveBeenCalledTimes(6);
    for (const n of [5, 2, 4]) pending[n].resolve({ output: `result-${n}`, isError: n === 2 });
    await flush(); expect(ipc.onTool).toHaveBeenCalledTimes(6);
    pending[0].resolve({ output: 'one', isError: false }); await flush();
    expect(peak).toBe(4);
    expect(ipc.onTool.mock.calls.map(([call]) => call.callId)).toEqual(calls.map(call => call.id));
    expect(ipc.reply.mock.calls.map(([reply]) => reply.callId)).toEqual([reads[3].id, reads[1].id, reads[5].id, reads[2].id, reads[4].id, reads[0].id, image.id, finish.id]);
    expect(ipc.reply.mock.calls.find(([reply]) => reply.callId === reads[2].id)?.[0]).toMatchObject({ output: 'result-2', isError: true });
    const product = { requestId, completionSource: 'product', content: 'Verified delivery', toolCalls: [] };
    ipc.send({ type: 'local_done', ...scope, round: 1, summary: 'Verified delivery' }); ipc.native.resolve(product);
    await expect(turn).resolves.toEqual(product);
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId }); expect(ipc.cancel).not.toHaveBeenCalled();
  });

  it('deduplicates active read grants and waits for every handoff before accepting the following round', async () => {
    const ipc = simulatedIpc(), calls = [read(0), read(1)];
    const first = deferred<DshToolResult>(), second = deferred<DshToolResult>(), handoff = deferred();
    ipc.onTool.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    ipc.reply.mockReturnValueOnce(handoff.promise);
    const turn = ipc.start({ request: withTools(...calls) });
    ipc.send(roundFrame(1, receipt(requestId, ...calls)));
    ipc.send(parallel(calls[0])); ipc.send(parallel(calls[0])); ipc.send(parallel(calls[1]));
    await flush(); expect(ipc.onTool).toHaveBeenCalledTimes(2);
    second.resolve({ output: 'second', isError: false }); first.resolve({ output: 'first', isError: true }); await flush();
    const final = receipt(requestId + '.dsh-r2'); ipc.send(roundFrame(2, final)); await flush();
    expect(ipc.onRound).toHaveBeenCalledTimes(1);
    handoff.resolve(); await flush(); ipc.native.resolve(final);
    await expect(turn).resolves.toEqual(final);
    expect(ipc.onRound).toHaveBeenCalledTimes(2); expect(ipc.reply).toHaveBeenCalledTimes(2);
  });

  it('uses Channel packet sequencing independently of out-of-order read completion', async () => {
    const ipc = simulatedIpc(), calls = [read(0), read(1)];
    const pending = [deferred<DshToolResult>(), deferred<DshToolResult>()];
    ipc.onTool.mockImplementation(call => pending[Number(JSON.parse(call.arguments).section)].promise);
    const turn = ipc.start({ request: withTools(...calls) });
    ipc.packet(2, parallel(calls[1])); ipc.packet(0, roundFrame(1, receipt(requestId, ...calls))); ipc.packet(1, parallel(calls[0]));
    await flush(); expect(ipc.onTool.mock.calls.map(([call]) => call.callId)).toEqual(calls.map(call => call.id));
    pending[1].resolve({ output: 'second', isError: false }); pending[0].resolve({ output: 'first', isError: false }); await flush();
    const final = receipt(requestId + '.dsh-r2'); ipc.packet(3, roundFrame(2, final)); ipc.native.resolve(final);
    await expect(turn).resolves.toEqual(final);
    expect(ipc.reply.mock.calls.map(([reply]) => reply.callId)).toEqual([calls[1].id, calls[0].id]);
  });

  it('cancels four active callbacks and never starts queued work or sends their late outcomes', async () => {
    const ipc = simulatedIpc(), c = new AbortController(), calls = Array.from({ length: 5 }, (_, n) => read(n));
    const pending = calls.map(() => deferred<DshToolResult>());
    ipc.onTool.mockImplementation(call => pending[Number(JSON.parse(call.arguments).section)].promise);
    const turn = ipc.start({ request: withTools(...calls), signal: c.signal });
    ipc.send(roundFrame(1, receipt(requestId, ...calls))); for (const call of calls) ipc.send(parallel(call));
    await flush(); expect(ipc.onTool).toHaveBeenCalledTimes(4);
    c.abort(); await expect(turn).rejects.toMatchObject({ name: 'AbortError' });
    for (const p of pending) p.resolve({ output: 'late read', isError: false }); await flush();
    expect(ipc.onTool).toHaveBeenCalledTimes(4); expect(ipc.reply).not.toHaveBeenCalled();
    expect(ipc.cancel).toHaveBeenCalledExactlyOnceWith(scope);
  });

  it.each(['generate_image', 'rhino_native_run_python', 'desktop_control', 'local_project', 'subagent', 'finish_task'])(
    'rejects a forged parallel marker on %s before its handler starts', async name => {
      const ipc = simulatedIpc(), call = { id: 'unsafe-parallel', name, arguments: name === 'finish_task' ? '{"summary":"done"}' : '{}' };
      const turn = ipc.start({ request: withTools(call) });
      ipc.send(roundFrame(1, receipt(requestId, call))); ipc.send(parallel(call));
      await expect(turn).rejects.toThrow('unapproved concurrent tool');
      expect(ipc.onTool).not.toHaveBeenCalled(); expect(ipc.reply).not.toHaveBeenCalled();
      expect(ipc.cancel).toHaveBeenCalledExactlyOnceWith(scope);
    });

  it.each(['prior_unknown', 'resource_blocked'] as const)('records a native %s skip once without invoking a product handler', async reason => {
    const ipc = simulatedIpc(), c = new AbortController(), call = { ...image, id: 'native-skipped' };
    const persisted = deferred();
    const onSkippedTool = vi.fn<NonNullable<DshTurnOptions['onSkippedTool']>>().mockImplementation(async copy => { copy.callId = 'consumer-mutated'; await persisted.promise; });
    const turn = ipc.start({ request: withTools(call), onSkippedTool, signal: c.signal });
    ipc.send(roundFrame(1, receipt(requestId, call)));
    const skip = { ...toolFrame(1, call), type: 'tool_skipped', reason };
    ipc.send(skip); ipc.send(skip); await flush();
    expect(onSkippedTool).toHaveBeenCalledOnce(); expect(ipc.onTool).not.toHaveBeenCalled(); expect(ipc.reply).not.toHaveBeenCalled();
    persisted.resolve(); await flush(); c.abort(); await expect(turn).rejects.toMatchObject({ name: 'AbortError' });
    expect(onSkippedTool).toHaveBeenCalledOnce();
  });

  it('does not copy an outcome marker from tool output into Native authority', async () => {
    const ipc = simulatedIpc(), call = read(0);
    ipc.onTool.mockResolvedValueOnce({ output: { outcome: 'unknown' }, isError: true });
    const turn = ipc.start({ request: withTools(call) });
    ipc.send(roundFrame(1, receipt(requestId, call))); ipc.send(parallel(call)); await flush();
    expect(ipc.reply).toHaveBeenCalledExactlyOnceWith({ ...scope, round: 1, callId: call.id, output: { outcome: 'unknown' }, isError: true });
    const final = receipt(requestId + '.dsh-r2'); ipc.send(roundFrame(2, final)); ipc.native.resolve(final); await turn;
  });
});

describe('DSH Channel turn', () => {
  const command = { id: 'native-command', name: 'run_command', arguments: '{"command":"python build.py","description":"Build document"}' };
  const commandRequest = (name = command.name): DshTurnRequest => ({ ...request,
    tools: [{ type: 'function', function: { name, parameters: { type: 'object' } } }] });

  it('admits only the next round after a durable Native provider retry without synthesizing a receipt or wallet ACK', async () => {
    const ipc = simulatedIpc(), turn = ipc.start();
    void turn.catch(() => {});
    ipc.send(retryFrame()); await flush();
    expect(ipc.onRound).not.toHaveBeenCalled(); expect(ipc.ack).not.toHaveBeenCalled();
    expect(ipc.onTool).not.toHaveBeenCalled(); expect(ipc.reply).not.toHaveBeenCalled();
    const final = receipt(providerId(2)); ipc.send(roundFrame(2, final)); ipc.native.resolve(final);
    await expect(turn).resolves.toEqual(final);
    expect(ipc.onRound).toHaveBeenCalledExactlyOnceWith(final, 2);
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId: providerId(2) });
    expect(invocations('desktop_dsh_turn')).toHaveLength(1); expect(ipc.cancel).not.toHaveBeenCalled();
  });

  it('accepts five consecutive durable provider retries and resets their counter after a successful tool round', async () => {
    const ipc = simulatedIpc(), turn = ipc.start();
    void turn.catch(() => {});
    for (let round = 1; round <= 5; round++) ipc.send(retryFrame(round, round));
    await flush(); expect(ipc.ack).not.toHaveBeenCalled();
    ipc.send(roundFrame(6, receipt(providerId(6), search))); ipc.send(toolFrame(6, search)); await flush();
    expect(ipc.onTool).toHaveBeenCalledExactlyOnceWith({ round: 6, callId: search.id, name: search.name, arguments: search.arguments });
    ipc.send(retryFrame(7, 1)); await flush();
    const final = receipt(providerId(8)); ipc.send(roundFrame(8, final)); ipc.native.resolve(final);
    await expect(turn).resolves.toEqual(final);
    expect(invocations('agent_ack_wallet_task')).toEqual([{ requestId: providerId(6) }, { requestId: providerId(8) }]);
    expect(ipc.onRound.mock.calls.map(([, round]) => round)).toEqual([6, 8]);
    expect(invocations('desktop_dsh_turn')).toHaveLength(1);
  });

  it('uses the first provider retry for a confirmed missing reference, acknowledging only a successful replacement', async () => {
    const ipc = simulatedIpc(), onProviderRetry = vi.fn(), turn = ipc.start({ onProviderRetry });
    const frame = retryFrame();
    ipc.send({ ...frame, retry: { ...frame.retry, code: 'CHAT_REFERENCE_MISSING', queries: 1 } });
    ipc.send(retryFrame(2, 2));
    const final = receipt(providerId(3));
    ipc.send(roundFrame(3, final)); ipc.native.resolve(final);
    await expect(turn).resolves.toEqual(final);
    expect(onProviderRetry.mock.calls).toEqual([[1, providerId(2), 'CHAT_REFERENCE_MISSING'], [2, providerId(3)]]);
    expect(ipc.onRound).toHaveBeenCalledExactlyOnceWith(final, 3);
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId: providerId(3) });
    expect(ipc.onTool).not.toHaveBeenCalled();
  });

  it('resumes a compacted step only after native input rejection proof, without acknowledging the failed attempt', async () => {
    const ipc = simulatedIpc(), onProviderRetry = vi.fn(), turn = ipc.start({ onProviderRetry });
    const frame = retryFrame();
    ipc.send({ ...frame, retry: { ...frame.retry, code: 'AGENT_INPUT_LIMIT', queries: 1 } });
    const final = receipt(providerId(2));
    ipc.send(roundFrame(2, final)); ipc.native.resolve(final);
    await expect(turn).resolves.toEqual(final);
    expect(onProviderRetry).toHaveBeenCalledExactlyOnceWith(1, providerId(2), 'AGENT_INPUT_LIMIT');
    expect(ipc.onRound).toHaveBeenCalledExactlyOnceWith(final, 2);
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId: providerId(2) });
    expect(ipc.onTool).not.toHaveBeenCalled();
  });

  it('rejects missing reference proof after any prior provider retry in this chain', async () => {
    const ipc = simulatedIpc(), onProviderRetry = vi.fn(), turn = ipc.start({ onProviderRetry });
    ipc.send(retryFrame());
    const frame = retryFrame(2, 2);
    ipc.send({ ...frame, retry: { ...frame.retry, code: 'CHAT_REFERENCE_MISSING', queries: 1 } });
    await expect(turn).rejects.toThrow(/invalid provider retry/);
    expect(onProviderRetry).toHaveBeenCalledExactlyOnceWith(1, providerId(2));
    expect(ipc.ack).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong source', { source: 'model' }], ['wrong code', { code: 'UPSTREAM_UNAVAILABLE' }],
    ['unknown result after a single lookup', { queries: 1 }],
    ['output limit is not input pressure', { code: 'AGENT_OUTPUT_LIMIT', queries: 1 }],
    ['input pressure without proof', { code: 'AGENT_INPUT_LIMIT', queries: 0 }],
    ['input pressure from model', { code: 'AGENT_INPUT_LIMIT', queries: 1, source: 'model' }],
    ['missing reference without proof', { code: 'CHAT_REFERENCE_MISSING', queries: 0 }],
    ['missing reference with six lookups', { code: 'CHAT_REFERENCE_MISSING', queries: 6 }],
    ['wrong missing-reference source', { code: 'CHAT_REFERENCE_MISSING', queries: 1, source: 'provider' }],
    ['extra data in missing-reference proof', { code: 'CHAT_REFERENCE_MISSING', queries: 1, image: 'data' }],
    ['wrong provider identity', { providerRequestId: 'unrelated-request' }], ['missing task identity', { taskId: '' }],
    ['oversized task identity', { taskId: 'x'.repeat(257) }], ['control character in identity', { taskId: 'task\n' }],
    ['oversized UTF-8 task identity', { taskId: 'é'.repeat(200) }],
    ['incomplete old-task checks', { queries: 5 }], ['non-numeric checks', { queries: '6' }],
    ['skipped retry number', { retry: 2 }], ['non-numeric retry', { retry: '1' }],
    ['extra authority field', { output: { ok: true } }],
  ])('rejects a provider retry with %s', async (_label, extra) => {
    const ipc = simulatedIpc(), turn = ipc.start(), frame = retryFrame();
    ipc.send({ ...frame, retry: { ...frame.retry, ...extra } });
    await expect(turn).rejects.toThrow(/invalid provider retry/);
    expect(ipc.onRound).not.toHaveBeenCalled(); expect(ipc.ack).not.toHaveBeenCalled(); expect(ipc.onTool).not.toHaveBeenCalled();
  });

  it.each(['duplicate', 'sixth', 'reused task', 'skipped failed round', 'late old receipt', 'uncontrolled round jump', 'unreceipted tool'] as const)('fails closed on a %s provider retry chain', async kind => {
    const ipc = simulatedIpc(), turn = ipc.start();
    if (kind === 'uncontrolled round jump') ipc.send(roundFrame(2, receipt(providerId(2))));
    else if (kind === 'skipped failed round') ipc.send(retryFrame(2, 1));
    else {
      ipc.send(retryFrame());
      if (kind === 'sixth') for (let round = 2; round <= 6; round++) ipc.send(retryFrame(round, round));
      else if (kind === 'duplicate') ipc.send(retryFrame());
      else if (kind === 'reused task') { const next = retryFrame(2, 2); next.retry.taskId = retryFrame().retry.taskId; ipc.send(next); }
      else if (kind === 'late old receipt') ipc.send(roundFrame(1, receipt(requestId)));
      else if (kind === 'unreceipted tool') ipc.send(toolFrame(1, image));
    }
    await expect(turn).rejects.toThrow(/DSH turn/);
    expect(ipc.onRound).not.toHaveBeenCalled(); expect(ipc.ack).not.toHaveBeenCalled(); expect(ipc.onTool).not.toHaveBeenCalled();
    expect(invocations('desktop_dsh_turn')).toHaveLength(1);
  });

  it('rejects an early provider retry while a parallel tool callback is still in flight', async () => {
    const ipc = simulatedIpc(), pending = deferred<DshToolResult>();
    const read = { id: 'read-pending', name: 'app_get_context', arguments: '{}' };
    ipc.onTool.mockReturnValueOnce(pending.promise);
    const turn = ipc.start({ request: { ...request, tools: [{ type: 'function', function: { name: read.name, parameters: { type: 'object' } } }] } });
    void turn.catch(() => {});
    ipc.send(roundFrame(1, receipt(requestId, read))); ipc.send({ ...toolFrame(1, read), parallel: true }); await flush();
    ipc.send(retryFrame(2, 1));
    await expect(turn).rejects.toThrow(/provider retry/);
    pending.resolve({ output: {}, isError: false }); await flush();
    expect(ipc.reply).not.toHaveBeenCalled(); expect(ipc.onRound).toHaveBeenCalledOnce();
  });

  it.each(['accepted receipt', 'terminal receipt', 'serial callback'] as const)('does not let a provider retry cross an %s boundary', async kind => {
    const ipc = simulatedIpc(), turn = ipc.start(), pending = deferred<DshToolResult>();
    void turn.catch(() => {});
    if (kind === 'terminal receipt') ipc.send(roundFrame(1, receipt(requestId)));
    else {
      ipc.send(roundFrame(1, receipt(requestId, image)));
      if (kind === 'serial callback') { ipc.onTool.mockReturnValueOnce(pending.promise); ipc.send(toolFrame(1, image)); }
    }
    await flush(); ipc.send(retryFrame(kind === 'accepted receipt' ? 1 : 2, 1));
    await expect(turn).rejects.toThrow(/provider retry/);
    pending.resolve({ output: {}, isError: false }); await flush();
    expect(ipc.onRound).toHaveBeenCalledOnce(); expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
    expect(ipc.reply).not.toHaveBeenCalled();
  });

  it('rejects a provider retry until a granted local tool has settled', async () => {
    const ipc = simulatedIpc(), child = { id: 'delegation', name: 'subagent', arguments: '{}' };
    ipc.onTool.mockResolvedValueOnce({ output: { dshLocalGrant: true }, isError: false });
    const turn = ipc.start({ request: { ...request, tools: [{ type: 'function', function: { name: child.name, parameters: { type: 'object' } } }] },
      onChildRound: vi.fn(), onLocalToolReceipt: vi.fn() });
    void turn.catch(() => {});
    ipc.send(roundFrame(1, receipt(requestId, child))); ipc.send(toolFrame(1, child)); await flush();
    expect(ipc.reply).toHaveBeenCalledOnce(); ipc.send(retryFrame(2, 1));
    await expect(turn).rejects.toThrow(/provider retry/);
    expect(ipc.onRound).toHaveBeenCalledOnce(); expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
  });

  it('uses Native hashed provider identities for consecutive retries of a 128-character root', async () => {
    const ipc = simulatedIpc(), root = 'chat-' + 'x'.repeat(123);
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(root)))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    const derived = (round: number) => {
      const suffix = `.dsh-r${round}`;
      return root.slice(0, 128 - 1 - digest.length - suffix.length) + '~' + digest + suffix;
    };
    const turn = ipc.start({ request: { ...request, requestId: root } }); void turn.catch(() => {});
    for (let round = 1; round <= 2; round++) {
      const frame = retryFrame(round, round);
      ipc.send({ ...frame, requestId: root, retry: { ...frame.retry, providerRequestId: round === 1 ? root : derived(round) } });
    }
    await flush(); expect(ipc.ack).not.toHaveBeenCalled();
    const final = receipt(derived(3)); ipc.send({ ...roundFrame(3, final), requestId: root }); ipc.native.resolve(final);
    await expect(turn).resolves.toEqual(final);
    expect(ipc.onRound).toHaveBeenCalledExactlyOnceWith(final, 3);
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId: derived(3) });
  });

  it('awaits the host-only provider retry projection callback before accepting the next model receipt', async () => {
    const ipc = simulatedIpc(), projected = deferred(), onProviderRetry = vi.fn().mockReturnValue(projected.promise);
    const turn = ipc.start({ onProviderRetry }); void turn.catch(() => {});
    ipc.send(retryFrame());
    const final = receipt(providerId(2)); ipc.send(roundFrame(2, final)); await flush();
    expect(onProviderRetry).toHaveBeenCalledExactlyOnceWith(1, providerId(2));
    expect(ipc.onRound).not.toHaveBeenCalled(); expect(ipc.ack).not.toHaveBeenCalled();
    projected.resolve(); ipc.native.resolve(final); await expect(turn).resolves.toEqual(final);
    expect(ipc.onRound).toHaveBeenCalledExactlyOnceWith(final, 2);
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId: providerId(2) });
  });

  it('hands the host-only environment stop to Native after the error receipt and waits for its acknowledgement', async () => {
    const ipc = simulatedIpc();
    const output = { source: 'dsh-native', nativeTool: 'run_command', code: 'SANDBOX_PREPARATION_FAILED', dispatched: false };
    ipc.onTool.mockResolvedValueOnce({ output, isError: true, stopAfterReceipt: 'sandbox_environment' });
    const turn = ipc.start({ request: commandRequest() });
    let settled = false; void turn.then(() => { settled = true; }, () => { settled = true; });
    ipc.send(roundFrame(1, receipt(requestId, command))); ipc.send(toolFrame(1, command)); await flush();
    expect(ipc.reply).toHaveBeenCalledExactlyOnceWith({ ...scope, round: 1, callId: command.id, output,
      isError: true, stopAfterReceipt: 'sandbox_environment' });
    expect(settled).toBe(false); expect(ipc.cancel).not.toHaveBeenCalled();
    ipc.native.reject(new Error('SANDBOX_ENVIRONMENT_BLOCKED: command did not run'));
    await expect(turn).rejects.toThrow('SANDBOX_ENVIRONMENT_BLOCKED');
    expect(ipc.cancel).not.toHaveBeenCalled(); expect(ipc.onTool).toHaveBeenCalledOnce();
  });

  it.each([
    { name: 'read', isError: true },
    { name: 'run_command', isError: false },
    { name: 'run_command', isError: true, outcome: 'unknown' as const },
  ])('rejects an environment stop with incompatible tool or outcome %j', async ({ name, ...reply }) => {
    const ipc = simulatedIpc(), tool = { ...command, name };
    ipc.onTool.mockResolvedValueOnce({ output: {}, ...reply, stopAfterReceipt: 'sandbox_environment' });
    const turn = ipc.start({ request: commandRequest(name) });
    ipc.send(roundFrame(1, receipt(requestId, tool))); ipc.send(toolFrame(1, tool));
    await expect(turn).rejects.toThrow('invalid stop-after-receipt');
    expect(ipc.reply).not.toHaveBeenCalled();
  });

  it('does not promote an environment stop from ordinary tool output', async () => {
    const ipc = simulatedIpc(), output = { stopAfterReceipt: 'sandbox_environment' };
    ipc.onTool.mockResolvedValueOnce({ output, isError: true });
    const turn = ipc.start({ request: commandRequest() });
    ipc.send(roundFrame(1, receipt(requestId, command))); ipc.send(toolFrame(1, command)); await flush();
    expect(ipc.reply).toHaveBeenCalledExactlyOnceWith({ ...scope, round: 1, callId: command.id, output, isError: true });
    const final = receipt(requestId + '.dsh-r2'); ipc.send(roundFrame(2, final)); ipc.native.resolve(final); await turn;
  });

  it('passes product planning preferences to Native without changing the wallet request', async () => {
    const ipc = simulatedIpc();
    const planning = { active: true, goal: '核验保存的文件' };
    const turn = ipc.start({ planning });
    const envelope = invocations('desktop_dsh_turn')[0];
    expect(envelope.planning).toEqual(planning);
    expect(envelope.request).toEqual({ ...request, stream: true });
    const final = receipt(requestId);
    ipc.send(roundFrame(1, final));
    ipc.native.resolve(final);
    await expect(turn).resolves.toEqual(final);
    expect(ipc.onTool).not.toHaveBeenCalled();
  });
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
  const steering = { type: 'steering', ...scope, round: 2, ids: ['addendum'] };
  const setup = (onSteering?: DshTurnOptions['onSteering']) => {
    const ipc = simulatedIpc();
    ipc.onTool.mockResolvedValue({ isError: false, output: { summary } });
    const start = (signal?: AbortSignal) => ipc.start({ request: productRequest, signal, onSteering });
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

  it('settles each real round once when native steering overtakes the finish_task handoff', async () => {
    const onSteering = vi.fn(), ipc = setup(onSteering), handoff = deferred();
    ipc.reply.mockReturnValue(handoff.promise);
    const turn = ipc.start(); ipc.round(); await flush();
    const final = receipt(providerId(2));
    ipc.send(steering);
    ipc.native.resolve(final); await flush();
    ipc.send(roundFrame(2, final)); ipc.send(roundFrame(2, final));
    handoff.resolve();
    expect(await turn).toEqual(final);
    expect(onSteering).toHaveBeenCalledExactlyOnceWith(steering.ids, 2);
    expect(ipc.onTool).toHaveBeenCalledOnce();
    expect(ipc.onRound).toHaveBeenCalledTimes(2);
    expect(invocations('agent_ack_wallet_task')).toEqual([{ requestId }, { requestId: final.requestId }]);
  });

  it('can finish again on the steered round, using its own receipt and local_done', async () => {
    const ipc = setup(vi.fn()), turn = ipc.start();
    ipc.round(); await flush(); ipc.send(steering);
    const next = providerId(2);
    void turn.catch(() => {});
    ipc.round(2, next, [{ ...finishCall, id: 'new-finish' }]); await flush();
    ipc.send(marker(2)); ipc.native.resolve(product(next));
    expect(await turn).toEqual(product(next));
    expect(ipc.onTool).toHaveBeenCalledTimes(2);
    expect(invocations('agent_ack_wallet_task')).toEqual([{ requestId }, { requestId: next }]);
  });

  it('accepts a durable provider retry after steering without an ACK for the unknown outcome', async () => {
    const ipc = setup(vi.fn()), turn = ipc.start();
    ipc.round(); await flush(); ipc.send(steering);
    ipc.send(retryFrame(2));
    const final = receipt(providerId(3));
    ipc.send(roundFrame(3, final)); ipc.native.resolve(final);
    expect(await turn).toEqual(final);
    expect(ipc.onTool).toHaveBeenCalledOnce();
    expect(invocations('agent_ack_wallet_task')).toEqual([{ requestId }, { requestId: final.requestId }]);
  });

  it('cannot continue or acknowledge a new round when the host rejects steering IDs', async () => {
    const ipc = setup(vi.fn().mockRejectedValue(new Error('unknown addendum'))), turn = ipc.start();
    ipc.round(); await flush(); ipc.send(steering);
    ipc.send(roundFrame(2, receipt(providerId(2), image))); ipc.send(toolFrame(2, image));
    await expect(turn).rejects.toThrow('unknown addendum');
    expect(ipc.onTool).toHaveBeenCalledOnce();
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
  });

  it.each(['before dispatch', 'after local_done', 'after product return'])('rejects steering %s', async timing => {
    const onSteering = vi.fn(), ipc = setup(onSteering), tool = deferred<DshToolResult>();
    if (timing === 'before dispatch') ipc.onTool.mockReturnValue(tool.promise);
    const turn = ipc.start(); ipc.round(); await flush();
    if (timing === 'after local_done') ipc.send(marker());
    if (timing === 'after product return') { ipc.native.resolve(product()); await flush(); }
    ipc.send(steering); ipc.send(roundFrame(2, receipt('unexpected')));
    tool.resolve({ isError: false, output: { summary } });
    await expect(turn).rejects.toThrow(/steering/);
    expect(onSteering).not.toHaveBeenCalled();
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
  });

  it('rejects the old local_done after native steering withdrew the provisional finish', async () => {
    const ipc = setup(vi.fn()), turn = ipc.start(); ipc.round(); await flush();
    ipc.send(steering); ipc.send(marker()); ipc.native.resolve(product());
    await expect(turn).rejects.toThrow(/local_done|product completion/);
    expect(ipc.ack).toHaveBeenCalledExactlyOnceWith({ requestId });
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

  it.each(['read_mcp_resource', 'mcp__generic__preview'])('requires a fresh matching image receipt from %s', name => {
    const budget = { supported: true, count: 0, bytes: 0 };
    const result = { source: 'mcp', nativeTool: name, imageCount: 1, transientMcpImages: [png] };
    for (const invalid of [{ nativeTool: 'other' }, { imageCount: 2 }, { reusedCompletedReceipt: true }, { isError: true }, { transientMcpImages: [jpeg] }]) {
      expect(() => splitMcpObservation(name, { ...result, ...invalid }, budget)).toThrow();
    }
    expect(splitMcpObservation(name, result, budget)?.images).toEqual([png]);
    expect(budget.count).toBe(1);
    expect(splitMcpObservation(name, result, { ...budget, count: 64 })).toMatchObject({ receipt: { imageCount: 0 }, images: undefined });
  });

  it('forwards twenty native document pages only for the original render input', async () => {
    const ipc = simulatedIpc();
    const pages = Array.from({ length: 20 }, (_, i) => i + 1);
    const observationImages = pages.map(() => png);
    const call = { id: 'render', name: 'document_render', arguments: JSON.stringify({ input: 'report.pptx', pages }) };
    const output = { source: 'dsh-native', nativeTool: 'document_render', operation: 'render', sourceInput: 'report.pptx', imageCount: 20 };
    ipc.onTool.mockResolvedValueOnce({ output, isError: false, observationImages });
    const turn = start(ipc, call); sendTool(ipc, call); await flush();
    expect(ipc.reply).toHaveBeenCalledExactlyOnceWith({ ...scope, round: 1, callId: call.id, output,
      isError: false, observationImages });
    const final = receipt('document-next-model');
    ipc.send(roundFrame(2, final)); ipc.native.resolve(final);
    expect(await turn).toEqual(final);
  });

  it.each([['document_render', 'render', 21], ['read_media','media_read', 5], ['inspect_cad', 'cad_inspect', 5]] as const)(
    'rejects oversized %s batches without truncation', async (name, operation, imageCount) => {
      const ipc = simulatedIpc();
      const call = { id: 'too-many', name, arguments: JSON.stringify({ input: 'input' }) };
      const output = { source: 'dsh-native', nativeTool: name, operation, sourceInput: 'input', imageCount };
      ipc.onTool.mockResolvedValueOnce({ output, isError: false, observationImages: Array(imageCount).fill(png) });
      const turn = start(ipc, call); const rejected = expect(turn).rejects.toThrow();
      sendTool(ipc, call); await flush(); ipc.native.reject(new Error('stopped'));
      await rejected; expect(ipc.reply).not.toHaveBeenCalled();
    });

  it.each(['input', 'source', 'count'])('rejects a mismatched native document %s receipt', async mismatch => {
    const ipc = simulatedIpc();
    const call = { id: 'render', name: 'document_render', arguments: JSON.stringify({ input: 'report.pptx' }) };
    const output = { source: mismatch === 'source' ? 'plugin' : 'dsh-native', nativeTool: 'document_render', operation: 'render',
      sourceInput: mismatch === 'input' ? 'different.pptx' : 'report.pptx', imageCount: mismatch === 'count' ? 2 : 1 };
    ipc.onTool.mockResolvedValueOnce({ output, isError: false, observationImages: [png] });
    const turn = start(ipc, call); const rejected = expect(turn).rejects.toThrow();
    sendTool(ipc, call); await flush(); ipc.native.reject(new Error('stopped'));
    await rejected; expect(ipc.reply).not.toHaveBeenCalled();
  });

  it.each([['read_media','media_read'],['inspect_cad','cad_inspect'],['read_image','image_view'],['view_image','image_view']])('forwards only the bound Native %s observation', async (name, operation) => {
    const ipc = simulatedIpc();
    const sourceInput = operation === 'image_view' ? '界面预览/tablet 01.png' : 'sha256:' + 'a'.repeat(64);
    const call = { id:'native-observation', name, arguments:JSON.stringify({[name === 'read_image' ? 'file_path' : 'input']: sourceInput}) };
    const output = {source:'dsh-native',nativeTool:name,operation,sourceInput,imageCount:1};
    ipc.onTool.mockResolvedValueOnce({output,isError:false,observationImages:[png]});
    const turn = start(ipc,call); sendTool(ipc,call); await flush();
    expect(ipc.reply).toHaveBeenCalledExactlyOnceWith({...scope,round:1,callId:call.id,output,isError:false,observationImages:[png]});
    const final=receipt('native-observation-complete'); ipc.send(roundFrame(2,final)); ipc.native.resolve(final);
    expect(await turn).toEqual(final);
  });

  it.each([false, true])('uses the separate 64-page document budget across render batches (overflow=%s)', async overflow => {
    const ipc = simulatedIpc();
    const makeCall = (round: number) => ({ id: `render-${round}`, name: 'document_render', arguments: JSON.stringify({ input: 'report.pptx', pages: [1, 2, 3, 4] }) });
    ipc.onTool.mockImplementation(async () => ({ output: { source: 'dsh-native', nativeTool: 'document_render',
      operation: 'render', sourceInput: 'report.pptx', imageCount: 4 }, isError: false, observationImages: [png, png, png, png] }));
    const turn = start(ipc, makeCall(1));
    const failed = overflow ? expect(turn).rejects.toThrow(/document observation image budget/) : undefined;
    for (let round = 1; round <= 16; round++) {
      sendTool(ipc, makeCall(round), round); await flush();
      expect(ipc.reply).toHaveBeenCalledTimes(round);
    }
    if (overflow) {
      sendTool(ipc, makeCall(17), 17); await failed;
      expect(ipc.reply).toHaveBeenCalledTimes(16);
    } else {
      const final = receipt('document-final'); ipc.send(roundFrame(17, final)); ipc.native.resolve(final);
      expect(await turn).toEqual(final);
    }
  });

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
    await expect(turn).rejects.toThrow(/successful host observation/); expect(ipc.reply).not.toHaveBeenCalled();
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

  it('accepts a long project across hours with a single dispatch and no repeated tool or settlement', async () => {
    vi.useFakeTimers(); const ipc = simulatedIpc(); const turn = ipc.start();
    ipc.send(roundFrame(1, receipt(requestId, image))); ipc.send(toolFrame(1, image));
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(ipc.active).toHaveBeenCalledWith(scope);
    const final = receipt(providerId(2)); ipc.send(roundFrame(2, final)); ipc.native.resolve(final);
    await expect(turn).resolves.toEqual(final);
    expect(ipc.onTool).toHaveBeenCalledOnce(); expect(ipc.ack).toHaveBeenCalledTimes(2);
    expect(ipc.cancel).not.toHaveBeenCalled(); expect(invocations('desktop_dsh_turn')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('allows a manual stop after an hour', async () => {
    vi.useFakeTimers(); const ipc = simulatedIpc(); const controller = new AbortController();
    const turn = ipc.start({ signal: controller.signal });
    await vi.advanceTimersByTimeAsync(65 * 60_000);
    controller.abort();
    await expect(turn).rejects.toMatchObject({ name: 'AbortError' });
    expect(ipc.cancel).toHaveBeenCalledExactlyOnceWith(scope);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles on a lost native owner even without an AbortSignal', async () => {
    vi.useFakeTimers(); const ipc = simulatedIpc(); ipc.active.mockResolvedValueOnce(false); const turn = ipc.start();
    const failed = expect(turn).rejects.toThrow(/执行进程/);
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

  it.each(['subagent', 'delegate_team'])('acknowledges each scoped tool turn of %s once, including a final answer', async name => {
    const ipc=simulatedIpc();
    const task={...child,name};
    const actual={...request,tools:[{type:'function',function:{name,parameters:{type:'object'}}}]};
    const ids=(name==='subagent'?['child-1','child-2']:['team-1-1','team-1-1-s2']).map(id=>requestId+'.dsh-r-'+id);
    const onChildRound=vi.fn();
    ipc.onTool.mockResolvedValueOnce({output:{dshLocalGrant:true},isError:false});
    const turn=ipc.start({request:actual,onChildRound,onLocalToolReceipt:vi.fn()});
    ipc.send(roundFrame(1,receipt(requestId,task)));
    ipc.send(toolFrame(1,task));
    ipc.send({...childFrame,result:receipt(ids[0],{id:'inspect',name:'child_workspace',arguments:'{"operation":"list","path":"."}'})});
    ipc.send({...childFrame,result:receipt(ids[1])});
    ipc.send({type:'local_tool',requestId,round:1,callId:child.id,output:'Complete',isError:false});
    const final=receipt(requestId+'.dsh-r2');
    ipc.send(roundFrame(2,final));
    await flush();
    ipc.native.resolve(final);
    await expect(turn).resolves.toEqual(final);
    expect(onChildRound).toHaveBeenCalledTimes(2);
    expect(ipc.ack.mock.calls.flat()).toEqual([requestId,...ids,final.requestId].map(requestId=>({requestId})));
  });

  it('rejects a second child request after terminal settlement',async()=>{
    const ipc=simulatedIpc();
    ipc.onTool.mockResolvedValueOnce({output:{dshLocalGrant:true},isError:false});
    const turn=ipc.start({request:delegatedRequest,onChildRound:vi.fn(),onLocalToolReceipt:vi.fn()});
    ipc.send(roundFrame(1,receipt(requestId,child)));
    ipc.send(toolFrame(1,child));
    ipc.send(childFrame);
    ipc.send({...childFrame,result:receipt(requestId+'.dsh-r-child-2')});
    await expect(turn).rejects.toThrow('unexpected or reused child');
    expect(ipc.ack).toHaveBeenCalledTimes(2);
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
