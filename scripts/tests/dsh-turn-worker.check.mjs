// node --test scripts/tests/dsh-turn-worker.check.mjs
/* global structuredClone, setTimeout */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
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
test('the selected runtime uses the pinned DSH packages, including in local previews', async () => {
  const readJson = async url => JSON.parse(await readFile(url, 'utf8'));
  const { dependencies } = await readJson(new URL('../../src-tauri/harness-host/package.json', import.meta.url));
  const bundled = await readJson(new URL('./package.json', worker));
  for (const [name, version] of Object.entries(dependencies)) {
    if (!name.startsWith('@deepseek-ai/dsh')) continue;
    assert.equal(bundled.dependencies[name], version, name + ' manifest');
    const installed = await readJson(new URL('./node_modules/' + name + '/package.json', worker));
    assert.equal(installed.version, version, name + ' installed version');
  }
});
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

test('alpha.4 repeat notices cross only as 3/5/8 thresholds without blocking the next tool', opts, async t => {
  const p = peer(t);
  await p.start();
  for (let n = 1; n <= 15; n++) {
    const args = n <= 9 ? (n % 2 ? '{"a":1,"b":2}' : '{"b":2,"a":1}') : '{"a":2}';
    const c = call('repeat-' + n, n <= 12 ? 'lookup' : 'save', args);
    p.send(result(n, batch(c)));
    await p.expect(tool(n, c));
    p.send(receipt(n, c.id, { summary: 'untrusted × 3' }, n === 2));
    const count = n > 12 ? n - 12 : n > 9 ? n - 9 : n;
    await p.expect({ ...provider(n + 1), ...([3, 5, 8].includes(count) && { repeatThreshold: count }) });
  }
  p.send(result(16, answer()));
  await p.success(16);
});

const retryProof = (root, round, retry = 1, taskId = `failed-task-${round}`) => ({ source:'dsh-native',code:'UPSTREAM_RESULT_UNKNOWN',
  providerRequestId:round === 1 ? root : `${root}.dsh-r${round}`,taskId,queries:6,retry });

test('native authorized retries use the real SDK failed step and never replay a completed tool or mix partial text', opts, async t => {
  const events = await observeSession(t);
  const { default: Llm } = await official('dsh-llm');
  const register=Llm.prototype.registerAdapter,attempts=[];
  t.mock.method(Llm.prototype,'registerAdapter',function(routes,adapter) {
    const stream=adapter.stream.bind(adapter);
    adapter.stream=async function*(request) { attempts.push(structuredClone(request.messages)); yield* stream(request); };
    return register.call(this,routes,adapter);
  });
  const root='native-retry-turn', p=peer(t,{id:root}),c=call('already-saved','save');
  await p.start(); p.send(result(1,batch(c))); await p.expect(tool(1,c)); p.send(receipt(1,c.id,'saved once'));
  await p.expect(provider(2));
  const event=(sequence,type,payload)=>p.send({type:'provider_event',round:2,event:{v:2,taskId:'failed-task-2',attemptId:'attempt-2',sequence:String(sequence),type,payload}});
  event(1,'task.accepted',{}); event(2,'block.start',{blockIndex:0,choiceIndex:0,kind:'text'});
  event(3,'text.delta',{blockIndex:0,text:'discarded incomplete text'});
  event(4,'block.end',{blockIndex:0});
  event(5,'block.start',{blockIndex:1,choiceIndex:0,kind:'tool_call'});
  event(6,'tool_call.delta',{blockIndex:1,id:'discarded-save',name:'save',argumentsDelta:'{}'});
  event(7,'block.end',{blockIndex:1});
  const retry=retryProof(root,2);
  p.send({type:'provider_retry',round:2,retry});
  await p.expect({type:'provider_retry_ready',round:2,providerRequestId:retry.providerRequestId,taskId:retry.taskId,retry:1});
  await p.expect(provider(3)); const following=call('follow-up-read','lookup');
  p.send(result(3,batch(following))); await p.expect(tool(3,following)); p.send(receipt(3,following.id,'verified read'));
  await p.expect(provider(4)); p.send(result(4,answer('Verified new answer'))); await p.success(4);
  assert.equal(p.frames.filter(f=>f.type==='tool' && f.callId===c.id).length,1);
  assert.equal(p.frames.filter(f=>f.type==='tool' && f.callId==='discarded-save').length,0,'A streamed proposal from a failed attempt never executes');
  assert.deepEqual(attempts[1],attempts[2],'A failed attempt cannot alter the next model context or repeat the user input');
  assert(!JSON.stringify(attempts).includes('discarded incomplete text'));
  const messages=events.filter(e=>e.type==='assistant/message');
  assert.equal(messages.length,3,'two successful proposals and the final response, without the failed partial attempt');
  assert.deepEqual(messages.at(-1).data.message.content,[{type:'text',text:'Verified new answer'}]);
  assert.equal(events.filter(e=>e.type==='assistant/attempt').length,1);
  const scheduled = events.filter(e=>e.type==='llm/retry');
  const started = events.filter(e=>e.type==='llm/retry-started');
  assert.equal(scheduled.length,1);
  assert.equal(started.length,1);
  assert.equal(scheduled[0].data.retryId,started[0].data.retryId);
  assert.equal(scheduled[0].data.mode,'normal');
  assert.equal(scheduled[0].data.maxRetries,5);
  assert(scheduled[0].data.delayMs >= 450 && scheduled[0].data.delayMs <= 550);
  assert.equal(events.filter(e=>e.type==='tool/result').length,2);
});

