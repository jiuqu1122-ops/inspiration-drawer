/* global Buffer, process, setTimeout, URL */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, toNamespacedPath } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
const harness = process.env.DSH_TEST_RUNTIME || fileURLToPath(new URL('../../src-tauri/harness-host/', import.meta.url));
const feature = name => import(pathToFileURL(join(harness, 'features', name)).href);
const { inspectRuntimeSession, openRuntimeSession, reconcileRuntimeRecord } = await feature('runtime-session.mjs');
const { handlePlanning } = await feature('planning.mjs');
const worker = join(harness, 'turn-worker.mjs');
const recoveryScript = join(harness, 'runtime-recovery.mjs');
const hash = value => createHash('sha256').update(value).digest('hex');
const context = [{ role: 'user', content: 'Continue the approved task.' }];
const scope = (root, runId, accountId = 'account-a', conversationId = 'conversation-a') => ({ version: 2, root, accountId, conversationId, runId });
const domain = config => join(config.root, hash(config.accountId), hash(JSON.stringify(['drawer-runtime-v2', config.accountId, config.conversationId])));
const nativeStart = runtime => ({ runtime, requestId: runtime.runId, sessionId: runtime.conversationId });
const declaration = name => ({ type: 'function', function: { name, parameters: { type: 'object' } } });
const children = new WeakMap();

test('authorized failed-model retries preserve unknown identities and completed tools across process resume', {timeout:20_000},async t=>{
  const root=await fixture(t),config=scope(root,'native-retry-first');
  const first=peer(t,config,{tools:[declaration('save')]}); await first.read('provider');
  first.send({type:'result',round:1,result:{content:'',toolCalls:[{id:'saved-once',name:'save',arguments:'{}'}]}});
  await first.read('tool'); first.send({type:'tool_result',round:1,callId:'saved-once',output:'saved once',isError:false});
  await first.read('provider');
  const sessionId=hash(JSON.stringify(['drawer-runtime-v2',config.accountId,config.conversationId]));
  const supplement={id:'retry-supplement',content:'Keep the accepted user supplement.'};
  await mkdir(join(domain(config),'native-steering'));
  await writeFile(join(domain(config),'native-steering',`${hash(supplement.id)}.json`),JSON.stringify({v:2,sessionId,
    runId:config.runId,messageId:supplement.id,content:supplement.content,receivedAt:Date.now()}));
  const retry={source:'dsh-native',code:'UPSTREAM_RESULT_UNKNOWN',providerRequestId:`${config.runId}.dsh-r2`,taskId:'original-unknown-task',queries:6,retry:1};
  first.send({type:'provider_retry',round:2,retry,steering:[supplement]});
  assert.deepEqual(await first.read('provider_retry_ready'),{type:'provider_retry_ready',requestId:config.runId,round:2,
    providerRequestId:retry.providerRequestId,taskId:retry.taskId,retry:1});
  const old=readJournal(config,'SELECT state,identity_json,receipt_json FROM model_calls WHERE round=2')[0];
  assert.equal(old.state,'acknowledged_unknown');
  assert.equal(JSON.parse(old.identity_json).taskId,retry.taskId);
  assert.equal(JSON.parse(old.receipt_json).resultUnknown,true);
  assert.equal(readJournal(config,'SELECT count(*) count FROM native_model_retries')[0].count,1);
  assert.deepEqual(readJournal(config,'SELECT message_id,state FROM steering_events'),[{message_id:supplement.id,state:'applied'}]);
  await first.read('provider'); await first.answer(3);
  const inspection=await inspectRuntimeSession(nativeStart(config));
  assert.equal(inspection.models[0].state,'acknowledged_unknown');
  assert.equal(inspection.models[0].blocking,false);
  assert.equal(inspection.recoveries[0].disposition,'acknowledged_unknown');
  const next=peer(t,scope(root,'native-retry-resumed')); await next.read('provider'); await next.answer();
  assert.equal(readJournal(config,'SELECT * FROM tool_executions').length,1);
});

test('missing reference retry reconciles a known pre-inference failure without replaying completed tools', {timeout:20_000}, async t => {
  const root = await fixture(t), config = scope(root, 'missing-reference-retry');
  const first = peer(t, config, { tools:[declaration('save')] });
  await first.read('provider');
  first.send({type:'result',round:1,result:{content:'',toolCalls:[{id:'save-once',name:'save',arguments:'{}'}]}});
  await first.read('tool');
  first.send({type:'tool_result',round:1,callId:'save-once',output:'saved',isError:false});
  await first.read('provider');
  const retry = {source:'dsh-native',code:'CHAT_REFERENCE_MISSING',providerRequestId:`${config.runId}.dsh-r2`,taskId:'missing-task',queries:1,retry:1};
  first.send({type:'provider_retry',round:2,retry});
  assert.deepEqual(await first.read('provider_retry_ready'),{type:'provider_retry_ready',requestId:config.runId,round:2,
    providerRequestId:retry.providerRequestId,taskId:retry.taskId,retry:1});
  const [old] = readJournal(config,'SELECT state,identity_json,receipt_hash,receipt_json FROM model_calls WHERE round=2');
  assert.equal(old.state,'reconciled');
  assert.deepEqual(JSON.parse(old.identity_json),{taskId:retry.taskId,requestId:retry.providerRequestId});
  const [row] = readJournal(config,'SELECT proof_json FROM native_model_retries WHERE round=2');
  const proof = JSON.parse(row.proof_json);
  assert.equal(old.receipt_hash,hash(row.proof_json));
  assert.deepEqual(JSON.parse(old.receipt_json),{retry:proof,resultUnknown:false});
  assert.equal(proof.terminalStatus,'failed');
  assert.equal(proof.code,retry.code);
  assert.equal(proof.queries,1);
  await first.read('provider'); await first.answer(3);
  const inspection = await inspectRuntimeSession(nativeStart(config));
  assert.deepEqual(inspection.models,[]);
  assert.equal(inspection.recoveries[0].disposition,'failed');
  const next = peer(t,scope(root,'after-reference-retry')); await next.read('provider'); await next.answer();
  assert.equal(readJournal(config,'SELECT * FROM tool_executions').length,1);
});

