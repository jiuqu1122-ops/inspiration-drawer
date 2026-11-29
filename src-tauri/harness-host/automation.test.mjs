import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const source = process.env.DSH_AUTOMATION_TEST_RUNTIME;
const { handleAutomation } = await import(source ? pathToFileURL(join(source, 'features', 'automation.mjs')).href : './features/automation.mjs');

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-automation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let clock = Date.parse('2026-11-29T08:00:00Z');
  const account = 'a'.repeat(64);
  return {
    advance: ms => { clock += ms; },
    api: (operation, args = {}) => handleAutomation({ operation: `automation_${operation}`, account, ...args }, { directory, now: () => clock }),
  };
}

test('uses DSH calendar rules and coalesces overdue recurrences without replaying a claimed run', async t => {
  const { advance, api } = await setup(t);
  const owner = randomUUID();
  const saved = await api('save', { spec: { title: '日报', prompt: '汇总记录', target: 'reuse', kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' } });
  assert.equal(saved.nextAt, '2026-11-30T01:00:00.000Z');
  assert.equal(await api('claim', { owner }), null);
  advance(3 * 86400000);
  const run = await api('claim', { owner });
  assert.equal(run.conversationId, `chat-conversation-automation-${saved.id}`);
  assert.equal(run.prompt, '汇总记录');
  assert.equal(await api('claim', { owner }), null);
  assert.equal(await api('claim', { owner: randomUUID() }), null);
  const { tasks, runs } = await api('list');
  assert.equal(tasks[0].nextAt, '2026-12-03T01:00:00.000Z');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].scheduledAt, '2026-12-02T01:00:00.000Z');
  assert.equal(runs[0].status, 'interrupted');
  assert.deepEqual((await api('list', { account: 'b'.repeat(64) })).tasks, []);
});

test('queues a busy existing conversation and records one successful run without moving its future schedule', async t => {
  const { advance, api } = await setup(t);
  const conversationId = 'chat-conversation-fixture';
  const saved = await api('save', { spec: { title: '周报', prompt: '汇总改动', target: 'existing', conversationId,
    kind: 'weekly', weekdays: [5], time: '17:00', timeZone: 'Asia/Shanghai' } });
  const task = (await api('list')).tasks[0];
  const owner = randomUUID();
  await api('action', { taskId: saved.id, revision: task.revision, action: 'run' });
  const busyRun = await api('claim', { owner });
  assert.equal(busyRun.conversationId, conversationId);
  assert.equal(busyRun.createConversation, false);
  await api('finish', { owner, runId: busyRun.id, action: 'busy' });
  assert.equal(await api('claim', { owner }), null);
  advance(15000);
  const retry = await api('claim', { owner });
  assert.equal(retry.id, busyRun.id);
  await api('finish', { owner, runId: retry.id, action: 'completed' });
  await api('finish', { owner, runId: retry.id, action: 'failed' });
  const catalog = await api('list');
  assert.equal(catalog.runs[0].status, 'completed');
  assert.equal(catalog.tasks[0].nextAt, saved.nextAt);
  await assert.rejects(api('action', { taskId: saved.id, revision: task.revision, action: 'remove' }), /已经更改/);
});

test('pauses and resumes durable rules and ends a one-time task after its sole dispatch', async t => {
  const { advance, api } = await setup(t);
  await api('save', { spec: { title: '单次', prompt: '汇总日程', target: 'new', kind: 'at', date: '2026-11-29', time: '16:01', timeZone: 'Asia/Shanghai' } });
  const task = (await api('list')).tasks[0];
  const paused = await api('action', { taskId: task.id, revision: task.revision, action: 'pause' });
  assert.equal(paused.tasks[0].nextAt, undefined);
  await api('action', { taskId: task.id, revision: paused.tasks[0].revision, action: 'resume' });
  const owner = randomUUID();
  advance(60000);
  const run = await api('claim', { owner });
  assert.equal(run.conversationId, `chat-conversation-automation-${run.id}`);
  assert.equal((await api('list')).tasks[0].status, 'ended');
  await api('finish', { owner, runId: run.id, action: 'completed' });
  assert.equal(await api('claim', { owner }), null);
});