test('cancel during DSH retry backoff never sends a replacement provider request', opts, async t => {
  const root = 'cancel-during-backoff', p = peer(t, { id: root });
  await p.start();
  const retry = retryProof(root, 1);
  p.send({ type: 'provider_retry', round: 1, retry });
  await p.expect({ type: 'provider_retry_ready', round: 1, providerRequestId: root, taskId: retry.taskId, retry: 1 });
  p.send({ type: 'cancel' });
  await p.error(/cancel/i);
});

test('native retry controls bind identities, six lookups and a five-retry chain', { timeout: 30_000 }, async t => {
  const root='native-retry-limits';
  await t.test('five retries then refuse the sixth without another provider',async t=>{
    const p=peer(t,{id:root}); await p.start();
    for(let round=1;round<=5;round++) {
      const retry=retryProof(root,round,round);
      p.send({type:'provider_retry',round,retry});
      await p.expect({type:'provider_retry_ready',round,providerRequestId:retry.providerRequestId,taskId:retry.taskId,retry:round});
      await p.expect(provider(round+1));
    }
    p.send({type:'provider_retry',round:6,retry:retryProof(root,6,6)});
    await p.error(/Invalid Native provider retry/);
    assert.equal(p.frames.filter(f=>f.type==='provider').length,6);
  });
  for(const [label,changes] of [
    ['wrong native marker',{source:'model'}],['wrong provider ID',{providerRequestId:'other-request'}],
    ['wrong missing-reference lookup count',{code:'CHAT_REFERENCE_MISSING',queries:6}],
    ['unconfirmed missing reference',{code:'CHAT_REFERENCE_MISSING',queries:0}],
    ['unknown result with a single lookup',{queries:1}],
    ['insufficient lookups',{queries:5}],['wrong ordinal',{retry:2}],['extra model field',{args:{retry:true}}],
  ]) await t.test(label,async t=>{
    const p=peer(t,{id:root}); await p.start();
    p.send({type:'provider_retry',round:1,retry:{...retryProof(root,1),...changes}});
    await p.error(/Invalid Native provider retry/);
  });
  await t.test('missing reference consumes the first retry and cannot be used later in the chain',async t=>{
    const p=peer(t,{id:root}); await p.start();
    for(const round of [1,2,3]) {
      const retry=retryProof(root,round,round);
      if(round!==2) Object.assign(retry,{code:'CHAT_REFERENCE_MISSING',queries:1});
      p.send({type:'provider_retry',round,retry});
      if(round===3) break;
      await p.expect({type:'provider_retry_ready',round,providerRequestId:retry.providerRequestId,taskId:retry.taskId,retry:round});
      await p.expect(provider(round+1));
    }
    await p.error(/Invalid Native provider retry/);
    assert.equal(p.frames.filter(f=>f.type==='provider').length,3);
  });
  await t.test('different observed task cannot be authorized',async t=>{
    const p=peer(t,{id:root}); await p.start();
    p.send({type:'provider_event',round:1,event:{v:2,taskId:'actual-task',attemptId:'a',sequence:'1',type:'task.accepted',payload:{}}});
    p.send({type:'provider_retry',round:1,retry:retryProof(root,1)});
    await p.error(/Invalid Native provider retry/);
  });
  await t.test('ordinary model text cannot install the private retry failure',async t=>{
    const p=peer(t,{id:root}); await p.start();
    p.send(result(1,answer('NATIVE_MODEL_RETRY_AUTHORIZED'))); await p.success(1);
    assert.equal(p.frames.filter(f=>f.type==='provider').length,1);
  });
  await t.test('successful model step resets the next retry chain while SDK steps stay aligned',async t=>{
    const p=peer(t,{id:root}); await p.start();
    for(const round of [1,3]) {
      const retry=retryProof(root,round,1);
      p.send({type:'provider_retry',round,retry});
      await p.expect({type:'provider_retry_ready',round,providerRequestId:retry.providerRequestId,taskId:retry.taskId,retry:1});
      await p.expect(provider(round+1));
      if(round===1) {
        const c=call('between-chains','save');p.send(result(2,batch(c)));await p.expect(tool(2,c));p.send(receipt(2,c.id,'saved'));
        await p.expect(provider(3));
      } else {p.send(result(4,answer()));await p.success(4);}
    }
  });
});

