// Run with the packaged Node 24 and the real pinned host dependencies (no provider or native app).
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';

const loaded = new Set();
const guard = registerHooks({ resolve(name, context, next) {
  if (/^(?:node:)?(?:http2?|https|net|tls|dns|dgram|child_process|worker_threads|vm|fs)(?:\/|$)/.test(name)
    || /^@deepseek-ai\/dsh-(?:agent|llm|subagent|schedule|cua|mcp|app-boot|tool-|subprocess|pwsh)/.test(name)) {
    throw new Error(`unexpected job dependency: ${name}`);
  }
  loaded.add(name);
  return next(name, context);
} });
const originalFetch = globalThis.fetch;
let fetches = 0;
globalThis.fetch = () => { fetches++; throw new Error('Network disabled for jobs check'); };
after(() => { guard.deregister(); globalThis.fetch = originalFetch; assert.equal(fetches, 0); });
const { handleJobs } = await import('../../src-tauri/harness-host/features/jobs.mjs');
const counts = (messages, characters = 0, calls = 0, completed = 0, failed = 0, stopped = 0) =>
  ({ messages, characters, calls, completed, failed, stopped });
const api = (conversationId, directory = 'fixture') => {
  const call = (operation, props = {}) => handleJobs({ id: 'transport-id', conversationId, operation, ...props }, { directory });
  return {
    call, start: () => call('work_job_start', { task: 'session_stats' }),
    status: jobId => call('work_job_status', jobId === undefined ? {} : { jobId }),
    cancel: jobId => call('work_job_cancel', { jobId }),
    page: (jobId, page, hasMore, counts) => call('work_job_page', { jobId, page, hasMore, counts }),
  };
};

test('published job registry and human controller; non-consuming status, progress and totals', async () => {
  const a = api('totals');
  for (const name of ['dsh-jobs-local', 'dsh-jobs', 'dsh-api-job-controller', 'dsh-typert-registry']) {
    assert.ok(loaded.has(`@deepseek-ai/${name}`));
  }
  assert.equal(await a.status(), null);
  const j = await a.start();
  assert.equal(j.status, 'running');
  assert.equal((await a.status()).id, j.id);
  const first = await a.page(j.id, 1, true, counts(50, 71, 6, 2, 1, 2));
  assert.equal(first.progress, '已统计 50 条消息（1 页）');
  await assert.rejects(a.page(j.id, 1, true, counts(50, 99)), /页不连续/);
  await assert.rejects(a.page(j.id, 3, false, counts(1)), /页不连续/);
  const last = await a.page(j.id, 2, false, counts(2, 4, 2, 1, 0, 1));
  assert.equal(last.status, 'completed');
  assert.deepEqual(last.result, { ...counts(52, 75, 8, 3, 1, 3), limited: false });
  assert.deepEqual(await a.status(), last);
  assert.deepEqual(await a.status(j.id), last);
  assert.deepEqual(await a.cancel(j.id), last); // already-finished is not a successful stop.
  const fresh = await a.start();
  await assert.rejects(a.status(j.id));
  assert.deepEqual((await a.page(fresh.id, 1, false, counts(0))).result, { ...counts(0), limited: false });
});

test('no foreign lookup/kill/data even with a real id, across either conversation or host scope', async () => {
  const a = api('owner'), b = api('other'), c = api('owner', 'other-directory');
  const { id } = await a.start();
  for (const foreign of [b, c]) {
    assert.equal(await foreign.status(), null);
    const own = await foreign.start();
    await assert.rejects(foreign.status(id));
    await assert.rejects(foreign.cancel(id));
    await assert.rejects(foreign.page(id, 1, false, counts(1)));
    assert.equal((await foreign.status()).id, own.id);
    await foreign.cancel(own.id);
  }
  assert.equal((await a.status(id)).status, 'running');
  const stopped = await a.cancel(id);
  assert.equal(stopped.status, 'killed');
  assert.equal(stopped.result, undefined);
  assert.deepEqual(await a.cancel(id), stopped);
  await assert.rejects(a.page(id, 1, false, counts(1)));
});