test('native sandbox environment stop persists a known failed receipt, forbids the next model and resumes without replay', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'sandbox-blocked');
  const first = peer(t, config, { tools: [declaration('run_command'), declaration('save')] });
  await first.read('provider');
  first.send({ type:'result',round:1,result:{ content:'',toolCalls:[
    {id:'blocked-command',name:'run_command',arguments:'{}'}, {id:'must-not-run',name:'save',arguments:'{}'}] } });
  assert.equal((await first.read('tool')).name,'run_command');
  const output={error:'SANDBOX_PREPARATION_FAILED: Win32 5',dispatched:false};
  first.send({type:'tool_result',round:1,callId:'blocked-command',output,isError:true,stopAfterReceipt:'sandbox_environment'});
  await first.refused(/^SANDBOX_ENVIRONMENT_BLOCKED:/);
  assert.deepEqual(readJournal(config,'SELECT round,state FROM model_calls'),[{round:1,state:'settled'}]);
  const tools=readJournal(config,'SELECT call_id,state,receipt_json FROM tool_executions');
  assert.equal(tools.length,1); assert.equal(tools[0].state,'settled');
  assert.deepEqual(JSON.parse(tools[0].receipt_json),{output,isError:true,stopAfterReceipt:'sandbox_environment'});
  assert.deepEqual(readJournal(config,'SELECT status,error_code FROM agent_runs'),[{status:'failed',error_code:'SANDBOX_ENVIRONMENT_BLOCKED'}]);
  const next=peer(t,scope(root,'after-environment-repair'));
  await next.read('provider'); await next.answer();
  assert.equal(readJournal(config,'SELECT * FROM tool_executions').length,1,'No command or following write may replay on resume');
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'drawer-runtime-v2-'));
  const peers = new Set(); children.set(t, peers);
  t.after(async () => {
    for (const { child, closed } of peers) { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; }
    await rm(root, { recursive: true, force: true });
  });
  return root;
}
function peer(t, runtime, fields = {}, crashBeforeRound) {
  // Fail the child after DSH flushes the previous step but before journaling
  // a new provider request. Neither SQLite nor the DSH log is edited by a test.
  const flags = crashBeforeRound ? ['--import', 'data:text/javascript,' + encodeURIComponent(`
    import { DatabaseSync } from 'node:sqlite';
    const prepare = DatabaseSync.prototype.prepare;
    let round = 0;
    DatabaseSync.prototype.prepare = function (sql) {
      if (sql.startsWith('INSERT INTO model_calls ') && ++round === ${crashBeforeRound}) process.exit(77);
      return prepare.call(this, sql);
    };
  `)] : [];
  const child = spawn(process.execPath, [...flags, worker], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let diagnostics = '';
  child.stderr.on('data', text => { diagnostics += text; });
  const closed = once(child, 'close');
  children.get(t)?.add({ child, closed });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = frame => child.stdin.write(JSON.stringify({ requestId: runtime.runId, ...frame }) + '\n');
  send({ type: 'start', sessionId: runtime.conversationId, model: 'wallet-model', messages: context, tools: [], runtime, ...fields });
  return {
    send, child,
    async read(type) {
      const next = await lines.next();
      assert(!next.done, diagnostics);
      const packet = JSON.parse(next.value);
      assert.equal(packet.requestId, runtime.runId);
      assert.equal(packet.type, type, JSON.stringify(packet));
      return packet;
    },
    async answer(round = 1, extra = {}) { send({ type: 'result', round, result: { content: 'Done', toolCalls: [] }, ...extra }); await this.read('done'); assert.equal((await closed)[0], 0, diagnostics); },
    async kill() { child.kill(); await closed; },
    async crashed() { assert.equal((await closed)[0], 77, diagnostics); assert.equal((await lines.next()).done, true); },
    async refused(pattern) { assert.match((await this.read('error')).error, pattern); assert.equal((await closed)[0], 1, diagnostics); },
  };
}
async function files(path) {
  const result = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const file = join(path, entry.name);
    if (entry.isDirectory()) result.push(...await files(file));
    else result.push(file);
  }
  return result;
}
function readJournal(config, query) {
  const db = new DatabaseSync(toNamespacedPath(join(domain(config), 'runtime.sqlite3')), { readOnly: true });
  try { return db.prepare(query).all().map(row => ({ ...row })); }
  finally { db.close(); }
}
async function recoveryCli(request, raw) {
  const child = spawn(process.execPath, [recoveryScript], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {}); // Oversized input may be rejected before the pipe finishes draining.
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  child.stdin.end(raw ?? JSON.stringify(request));
  const [code] = await closed;
  assert([0, 1].includes(code), stderr);
  const lines = stdout.trim().split('\n'); assert.equal(lines.length, 1);
  const result = JSON.parse(lines[0]);
  assert.equal(code, result.ok ? 0 : 1);
  return { ...result, raw: stdout };
}

function editFixtureJournal(config, sql) {
  const db = new DatabaseSync(toNamespacedPath(join(domain(config), 'runtime.sqlite3')));
  try { db.exec(sql); } finally { db.close(); }
}

async function interruptAfterReceipt(t, config, name, output = { ok: true }) {
  const first = peer(t, config, { tools: [declaration(name)] }, 2);
  await first.read('provider');
  const args = name === 'todo_write' ? JSON.stringify(output) : '{}';
  first.send({ type: 'result', round: 1, result: { content: '', toolCalls: [{ id: 'first-call', name, arguments: args }] } });
  await first.read('tool');
  first.send({ type: 'tool_result', round: 1, callId: 'first-call', isError: false, output });
  await first.crashed();
  assert.deepEqual(readJournal(config, 'SELECT round, state FROM model_calls'), [{ round: 1, state: 'settled' }]);
}

test('DSH auto-resume offers the official continuation once and rechecks the latest run under the session lease', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'interrupted-read');
  await interruptAfterReceipt(t, config, 'app_get_context');
  const path = (await files(join(domain(config), 'sessions'))).find(file => file.endsWith('session.v4.jsonl'));
  const before = await readFile(path);
  const { result } = await recoveryCli({ operation: 'inspect', start: nativeStart(config) });
  const { CONTINUATION_TEXT } = await feature('session-auto-resume.mjs');
  assert.deepEqual(result.autoResume, { runId: config.runId, startedAt: result.runs[0].started_at, continuation: CONTINUATION_TEXT, checkpoint: true,
    reads: [{ name: 'app_get_context', content: '{"ok":true}', truncated: false, untrusted: true }] });
  assert.deepEqual(await readFile(path), before, 'inspection keeps DSH crash closers in memory');
  const resume = { ...scope(root, 'fresh-read-run'), autoResumeRunId: config.runId };
  await assert.rejects(openRuntimeSession(nativeStart({ ...resume, independentTurn: true })), { code: 'RUNTIME_SCOPE_INVALID' });
  const next = peer(t, resume, { messages: [...context, { role: 'user', content: CONTINUATION_TEXT }] });
  await next.read('provider'); await next.answer();
  assert.equal((await inspectRuntimeSession(nativeStart(config))).autoResume, undefined);
  await peer(t, { ...resume, runId: 'stale-candidate' }).refused(/RUNTIME_AUTO_RESUME_STALE/);
  assert.equal(readJournal(config, 'SELECT * FROM tool_executions').length, 1);
  assert.equal(readJournal(config, 'SELECT * FROM agent_runs').length, 2);
});

test('clean host EOF preserves original-request readback, explicit stop and torn frames stay terminal', { timeout: 20_000 }, async t => {
  const root = await fixture(t);
  for (const ending of ['eof', 'cancel', 'partial', 'error']) {
    const config = scope(root, 'closed-' + ending, 'account-a', 'conversation-' + ending);
    const first = peer(t, config);
    await first.read('provider');
    if (ending === 'cancel' || ending === 'error') first.send({ type: ending });
    first.child.stdin.end(ending === 'partial' ? '{"type":' : '');
    await first.refused(/closed|cancelled|turn error/i);
    const start = nativeStart(config);
    const state = await inspectRuntimeSession(start);
    assert.equal(state.autoResume, undefined, 'a pending request must never be issued again');
    assert.deepEqual(state.pendingAnswer, ending === 'eof' ? { runId: config.runId, round: 1 } : undefined, ending);
    if (ending === 'eof') {
      const proof = { kind: 'model', source: 'wallet-task', runId: config.runId, round: 1, requestId: config.runId,
        taskId: 'original-task', terminalStatus: 'succeeded', result: { content: 'saved', finishReason: 'stop', toolCalls: [] } };
      await reconcileRuntimeRecord(start, proof);
      const recovered = await inspectRuntimeSession(start);
      assert.equal(recovered.completedAnswer?.completedText, 'saved');
      assert.equal(recovered.autoResume, undefined);
    }
    assert.equal(readJournal(config, 'SELECT * FROM model_calls').length, 1);
    assert.deepEqual(readJournal(config, 'SELECT * FROM tool_executions'), []);
  }
});