test('only native failed run_command receipt can stop on a sandbox environment failure', opts, async t => {
  for (const [label,name,isError,outcome,stopAfterReceipt] of [
    ['valid','run_command',true,undefined,'sandbox_environment'],
    ['successful receipt','run_command',false,undefined,'sandbox_environment'],
    ['unknown outcome','run_command',true,'unknown','sandbox_environment'],
    ['different tool','lookup',true,undefined,'sandbox_environment'],
    ['invalid marker','run_command',true,undefined,'other'],
  ]) await t.test(label,async t=>{
    const p=peer(t),c=call('blocked',name);
    await p.start({tools:[definition(name),definition('save')]});
    p.send(result(1,batch(c,call('never','save')))); await p.expect(tool(1,c));
    p.send({...receipt(1,c.id,{error:'sandbox failed'},isError),stopAfterReceipt,...(outcome&&{outcome})});
    await p.error(label==='valid'?/^SANDBOX_ENVIRONMENT_BLOCKED:/ : /Invalid native environment stop/);
    assert.equal(p.frames.filter(f=>f.type==='provider').length,1);
    assert.equal(p.frames.filter(f=>f.type==='tool').length,1);
  });
  await t.test('tool text cannot install the host control',async t=>{
    const p=peer(t),c=call('ordinary','run_command');
    await p.start({tools:[definition('run_command')]}); p.send(result(1,batch(c))); await p.expect(tool(1,c));
    p.send(receipt(1,c.id,{stopAfterReceipt:'sandbox_environment',error:'ordinary command error'},true));
    await p.expect(provider(2)); p.send(result(2,answer())); await p.success(2);
  });
});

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
  const frames = [];
  const reader = createInterface({ input: output, crlfDelay: Infinity });
  reader.on('line', text => frames.push(JSON.parse(text)));
  const lines = reader[Symbol.asyncIterator]();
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
  return { input, line, send, expect, read, frames, async start(fields) { count = fields?.messages?.length ?? 1; send(begin(fields)); await expect(provider(1)); },
    async success(round) { await expect({ type: 'done', round }); await finish(true); },
    async error(pattern = /./, requestId = id) {
      const frame = await read();
      assert.deepEqual(Object.keys(frame).sort(), ['error', 'requestId', 'type']);
      assert.equal(frame.type, 'error'); assert.equal(frame.requestId, requestId);
      assert.match(frame.error, pattern); await finish(false);
    },
  };
}

test('streamed tools arriving out of index order execute once in verified receipt order', opts, async t => {
  const read = call('inspect-1', 'lookup', '{"model":"part.step"}');
  const write = call('save-2', 'save', '{"model":"part.3dm"}');
  for (const [label, streamed, reject] of [
    ['complete reversed stream', [write, read]],
    ['stream disconnected after the second call arrived first', [write]],
    ['changed arguments', [{ ...write, arguments: '{}' }, read], true],
    ['changed name', [{ ...write, name: 'lookup' }, read], true],
    ['changed ID', [{ ...write, id: 'another-id' }, read], true],
    ['duplicate streamed ID', [write, write], true],
  ]) await t.test(label, async t => {
    const p = peer(t);
    await p.start();
    let sequence = 0;
    const emit = (type, payload) => p.send({ type: 'provider_event', round: 1,
      event: { v: 2, taskId: 'task-1', attemptId: 'attempt-1', sequence: String(++sequence), type, payload } });
    for (const [blockIndex, item] of streamed.entries()) {
      emit('block.start', { blockIndex, kind: 'tool_call', choiceIndex: 0 });
      emit('tool_call.delta', { blockIndex, id: item.id, name: item.name, argumentsDelta: item.arguments });
      emit('block.end', { blockIndex });
    }
    if (streamed.length === 2) emit('model.finish', { choiceIndex: 0, finishReason: 'tool_calls' });
    p.send(result(1, batch(read, write)));
    if (reject) {
      await p.error();
      assert.equal(p.frames.some(frame => frame.type === 'tool'), false);
      return;
    }
    for (const item of [read, write]) {
      await p.expect(tool(1, item));
      p.send(receipt(1, item.id, 'ok'));
    }
    await p.expect(provider(2)); p.send(result(2, answer())); await p.success(2);
  });
});