test('only fixed operations, producer, fields, numeric evidence and bounded page shapes', async () => {
  const a = api('allowlist');
  for (const extra of [{ task: 'command' }, { task: 'session_stats', command: 'anything' }, { task: 'session_stats', url: 'https://example.invalid' },
    { task: 'session_stats', directory: '..' }, { task: 'session_stats', owner: 'other' }]) await assert.rejects(a.call('work_job_start', extra));
  await assert.rejects(a.call('work_job_exec'));
  await assert.rejects(api(' ').start());
  await assert.rejects(api('过'.repeat(54)).start());
  assert.equal(await a.status(), null);
  const { id } = await a.start();
  await assert.rejects(a.call('work_job_cancel'));
  await assert.rejects(a.call('work_job_status', { root: '.' }));
  await assert.rejects(a.call('work_job_page', { jobId: id, issue: 'arbitrary text' }));
  for (const bad of [counts(-1), counts(51), counts(0, 1), counts(2, 1.5), counts(1, 0, 1, 1, 1), counts(1, 2 ** 32),
    { ...counts(1), transcript: 'private' }, { messages: 1 }]) await assert.rejects(a.page(id, 1, false, bad));
  await assert.rejects(a.page(id, 1, true, counts(1)));
  await assert.rejects(a.page(id, 201, true, counts(50)));
  assert.equal((await a.status(id)).status, 'running');
  assert.equal((await a.call('work_job_page', { jobId: id, issue: 'history_unavailable' })).status, 'failed');
});

test('duplicate concurrent starts admit exactly one; cancel before a late page cannot complete it', async () => {
  const a = api('races');
  const [one, two] = await Promise.allSettled([a.start(), a.start()]);
  assert.equal(one.status, 'fulfilled');
  assert.equal(two.status, 'rejected');
  assert.match(String(two.reason), /已有进行中/);
  const { id } = one.value;
  const [stop, late] = await Promise.allSettled([a.cancel(id), a.page(id, 1, false, counts(3))]);
  assert.equal(stop.value.status, 'killed');
  assert.equal(late.status, 'rejected');
  assert.equal((await a.status(id)).result, undefined);
});

test('a manual scan stops at 10,000 messages and marks partial coverage, not a whole-session total', async () => {
  const a = api('bounded');
  const { id } = await a.start();
  let state;
  for (let n = 1; n <= 200; n++) state = await a.page(id, n, true, counts(50, 51));
  assert.equal(state.status, 'completed');
  assert.deepEqual(state.result, { ...counts(10_000, 10_200), limited: true });
});

test('an abandoned reader times out; status polling does not renew the input lease', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = api('idle');
  const { id } = await a.start();
  t.mock.timers.tick(59_999);
  assert.equal((await a.status(id)).status, 'running');
  t.mock.timers.tick(2);
  const expired = await a.status(id);
  assert.equal(expired.status, 'failed');
  assert.match(expired.detail, /超时/);
  assert.equal(expired.result, undefined);
  await assert.rejects(a.page(id, 1, false, counts(5)));
});

test('bounded session retention never evicts active work; only idle terminal contexts may be replaced', async () => {
  const active = Array.from({ length: 16 }, (_, i) => api(`busy-${i}`, 'capacity'));
  const jobs = await Promise.all(active.map(a => a.start()));
  const extra = api('extra', 'capacity');
  await assert.rejects(extra.start(), /太多/);
  await active[0].cancel(jobs[0].id);
  const j = await extra.start();
  assert.equal(await active[0].status(), null);
  assert.equal((await active[1].status(jobs[1].id)).status, 'running');
  await Promise.all(active.slice(1).map((a, i) => a.cancel(jobs[i + 1].id)));
  await extra.cancel(j.id);
});
