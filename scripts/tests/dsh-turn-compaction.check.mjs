// node --test scripts/tests/dsh-turn-compaction.check.mjs
// Exercise the real desktop worker process and its installed DSH packages.
// Only the native peer and its model replies are simulated.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const worker = process.env.DRAWER_DSH_TURN_RUNTIME
  ? join(process.env.DRAWER_DSH_TURN_RUNTIME, 'turn-worker.mjs')
  : fileURLToPath(new URL('../../src-tauri/harness-host/turn-worker.mjs', import.meta.url));
const requestId = 'native-compaction-test';
const opts = { timeout: 12_000 };
const provider = round => ({ type: 'provider', round, contextSlots: [0] });
const history = [{ role: 'user', content: 'old request '.repeat(600) }, { role: 'assistant', content: 'verified answer' }];
const compact = (round, messages = history) => ({ type: 'compact', round, sequence: 1, messages,
  contextWindow: 128_000, reserve: 4096, model: 'test', forced: true });
const save = { id: 'saved-once', name: 'save', arguments: '{}' };

async function peer(t) {
  const child = spawn(process.execPath, [worker], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', text => { errors += text; });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const send = frame => child.stdin.write(JSON.stringify({ ...frame, requestId }) + '\n');
  const read = async () => {
    const { value, done } = await lines.next();
    assert.equal(done, false, errors);
    const frame = JSON.parse(value);
    assert.equal(frame.requestId, requestId);
    return frame;
  };
  const expect = async frame => assert.deepEqual(await read(), { requestId, ...frame });
  const finish = async code => {
    assert.deepEqual(await closed, [code, null], errors);
    assert.equal((await lines.next()).done, true, 'unexpected IPC after terminal frame');
  };
  send({ type: 'start', sessionId: 'conversation', model: 'test', messages: [{ role: 'user', content: 'continue' }],
    tools: [{ type: 'function', function: { name: save.name, description: 'save file', parameters: { type: 'object' } } }] });
  await expect(provider(1));
  return { send, expect, async complete(round) {
    send({ type: 'result', round, result: { content: 'Finished', toolCalls: [] } });
    await expect({ type: 'done', round });
    await finish(0);
  }, async failure(pattern) {
    const frame = await read();
    assert.equal(frame.type, 'error');
    assert.match(frame.error, pattern);
    await finish(1);
  } };
}

test('a verified checkpoint is consumed on the same provider step without echoing text', opts, async t => {
  const p = await peer(t);
  p.send(compact(1));
  await p.expect({ type: 'compact_summary', round: 1, sequence: 1, consumed: 2, pruned: [] });
  p.send({ type: 'compact_receipt', round: 1, sequence: 1, summary: 'original requirement preserved' });
  await p.expect({ type: 'compacted', round: 1, sequence: 1, consumed: 2, pruned: [] });
  await p.complete(1);
});

test('no-pressure pass and unavailable summary do not restart or block the original round', opts, async t => {
  const p = await peer(t);
  p.send({ ...compact(1), forced: false });
  await p.expect({ type: 'compacted', round: 1, sequence: 1, consumed: 0, pruned: [] });
  p.send({ ...compact(1), sequence: 2 });
  await p.expect({ type: 'compact_summary', round: 1, sequence: 2, consumed: 2, pruned: [] });
  p.send({ type: 'compact_receipt', round: 1, sequence: 2, summary: null });
  await p.expect({ type: 'compacted', round: 1, sequence: 2, consumed: 0, pruned: [] });
  await p.complete(1);
});

test('a single AGENT_INPUT_LIMIT recovery resumes the failed step without replaying save', opts, async t => {
  const p = await peer(t);
  p.send({ type: 'result', round: 1, result: { content: '', toolCalls: [save] } });
  await p.expect({ type: 'tool', round: 1, callId: save.id, name: save.name, arguments: save.arguments });
  const output = 'a'.repeat(9000);
  p.send({ type: 'tool_result', round: 1, callId: save.id, output, isError: false });
  await p.expect(provider(2));
  p.send(compact(2, [
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: save.id, function: { name: save.name, arguments: save.arguments } }] },
    { role: 'tool', tool_call_id: save.id, content: output },
  ]));
  await p.expect({ type: 'compact_summary', round: 2, sequence: 1, consumed: 2,
    pruned: [{ index: 1, content: 'a'.repeat(4096) + '\n\n[... tool result middle pruned ...]\n\n' + 'a'.repeat(1024) }] });
  p.send({ type: 'compact_receipt', round: 2, sequence: 1, summary: 'File saved.' });
  await p.expect({ type: 'compacted', round: 2, sequence: 1, consumed: 2, pruned: [] });
  const providerRequestId = requestId + '.dsh-r2';
  const taskId = 'rejected-original';
  p.send({ type: 'provider_retry', round: 2,
    retry: { source: 'dsh-native', code: 'AGENT_INPUT_LIMIT', providerRequestId, taskId, queries: 1, retry: 1 } });
  await p.expect({ type: 'provider_retry_ready', round: 2, providerRequestId, taskId, retry: 1 });
  await p.expect(provider(3));
  await p.complete(3);
});

test('a cancellation while awaiting the checkpoint prevents a replacement request', opts, async t => {
  const p = await peer(t);
  p.send(compact(1));
  await p.expect({ type: 'compact_summary', round: 1, sequence: 1, consumed: 2, pruned: [] });
  p.send({ type: 'cancel' });
  await p.failure(/cancel/i);
});

test('a receipt from another snapshot cannot advance this step', opts, async t => {
  const p = await peer(t);
  p.send(compact(1));
  await p.expect({ type: 'compact_summary', round: 1, sequence: 1, consumed: 2, pruned: [] });
  p.send({ type: 'compact_receipt', round: 1, sequence: 2, summary: 'foreign' });
  await p.failure(/Mismatched compaction receipt/);
});