test('real DSH overlaps at most four trusted reads, retains out-of-order partial failures and drains before writes and finish', opts, async t => {
  const { default: Llm } = await official('dsh-llm');
  const attempts = [];
  const register = Llm.prototype.registerAdapter;
  t.mock.method(Llm.prototype, 'registerAdapter', function (routes, adapter) {
    const stream = adapter.stream.bind(adapter);
    adapter.stream = async function* (options) {
      attempts.push(options);
      for await (const chunk of stream(options)) {
        const id = `scheduler:${attempts.length}:${chunk.index}`;
        if (chunk.type === 'tool-call-delta') yield { ...chunk, id };
        else if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') yield { ...chunk, block: { ...chunk.block, id } };
        else yield chunk;
      }
    };
    return register.call(this, routes, adapter);
  });
  const p = peer(t);
  await p.start({ tools: [definition('app_get_context'), definition('save'), definition('finish_task')],
    toolPolicies: { version: 1, maxParallel: 4, tools: [{ name: 'app_get_context', readOnly: true, concurrencySafe: true }] } });
  const reads = Array.from({ length: 6 }, (_, i) => call(`read-${i + 1}`, 'app_get_context', JSON.stringify({ key: i })));
  const write = call('write', 'save'), after = call('read-after', 'app_get_context'), finish = call('finish', 'finish_task', '{"summary":"Verified delivery"}');
  p.send(result(1, batch(...reads, write, after, finish)));
  for (const c of reads.slice(0, 4)) await p.expect(tool(1, c)); // Four bodies start without receiving any result.
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(p.frames.filter(frame => frame.type === 'tool').length, 4, 'The fifth call must wait for capacity');
  p.send(receipt(1, reads[3].id, 'four'));
  await p.expect(tool(1, reads[4]));
  p.send(receipt(1, reads[1].id, 'two'));
  await p.expect(tool(1, reads[5]));
  p.send(receipt(1, reads[2].id, { error: 'one bounded read failed' }, true));
  p.send(receipt(1, reads[5].id, 'six'));
  p.send(receipt(1, reads[4].id, 'five'));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(p.frames.filter(frame => frame.type === 'tool').length, 6, 'Writes must wait for every preceding read');
  p.send(receipt(1, reads[0].id, 'one'));
  await p.expect(tool(1, write));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(p.frames.filter(frame => frame.type === 'tool').length, 7, 'Following reads must not overtake an exclusive write');
  p.send(receipt(1, write.id, 'saved'));
  await p.expect(tool(1, after));
  p.send(receipt(1, after.id, 'after'));
  await p.expect(tool(1, finish));
  p.send(receipt(1, finish.id, { summary: 'Verified delivery' }));
  await p.expect(provider(2));
  p.send({ type: 'local_final', round: 2, summary: 'Verified delivery' });
  await p.success(2);
  const outcomes = attempts[1].messages.filter(message => message.role === 'tool');
  assert.equal(outcomes.length, 9);
  assert.deepEqual(outcomes.map(message => message.isError), [false, false, true, false, false, false, false, false, false]);
  assert.deepEqual(outcomes.map(message => message.content[0].text), ['one', 'two', '{"error":"one bounded read failed"}', 'four', 'five', 'six', 'saved', 'after', '{"summary":"Verified delivery"}']);
});

test('model arguments cannot grant concurrency and undeclared tools remain exclusive', opts, async t => {
  const p = peer(t);
  await p.start({ toolPolicies: { version: 1, maxParallel: 4, tools: [] } });
  const calls = [call('pretended-read', 'lookup', '{"readOnly":true,"concurrencySafe":true}'), call('still-exclusive', 'save')];
  p.send(result(1, batch(...calls)));
  await p.expect(tool(1, calls[0]));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(p.frames.filter(frame => frame.type === 'tool').length, 1);
  p.send(receipt(1, calls[0].id, 'read'));
  await p.expect(tool(1, calls[1]));
  p.send(receipt(1, calls[1].id, 'saved'));
  await p.expect(provider(2)); p.send(result(2, answer())); await p.success(2);
});

test('a host declaration outside the bundled safe-read manifest still remains exclusive', opts, async t => {
  const p = peer(t);
  await p.start({ toolPolicies: { version: 1, maxParallel: 4, tools: [{ name: 'lookup', readOnly: true, concurrencySafe: true }] } });
  const calls = [call('unreviewed-one'), call('unreviewed-two')];
  p.send(result(1, batch(...calls)));
  await p.expect(tool(1, calls[0]));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(p.frames.filter(frame => frame.type === 'tool').length, 1);
  p.send(receipt(1, calls[0].id, 'one'));
  await p.expect(tool(1, calls[1])); p.send(receipt(1, calls[1].id, 'two'));
  await p.expect(provider(2)); p.send(result(2, answer())); await p.success(2);
});

