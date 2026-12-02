// node --test scripts/tests/dsh-turn-worker.check.mjs
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { join } from 'node:path';

// Optional verification of an already-built sidecar; never selects or rebuilds a production runtime.
const worker = process.env.DRAWER_DSH_TURN_RUNTIME
  ? pathToFileURL(join(process.env.DRAWER_DSH_TURN_RUNTIME, 'turn-worker.mjs'))
  : new URL('../../src-tauri/harness-host/turn-worker.mjs', import.meta.url);
const { runTurnWorker } = await import(worker.href);
const host = createRequire(worker);
const official = name => import(pathToFileURL(host.resolve(`@deepseek-ai/${name}`)).href);
const definition = name => ({ type: 'function', function: { name, description: name, parameters: { type: 'object' } } });
const call = (id, name = 'lookup', args = '{}') => ({ id, name, arguments: args });
const answer = (content = 'Finished') => ({ content, toolCalls: [] });
const batch = (...toolCalls) => ({ content: '', toolCalls });
const begin = (fields = {}) => ({ type: 'start', sessionId: 'same conversation', model: 'wallet-model',
  messages: [{ role: 'user', content: 'question' }], tools: [definition('lookup'), definition('save')], ...fields });
const result = (round, body) => ({ type: 'result', round, result: body });
const receipt = (round, callId, output, isError = false) => ({ type: 'tool_result', round, callId, output, isError });
const tool = (round, { name, arguments: args, id: callId }) => ({ type: 'tool', round, callId, name, arguments: args });
const provider = (round, count = 1) => ({ type: 'provider', round, contextSlots: Array.from({ length: count }, (_, i) => i) });
const opts = { timeout: 12_000 };