test('host EOF with an in-flight write never offers a continuation or dispatches remaining tools', { timeout: 20_000 }, async t => {
  const config = scope(await fixture(t), 'closed-during-write');
  const first = peer(t, config, { tools: [declaration('save')] });
  await first.read('provider');
  const toolCalls = ['started', 'never-started'].map(id => ({ id, name: 'save', arguments: '{}' }));
  first.send({ type: 'result', round: 1, result: { content: '', toolCalls } });
  assert.equal((await first.read('tool')).callId, 'started');
  first.child.stdin.end();
  await first.refused(/closed/i);
  const state = await inspectRuntimeSession(nativeStart(config));
  assert.equal(state.autoResume, undefined);
  assert.equal(state.pendingAnswer, undefined);
  assert.deepEqual(readJournal(config, 'SELECT call_id, state FROM tool_executions'), [{ call_id: 'started', state: 'dispatched' }]);
});

test('DSH auto-resume recognizes a turn before first dispatch and excludes a normally ended DSH turn', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'before-model');
  const first = peer(t, config, {}, 1);
  await first.crashed();
  assert.deepEqual(readJournal(config, 'SELECT * FROM model_calls'), []);
  const candidate = (await inspectRuntimeSession(nativeStart(config))).autoResume;
  assert.equal(candidate?.runId, config.runId);
  assert.equal(candidate.checkpoint, undefined);
  assert.deepEqual(candidate.reads, []);
  const next = peer(t, { ...scope(root, 'continue-before-model'), autoResumeRunId: config.runId });
  await next.read('provider'); await next.answer();
  editFixtureJournal(config, "UPDATE agent_runs SET status = 'interrupted'; DELETE FROM model_calls");
  assert.equal((await inspectRuntimeSession(nativeStart(config))).autoResume, undefined);
});

test('DSH auto-resume excludes terminal statuses, stale contexts, unresolved outcomes, pending steering and missing logs', { timeout: 20_000 }, async t => {
  const config = scope(await fixture(t), 'interrupted-web');
  await interruptAfterReceipt(t, config, 'web_fetch', {
    apiKey: 'must-not-echo', info: { filePath: 'must-not-echo', args: 'must-not-echo' }, text: '网页内容🚲'.repeat(2000),
  });
  const inspect = () => inspectRuntimeSession(nativeStart(config));
  const { sessionId, runs, autoResume } = await inspect();
  assert.doesNotMatch(autoResume.reads[0].content, /must-not-echo/);
  assert.match(autoResume.reads[0].content, /网页内容/);
  assert.equal(autoResume.reads[0].truncated, true);
  assert(Buffer.byteLength(JSON.stringify(autoResume.reads)) <= 8192);
  for (const status of ['completed', 'cancelled', 'failed', 'blocked']) {
    editFixtureJournal(config, `UPDATE agent_runs SET status = '${status}'`);
    assert.equal((await inspect()).autoResume, undefined);
  }
  editFixtureJournal(config, "UPDATE agent_runs SET status = 'interrupted'");
  assert.equal((await inspect()).autoResume?.runId, config.runId);
  editFixtureJournal(config, "UPDATE agent_runs SET context_hash = 'stale'");
  assert.equal((await inspect()).autoResume, undefined);
  editFixtureJournal(config, `UPDATE agent_runs SET context_hash = '${runs[0].context_hash}';
    INSERT INTO model_calls (run_id, round, state) VALUES ('older', 1, 'acknowledged_unknown')`);
  assert.equal((await inspect()).autoResume, undefined);
  editFixtureJournal(config, "DELETE FROM model_calls WHERE run_id = 'older'; UPDATE tool_executions SET state = 'dispatched'");
  assert.equal((await inspect()).autoResume, undefined);
  editFixtureJournal(config, "UPDATE tool_executions SET state = 'settled'");
  const steering = join(domain(config), 'native-steering');
  await mkdir(steering);
  await writeFile(join(steering, hash('addition') + '.json'), JSON.stringify({
    v: 2, sessionId, runId: config.runId, messageId: 'addition', receivedAt: Date.now(), content: 'Please wait',
  }));
  assert.equal((await inspect()).autoResume, undefined);
  await rm(steering, { recursive: true });
  assert.equal((await inspect()).autoResume?.runId, config.runId);
  await rm(join(domain(config), 'sessions'), { recursive: true });
  const result = await inspect();
  assert.equal(result.autoResume, undefined);
  assert.equal(result.runs[0].run_id, config.runId);
});

test('DSH auto-resume never restarts a run with unaudited write receipts', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'interrupted-write');
  await interruptAfterReceipt(t, config, 'save');
  assert.equal((await inspectRuntimeSession(nativeStart(config))).autoResume, undefined);
  await peer(t, { ...scope(root, 'unsafe-replay'), autoResumeRunId: config.runId }).refused(/RUNTIME_AUTO_RESUME_STALE/);
  assert.equal(readJournal(config, 'SELECT * FROM agent_runs').length, 1);
});

const textWrite = (file = 'report.md') => ({
  name: 'write', args: { file_path: file, content: 'private body' },
  output: { source: 'dsh-native', nativeTool: 'write', path: 'C:/private/' + file, operation: 'create', before: null, after: 'private body' },
});

async function closeAfterTools(t, config, actions, crashBeforeRound) {
  const tools = [...new Set(actions.map(action => action.name))].map(declaration);
  const runner = peer(t, config, { tools }, crashBeforeRound);
  await runner.read('provider');
  const toolCalls = actions.map(({ name, args }, index) => ({ id: 'step-' + index, name, arguments: JSON.stringify(args) }));
  runner.send({ type: 'result', round: 1, result: { content: '', toolCalls } });
  for (let index = 0; index < actions.length; index++) {
    const call = await runner.read('tool');
    assert.equal(call.callId, toolCalls[index].id);
    runner.send({ type: 'tool_result', round: 1, callId: call.callId, isError: false, output: actions[index].output });
  }
  if (crashBeforeRound) return runner.crashed();
  assert.equal((await runner.read('provider')).round, 2);
  runner.child.stdin.end();
  await runner.refused(/closed/i);
}

test('a paid round after local work is looked up by its own identity, never resubmitted or replayed', { timeout: 20_000 }, async t => {
  const config = scope(await fixture(t), 'second-round-after-write');
  const start = nativeStart(config);
  await closeAfterTools(t, config, [textWrite()]);
  const pending = await inspectRuntimeSession(start);
  assert.equal(pending.autoResume, undefined);
  assert.deepEqual(pending.pendingAnswer, { runId: config.runId, round: 2 });
  const proof = { kind: 'model', source: 'wallet-task', runId: config.runId, round: 2, requestId: config.runId + '.dsh-r2',
    taskId: 'second-task', terminalStatus: 'succeeded', result: { content: 'original result', finishReason: 'stop', toolCalls: [] } };
  await assert.rejects(reconcileRuntimeRecord(start, { ...proof, requestId: config.runId }), /original model round/);
  await reconcileRuntimeRecord(start, proof);
  const result = await inspectRuntimeSession(start);
  assert.deepEqual(result.completedAnswer, { runId: config.runId, round: 2, taskId: 'second-task', completedText: 'original result' });
  assert.equal(result.autoResume, undefined);
  assert.equal(readJournal(config, 'SELECT * FROM tool_executions').length, 1);
  assert.equal(readJournal(config, 'SELECT * FROM model_calls').length, 2);
  editFixtureJournal(config, "UPDATE tool_executions SET arguments_hash = 'wrong'");
  assert.equal((await inspectRuntimeSession(start)).completedAnswer, undefined);
});