test('official subagent and team parallel metadata cannot bypass the native safe-read policy', opts, async t => {
  const p = peer(t);
  await p.start({ delegation: { preset: 'standard', team: true },
    tools: ['app_get_context', 'list_agents', 'team_task_list', 'subagent'].map(definition),
    toolPolicies: { version: 1, maxParallel: 4, tools: [{ name: 'app_get_context', readOnly: true, concurrencySafe: true }] } });
  const reads = Array.from({ length: 4 }, (_, i) => call(`safe-read-${i}`, 'app_get_context'));
  const controls = [call('exclusive-list', 'list_agents'), call('exclusive-team', 'team_task_list'),
    call('exclusive-paid-child', 'subagent', '{"description":"Review","prompt":"Review the saved results","name":"reviewer"}')];
  p.send(result(1, batch(...reads, ...controls)));
  for (const c of reads) await p.expect(tool(1, c));
  p.send(receipt(1, reads[3].id, 'four'));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(p.frames.filter(frame => frame.type === 'tool').length, 4, 'Preset tools must wait for the active reads to drain');
  for (const c of reads.slice(0, 3)) p.send(receipt(1, c.id, c.id));
  for (const [index, c] of controls.entries()) {
    await p.expect(tool(1, c));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(p.frames.filter(frame => frame.type === 'tool').length, 5 + index);
    p.send(receipt(1, c.id, 'Native approval denied', true));
  }
  // Four identical reads crossed 3 before the unrelated controls reset the chain.
  await p.expect({ ...provider(2), repeatThreshold: 3 }); p.send(result(2, answer())); await p.success(2);
  assert(!p.frames.some(frame => frame.type === 'child_provider'));
});

