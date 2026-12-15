// node --test scripts/tests/harness-planning.check.mjs
/* global AbortSignal */
// Set DRAWER_PLANNING_RUNTIME to a packaged runtime dir to test the shipped files instead.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import test from 'node:test';

const host = process.env.DRAWER_PLANNING_RUNTIME || fileURLToPath(new URL('../../src-tauri/harness-host/', import.meta.url));
const requireHost = createRequire(resolve(host, 'package.json'));
const official = name => import(pathToFileURL(requireHost.resolve(`@deepseek-ai/${name}`)).href);
const { handlePlanning } = await import(pathToFileURL(resolve(host, 'features/planning.mjs')).href);
const run = (operation, fields, directory = tmpdir()) => handlePlanning({ operation, ...fields }, { directory });
const item = (content, status = 'pending') => ({ content, status });
const write = (conversationId, messageId, callId, todos, dir) => run('planning_todo_write', { conversationId, messageId, callId, args: { todos } }, dir);
const read = (conversationId, messageId, dir) => run('planning_todo_read', { conversationId, messageId }, dir);
const sync = (conversationId, planning, goal) => run('planning_workspace_sync', { conversationId, planning, goal });

// Instrument the installed public classes, leaving the actual executor, service methods and folds intact.
async function noModelOrFetch(t) {
  const { default: Llm } = await official('dsh-llm');
  const unexpected = () => { throw new Error('planning attempted model/network I/O'); };
  const attempts = ['prepareCall', 'stream', 'registerAdapter'].filter(name => typeof Llm.prototype[name] === 'function')
    .map(name => t.mock.method(Llm.prototype, name, unexpected));
  attempts.push(t.mock.method(globalThis, 'fetch', unexpected));
  return () => { for (const spy of attempts) assert.equal(spy.mock.callCount(), 0); };
}

test('locked native executor writes a real todo/write event and the receipt reads the official todos projection', async t => {
  for (const name of ['dsh-tool-todo', 'dsh-tool-registry-native', 'dsh-tools', 'dsh-session-store', 'dsh-session-data-persisted', 'dsh-session-projection']) {
    assert.equal(requireHost(`@deepseek-ai/${name}/package.json`).version, '0.2.3-alpha.4');
  }
  const verifyNoCalls = await noModelOrFetch(t);
  const { default: Tools } = await official('dsh-tools');
  const { default: Projections } = await official('dsh-session-projection');
  const native = t.mock.method(Tools.prototype, 'execute');
  const snapshots = t.mock.method(Projections.prototype, 'snapshot');
  const conv = 'native';
  const { type, function: tool } = await run('planning_todo_schema', { conversationId: conv });
  assert.equal(type, 'function'); assert.equal(tool.name, 'todo_write');
  assert.match(tool.description, /in parallel/);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.equal(tool.parameters.properties.todos.maxItems, 32);
  assert.equal(tool.parameters.properties.todos.items.properties.content.maxLength, 240);
  assert.deepEqual(tool.parameters.properties.todos.items.properties.status.enum, ['pending', 'in_progress', 'completed']);

  const input = [item('  a ', 'in_progress'), item('b', 'in_progress'), item('c', 'completed')];
  const expected = [item('a', 'in_progress'), ...input.slice(1)];
  const [first, retry] = await Promise.all([write(conv, 'm', 'one', input), write(conv, 'm', 'one', input)]);
  assert.deepEqual(first, { todos: expected, counts: { pending: 0, inProgress: 2, completed: 1 } });
  assert.deepEqual(retry, first); assert.equal(native.mock.callCount(), 1);
  const { agent, calls, log } = native.mock.calls[0].arguments[0];
  assert.equal(agent.ctx.agents.get(agent.id), agent);
  assert.equal(log, undefined); // no invented model step
  assert.deepEqual(calls.map(({ id, name }) => [id, name]), [['one', 'todo_write']]);
  assert.deepEqual(agent.ctx.tools.getAll(agent).map(def => def.name), ['todo_write']);
  assert.deepEqual(agent.session.snapshotEvents().map(e => [e.type, e.data]), [['todo/write', { todos: expected }]]);
  assert(snapshots.mock.calls.some(c => c.arguments[0] === agent.session && c.arguments[1]?.includes('todos')));
  assert.deepEqual(await read(conv, 'm'), { todos: expected });
  const cleared = await write(conv, 'm', 'two', []);
  assert.deepEqual(cleared, { todos: [], counts: { pending: 0, inProgress: 0, completed: 0 } });
  assert.deepEqual(await write(conv, 'm', 'one', input), first);
  await assert.rejects(write(conv, 'm', 'one', [item('conflict')]), /不同的参数/);
  assert.deepEqual(await read(conv, 'm'), { todos: [] });
  assert.equal(agent.session.snapshotEvents().length, 2);
  assert.equal(native.mock.callCount(), 2); verifyNoCalls();
});