test('wallet readback after a checkpoint rejects tool proposals even with the exact long request ID', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'owner-id'.repeat(16));
  const start = nativeStart(config);
  await closeAfterTools(t, config, [textWrite()]);
  const suffix = '.dsh-r2';
  const requestId = config.runId.slice(0, 128 - 65 - suffix.length) + '~' + hash(config.runId) + suffix;
  await reconcileRuntimeRecord(start, { kind: 'model', source: 'wallet-task', runId: config.runId, round: 2, requestId,
    taskId: 'second-task', terminalStatus: 'succeeded',
    result: { content: 'not a final answer', finishReason: 'stop', toolCalls: [{ id: 'must-not-run', name: 'write', arguments: '{}' }] } });
  const result = await inspectRuntimeSession(start);
  assert.equal(result.completedAnswer, undefined);
  assert.equal(result.pendingAnswer, undefined);
  assert.equal(result.autoResume, undefined);
  assert.deepEqual(readJournal(config, 'SELECT call_id FROM tool_executions'), [{ call_id: 'step-0' }]);
});

test('committed file receipts become bounded write summaries, never a replay or a read excerpt', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'checkpoint-local-files');
  const actions = [
    { name: 'read', args: { file_path: 'input.txt' }, output: { source: 'dsh-native', nativeTool: 'read', content: 'original read' } },
    ...Array.from({ length: 7 }, (_, index) => textWrite('file-' + index + '.txt')),
    { name: 'edit', args: { file_path: 'file-6.txt', old_string: 'private body', new_string: 'new private body' },
      output: { source: 'dsh-native', nativeTool: 'edit', path: 'C:/private/file-6.txt', before: 'private body', after: 'new private body' } },
    { name: 'local_project', args: { operation: 'insert', path: 'notes.txt', newText: 'private body', afterLine: 2, version: 'v1' },
      output: { path: 'notes.txt', operation: 'update', version: 'v2', localProjectRevision: 'a'.repeat(64) } },
  ];
  await closeAfterTools(t, config, actions, 2);
  const inspect = () => inspectRuntimeSession(nativeStart(config));
  const { autoResume } = await inspect();
  assert.equal(autoResume.checkpoint, true);
  assert.deepEqual(autoResume.reads.map(read => read.name), ['read']);
  assert.equal(autoResume.omittedWrites, 1);
  assert.equal(autoResume.writes.length, 8);
  assert(Buffer.byteLength(JSON.stringify(autoResume.writes)) <= 8192);
  assert.doesNotMatch(JSON.stringify(autoResume), /private|file-0|old_string|new_string|newText/);
  assert.deepEqual(autoResume.writes.slice(-2).map(entry => [entry.name, JSON.parse(entry.content)]), [
    ['edit', { operation: 'edit', status: 'completed', file: 'file-6.txt' }],
    ['local_project', { operation: 'insert', status: 'completed', file: 'notes.txt' }],
  ]);
  assert(autoResume.writes.every(entry => entry.untrusted === true && entry.truncated === false));
  const next = peer(t, { ...scope(root, 'post-write-followup'), autoResumeRunId: config.runId });
  await next.read('provider'); await next.answer();
  assert.equal(readJournal(config, 'SELECT * FROM tool_executions').length, actions.length);
  assert.equal((await inspect()).autoResume, undefined);
});

test('receipt mismatches, pending operations and arbitrary command or paid results do not allow resumption', { timeout: 20_000 }, async t => {
  const root = await fixture(t);
  const write = textWrite();
  const actions = [
    { ...write, output: { ...write.output, path: 'C:/private/wrong.md' } },
    { ...write, output: { ...write.output, pending: true } },
    { ...write, output: { ...write.output, requiresApproval: true } },
    { ...write, output: { ...write.output, outcomeUnknown: true } },
    { name: 'local_project', args: { operation: 'run', command: 'noop' }, output: { exitCode: 0 } },
    { name: 'generate_image', args: {}, output: { ok: true } },
  ];
  for (const [index, action] of actions.entries()) {
    const config = scope(root, 'closed-unsafe-' + index, 'owner-a', 'conversation-' + index);
    await closeAfterTools(t, config, [action], 2);
    const state = await inspectRuntimeSession(nativeStart(config));
    assert.equal(state.pendingAnswer, undefined);
    assert.equal(state.autoResume, undefined, action.name);
  }
});

test('DSH auto-resume carries a committed task list as typed state without replaying its update', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'interrupted-task-list');
  const todos = [{ content: 'Inspect the document', status: 'in_progress' }];
  await interruptAfterReceipt(t, config, 'todo_write', { todos });
  const { autoResume } = await inspectRuntimeSession(nativeStart(config));
  assert.deepEqual(autoResume.reads, []);
  const next = peer(t, { ...scope(root, 'continue-task-list'), autoResumeRunId: config.runId });
  assert.deepEqual((await next.read('provider')).contextSections[2].items, todos);
  await next.answer();
  assert.equal(readJournal(config, 'SELECT * FROM tool_executions').length, 1);
});

test('Windows long-path journals create, recover and resume across processes without changing a short-path domain', { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
  const root = await fixture(t);
  const shortConfig = scope(join(root, 'short'), 'short-completed');
  const short = peer(t, shortConfig);
  await short.read('provider'); await short.answer();
  const shortJournal = readJournal(shortConfig, 'SELECT * FROM agent_runs');
  const config = scope(join(root, 'long-runtime-location-'.repeat(6), 'dsh-runtime-v2'), 'long-dispatched');
  assert(join(domain(config), 'runtime.sqlite3').length > 260);
  const direct = await openRuntimeSession(nativeStart(config));
  await direct.close();
  const first = peer(t, config, { tools: [declaration('save')] });
  await first.read('provider');
  first.send({ type: 'result', round: 1, result: { content: '', toolCalls: [{ id: 'long-unknown', name: 'save', arguments: '{"path":"approved.txt"}' }] } });
  await first.read('tool'); await first.kill();
  assert.deepEqual((await inspectRuntimeSession(nativeStart(config))).tools.map(tool => tool.callId), ['long-unknown']);
  const inspected = await recoveryCli({ operation: 'inspect', start: nativeStart(config) });
  assert.equal(inspected.ok, true);
  assert.deepEqual(inspected.result.tools.map(tool => tool.callId), ['long-unknown']);
  const reconciled = await recoveryCli({ operation: 'reconcile', start: nativeStart(config), proof: {
    kind: 'tool', source: 'user-confirmation', runId: config.runId, callId: 'long-unknown',
    disposition: 'not_executed', confirmationId: 'native-long-path-confirmation',
  } });
  assert.equal(reconciled.ok, true);
  assert.deepEqual(reconciled.result.tools, []);
  const resumed = peer(t, { ...config, runId: 'long-resumed' });
  await resumed.read('provider'); await resumed.answer();
  assert.equal(readJournal(config, 'SELECT * FROM tool_executions').length, 1, 'A recovered intent must not replay the tool');
  assert.equal(readJournal(config, 'SELECT * FROM runtime_reconciliations').length, 1);
  assert.deepEqual(readJournal(shortConfig, 'SELECT * FROM agent_runs'), shortJournal);
  assert.deepEqual(readJournal(shortConfig, 'SELECT * FROM runtime_reconciliations'), []);
});