test('an unknown native outcome drains issued reads, acknowledges zero-dispatch calls and lets the model inspect on a fresh step', opts, async t => {
  const p = peer(t);
  await p.start({ tools: [definition('app_get_context'), definition('save'), definition('finish_task')],
    toolPolicies: { version: 1, maxParallel: 4, tools: [{ name: 'app_get_context', readOnly: true, concurrencySafe: true }] } });
  const reads = Array.from({ length: 5 }, (_, i) => call(`drain-${i}`, 'app_get_context'));
  const write = call('never-write', 'save'), finish = call('never-finish', 'finish_task', '{"summary":"Not completed"}');
  p.send(result(1, batch(...reads, write, finish)));
  for (const c of reads.slice(0, 4)) await p.expect(tool(1, c));
  p.send({ ...receipt(1, reads[1].id, { error: 'The native effect outcome is unknown' }, true), outcome: 'unknown' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(p.frames.filter(frame => frame.type === 'tool').length, 4);
  assert(!p.frames.some(frame => frame.type === 'error'), 'In-flight receipts must be drained before replanning');
  for (const c of [reads[3], reads[0], reads[2]]) p.send(receipt(1, c.id, c.id));
  for (const c of [reads[4], write, finish]) {
    await p.expect({ type: 'tool_not_dispatched', round: 1, callId: c.id, name: c.name, arguments: c.arguments, reason: 'prior_unknown' });
    p.send(receipt(1, c.id, { notDispatched: true, reason: 'prior_unknown' }, true));
  }
  await p.expect({ ...provider(2), repeatThreshold: 5 });
  const inspect = call('independent-read', 'app_get_context');
  p.send(result(2, batch(inspect)));
  await p.expect(tool(2, inspect));
  p.send(receipt(2, inspect.id, { verified: true }));
  await p.expect(provider(3)); p.send(result(3, answer())); await p.success(3);
});

test('only the top-level native outcome flag classifies uncertainty; business output remains data', opts, async t => {
  await t.test('ordinary product error', async t => {
    const p = peer(t); await p.start();
    const c = call('business-error');
    p.send(result(1, batch(c))); await p.expect(tool(1, c));
    p.send(receipt(1, c.id, { outcome: 'unknown', error: 'A documented business failure' }, true));
    await p.expect(provider(2)); p.send(result(2, answer())); await p.success(2);
  });
  await t.test('uncertainty cannot claim success', async t => {
    const p = peer(t); await p.start();
    const c = call('invalid-uncertain-success');
    p.send(result(1, batch(c))); await p.expect(tool(1, c));
    p.send({ ...receipt(1, c.id, 'unconfirmed', false), outcome: 'unknown' });
    await p.error(/outcome classification/);
  });
});

test('legacy zero-dispatch resource evidence drains peers and stops later tools without claiming an unknown execution', opts, async t => {
  const p = peer(t);
  await p.start({ tools: [definition('app_get_context'), definition('save')],
    toolPolicies: { version: 1, maxParallel: 4, tools: [{ name: 'app_get_context', readOnly: true, concurrencySafe: true }] } });
  const reads = Array.from({ length: 4 }, (_, i) => call(`resource-${i}`, 'app_get_context'));
  const write = call('resource-blocked-write', 'save');
  p.send(result(1, batch(...reads, write)));
  for (const c of reads) await p.expect(tool(1, c));
  p.send({ ...receipt(1, reads[1].id, { notDispatched: true, reason: 'resource_blocked' }, true), outcome: 'not_dispatched' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert(!p.frames.some(frame => frame.type === 'error'), 'Already-issued peers must retain their real outcomes');
  for (const c of [reads[3], reads[0], reads[2]]) p.send(receipt(1, c.id, c.id));
  await p.expect({ type: 'tool_not_dispatched', round: 1, callId: write.id, name: write.name, arguments: write.arguments, reason: 'prior_unknown' });
  p.send({ ...receipt(1, write.id, { notDispatched: true, reason: 'prior_unknown' }, true), outcome: 'not_dispatched' });
  await p.error(/RUNTIME_RECONCILIATION_REQUIRED/);
  assert(!p.frames.some(frame => frame.type === 'provider' && frame.round > 1));
});

test('typed resource admission errors allow the model to replan with the original tools after native skips this batch', opts, async t => {
  const p = peer(t);
  await p.start({ tools: [definition('inspect'), definition('save')] });
  const first = call('blocked', 'inspect'), skipped = call('dependent', 'save');
  p.send(result(1, batch(first, skipped)));
  for (const [c, code] of [[first, 'RESOURCE_OUTCOME_UNKNOWN'], [skipped, 'RESOURCE_BATCH_SKIPPED']]) {
    await p.expect(tool(1, c));
    const output = { notDispatched: true, reason: 'resource_blocked', code, error: 'No grant was issued.' };
    p.send({ ...receipt(1, c.id, output, true), outcome: 'not_dispatched' });
  }
  await p.expect(provider(2));
  const revised = call('new-decision', 'save');
  p.send(result(2, batch(revised))); await p.expect(tool(2, revised));
  p.send(receipt(2, revised.id, 'confirmed'));
  await p.expect(provider(3)); p.send(result(3, answer())); await p.success(3);
});

test('native not-dispatched classification rejects success, extra fields and unverified reasons', opts, async t => {
  for (const [label, output, isError] of [
    ['success', { notDispatched: true, reason: 'resource_blocked' }, false],
    ['extra authority', { notDispatched: true, reason: 'resource_blocked', approved: true }, true],
    ['unverified reason', { notDispatched: true, reason: 'model-said-so' }, true],
    ['unverified code', { notDispatched: true, reason: 'resource_blocked', code: 'OTHER', error: 'skip' }, true],
    ['unknown cannot replan', { notDispatched: true, reason: 'prior_unknown', code: 'RESOURCE_LOCK_TIMEOUT', error: 'skip' }, true],
  ]) await t.test(label, async t => {
    const p = peer(t); await p.start(); const c = call('bad-zero-proof');
    p.send(result(1, batch(c))); await p.expect(tool(1, c));
    p.send({ ...receipt(1, c.id, output, isError), outcome: 'not_dispatched' });
    await p.error(/classification|zero-dispatch proof/);
  });
});

test('parallel tool slots reject duplicate replies and cancellation drains all pending exchanges', opts, async t => {
  for (const cancel of [false, true]) await t.test(cancel ? 'cancel' : 'duplicate', async t => {
    const p = peer(t);
    await p.start({ tools: [definition('app_get_context')], toolPolicies: { version: 1, maxParallel: 4, tools: [{ name: 'app_get_context', readOnly: true, concurrencySafe: true }] } });
    const calls = Array.from({ length: 4 }, (_, i) => call(`pending-${i}`, 'app_get_context'));
    p.send(result(1, batch(...calls)));
    for (const c of calls) await p.expect(tool(1, c));
    if (cancel) p.send({ type: 'cancel' });
    else p.input.write(p.line(receipt(1, calls[3].id, 'settled once')) + p.line(receipt(1, calls[3].id, 'duplicate')));
    await p.error(cancel ? /cancel/i : /Unexpected frame/);
    assert(!p.frames.some(frame => frame.type === 'provider' && frame.round > 1));
  });
});

test('invalid or unsafe native concurrency declarations fail before any provider request', opts, async t => {
  const safe = { name: 'lookup', readOnly: true, concurrencySafe: true };
  for (const [label, fields] of [
    ['excessive pool', { toolPolicies: { version: 1, maxParallel: 5, tools: [safe] } }],
    ['unknown version', { toolPolicies: { version: 2, maxParallel: 4, tools: [safe] } }],
    ['unknown tool', { toolPolicies: { version: 1, maxParallel: 4, tools: [{ ...safe, name: 'unoffered' }] } }],
    ['duplicate declaration', { toolPolicies: { version: 1, maxParallel: 4, tools: [safe, safe] } }],
    ['missing read-only guarantee', { toolPolicies: { version: 1, maxParallel: 4, tools: [{ ...safe, readOnly: false }] } }],
    ['terminal cannot be shared', { tools: [definition('finish_task')], toolPolicies: { version: 1, maxParallel: 4, tools: [{ ...safe, name: 'finish_task' }] } }],
  ]) await t.test(label, async t => {
    const p = peer(t); p.send(begin(fields)); await p.error(/native/i);
  });
});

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

async function observeSession(t) {
  const { default: Agents } = await official('dsh-agent');
  const create = Agents.prototype.create, events = [];
  t.mock.method(Agents.prototype, 'create', async function (options) {
    const handle = await create.call(this, options);
    handle.agent.ctx.on('session/event', (session, event) => {
      if (session === handle.agent.session) events.push(event);
    });
    return handle;
  });
  return events;
}

function assertSteeredSteps(events, steps, steeredAfter) {
  const ofType = type => events.filter(event => event.type === type);
  assert.equal(ofType('turn/start').length, 1);
  assert.equal(ofType('turn/end').length, 1);
  const turn = ofType('turn/start')[0].data.turn;
  assert.deepEqual(ofType('step/start').map(({ data }) => [data.turn, data.step]),
    Array.from({ length: steps }, (_, i) => [turn, i + 1]));
  const markers = ofType('agent/inbox/spliced').filter(({ data }) =>
    data.inserted.some(message => message.source.kind === 'drawer-steering-continuation'));
  assert.equal(markers.length, steeredAfter.length);
  for (const [i, step] of steeredAfter.entries()) {
    assert.equal(markers[i].data.target, 'next-step');
    assert(ofType('step/start')[step - 1].seq < markers[i].seq && markers[i].seq < ofType('step/end')[step - 1].seq);
  }
}

test('continues the same DSH turn when a supplement arrives before the provider finishes', opts, async t => {
  const events = await observeSession(t);
  const p = peer(t);
  await p.start();
  p.send({ ...result(1, answer('The first reply.')), continueWithSteering: true });
  await p.expect(provider(2));
  const lookup = call('followup');
  p.send(result(2, batch(lookup))); await p.expect(tool(2, lookup));
  p.send(receipt(2, lookup.id, 'found')); await p.expect(provider(3));
  p.send(result(3, answer('Included the supplement.'))); await p.success(3);
  assertSteeredSteps(events, 3, [1]);
});

test('alpha.4 commits a rejected finish before blocking the next step without another provider', opts, async t => {
  const events = await observeSession(t);
  const root = await mkdtemp(join(tmpdir(), 'drawer-verification-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = { version: 2, root, accountId: 'account-a', conversationId: 'chat-a', runId: 'verification-run' };
  const p = peer(t, { id: runtime.runId });
  p.send(begin({ sessionId: runtime.conversationId, runtime, tools: [definition('finish_task')] }));
  assert.equal((await p.read()).type, 'provider');
  const c = call('finish', 'finish_task', '{"summary":"proposal"}');
  p.send(result(1, batch(c)));
  await p.expect(tool(1, c));
  const output = { kind: 'runtime_verification', nextAction: 'reconcile', error: 'canvas revision changed' };
  p.send(receipt(1, c.id, output, true));
  await p.error(/^RUNTIME_VERIFICATION_BLOCKED:/);
  const rejected = events.find(e => e.type === 'tool/result');
  const end = events.find(e => e.type === 'turn/end');
  assert.equal(rejected.data.message.isError, true);
  assert.equal(end.data.reason.kind, 'blocked');
  assert(rejected.seq < end.seq);
  assert.equal(events.filter(e => e.type === 'step/start').length, 1);
  assert.equal(p.frames.filter(f => f.type === 'provider').length, 1);
  const hash = text => createHash('sha256').update(text).digest('hex');
  const sessionId = hash(JSON.stringify(['drawer-runtime-v2', runtime.accountId, runtime.conversationId]));
  const db = new DatabaseSync(join(root, hash(runtime.accountId), sessionId, 'runtime.sqlite3'), { readOnly: true });
  try {
    const row = db.prepare('SELECT state, receipt_json FROM tool_executions WHERE call_id = ?').get(c.id);
    assert.equal(row.state, 'settled');
    assert.deepEqual(JSON.parse(row.receipt_json), { isError: true, output });
    assert.deepEqual(db.prepare('SELECT state FROM model_calls').all().map(row => row.state), ['settled']);
  } finally { db.close(); }
});

test('ordinary tool failures and repairable finish feedback keep their next step', opts, async t => {
  for (const [name, nextAction] of [['lookup', 'reconcile'], ['finish_task', 'update_plan_then_repair']]) {
    const p = peer(t), c = call('ordinary', name, name === 'finish_task' ? '{"summary":"proposal"}' : '{}');
    await p.start({ tools: [definition(name)] });
    p.send(result(1, batch(c)));
    await p.expect(tool(1, c));
    p.send(receipt(1, c.id, { kind: 'runtime_verification', nextAction }, true));
    await p.expect(provider(2));
    p.send(result(2, answer()));
    await p.success(2);
  }
});

test('runtime keeps consecutive supplements in one turn across native retry and tool settlement', opts, async t => {
  const events = await observeSession(t);
  const root = await mkdtemp(join(tmpdir(), 'drawer-steer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = { version: 2, root, accountId: 'account-a', conversationId: 'chat-a', runId: 'steered-run' };
  const p = peer(t, { id: runtime.runId });
  p.send(begin({ sessionId: runtime.conversationId, runtime }));
  const { contextSections, contextRevision, ...first } = await p.read();
  assert.deepEqual(first, { requestId: runtime.runId, ...provider(1) });
  assert(Array.isArray(contextSections) && contextRevision);
  const next = round => p.expect({ ...provider(round), contextSections, contextRevision });
  const a = { id: 'supplement-1', content: 'native-only first' };
  const b = { id: 'supplement-2', content: 'native-only second' };
  const emit = (sequence, type, payload) => p.send({ type: 'provider_event', round: 1,
    event: { v: 2, taskId: 'task-1', attemptId: 'attempt-1', sequence, type, payload } });
  emit('1', 'block.start', { blockIndex: 0, kind: 'text', choiceIndex: 0 });
  emit('2', 'text.delta', { blockIndex: 0, text: 'Initial' });
  p.send({ ...result(1, answer('Initial response')), continueWithSteering: true });
  await next(2);
  p.send({ ...result(2, answer('Revised response')), steering: [a], continueWithSteering: true });
  await next(3);
  const retry = retryProof(runtime.runId, 3);
  p.send({ type: 'provider_retry', round: 3, retry, steering: [b] });
  await p.expect({ type: 'provider_retry_ready', round: 3, providerRequestId: retry.providerRequestId, taskId: retry.taskId, retry: 1 });
  await next(4);
  const save = call('saved-once', 'save');
  p.send(result(4, batch(save))); await p.expect(tool(4, save));
  p.send(receipt(4, save.id, 'saved')); await next(5);
  p.send(result(5, answer())); await p.success(5);
  assertSteeredSteps(events, 4, [1, 2]);
  assert.deepEqual(events.find(e => e.type === 'assistant/message').data.message.content, [{ type: 'text', text: 'Initial response' }]);
  assert.deepEqual(events.filter(e => e.type === 'tool/call').map(e => e.data.step), [3]);
  assert(!JSON.stringify([events, p.frames]).includes('native-only'), 'only Rust supplies supplement content to the provider');
  const hash = text => createHash('sha256').update(text).digest('hex');
  const sessionId = hash(JSON.stringify(['drawer-runtime-v2', runtime.accountId, runtime.conversationId]));
  const db = new DatabaseSync(join(root, hash(runtime.accountId), sessionId, 'runtime.sqlite3'), { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT message_id FROM steering_events WHERE state = 'applied' ORDER BY rowid").all()
      .map(row => row.message_id), [a.id, b.id]);
  } finally { db.close(); }
});

test('a steering flag cannot bypass the native tool dispatch boundary', opts, async t => {
  const p = peer(t); await p.start();
  p.send({ ...result(1, batch(call('forbidden'))), continueWithSteering: true });
  await p.error(/Invalid steering continuation/);
  assert.equal(p.frames.length, 2);
});

test('cancelling the steered step never starts a new turn or emits a false done', opts, async t => {
  const events = await observeSession(t);
  const p = peer(t); await p.start();
  p.send({ ...result(1, answer()), continueWithSteering: true });
  await p.expect(provider(2));
  p.send({ type: 'cancel' }); await p.error(/cancel/i);
  assert.equal(events.filter(e => e.type === 'turn/start').length, 1);
  assert.deepEqual(p.frames.map(f => f.type), ['provider', 'provider', 'error']);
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
  const { default: ToolsService } = await official('dsh-tools');
  const execute = t.mock.method(ToolsService.prototype, 'execute'); // calls through to the installed guarded pipeline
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
  // All three notices belong to the same batch. Only its last threshold is transmitted.
  await p.expect({ ...provider(2), repeatThreshold: 8 });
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
  await t.test('a long project can finish after two hours without replaying the first tool', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const p = peer(t); await p.start();
    const c = call('saved-once');
    p.send(result(1, batch(c))); await p.expect(tool(1, c));
    t.mock.timers.tick(2 * 60 * 60_000);
    p.send(receipt(1, c.id, true)); await p.expect(provider(2));
    p.send(result(2, answer())); await p.success(2);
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