// Only the Rust peer is simulated. Both transports run the installed Cordis services,
// AgentLoop, LlmRuntime and NativeToolExecutor, not a replacement step scheduler.
function peer(t, { id = 'turn-1', limits, cli = false } = {}) {
  let input, output, done, stderr = '';
  if (cli) {
    const child = spawn(process.execPath, [fileURLToPath(worker)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    input = child.stdin; output = child.stdout;
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
    done = once(child, 'close').then(([code, signal]) => {
      assert.equal(signal, null, stderr); assert([0, 1].includes(code), stderr); return code === 0;
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  } else {
    input = new PassThrough(); output = new PassThrough();
    done = runTurnWorker(input, output, limits).finally(() => output.end());
    t.after(async () => { input.end(); await done; });
  }
  const lines = createInterface({ input: output, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const line = frame => `${JSON.stringify({ requestId: id, ...frame })}\n`;
  const read = async () => {
    const next = await lines.next();
    assert.equal(next.done, false, `missing worker frame: ${stderr}`);
    return JSON.parse(next.value);
  };
  let count = 1;
  const expect = async frame => assert.deepEqual(await read(), { requestId: id, ...frame,
    ...(frame.type === 'provider' ? {contextSlots:provider(frame.round,count).contextSlots} : {}) });
  const send = frame => input.write(line(frame));
  const finish = async ok => {
    assert.equal(await done, ok, stderr);
    assert.equal((await lines.next()).done, true, 'more than one terminal frame');
  };
  return { input, line, send, expect, async start(fields) { count = fields?.messages?.length ?? 1; send(begin(fields)); await expect(provider(1)); },
    async success(round) { await expect({ type: 'done', round }); await finish(true); },
    async error(pattern = /./, requestId = id) {
      const frame = await read();
      assert.deepEqual(Object.keys(frame).sort(), ['error', 'requestId', 'type']);
      assert.equal(frame.type, 'error'); assert.equal(frame.requestId, requestId);
      assert.match(frame.error, pattern); await finish(false);
    },
  };
}

test('registers a large local catalog and dispatches a searched tool by its native name', opts, async t => {
  const p = peer(t);
  const tools = Array.from({ length: 140 }, (_, index) => definition('product_' + index));
  const target = tools[139].function.name;
  await p.start({ tools: [definition('search_tools'), ...tools] });
  const search = call('search', 'search_tools', JSON.stringify({ query: target }));
  p.send(result(1, batch(search))); await p.expect(tool(1, search));
  p.send(receipt(1, search.id, { tools: [{ name: target }] })); await p.expect(provider(2));
  const run = call('run', target);
  p.send(result(2, batch(run))); await p.expect(tool(2, run));
  p.send(receipt(2, run.id, 'ok')); await p.expect(provider(3));
  p.send(result(3, answer())); await p.success(3);
});

test('continues the same DSH worker when a supplement arrives before the provider finishes', opts, async t => {
  const p = peer(t);
  await p.start();
  p.send({ ...result(1, answer('The first reply.')), continueWithSteering: true });
  await p.expect(provider(2));
  const lookup = call('followup');
  p.send(result(2, batch(lookup))); await p.expect(tool(2, lookup));
  p.send(receipt(2, lookup.id, 'found')); await p.expect(provider(3));
  p.send(result(3, answer('Included the supplement.'))); await p.success(3);
});

for (const git of [false, true]) {
  test('persists native project changes with Git = ' + git, opts, async t => {
    const root = await mkdtemp(join(tmpdir(), 'drawer-review-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const cwd = join(root, 'work'), destination = join(root, 'record');
    await mkdir(cwd);
    if (git) execFileSync('git', ['init', '--quiet'], {cwd});
    const path = join(cwd, 'part.txt');
    await writeFile(path, 'existing user edit\n');
    const p = peer(t);
    await p.start({ tools: [definition('local_project')], review: { cwd, destination } });
    // A command has no file-write intent. Only the real Git snapshots can account for it.
    const edit = call('write-1', 'local_project', JSON.stringify(git ? {operation:'run',command:'build'} : {operation:'write',path:'part.txt'}));
    p.send(result(1, batch(edit))); await p.expect(tool(1, edit));
    await writeFile(path, 'existing user edit\nnew line\n');
    p.send(receipt(1, edit.id, 'saved')); await p.expect(provider(2));
    p.send(result(2, answer())); await p.success(2);
    const summary = JSON.parse(await readFile(join(destination,'summary.json'),'utf8'));
    assert.equal(summary.files.length, 1);
    assert.equal(summary.files[0].added, 1);
    assert.equal(summary.files[0].deleted, 0);
    const hunks = JSON.parse(await readFile(join(destination,'0.json'),'utf8'));
    assert(hunks.some(h => h.lines.includes('+new line')));
  });
}

test('one real DSH turn admits three model steps and feeds ordered native outcomes to subsequent adapter calls', opts, async t => {
  const { default: Llm, LlmAdapter } = await official('dsh-llm');
  const { NativeToolExecutor } = await official('dsh-tool-executor-native');
  const execute = t.mock.method(NativeToolExecutor.prototype, 'execute'); // calls through to the installed native implementation
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network I/O'); });
  const attempts = [];
  const register = Llm.prototype.registerAdapter;
  t.mock.method(Llm.prototype, 'registerAdapter', function (routes, adapter) {
    assert(adapter instanceof LlmAdapter);
    const stream = adapter.stream.bind(adapter);
    adapter.stream = async function* (options) {
      const chunks = []; attempts.push({ options, chunks });
      const round = attempts.length;
      for await (const chunk of stream(options)) {
        chunks.push(chunk);
        // Emulate normalization of opaque DSH IDs *before* real DSH assembly/dispatch.
        // The log, executor and next request must agree internally; Rust must never see these IDs.
        const id = `internal:${round}:${chunk.index}`;
        if (chunk.type === 'tool-call-delta') yield { ...chunk, id };
        else if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') yield { ...chunk, block: { ...chunk.block, id } };
        else yield chunk;
      }
    };
    return register.call(this, routes, adapter);
  });

  const p = peer(t);
  const messages = [
    { role: 'system', content: 'wallet-only history' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'old', content: 'old receipt' },
    { role: 'user', content: [{ type: 'text', text: '查找' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] },
  ];
  await p.start({ messages });
  const calls = [call('wallet:甲', 'lookup', '{ "key": "\\u7532", "id": 9007199254740993 }'),
    call('wallet:乙', 'lookup', '{"key":"甲","id":9007199254740993}'), call('wallet:save', 'save', '{}\n')];
  p.send(result(1, { ...batch(...calls), content: 'Working', reasoning: 'check records', finishReason: 'tool_calls',
    usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 }, total_tokens: 15 } }));
  const outputs = [{ values: [false, null, 0, '文字'] }, { detail: 'not found' }, 'saved\nverbatim'];
  for (const [i, c] of calls.entries()) {
    await p.expect(tool(1, c)); p.send(receipt(1, c.id, outputs[i], i === 1));
  }
  await p.expect(provider(2));
  const retry = call('wallet:retry', 'lookup', '{"retry":true}');
  p.send(result(2, { ...batch(retry), requestId: 'turn-1.dsh-r2', finishReason: 'completed', usage: { total_tokens: 8 } }));
  await p.expect(tool(2, retry)); p.send(receipt(2, retry.id, null));
  await p.expect(provider(3)); p.send(result(3, { ...answer('Found it'), finishReason: 'stop' }));
  await p.success(3);

  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(execute.mock.callCount(), 2);
  assert.deepEqual(execute.mock.calls.map(c => c.arguments[0].log), [{ turn: 1, step: 1 }, { turn: 1, step: 2 }]);
  assert.deepEqual(execute.mock.calls[0].arguments[0].calls.map(c => c.id), ['internal:1:2', 'internal:1:3', 'internal:1:4']);
  assert.deepEqual(attempts.map(a => a.chunks.at(-1)), ['tool-calls', 'tool-calls', 'stop'].map(kind => ({ type: 'finish', reason: { kind } })));
  assert.deepEqual(attempts[0].chunks.filter(c => c.type === 'block-end').map(c => c.block), [
    { type: 'reasoning', text: 'check records' }, { type: 'text', text: 'Working' }, ...calls.map(c => ({ type: 'tool-call', ...c })),
  ]);
  assert.deepEqual(attempts[0].chunks.find(c => c.type === 'usage').usage, { inputTokens: 8, outputTokens: 3, cacheReadTokens: 4, totalTokens: 15 });
  assert(!attempts[1].chunks.some(c => c.type === 'usage'), 'no invented usage for totals-only wallet receipt');
  assert.deepEqual(attempts[0].options.tools.map(s => s.name).sort(), ['lookup', 'save']);
  const feedback = attempt => attempt.options.messages.filter(m => m.role === 'tool').map(m => [m.toolCallId, m.isError, m.content]);
  assert.deepEqual(feedback(attempts[1]), outputs.map((output, i) => [`internal:1:${i + 2}`, i === 1,
    [{ type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output) }]]));
  assert.deepEqual(feedback(attempts[2]).at(-1), ['internal:2:0', false, [{ type: 'text', text: 'null' }]]);
});

test('real stdio: split UTF-8/CRLF start, minimal wallet handoffs and a single final frame', opts, async t => {
  const p = peer(t, { cli: true });
  const start = Buffer.from(p.line(begin({ sessionId: '会话', model: null })).trimEnd() + '\r\n');
  const split = start.indexOf(Buffer.from('会')) + 1;
  p.input.write(start.subarray(0, split)); p.input.write(start.subarray(split));
  await p.expect(provider(1));
  const c = call('原始ID', 'lookup', '{  "private" : "value"  }');
  p.send(result(1, batch(c))); await p.expect(tool(1, c));
  p.send(receipt(1, c.id, [1, 2])); await p.expect(provider(2));
  p.send(result(2, answer())); await p.success(2); // exits even while the peer has not closed stdin
});

test('canvas workflow uses the official workflow runtime and dispatches the existing node once', opts, async t => {
  const p = peer(t, { cli: true });
  await p.start({ tools: [definition('canvas_run_workflow')] });
  const workflow = call('wallet:workflow', 'canvas_run_workflow', '{"nodeIds":["existing-node"]}');
  p.send(result(1, batch(workflow)));
  await p.expect(tool(1, workflow));
  p.send(receipt(1, workflow.id, { canvasId: 'canvas-one', nodeId: 'existing-node', status: 'success' }));
  await p.expect(provider(2));
  p.send(result(2, answer()));
  await p.success(2);
});

test('same session, separate contexts: cancellation of an outstanding tool never wakes the other turn', opts, async t => {
  const a = peer(t, { id: 'A' }), b = peer(t, { id: 'B' });
  await Promise.all([a.start({ tools: [definition('exclusiveA')] }), b.start({ tools: [definition('exclusiveB')] })]);
  const ca = call('same', 'exclusiveA'), cb = call('same', 'exclusiveB');
  a.send(result(1, batch(ca))); b.send(result(1, batch(cb)));
  await Promise.all([a.expect(tool(1, ca)), b.expect(tool(1, cb))]);
  a.send({ type: 'cancel' }); await a.error(/cancel/i);
  b.send(receipt(1, cb.id, { kept: true })); await b.expect(provider(2));
  b.send(result(2, answer())); await b.success(2);
});

test('reject mismatches, unsolicited frames and invalid batches without tool side effects or more provider calls', opts, async t => {
  const cases = [
    ['other request', { ...result(1, answer()), requestId: 'other' }],
    ['future round', result(2, answer())], ['missing round', { type: 'result', result: answer() }],
    ['no second start', begin()], ['unsolicited receipt', receipt(1, 'guessed', true)],
    ['missing result', { type: 'result', round: 1 }], ['not an array', result(1, { content: 'partial', toolCalls: null })],
    ['unknown name in otherwise valid batch', result(1, batch(call('ok'), call('bad', 'not_registered')))],
    ['duplicate IDs', result(1, batch(call('dup'), call('dup', 'save')))],
    ['non-string arguments', result(1, batch(call('ok'), call('bad', 'save', {})))],
    ['non-object arguments', result(1, batch(call('ok'), call('bad', 'save', '[]')))],
    ['whitespace-padded call ID', result(1, batch(call(' padded ')))],
    ['invalid JSON arguments', result(1, batch(call('ok'), call('bad', 'save', 'not json')))],
    ['provider error', { type: 'result', round: 1, error: 'sensitive failure details' }],
    ['error envelope', { type: 'error', round: 1, error: { code: 'upstream' } }],
    ['nested error with apparent success', result(1, { ...answer(), error: 'failed' })],
    ['length-limited partial', result(1, { ...answer(), finishReason: 'length' })],
    ['content filter with calls', result(1, { ...batch(call('unsafe')), finishReason: 'content_filter' })],
    ['native truncated finish', result(1, { ...answer(), finish_reason: 'length' })],
    ['tool finish without calls', result(1, { ...answer(), finishReason: 'tool_calls' })],
    ['reasoning alone', result(1, { ...answer(' \u200B\n'), reasoning: 'thought' })],
  ];
  for (const [label, frame] of cases) await t.test(label, async t => {
    const p = peer(t); await p.start(); p.send(frame); await p.error();
  });
});

test('a tool wait admits only its own receipt, never a stale/early result or a malformed receipt', opts, async t => {
  for (const [label, frame] of [
    ['different request', { ...receipt(1, 'a', 'no'), requestId: 'other' }], ['different round', receipt(2, 'a', 'no')],
    ['different ID', receipt(1, 'b', 'no')], ['provider result during execution', result(1, answer())],
    ['missing output', { type: 'tool_result', round: 1, callId: 'a', isError: false }],
    ['nonboolean status', receipt(1, 'a', { ok: true }, 'false')],
  ]) await t.test(label, async t => {
    const p = peer(t); await p.start(); const c = call('a');
    p.send(result(1, batch(c, call('b')))); await p.expect(tool(1, c)); p.send(frame); await p.error();
  });
  await t.test('duplicate receipt in the same read', async t => {
    const p = peer(t); await p.start(); const c = call('dup');
    p.send(result(1, batch(c))); await p.expect(tool(1, c));
    p.input.write(p.line(receipt(1, c.id, true)).repeat(2)); await p.error();
  });
  await t.test('prior native call ID may not be reissued, even in another round', async t => {
    const p = peer(t); await p.start(); const c = call('spent');
    p.send(result(1, batch(c))); await p.expect(tool(1, c)); p.send(receipt(1, c.id, 0)); await p.expect(provider(2));
    p.send(result(2, batch(call('new'), c))); await p.error(/duplicate/i);
  });
  await t.test('replay after the next round has actually started', async t => {
    const p = peer(t); await p.start(); const c = call('a');
    p.send(result(1, batch(c))); await p.expect(tool(1, c)); p.send(receipt(1, c.id, 0)); await p.expect(provider(2));
    p.send(result(1, answer())); await p.error();
  });
});

test('stdio cancellation, EOF, invalid bytes and duplicate frames fail closed', opts, async t => {
  for (const [label, action] of [
    ['cancel provider', p => p.send({ type: 'cancel' })], ['EOF while waiting', p => p.input.end()],
    ['unterminated result on EOF', p => p.input.end(p.line(result(1, answer())).trimEnd())],
    ['invalid JSON', p => p.input.write('{secret=not-json}\n')], ['invalid UTF-8', p => p.input.write(Buffer.from([0xff, 10]))],
    ['partial trailing frame after a final', p => p.input.write(p.line(result(1, answer())) + '{')],
    ['double final in one chunk', p => p.input.write(p.line(result(1, answer())).repeat(2))],
  ]) await t.test(label, async t => {
    const p = peer(t, { cli: true }); await p.start(); action(p); await p.error();
  });
  await t.test('EOF during a tool call', async t => {
    const p = peer(t, { cli: true }); const c = call('started'); await p.start();
    p.send(result(1, batch(c, call('must-not-run')))); await p.expect(tool(1, c)); p.input.end(); await p.error(/closed/i);
  });
  await t.test('EOF before start', async t => {
    const p = peer(t, { cli: true }); p.input.end(); await p.error(/closed/i, '');
  });
  await t.test('cancel in the same read as start', async t => {
    const p = peer(t); p.input.write(p.line(begin()) + p.line({ type: 'cancel' })); await p.error(/cancel/i);
  });
});

test('one provider receipt can dispatch a large batch without starting another model round', opts, async t => {
  const p = peer(t);
  await p.start();
  const calls = Array.from({ length: 130 }, (_, i) => call(`sample-read-${i}`));
  p.send(result(1, batch(...calls)));
  for (const c of calls) {
    await p.expect(tool(1, c));
    p.send(receipt(1, c.id, 'ok'));
  }
  await p.expect(provider(2));
  p.send(result(2, answer()));
  await p.success(2);
});

test('resource ceilings reject the entire inadmissible batch, without a last unfinishable side effect', opts, async t => {
  await t.test('oversize unfinished frame', async t => {
    const p = peer(t, { limits: { frameBytes: 512 } }); await p.start(); p.input.write(' '.repeat(513)); await p.error(/byte budget/i);
  });
  await t.test('whole-turn bytes include already consumed lines', async t => {
    const p = peer(t, { limits: { frameBytes: 512, totalBytes: 550 } }); await p.start();
    p.send(result(1, answer('x'.repeat(300)))); await p.error(/byte budget/i);
  });
  await t.test('oversize later arguments prevent even the first dispatch', async t => {
    const p = peer(t, { limits: { argumentBytes: 8 } }); await p.start();
    p.send(result(1, batch(call('small'), call('large', 'lookup', '{"data":"abc"}')))); await p.error(/oversized/i);
  });
  for (const [label, limits] of [['one tool output', { outputBytes: 4 }], ['all tool outputs', { turnOutputBytes: 6 }]]) await t.test(label, async t => {
    const p = peer(t, { limits }); await p.start(); const calls = [call('first'), call('second')];
    p.send(result(1, batch(...calls))); await p.expect(tool(1, calls[0])); p.send(receipt(1, 'first', true));
    await p.expect(tool(1, calls[1])); p.send(receipt(1, 'second', 'long')); await p.error(/output byte budget/i);
  });
  await t.test('a silent peer cannot hold a provider exchange indefinitely', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const p = peer(t, { limits: { timeoutMs: 1000 } }); await p.start(); t.mock.timers.tick(1001); await p.error(/time budget/i);
  });
});

test('a partially pre-sent receipt cannot claim a later exchange', opts, async t => {
  const p = peer(t); await p.start(); const c = call('first');
  const early = p.line(receipt(1, c.id, true));
  p.input.write(p.line(result(1, batch(c))) + early.slice(0, 10));
  await p.expect(tool(1, c)); p.input.write(early.slice(10)); await p.error();
});

test('invalid starts do not reach the provider', opts, async t => {
  for (const [label, fields] of [
    ['duplicate declarations', { tools: [definition('lookup'), definition('lookup')] }],
    ['non-OpenAI role', { messages: [{ role: 'unknown', content: 'do not spend' }] }],
    ['malformed tools', { tools: [{ type: 'native', name: 'invented' }] }],
    ['reserved DSH code executor', { tools: [definition('run_code')] }],
  ]) await t.test(label, async t => { const p = peer(t); p.send(begin(fields)); await p.error(); });
});

test('upstream policy or turn failures cannot authorize another exchange or a false done', opts, async t => {
  const { default: Agents } = await official('dsh-agent');
  const create = Agents.prototype.create;
  const inject = (t, event, listener) => t.mock.method(Agents.prototype, 'create', async function (options) {
    const handle = await create.call(this, options);
    handle.agent.ctx.on(event, listener);
    return handle;
  });
  await t.test('unreceipted synthetic native error', async t => {
    inject(t, 'tools/pre-execute', () => ({ kind: 'deny', reason: 'test policy' }));
    const p = peer(t); await p.start(); p.send(result(1, batch(call('denied'), call('never')))); await p.error(/receipt/i);
  });
  await t.test('DSH failed after committing final assistant text', async t => {
    inject(t, 'agent/turn-stopping', () => { throw new Error('test failure after final output'); });
    const p = peer(t); await p.start(); p.send(result(1, answer())); await p.error(/successful final/i);
  });
});

test('EOF with a blocked stdout cannot hold the worker open indefinitely', opts, async () => {
  const input = new PassThrough();
  const started = Promise.withResolvers();
  const output = new Writable({ write(chunk) { started.resolve(JSON.parse(chunk)); } }); // peer never drains
  const ended = assert.rejects(runTurnWorker(input, output, { flushMs: 50 }), /output stalled/i);
  input.write(JSON.stringify({ ...begin(), requestId: 'blocked' }) + '\n');
  assert.deepEqual(await started.promise, { ...provider(1), requestId: 'blocked' });
  input.end(); await ended; assert(output.destroyed);
});