test('two separate Node processes resume the official Session, Goal and Todo without replaying completed tools or copying image bytes into events', { timeout: 20_000 }, async t => {
  const root = await fixture(t);
  const config = scope(root, 'first');
  const image = 'data:image/png;base64,' + Buffer.alloc(2048, 42).toString('base64');
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'Reference' }, { type: 'image_url', image_url: { url: image } }] }];
  const first = peer(t, { ...config, planning: { active: true, goal: 'Preserve the approved geometry' } }, { messages, tools: [declaration('todo_write')] });
  const initial = await first.read('provider');
  assert.equal(initial.contextSections[0].active, true);
  assert.equal(initial.contextSections[1].objective, 'Preserve the approved geometry');
  assert.equal(initial.contextRevision, hash(JSON.stringify(initial.contextSections)));
  first.send({ type: 'result', round: 1, result: { content: '', toolCalls: [{ id: 'todo-one', name: 'todo_write', arguments: '{"todos":[{"content":"Inspect saved model","status":"completed"}]}' }] } });
  await first.read('tool');
  first.send({ type: 'tool_result', round: 1, callId: 'todo-one', isError: false,
    output: { todos: [{ content: 'Inspect saved model', status: 'completed' }], counts: { pending: 0, inProgress: 0, completed: 1 } } });
  const updated = await first.read('provider');
  assert.deepEqual(updated.contextSections[2].items, [{ content: 'Inspect saved model', status: 'completed' }]);
  await first.answer(2);
  const second = peer(t, scope(root, 'second'), { messages: [...messages, { role: 'assistant', content: 'Done' }, ...context] });
  const resumed = await second.read('provider');
  assert.equal(resumed.contextSections[1].objective, 'Preserve the approved geometry');
  assert.deepEqual(resumed.contextSections[2].items, updated.contextSections[2].items);
  assert.deepEqual(resumed.contextSlots, [0, 1, 2]);
  await second.answer();
  assert.deepEqual(readJournal(config, 'SELECT status FROM agent_runs ORDER BY started_at').map(row => row.status), ['completed', 'completed']);
  assert.equal(readJournal(config, 'SELECT * FROM tool_executions').length, 1);
  const logs = (await files(join(domain(config), 'sessions'))).filter(path => path.endsWith('.jsonl'));
  assert(logs.length > 0);
  for (const log of logs) assert(!(await readFile(log, 'utf8')).includes(image), 'image bytes must live in bounded context snapshots, not repeated Session admissions');
  await peer(t, config).refused(/RUNTIME_RUN_ALREADY_USED/);
});

test('a real 120-character Chinese todo receipt persists across turns without becoming an unknown tool outcome', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'chinese-todo-first');
  const content = '检查保存模型'.repeat(20);
  assert.equal(content.length, 120);
  assert.equal(Buffer.byteLength(content), 360);
  const args = { todos: [{ content, status: 'in_progress' }] };
  const first = peer(t, config, { tools: [declaration('todo_write')] });
  await first.read('provider');
  first.send({ type: 'result', round: 1, result: { content: '', toolCalls: [{ id: 'chinese-todo', name: 'todo_write', arguments: JSON.stringify(args) }] } });
  await first.read('tool');
  const receipt = await handlePlanning({ operation: 'planning_todo_write', conversationId: config.conversationId,
    messageId: 'chinese-todo-message', callId: 'chinese-todo', args }, { directory: root });
  assert.deepEqual(receipt.todos, args.todos);
  first.send({ type: 'tool_result', round: 1, callId: 'chinese-todo', isError: false, output: receipt });
  assert.deepEqual((await first.read('provider')).contextSections[2].items, args.todos);
  await first.answer(2);
  const second = peer(t, scope(root, 'chinese-todo-second'));
  const resumed = await second.read('provider');
  assert.deepEqual(resumed.contextSections[2].items, args.todos);
  assert.equal(resumed.contextRevision, hash(JSON.stringify(resumed.contextSections)));
  await second.answer();
  assert.deepEqual(readJournal(config, 'SELECT state FROM tool_executions').map(row => row.state), ['settled']);
  assert.deepEqual(readJournal(config, 'SELECT status FROM agent_runs ORDER BY started_at').map(row => row.status), ['completed', 'completed']);
  assert.deepEqual((await inspectRuntimeSession(nativeStart(config))).tools, []);
});

test('a user can regenerate after interruption, but cannot take over a live turn or replay the old request', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'owner');
  const owner = peer(t, config);
  await owner.read('provider');
  await peer(t, { ...scope(root, 'contender'), independentTurn: true }).refused(/DSH turn failed|RUNTIME_/);
  await owner.kill();
  await peer(t, scope(root, 'recover')).refused(/RUNTIME_RECONCILIATION_REQUIRED/);
  assert.deepEqual(readJournal(config, 'SELECT state FROM model_calls').map(row => row.state), ['requested']);
  const retry = peer(t, { ...scope(root, 'manual-retry'), independentTurn: true });
  await retry.read('provider');
  await retry.answer();
  const followup = peer(t, { ...scope(root, 'manual-followup'), independentTurn: true });
  await followup.read('provider');
  await followup.answer();
  assert.deepEqual(readJournal(config, 'SELECT run_id, state FROM model_calls ORDER BY rowid'), [
    { run_id: 'owner', state: 'requested' }, { run_id: 'manual-retry', state: 'settled' },
    { run_id: 'manual-followup', state: 'settled' },
  ]);
});

test('parallel unknown outcomes drain receipts, allow same-run replanning and require reconciliation before a new run', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'parallel-unknown');
  const first = peer(t, config, { tools: [declaration('app_get_context'), declaration('save')],
    toolPolicies: { version: 1, maxParallel: 4, tools: [{ name: 'app_get_context', readOnly: true, concurrencySafe: true }] } });
  await first.read('provider');
  const calls = Array.from({ length: 4 }, (_, i) => ({ id: `parallel-${i}`, name: 'app_get_context', arguments: '{}' }));
  const write = { id: 'blocked-write', name: 'save', arguments: '{"path":"approved.txt"}' };
  first.send({ type: 'result', round: 1, result: { content: '', toolCalls: [...calls, write] } });
  for (const call of calls) assert.equal((await first.read('tool')).callId, call.id);
  first.send({ type: 'tool_result', round: 1, callId: calls[1].id, isError: true, outcome: 'unknown', output: { error: 'Native outcome could not be confirmed' } });
  for (const call of [calls[3], calls[0], calls[2]]) first.send({ type: 'tool_result', round: 1, callId: call.id, isError: false, output: { observed: call.id } });
  assert.deepEqual(await first.read('tool_not_dispatched'), { type: 'tool_not_dispatched', requestId: config.runId,
    round: 1, callId: write.id, name: write.name, arguments: write.arguments, reason: 'prior_unknown' });
  first.send({ type: 'tool_result', round: 1, callId: write.id, isError: true, output: { notDispatched: true, reason: 'prior_unknown' } });
  // The original turn may inspect the outcome. A model answer cannot settle
  // an unknown tool receipt or authorize a second run.
  assert.equal((await first.read('provider')).round, 2);
  await first.answer(2);
  const saved = readJournal(config, 'SELECT call_id, state, receipt_json FROM tool_executions ORDER BY call_id');
  assert.equal(saved.find(row => row.call_id === write.id).state, 'not_dispatched');
  assert.deepEqual(JSON.parse(saved.find(row => row.call_id === write.id).receipt_json), { notDispatched: true, reason: 'prior_unknown' });
  assert.equal(saved.find(row => row.call_id === calls[1].id).state, 'dispatched');
  assert.equal(JSON.parse(saved.find(row => row.call_id === calls[1].id).receipt_json).outcome, 'unknown');
  for (const call of [calls[0], calls[2], calls[3]]) assert.equal(saved.find(row => row.call_id === call.id).state, 'settled');
  const state = await inspectRuntimeSession(nativeStart(config));
  assert.deepEqual(state.tools.map(tool => tool.callId), [calls[1].id]);
  await peer(t, scope(root, 'unknown-blocked-restart')).refused(/RUNTIME_RECONCILIATION_REQUIRED/);
  assert.equal(readJournal(config, 'SELECT * FROM tool_executions').length, 5, 'Restart may not reissue a dispatched or skipped tool');
  await reconcileRuntimeRecord(nativeStart(config), { kind: 'tool', source: 'user-confirmation', runId: config.runId,
    callId: calls[1].id, disposition: 'completed', confirmationId: 'native-original-outcome-confirmed' });
  const resumed = peer(t, scope(root, 'after-unknown-reconciliation'));
  await resumed.read('provider'); await resumed.answer();
  assert.equal(readJournal(config, 'SELECT * FROM tool_executions').length, 5);
  assert.deepEqual((await inspectRuntimeSession(nativeStart(config))).tools, []);
});