test('only bounded JSON enters the isolated session, including native duplicate and status errors', async () => {
  const ids = { conversationId: 'bounds', messageId: 'm', callId: 'id' };
  const fail = params => assert.rejects(run('planning_todo_write', { ...ids, ...params }));
  const full = Array.from({ length: 32 }, (_, i) => item(String(i).padStart(240, 'x')));
  await write('bounds', 'm', 'initial', full);
  for (const todos of [[...full, item('33')], [item('x'.repeat(241))], [item(' '.repeat(1025))],
    [item('   ')], [item(' dup '), item('dup')], [item('x', 'done')], [{ ...item('x'), children: [] }], null]) {
    await fail({ args: { todos } });
  }
  for (const payload of [{ conversationId: '' }, { conversationId: 'x'.repeat(161) }, { messageId: 'a\u0000b' },
    { callId: 'x'.repeat(301) }, { callId: '' }, { args: { todos: [], conversationId: 'other' } },
    { root: '/' }, { name: 'exit_plan_mode' }, { goal: 'not model input' }]) {
    await fail({ args: { todos: [] }, ...payload });
  }
  await assert.rejects(run('planning_run_code', { conversationId: 'bounds' }));
  await assert.rejects(run('planning_todo_schema', { conversationId: 'bounds' }, 'not-absolute'));
  await assert.rejects(handlePlanning({ operation: 'planning_todo_write', ...ids, args: { todos: [] } }, { directory: tmpdir(), signal: AbortSignal.abort(new Error('closed')) }), /closed/);
  assert.deepEqual(await read('bounds', 'm'), { todos: full });
});

test('long projects can update progress without replaying earlier writes or paying for another turn', async t => {
  const verifyNoCalls = await noModelOrFetch(t);
  const first = await write('long', 'm', 'first', [item('first')]);
  for (let i = 1; i <= 64; i++) {
    const todos = [item('step ' + i)];
    assert.deepEqual((await write('long', 'm', String(i), todos)).todos, todos);
  }
  assert.deepEqual(await write('long', 'm', 'first', [item('first')]), first);
  await assert.rejects(write('long', 'm', 'first', [item('changed')]), /同一任务调用标识/);
  assert.deepEqual(await read('long', 'm'), { todos: [item('step 64')] });
  verifyNoCalls();
});

test('directory, conversation and message IDs are distinct namespaces; history reads do not create sessions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'drawer-planning-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'profile'));
  await writeFile(join(dir, 'profile', 'package.json'), 'deliberately not a loadable profile');
  const a = await write('a/b', '../c', 'shared', [item('private')], dir);
  assert.deepEqual(await read('a', 'b/../c', dir), { todos: null });
  assert.deepEqual(await read('a/b', 'next', dir), { todos: null });
  assert.deepEqual(await read('a/b', '../c', tmpdir()), { todos: null });
  await write('a', 'b/../c', 'shared', [item('other')], dir);
  assert.deepEqual(await read('a/b', '../c', dir), { todos: a.todos });
  assert.deepEqual(await readdir(dir), ['profile']); // do not keep a second disk copy beyond chat deletion
});

