/* global AbortController, structuredClone */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { test } from 'node:test';
import { URL } from 'node:url';
import { compactTurn } from './turn-compaction.mjs';
import policy from './alpha4-policy.json' with { type: 'json' };

const user = content => ({ role: 'user', content });
const answer = content => ({ role: 'assistant', content });
const batch = (...texts) => [
  { role: 'assistant', content: null, tool_calls: texts.map((_, index) => ({
    id: 'call-' + index, type: 'function', function: { name: 'read_file', arguments: '{}' },
  })) },
  ...texts.map((content, index) => ({ role: 'tool', tool_call_id: 'call-' + index, content })),
];
const defaults = { contextWindow: 128_000, reserve: 1024, model: 'test', forced: false };
const marker = policy.compaction.marker;

test('low pressure does not prune or request a summary', async () => {
  const messages = batch('A'.repeat(16000));
  const result = await compactTurn({ ...defaults, messages, summarize: assert.fail });
  assert.equal(result, null);
});

test('soft pressure must not split a question from the assistant text retained by DSH', async () => {
  const messages = [user('ABC'.repeat(2600)), answer('A'.repeat(1000)), user('question'), answer('answer')];
  let calls = 0;
  const options = { ...defaults, messages, contextWindow: 2000, summarize: async () => { calls++; return 'summary'; } };
  assert.equal(await compactTurn(options), null);
  assert.equal(calls, 0);
  assert.deepEqual(await compactTurn({ ...options, forced: true }), { consumed: 4, summary: 'summary' });
  assert.equal(calls, 1);
});

test('small window pressure uses exactly one DSH summary and leaves the newest complete tool batch', async () => {
  const messages = [user('a'.repeat(9000)), ...batch('b'.repeat(13000), 'c'.repeat(1000))];
  const calls = [];
  const result = await compactTurn({ ...defaults, messages, contextWindow: 2048,
    summarize: async plan => { calls.push(plan); return 'summary'; } });
  assert.deepEqual(calls, [{ consumed: 1 }]);
  assert.deepEqual(result, { consumed: 1, summary: 'summary' });
});

test('pressure can be resolved by only the tool-result pruner', async () => {
  let count = 0;
  const result = await compactTurn({ ...defaults, contextWindow: 4096, messages: batch('a'.repeat(14000)),
    summarize: async () => { count++; return 'unexpected'; } });
  assert.equal(count, 0);
  assert.deepEqual(result, { pruned: [{ index: 1, content: 'a'.repeat(4096) + marker + 'a'.repeat(1024) }] });
});

test('provider overflow uses code-point-safe pruning, a complete prefix, and no live references', async () => {
  const head = '🥝'.repeat(4096);
  const tail = '🍎'.repeat(1024);
  const messages = [user('old'), answer('reply'), ...batch('😅'.repeat(8192), head + '中'.repeat(3073) + tail)];
  const before = structuredClone(messages);
  const calls = [];
  const summary = '保留之前的工程目录。\n继续验证。';
  const result = await compactTurn({ ...defaults, forced: true, messages,
    summarize: async plan => { calls.push(plan); return summary; } });
  assert.deepEqual(calls, [{ consumed: 5, pruned: [{ index: 4, content: head + marker + tail }] }]);
  assert.deepEqual(result, { consumed: 5, summary });
  assert.deepEqual(messages, before);
});

test('no progress for an empty or expanding summary, keep any successful tool reduction', async () => {
  const messages = [user('x'.repeat(2000)), answer('reply')];
  for (const response of ['', 'x'.repeat(8000)]) {
    const result = await compactTurn({ ...defaults, messages, forced: true, summarize: async () => response });
    assert.equal(result, null);
  }
  const projected = await compactTurn({ ...defaults, forced: true, messages: batch('a'.repeat(9000)),
    summarize: async () => { throw new Error('summary unavailable'); } });
  assert.deepEqual(projected, { pruned: [{ index: 1, content: 'a'.repeat(4096) + marker + 'a'.repeat(1024) }] });
});

test('never relay an incomplete, mispaired, or protected region to a summarizer', async () => {
  const [assistant, first] = batch('a', 'b');
  for (const messages of [[assistant, first], [assistant, first, first], [{ role: 'system', content: 'policy' }]]) {
    await assert.rejects(compactTurn({ ...defaults, messages, forced: true, summarize: assert.fail }),
      /Missing tool result|Unpaired tool result|Unsupported compaction message/);
  }
});

test('cancellation wins even after a successful prune', async () => {
  const controller = new AbortController();
  const stop = new Error('Stop');
  await assert.rejects(compactTurn({ ...defaults, forced: true, signal: controller.signal, messages: batch('a'.repeat(12000)),
    summarize: async () => { controller.abort(stop); return 'ignored'; } }), stop);
});

test('isolated service writes nothing to the worker protocol stdout', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { compactTurn } from '${new URL('./turn-compaction.mjs', import.meta.url).href}';
    const result = await compactTurn({ ...${JSON.stringify(defaults)}, forced: true,
      messages: [{ role: 'user', content: 'old '.repeat(3000) }], summarize: async () => 'short' });
    if (result?.summary !== 'short') process.exitCode = 1;
  `], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});