test('a crash preserves a later successful parallel receipt even before earlier DSH results can commit', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'parallel-crash');
  const first = peer(t, config, { tools: [declaration('app_get_context')],
    toolPolicies: { version: 1, maxParallel: 4, tools: [{ name: 'app_get_context', readOnly: true, concurrencySafe: true }] } });
  await first.read('provider');
  const calls = Array.from({ length: 4 }, (_, i) => ({ id: `crash-read-${i}`, name: 'app_get_context', arguments: '{}' }));
  first.send({ type: 'result', round: 1, result: { content: '', toolCalls: calls } });
  for (const call of calls) assert.equal((await first.read('tool')).callId, call.id);
  first.send({ type: 'tool_result', round: 1, callId: calls[2].id, isError: false, output: { observed: 'authoritative third read' } });
  let settled = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    settled = readJournal(config, "SELECT state FROM tool_executions WHERE call_id = 'crash-read-2'")[0]?.state === 'settled';
    if (settled) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert(settled, 'The genuine out-of-order receipt must be durable before crashing');
  await first.kill();
  const state = await inspectRuntimeSession(nativeStart(config));
  assert.deepEqual(state.tools.map(tool => tool.callId).sort(), [calls[0].id, calls[1].id, calls[3].id]);
  await peer(t, scope(root, 'parallel-crash-blocked')).refused(/RUNTIME_RECONCILIATION_REQUIRED/);
  const saved = readJournal(config, "SELECT state, receipt_json FROM tool_executions WHERE call_id = 'crash-read-2'")[0];
  assert.equal(saved.state, 'settled');
  assert.deepEqual(JSON.parse(saved.receipt_json), { output: { observed: 'authoritative third read' }, isError: false });
  assert.equal(readJournal(config, 'SELECT * FROM tool_executions').length, 4);
});

test('native resource rejection changes an admitted intent to known not-dispatched while preserving parallel successful receipts', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'native-zero-admission');
  const first = peer(t, config, { tools: [declaration('app_get_context'), declaration('save')],
    toolPolicies: { version: 1, maxParallel: 4, tools: [{ name: 'app_get_context', readOnly: true, concurrencySafe: true }] } });
  await first.read('provider');
  const calls = Array.from({ length: 4 }, (_, i) => ({ id: `admitted-${i}`, name: 'app_get_context', arguments: '{}' }));
  const write = { id: 'resource-skipped-write', name: 'save', arguments: '{}' };
  first.send({ type: 'result', round: 1, result: { content: '', toolCalls: [...calls, write] } });
  for (const call of calls) assert.equal((await first.read('tool')).callId, call.id);
  first.send({ type: 'tool_result', round: 1, callId: calls[1].id, outcome: 'not_dispatched', isError: true,
    output: { notDispatched: true, reason: 'resource_blocked' } });
  for (const call of [calls[3], calls[0], calls[2]]) first.send({ type: 'tool_result', round: 1, callId: call.id, isError: false, output: { observed: call.id } });
  assert.equal((await first.read('tool_not_dispatched')).callId, write.id);
  first.send({ type: 'tool_result', round: 1, callId: write.id, outcome: 'not_dispatched', isError: true,
    output: { notDispatched: true, reason: 'prior_unknown' } });
  await first.refused(/RUNTIME_RECONCILIATION_REQUIRED/);
  const rows = readJournal(config, 'SELECT call_id, state, receipt_json FROM tool_executions');
  assert.equal(rows.find(row => row.call_id === calls[1].id).state, 'not_dispatched');
  assert.equal(JSON.parse(rows.find(row => row.call_id === calls[1].id).receipt_json).outcome, 'not_dispatched');
  assert.equal(rows.find(row => row.call_id === write.id).state, 'not_dispatched');
  for (const call of [calls[0], calls[2], calls[3]]) assert.equal(rows.find(row => row.call_id === call.id).state, 'settled');
  const state = await inspectRuntimeSession(nativeStart(config));
  assert.deepEqual(state.tools, [], 'A native zero-dispatch proof must not become a fictitious unknown execution');
  assert.deepEqual(state.models, [], 'Resource rejection must not open another paid model request');
  assert.equal(state.runs[0].status, 'interrupted');
});

test('crash after dispatch repairs the official tool log and blocks unknown non-idempotent effects', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'dispatched');
  const first = peer(t, config, { tools: [declaration('save')] });
  await first.read('provider');
  first.send({ type: 'result', round: 1, result: { content: '', toolCalls: [{ id: 'write-one', name: 'save', arguments: '{}' }] } });
  await first.read('tool');
  await first.kill();
  await peer(t, scope(root, 'recover-write')).refused(/RUNTIME_RECONCILIATION_REQUIRED/);
  const next = peer(t, { ...scope(root, 'manual-after-tool'), independentTurn: true });
  await next.read('provider');
  await next.answer();
  const logs = (await files(join(domain(config), 'sessions'))).filter(path => path.endsWith('.jsonl'));
  const contents = (await Promise.all(logs.map(path => readFile(path, 'utf8')))).join('\n');
  assert.match(contents, /TOOL_OUTCOME_UNKNOWN/);
  assert.deepEqual(readJournal(config, 'SELECT state FROM tool_executions').map(row => row.state), ['dispatched']);
});

test('account domains remain independent and native steering receipts persist exactly once', { timeout: 20_000 }, async t => {
  const root = await fixture(t);
  const a = scope(root, 'account-a-run'), b = scope(root, 'account-b-run', 'account-b');
  const first = peer(t, a), second = peer(t, b);
  await first.read('provider'); await second.read('provider');
  await first.answer(1, { steering: [{ id: 'addition', content: 'Keep the saved file' }] });
  await second.answer();
  assert.notEqual(domain(a), domain(b));
  assert.deepEqual(readJournal(a, 'SELECT message_id, state FROM steering_events'), [{ message_id: 'addition', state: 'applied' }]);
  assert.deepEqual(readJournal(b, 'SELECT * FROM steering_events'), []);
});

test('official JSONL repairs a torn final frame before a fresh run resumes', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'before-torn');
  const first = peer(t, config); await first.read('provider'); await first.answer();
  const logs = (await files(join(domain(config), 'sessions'))).filter(path => path.endsWith('.jsonl'));
  assert.equal(logs.length, 1);
  await appendFile(logs[0], '{"interruptedPhysicalFrame":');
  const next = peer(t, scope(root, 'after-torn')); await next.read('provider'); await next.answer();
  assert.equal(readJournal(config, 'SELECT * FROM agent_runs').length, 2);
});