test('real PlanMode and GoalService project user preferences, edit and clear locally without waking an agent', async t => {
  for (const name of ['dsh-plan-mode', 'dsh-goal']) assert.equal(requireHost(`@deepseek-ai/${name}/package.json`).version, '0.2.3-alpha.4');
  const verifyNoCalls = await noModelOrFetch(t);
  const { default: PlanMode } = await official('dsh-plan-mode');
  const { default: Goals } = await official('dsh-goal');
  const select = t.mock.method(PlanMode.prototype, 'set');
  const disarm = t.mock.method(Goals.prototype, 'disarm');
  const edit = t.mock.method(Goals.prototype, 'edit');
  assert.deepEqual(await sync('pref-a', true, '  target  '), { planning: true, goal: 'target' });
  const [agent] = select.mock.calls[0].arguments;
  const initial = disarm.mock.calls[0].result;
  assert.equal(initial.activation, 'disarmed'); assert.equal(initial.roundsStarted, 0);
  assert.deepEqual(agent.ctx.tools.getAll(agent), []);
  const seq = agent.session.seq;
  await sync('pref-a', true, 'target'); assert.equal(agent.session.seq, seq);
  assert.deepEqual(await sync('pref-b', false, ''), { planning: false, goal: '' });
  assert.deepEqual(await sync('pref-a', false, 'changed'), { planning: false, goal: 'changed' });
  const updated = edit.mock.calls[0].result;
  assert.equal(updated.id, initial.id); assert.equal(updated.revision, initial.revision + 1); assert.equal(updated.activation, 'disarmed');
  await assert.rejects(sync('pref-a', 'true', 'x'));
  await assert.rejects(sync('pref-a', true, 'x'.repeat(4001)));
  await assert.rejects(sync('pref-a', true, 'x\u0000y'));
  await assert.rejects(run('planning_workspace_sync', { conversationId: 'pref-a', planning: false, goal: '', maxGoalRounds: 100 }));
  assert.deepEqual(await sync('pref-a', false, ''), { planning: false, goal: '' });
  const events = agent.session.snapshotEvents();
  assert.deepEqual(events.filter(e => e.type === 'goal/change').map(e => e.data.operation), ['create', 'edit', 'clear']);
  assert.deepEqual(events.filter(e => e.type === 'plan/mode').map(e => e.data.active), [true, false]);
  assert(!events.some(e => ['turn/start', 'user/message', 'request/header'].includes(e.type)));
  assert.equal(agent.status, 'idle'); verifyNoCalls();
});

test('bounded admission, serialized replacements and LRU eviction leave no cross-session projection', async () => {
  const interleaved = await Promise.all(Array.from({ length: 8 }, (_, i) => write('order', 'm', String(i), [item(String(i))])));
  assert.deepEqual(interleaved.map(r => r.todos[0].content), ['0','1','2','3','4','5','6','7']);
  assert.deepEqual(await read('order', 'm'), { todos: [item('7')] });
  const many = await Promise.allSettled(Array.from({ length: 40 }, () => read('empty', 'm')));
  assert.equal(many.filter(r => r.status === 'rejected' && /队列已满/.test(r.reason.message)).length, 8);
  for (let i = 0; i < 64; i++) await write('lru', String(i), 'same', []);
  assert.deepEqual(await read('order', 'm'), { todos: null });
});

test('isolated features-host routes all four ops without loading the user profile (real NDJSON)', { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'drawer-planning-rpc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'profile'));
  await writeFile(join(dir, 'profile', 'package.json'), 'invalid profile must never load');
  const node = existsSync(resolve(host, 'node.exe')) ? resolve(host, 'node.exe') : process.execPath;
  const env = Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']
    .filter(key => process.env[key]).map(key => [key, process.env[key]]));
  env.DSH_HOME = dir;
  // Even the malformed user profile is unreadable; no writes, child processes or addons are permitted.
  const child = spawn(node, ['--permission', `--allow-fs-read=${resolve(host)}`, resolve(host, 'features-host.mjs'), dir], {
    env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(() => { child.kill(); });
  let diagnostic = '';
  child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-2000); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let seq = 0;
  async function rpc(request, errorPattern) {
    const id = String(++seq);
    child.stdin.write(`${JSON.stringify({ id, conversationId: 'rpc', ...request })}\n`);
    const line = await lines.next();
    assert(!line.done, diagnostic); const frame = JSON.parse(line.value);
    assert.equal(frame.id, id);
    if (errorPattern) { assert.match(frame.error, errorPattern); return; }
    assert(!frame.error, frame.error); return frame.result;
  }
  assert.equal((await rpc({ operation: 'planning_todo_schema' })).function.name, 'todo_write');
  const { todos } = await rpc({ operation: 'planning_todo_write', messageId: 'm', callId: 'c', args: { todos: [item(' check ')] } });
  assert.deepEqual(todos, [item('check')]);
  assert.deepEqual(await rpc({ operation: 'planning_todo_read', messageId: 'm' }), { todos });
  assert.deepEqual(await rpc({ operation: 'planning_workspace_sync', planning: true, goal: 'rpc' }), { planning: true, goal: 'rpc' });
  await rpc({ operation: 'planning_run_code' }, /未注册|不支持/);
  await rpc({ operation: 'planning_todo_read', messageId: 'm', root: dir }, /项目绑定/);
  assert.deepEqual(await readdir(join(dir, 'profile')), ['package.json']);
  child.stdin.end();
  assert.equal((await exited)[0], 0, diagnostic);
});
