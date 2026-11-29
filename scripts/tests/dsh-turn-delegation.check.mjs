import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runTurnWorker } from '../../src-tauri/harness-host/turn-worker.mjs';

const declaration = name => ({ type: 'function', function: { name } });
const call = (id, name, args = {}) => ({ id, name, arguments: JSON.stringify(args) });
const result = (content, ...toolCalls) => ({ content, toolCalls });
const requestId = 'delegation-fixture';
const setup = { timeout: 15_000 };

function fixture(t, options = {}) {
  let input, output, done;
  if (options.stateRoot) {
    const file = fileURLToPath(new URL('../../src-tauri/harness-host/turn-worker.mjs', import.meta.url));
    const child = spawn(process.execPath, [file, '--delegation-state', options.stateRoot], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    input = child.stdin;
    output = child.stdout;
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
    done = once(child, 'close').then(([code, signal]) => {
      assert.equal(signal, null, stderr);
      assert([0, 1].includes(code), stderr);
      return code === 0;
    });
  } else {
    input = new PassThrough();
    output = new PassThrough();
    done = runTurnWorker(input, output, options.limits).finally(() => output.end());
  }
  t.after(async () => {
    input.end();
    await done;
    if (options.stateRoot) {
      assert.deepEqual(await readdir(options.stateRoot), []);
      await rmdir(options.stateRoot);
    }
  });
  const lines = createInterface({ input: output })[Symbol.asyncIterator]();
  const send = frame => input.write(`${JSON.stringify({ requestId, ...frame })}\n`);
  const read = async type => {
    const next = await lines.next();
    assert.equal(next.done, false);
    const frame = JSON.parse(next.value);
    assert.equal(frame.requestId, requestId);
    assert.equal(frame.type, type, JSON.stringify(frame));
    return frame;
  };
  const original = options.messages ?? [{ role: 'user', content: 'Work on the active canvas' }];
  const expectRoot = async round => assert.deepEqual(await read('provider'), {
    type: 'provider', requestId, round, contextSlots: original.map((_, index) => index),
  });
  return {
    send, read, expectRoot,
    async start(names, team = false) {
      send({ type: 'start', sessionId: 'fixture-conversation', model: 'fixture-wallet',
        delegation: { preset: 'standard', team }, messages: original, tools: names.map(declaration) });
      await expectRoot(1);
    },
    model: (round, ...calls) => send({ type: 'result', round, result: result('', ...calls) }),
    async tool(round, value) {
      const { id: callId, name, arguments: args } = value;
      assert.deepEqual(await read('tool'), { type: 'tool', requestId, round, callId, name, arguments: args });
    },
    grant: (round, callId) => send({ type: 'local_tool_grant', round, callId }),
    receipt: (round, callId, output, isError = false) => send({ type: 'tool_result', round, callId, output, isError }),
    async child(round, callId, childName, content, expectedId) {
      const frame = await read('child_provider');
      const { childId } = frame;
      assert.match(childId, /^[0-9a-f-]{36}$/u);
      if (expectedId) assert.equal(childId, expectedId);
      assert.deepEqual(frame, { type: 'child_provider', requestId, round, callId, childId, childName });
      send({ type: 'child_result', round, callId, childId, result: result(content) });
      return childId;
    },
    async settle(round, callId, isError = false) {
      const frame = await read('local_tool_result');
      assert.deepEqual(frame, { type: 'local_tool_result', requestId, round, callId, output: frame.output, isError });
      send({ type: 'tool_result', round, callId, output: frame.output, isError });
      return frame.output;
    },
    async finish(round) {
      send({ type: 'result', round, result: result('Done') });
      assert.deepEqual(await read('done'), { type: 'done', requestId, round });
      assert.equal(await done, true);
      assert.equal((await lines.next()).done, true);
    },
    async fail(pattern) {
      assert.match((await read('error')).error, pattern);
      assert.equal(await done, false);
      assert.equal((await lines.next()).done, true);
    },
  };
}

test('native spawn, status, team task, continuation, and one host-owned canvas dispatch', setup, async t => {
  const messages = [
    { role: 'user', content: 'Prior canvas operation' },
    { role: 'assistant', tool_calls: [{ type: 'function', id: 'old-write', function: {
      name: 'canvas_run_workflow', arguments: '{"nodeIds":["old-node"]}',
    } }] },
    { role: 'tool', tool_call_id: 'old-write', content: 'already completed' },
    { role: 'user', content: 'Inspect and run the selected node once' },
  ];
  const stateRoot = await mkdtemp(join(tmpdir(), 'drawer-dsh-fixture-'));
  const peer = fixture(t, { messages, stateRoot });
  await peer.start([
    'subagent', 'list_agents', 'send_message', 'team_task_create', 'team_task_list', 'team_task_update', 'team_task_get',
    'canvas_run_workflow',
  ], true);

  const create = call('start-child', 'subagent', { description: 'Review graph', prompt: 'Find dependencies.', name: 'reviewer', agent_preset: 'analysis' });
  const duplicate = { ...create, id: 'duplicate-child-name' };
  const list = call('list-children', 'list_agents');
  peer.model(1, create, duplicate, list);
  await peer.tool(1, create);
  peer.grant(1, create.id);
  const childId = await peer.child(1, create.id, 'reviewer', 'The selected node has no dependencies.');
  assert.match(await peer.settle(1, create.id), /selected node has no dependencies/u);
  await peer.tool(1, duplicate);
  peer.grant(1, duplicate.id);
  assert.match(await peer.settle(1, duplicate.id, true), /reviewer/u);
  await peer.tool(1, list);
  peer.grant(1, list.id);
  assert.match(await peer.settle(1, list.id), /reviewer[\s\S]*inactive/u);

  await peer.expectRoot(2);
  const task = call('create-task', 'team_task_create', { subject: 'Review workflow', description: 'Check the selected node.' });
  const update = call('claim-task', 'team_task_update', { task_id: 'task-1', expected_revision: 1, action: 'claim' });
  const stale = { ...update, id: 'stale-task-update' };
  const get = call('get-task', 'team_task_get', { task_id: 'task-1' });
  const tasks = call('list-tasks', 'team_task_list');
  peer.model(2, task, update, stale, get, tasks);
  await peer.tool(2, task);
  peer.grant(2, task.id);
  assert.match(await peer.settle(2, task.id), /task-1/u);
  await peer.tool(2, update);
  peer.grant(2, update.id);
  assert.equal(JSON.parse(await peer.settle(2, update.id)).status, 'in_progress');
  await peer.tool(2, stale);
  peer.grant(2, stale.id);
  assert.match(await peer.settle(2, stale.id, true), /revision/u);
  await peer.tool(2, get);
  peer.grant(2, get.id);
  assert.equal(JSON.parse(await peer.settle(2, get.id)).revision, 2);
  await peer.tool(2, tasks);
  peer.grant(2, tasks.id);
  const listing = await peer.settle(2, tasks.id);
  assert.equal((listing.match(/task-1/gu) ?? []).length, 1);

  await peer.expectRoot(3);
  const follow = call('follow-child', 'send_message', { agent: 'reviewer', message: 'What should run next?' });
  const canvas = call('active-canvas-write', 'canvas_run_workflow', { nodeIds: ['active-fixture-node'] });
  peer.model(3, follow, canvas);
  await peer.tool(3, follow);
  peer.grant(3, follow.id);
  await peer.child(3, follow.id, 'reviewer', 'Run the selected node once.', childId);
  assert.match(await peer.settle(3, follow.id), /Run the selected node once/u);
  await peer.tool(3, canvas);
  peer.receipt(3, canvas.id, { status: 'success', nodeIds: ['active-fixture-node'] });
  await peer.expectRoot(4);
  await peer.finish(4);
});

test('host denial opens no child request, then the fork provider respects its per-turn budget', setup, async t => {
  const peer = fixture(t, { limits: { childRounds: 1 } });
  await peer.start(['fork_subagent']);
  const fork = id => call(id, 'fork_subagent', { description: 'Review the context', prompt: 'Check the prior findings.' });
  const denied = fork('denied-fork');
  peer.model(1, denied);
  await peer.tool(1, denied);
  peer.receipt(1, denied.id, 'Declined', true);
  await peer.expectRoot(2);

  const approved = fork('approved-fork');
  peer.model(2, approved);
  await peer.tool(2, approved);
  peer.grant(2, approved.id);
  await peer.child(2, approved.id, 'agent-1', 'Reviewed.');
  await peer.settle(2, approved.id);
  await peer.expectRoot(3);

  const capped = fork('over-budget');
  peer.model(3, capped);
  await peer.tool(3, capped);
  peer.grant(3, capped.id);
  assert.match(await peer.settle(3, capped.id, true), /request limit/u);
  await peer.expectRoot(4);
  await peer.finish(4);
});

test('a mismatched child wallet receipt never authorizes a canvas write or another priced request', setup, async t => {
  const peer = fixture(t);
  await peer.start(['subagent', 'canvas_run_workflow']);
  const create = call('start-child', 'subagent', { description: 'Review graph', prompt: 'Find dependencies.' });
  peer.model(1, create, call('pending-write', 'canvas_run_workflow', { nodeIds: ['selected'] }));
  await peer.tool(1, create);
  peer.grant(1, create.id);
  await peer.read('child_provider');
  peer.send({ type: 'child_result', round: 1, callId: create.id, childId: 'other-child', result: result('Wrong child') });
  await peer.fail(/Mismatched child wallet receipt/u);
});

test('root cancellation closes the in-flight child exchange before any later tool dispatch', setup, async t => {
  const peer = fixture(t);
  await peer.start(['subagent', 'canvas_run_workflow']);
  const create = call('start-child', 'subagent', { description: 'Review graph', prompt: 'Find dependencies.' });
  peer.model(1, create, call('pending-write', 'canvas_run_workflow', { nodeIds: ['selected'] }));
  await peer.tool(1, create);
  peer.grant(1, create.id);
  await peer.read('child_provider');
  peer.send({ type: 'cancel' });
  await peer.fail(/Turn cancelled/u);
});

test('a child tool call never reaches the active canvas or starts another exchange', setup, async t => {
  const peer = fixture(t);
  await peer.start(['subagent', 'canvas_run_workflow']);
  const create = call('start-child', 'subagent', { description: 'Review graph', prompt: 'Find dependencies.' });
  peer.model(1, create);
  await peer.tool(1, create);
  peer.grant(1, create.id);
  const { childId } = await peer.read('child_provider');
  peer.send({ type: 'child_result', round: 1, callId: create.id, childId,
    result: result('', call('child-write', 'canvas_run_workflow', { nodeIds: ['selected'] })) });
  await peer.fail(/Invalid tool-free child wallet receipt/u);
});