test('native received supplements survive restart, remain pending at start, and are applied only after the original identity is confirmed', { timeout: 20_000 }, async t => {
  const root = await fixture(t), original = scope(root, 'initial');
  const first = peer(t, original); await first.read('provider'); await first.answer();
  const directory = join(domain(original), 'native-steering'); await mkdir(directory);
  const content = 'Make the base thinner';
  const sessionId = domain(original).split(/[\\/]/).at(-1);
  await writeFile(join(directory, `${hash('supplement-one')}.json`), JSON.stringify({ v: 2, sessionId, runId: 'original-supplement-run', messageId: 'supplement-one', content, receivedAt: Date.now() }));
  await peer(t, scope(root, 'missing-recovery')).refused(/RUNTIME_STEERING_RECOVERY_REQUIRED/);
  const recovered = scope(root, 'recovered'); recovered.recoveredSteeringIds = ['supplement-one'];
  const next = peer(t, recovered, { messages: [...context, { role: 'user', content }] });
  await next.read('provider');
  assert.equal((await inspectRuntimeSession(nativeStart(recovered))).pendingSteering.length, 1, 'starting a new run is not proof that a supplement was applied');
  await next.answer(1, { steering: [{ id: 'supplement-one', originRunId: 'original-supplement-run', content }] });
  assert.deepEqual((await inspectRuntimeSession(nativeStart(recovered))).pendingSteering, []);
  assert.equal(readJournal(original, 'SELECT run_id FROM steering_events')[0].run_id, 'original-supplement-run');
});

test('native status and terminal wallet evidence resolve an unknown model without retrying or altering billing', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'unknown-model');
  const first = peer(t, config); await first.read('provider');
  first.send({ type: 'provider_event', round: 1, event: { v: 2, taskId: 'original-wallet-task', attemptId: 'accepted', sequence: '1', type: 'task.accepted', payload: {} } });
  await new Promise(resolve => setTimeout(resolve, 20));
  const proof = { kind: 'model', source: 'wallet-task', runId: config.runId, round: 1, requestId: config.runId,
    taskId: 'original-wallet-task', terminalStatus: 'succeeded', observedAt: Date.now(), result: { content: 'Saved response', finishReason: 'stop', toolCalls: [] } };
  await assert.rejects(reconcileRuntimeRecord(nativeStart(config), proof), /owned|ownership/i, 'cannot reconcile while the original process still owns the Session');
  await first.kill();
  const state = await inspectRuntimeSession(nativeStart(config));
  assert.equal(state.models[0].taskId, 'original-wallet-task');
  assert.deepEqual(state.pendingAnswer, { runId: config.runId, round: 1, taskId: proof.taskId });
  assert.equal(state.autoResume, undefined);
  await assert.rejects(reconcileRuntimeRecord(nativeStart(config), { ...proof, terminalStatus: 'unknown' }), /explicit new-request consent/);
  await assert.rejects(reconcileRuntimeRecord(nativeStart(config), { ...proof, taskId: 'foreign-task' }), /does not match/);
  assert.deepEqual(await reconcileRuntimeRecord(nativeStart(config), proof), { reconciled: true, replay: false });
  assert.deepEqual(await reconcileRuntimeRecord(nativeStart(config), proof), { reconciled: true, replay: true });
  assert.deepEqual((await inspectRuntimeSession(nativeStart(config))).models, []);
  assert.equal((await inspectRuntimeSession(nativeStart(config))).recoveries[0].result.content, 'Saved response');
  const { result } = await recoveryCli({ operation: 'inspect', start: nativeStart(config) });
  assert.deepEqual(result.completedAnswer, { runId: config.runId, round: 1, taskId: proof.taskId, completedText: 'Saved response' });
  assert.equal(result.pendingAnswer, undefined);
  assert.equal(result.autoResume, undefined);
  await peer(t, { ...scope(root, 'cannot-resend-answer'), autoResumeRunId: config.runId }).refused(/RUNTIME_AUTO_RESUME_STALE/);
  const next = peer(t, scope(root, 'after-model-reconciliation')); await next.read('provider'); await next.answer();
  assert.equal((await inspectRuntimeSession(nativeStart(config))).completedAnswer, undefined);
  assert.equal(readJournal(config, 'SELECT * FROM runtime_reconciliations').length, 1);
});

test('DSH readback without a stream identity restores only a verified first-round plain answer and never dispatches', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'pending-before-event');
  const start = nativeStart(config), first = peer(t, config);
  await first.read('provider'); await first.kill();
  const { result: initial } = await recoveryCli({ operation: 'inspect', start });
  assert.deepEqual(initial.pendingAnswer, { runId: config.runId, round: 1 });
  assert.equal(initial.autoResume, undefined);
  await peer(t, { ...scope(root, 'cannot-resend-pending'), autoResumeRunId: config.runId }).refused(/RUNTIME_AUTO_RESUME_STALE/);
  const proof = { kind: 'model', source: 'wallet-task', runId: config.runId, round: 1, requestId: config.runId,
    taskId: 'original-task', terminalStatus: 'succeeded', result: { content: '完整答复'.repeat(3000), finishReason: 'stop', toolCalls: [] } };
  const { result: settled } = await recoveryCli({ operation: 'reconcile', start, proof });
  assert.equal(settled.completedAnswer.completedText, proof.result.content, 'recover the complete text, not a truncated preview');
  assert.equal(settled.pendingAnswer, undefined);
  assert.equal(settled.autoResume, undefined);
  editFixtureJournal(config, "UPDATE model_calls SET receipt_hash = 'wrong-proof'");
  assert.equal((await inspectRuntimeSession(start)).completedAnswer, undefined);
  assert.equal(readJournal(config, 'SELECT * FROM model_calls').length, 1);
  assert.equal(readJournal(config, 'SELECT * FROM agent_runs').length, 1);
});

test('an explicit native tool readback or confirmation can unblock a repaired unknown tool without replay', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'unknown-tool');
  const first = peer(t, config, { tools: [declaration('save')] }); await first.read('provider');
  first.send({ type: 'result', round: 1, result: { content: '', toolCalls: [{ id: 'write-original', name: 'save', arguments: '{}' }] } });
  await first.read('tool'); await first.kill();
  const proof = { kind: 'tool', source: 'user-confirmation', runId: config.runId, callId: 'write-original', disposition: 'completed',
    observedAt: Date.now(), confirmationId: 'trusted-product-gesture' };
  await assert.rejects(reconcileRuntimeRecord(nativeStart(config), { ...proof, confirmationId: undefined }), /explicit product confirmation/);
  await reconcileRuntimeRecord(nativeStart(config), proof);
  const next = peer(t, scope(root, 'after-tool-reconciliation')); await next.read('provider'); await next.answer();
  assert.equal(readJournal(config, 'SELECT * FROM tool_executions').length, 1);
  assert.deepEqual((await inspectRuntimeSession(nativeStart(config))).tools, []);
});

test('the native-only recovery CLI inspects, validates, reconciles idempotently and refuses to overwrite settled facts', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'cli-original');
  const first = peer(t, config); await first.read('provider'); await first.kill();
  const start = nativeStart(config);
  const initial = await recoveryCli({ operation: 'inspect', start });
  assert.equal(initial.ok, true); assert.equal(initial.result.models[0].runId, config.runId);
  const proof = { kind: 'model', source: 'wallet-task', runId: config.runId, round: 1, requestId: config.runId, taskId: 'verified-original-task',
    terminalStatus: 'succeeded', result: { content: 'Saved answer. token: must-not-echo', finishReason: 'stop', toolCalls: [{ id: 'proposal', name: 'save', arguments: '{"path":"model.3dm","apiKey":"must-not-echo"}' }] } };
  const invalid = await recoveryCli({ operation: 'reconcile', start, proof: { ...proof, source: 'model' } });
  assert.equal(invalid.ok, false); assert.equal(invalid.error.code, 'RUNTIME_RECONCILIATION_INVALID');
  assert.equal((await recoveryCli({ operation: 'inspect', start })).result.models.length, 1);
  const applied = await recoveryCli({ operation: 'reconcile', start, proof });
  assert.equal(applied.ok, true); assert.deepEqual(applied.result.models, []);
  assert.equal(applied.result.completedAnswer, undefined);
  assert.equal(applied.result.pendingAnswer, undefined);
  assert.equal(applied.result.recoveries[0].proposedToolsWereExecuted, false);
  assert.deepEqual(applied.result.recoveries[0].result.toolCalls[0].arguments, { path: 'model.3dm' });
  assert(!applied.raw.includes('must-not-echo'));
  assert.equal((await recoveryCli({ operation: 'reconcile', start, proof })).ok, true);
  assert.equal(readJournal(config, 'SELECT * FROM runtime_reconciliations').length, 1);
  const conflict = await recoveryCli({ operation: 'reconcile', start, proof: { ...proof, terminalStatus: 'failed' } });
  assert.equal(conflict.ok, false); assert.equal(conflict.error.code, 'RUNTIME_RECONCILIATION_CONFLICT');
  const malformed = await recoveryCli(null, '{"password":"do-not-echo"');
  assert.equal(malformed.error.code, 'RUNTIME_RECOVERY_INPUT_INVALID'); assert(!malformed.raw.includes('do-not-echo'));
  assert.equal((await recoveryCli(null, '{}\n{}')).error.code, 'RUNTIME_RECOVERY_INPUT_INVALID');
});

test('explicit unknown-outcome consent remains visible as unknown and does not claim settlement or replay the original request', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'cli-unknown');
  const first = peer(t, config); await first.read('provider'); await first.kill();
  const start = nativeStart(config), proof = { kind: 'model', source: 'wallet-task', runId: config.runId, round: 1, requestId: config.runId,
    taskId: 'unconfirmed-task', terminalStatus: 'unknown' };
  assert.equal((await recoveryCli({ operation: 'reconcile', start, proof })).ok, false);
  const accepted = await recoveryCli({ operation: 'reconcile', start, proof: { ...proof, allowNewRequest: true, confirmationId: 'native-new-request-consent' } });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.result.models[0].state, 'acknowledged_unknown');
  assert.equal(accepted.result.models[0].blocking, false);
  assert.equal(accepted.result.completedAnswer, undefined);
  assert.equal(accepted.result.pendingAnswer, undefined);
  assert.equal(accepted.result.recoveries[0].disposition, 'acknowledged_unknown');
  const next = peer(t, scope(root, 'explicit-new-request')); await next.read('provider'); await next.answer();
  const settled = await recoveryCli({ operation: 'reconcile', start, proof: { ...proof, runId: 'explicit-new-request', terminalStatus: 'succeeded' } });
  assert.equal(settled.ok, false); assert.equal(settled.error.code, 'RUNTIME_RECONCILIATION_CONFLICT');
  assert.equal(readJournal(config, 'SELECT * FROM model_calls').length, 2, 'one original request and one explicitly authorized new request');
});

test('recovery accepts an exact 8 MiB authority proof, bounds the returned preview and rejects larger proof/input', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'large-authority');
  const first = peer(t, config); await first.read('provider'); await first.kill();
  const start = nativeStart(config);
  const proof = { kind: 'model', source: 'wallet-task', runId: config.runId, round: 1, requestId: config.runId,
    taskId: 'original-large-task', terminalStatus: 'succeeded', result: { content: '', toolCalls: [] } };
  const limit = 8 * 1024 ** 2;
  proof.result.content = 'x'.repeat(limit - Buffer.byteLength(JSON.stringify(proof)));
  assert.equal(Buffer.byteLength(JSON.stringify(proof)), limit);
  const result = await recoveryCli({ operation: 'reconcile', start, proof });
  assert.equal(result.ok, true); assert(Buffer.byteLength(result.raw) < 1024 ** 2);
  assert.equal(result.result.recoveries[0].result.content.length, 8000);
  assert.equal(result.result.recoveries[0].result.truncated, true);
  const tooLarge = await recoveryCli({ operation: 'reconcile', start, proof: { ...proof, result: { ...proof.result, content: proof.result.content + 'x' } } });
  assert.equal(tooLarge.error.code, 'RUNTIME_RECONCILIATION_INVALID');
  const tooMuchInput = await recoveryCli(null, ' '.repeat(9 * 1024 ** 2 + 1));
  assert.equal(tooMuchInput.error.code, 'RUNTIME_RECOVERY_INPUT_TOO_LARGE');
});

test('V2 creates only its scoped data and refuses an incompatible journal without rewriting old files', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'isolated-v2');
  await mkdir(join(root, 'profile'));
  const originals = new Map([
    [join(root, 'library.db'), 'old-library-not-a-v2-database'],
    [join(root, 'profile', 'package.json'), '{"oldProfile":true}'],
    [join(root, 'alpha2-session.jsonl'), '{"version":3,"oldHistory":true}\n'],
  ]);
  for (const [path, body] of originals) await writeFile(path, body);
  const first = peer(t, config); await first.read('provider'); await first.answer();
  for (const [path, body] of originals) assert.equal(await readFile(path, 'utf8'), body);
  const dbPath = join(domain(config), 'runtime.sqlite3');
  const db = new DatabaseSync(toNamespacedPath(dbPath)); db.exec('PRAGMA ignore_check_constraints=ON; UPDATE runtime_metadata SET version = 3'); db.close();
  const before = hash(await readFile(dbPath));
  await peer(t, scope(root, 'incompatible')).refused(/RUNTIME_VERSION_UNSUPPORTED/);
  assert.equal((await recoveryCli({ operation: 'inspect', start: nativeStart(config) })).error.code, 'RUNTIME_VERSION_UNSUPPORTED');
  assert.equal(hash(await readFile(dbPath)), before);
  for (const [path, body] of originals) assert.equal(await readFile(path, 'utf8'), body);
});

test('persistent delegation keeps root and child JSONL in the stable domain after temporary working directories are removed', { timeout: 20_000 }, async t => {
  const root = await fixture(t), config = scope(root, 'delegated-first');
  const settings = { delegation: { preset: 'standard', team: false }, tools: [declaration('subagent'), declaration('list_agents')] };
  const first = peer(t, config, settings); await first.read('provider');
  first.send({ type: 'result', round: 1, result: { content: '', toolCalls: [{ id: 'child-one', name: 'subagent', arguments: '{"name":"reviewer","description":"Read-only review","prompt":"Review the current facts"}' }] } });
  await first.read('tool');
  first.send({ type: 'local_tool_grant', round: 1, callId: 'child-one' });
  const child = await first.read('child_provider');
  first.send({ type: 'child_result', round: 1, callId: 'child-one', childId: child.childId, result: { content: 'Reviewed', toolCalls: [] } });
  const settled = await first.read('local_tool_result');
  first.send({ type: 'tool_result', round: 1, callId: 'child-one', output: settled.output, isError: false });
  await first.read('provider'); await first.answer(2);
  const logs = (await files(join(domain(config), 'sessions'))).filter(path => path.endsWith('.jsonl'));
  assert(logs.length >= 2, 'root and child both persist outside the disposable delegation workspace');
  const next = peer(t, scope(root, 'delegated-second'), settings); await next.read('provider'); await next.answer();
  assert.equal(readJournal(config, "SELECT * FROM model_calls WHERE round LIKE 'child:%'").length, 1);
});

test('inspect of a new native scope returns an empty structure without creating directories or migrating data', { timeout: 10_000 }, async t => {
  const root = await fixture(t), config = scope(join(root, 'not-yet-created'), 'new-scope');
  const result = await recoveryCli({ operation: 'inspect', start: nativeStart(config) });
  assert.equal(result.ok, true);
  for (const key of ['models', 'tools', 'recoveries', 'pendingSteering', 'runs']) assert.deepEqual(result.result[key], []);
  assert.deepEqual(await readdir(root), []);
});
