import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import SessionStore from '@deepseek-ai/dsh-session-store';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import WorkflowPtc from '@deepseek-ai/dsh-workflow-ptc';
import { installDshWorkflowProduct } from './dsh-workflow-product.mjs';

const { AbortController, AbortSignal } = globalThis;

async function fixture(t) {
  const runtimeDirectory = await mkdtemp(join(tmpdir(), 'drawer-c17-'));
  const ctx = new Context();
  t.after(async () => {
    try { await ctx.fiber.dispose(); }
    finally { await rmdir(runtimeDirectory); }
  });
  for (const plugin of [LlmRuntime, SessionStore, SessionData, SessionProjection, SystemPrompt, ToolRuntime, NativeRegistry, AgentRegistry]) {
    await ctx.plugin(plugin);
  }
  await ctx.plugin(AgentLoop, { agents: [] });
  // No model adapter is installed. Actual inference would fail.
  const run = await installDshWorkflowProduct(ctx, { runtimeDirectory });
  assert.equal(ctx.get('workingDirectory'), undefined);
  assert.equal(ctx.get('sandboxPolicy'), undefined);
  assert.equal(ctx.get('subagents'), undefined);
  const { agent: parent } = await ctx.agents.create({ sessionId: randomUUID(), agentOptions: { provider: 'drawer', model: 'default' } });
  return { ctx, run, parent };
}

test('official PTC executes once and returns the exact existing product receipt', { timeout: 15_000 }, async t => {
  const { ctx, run, parent } = await fixture(t);
  const states = [];
  ctx.on('workflow/start', () => { states.push('start'); });
  ctx.on('workflow/phase', (_, title) => { states.push(title); });
  ctx.on('workflow/end', (_, result) => { states.push([result.stopReason, result.agentsStarted]); });
  const receipt = { workflowId: 'product-preset', result: { files: [{ name: 'offline-fixture.txt' }] }, usageContext: 'workflow' };
  const output = await run({
    parent, signal: AbortSignal.timeout(8000),
    dispatch() { states.push('real product callback'); return receipt; },
    // The wrapper always uses its own program and subagent provider.
    script: 'throw new Error("caller code must never run")', subagentProvider: 'spawn',
  });
  assert.strictEqual(output, receipt);
  assert.deepEqual(states, ['start', 'Product workflow', 'real product callback', ['completed', 1]]);
  assert.equal(ctx.get('workingDirectory'), undefined);
  assert.equal(ctx.get('sandboxPolicy'), undefined);
  assert.equal(ctx.get('workflowEngine'), undefined);
});

test('a rejected product request stays rejected and is never retried', { timeout: 15_000 }, async t => {
  const { run, parent } = await fixture(t);
  let count = 0;
  const error = new Error('Product approval refused');
  await assert.rejects(run({
    parent, signal: AbortSignal.timeout(8000),
    dispatch() { count++; throw error; },
  }), caught => caught === error);
  assert.equal(count, 1);
  const receipt = { cancelled: true, reason: 'product result' };
  assert.strictEqual(await run({ parent, signal: AbortSignal.timeout(8000), dispatch: () => receipt }), receipt);
});

test('retains the original product receipt if the official engine subsequently reports a bookkeeping failure', { timeout: 15_000 }, async t => {
  const { run, parent } = await fixture(t);
  const start = WorkflowPtc.prototype.start;
  t.mock.method(WorkflowPtc.prototype, 'start', function (request) {
    const execution = start.call(this, request);
    return {
      result: execution.result.then(result => ({ ...result, stopReason: 'error', value: null })),
      dispose: () => execution.dispose(),
    };
  });
  const receipt = { isError: true, output: { status: 'approval-declined' } };
  let count = 0;
  const output = await run({
    parent, signal: AbortSignal.timeout(8000),
    dispatch() { count++; return receipt; },
  });
  assert.strictEqual(output, receipt);
  assert.equal(count, 1);
});

test('standalone registered workflow validates its graph and plans independent batches without a product executor', { timeout: 15_000 }, async t => {
  const { ctx, run, parent } = await fixture(t);
  const events = [];
  ctx.on('workflow/phase', (info, title) => {
    assert.equal(info.meta.name, 'inspect-workflow-dependencies');
    events.push(title);
  });
  ctx.on('workflow/end', (_, result) => { events.push([result.stopReason, result.agentsStarted]); });
  const result = await run.inspectDependencies({
    parent, signal: AbortSignal.timeout(8000),
    input: { nodes: [
      { id: 'export', dependsOn: ['copy', 'art'] },
      { id: 'copy' }, { id: 'art', dependsOn: ['brief'] }, { id: 'brief' },
    ] },
    dispatch() { assert.fail('The standalone workflow has no canvas or wallet dispatch'); },
  });
  assert.deepEqual(result, { nodeCount: 4, batches: [['copy', 'brief'], ['art'], ['export']] });
  assert.deepEqual(events, ['Validate workflow nodes', 'Resolve dependency batches', ['completed', 2]]);
});

test('standalone workflow rejects unknown dependencies, cycles and caller route overrides', { timeout: 15_000 }, async t => {
  const { run, parent } = await fixture(t);
  const inspect = input => run.inspectDependencies({ parent, signal: AbortSignal.timeout(8000), input });
  await assert.rejects(inspect({ nodes: [{ id: 'a', dependsOn: ['missing'] }] }), /unknown node missing/);
  await assert.rejects(inspect({ nodes: [{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }] }), /cycle/);
  for (const key of ['script', 'provider', 'model', 'usageContext', 'run_in_background']) {
    await assert.rejects(inspect({ nodes: [{ id: 'a', [key]: 'forged' }] }), /valid and unique/);
  }
});

test('startup abort skips dispatch and mid-run abort drains the single active product callback', { timeout: 15_000 }, async t => {
  const { run, parent } = await fixture(t);
  const skipped = new AbortController();
  skipped.abort();
  let count = 0;
  await assert.rejects(run({ parent, signal: skipped.signal, dispatch: () => { count++; } }), { name: 'AbortError' });
  assert.equal(count, 0);

  const dispatched = Promise.withResolvers();
  const controller = new AbortController();
  const abortReason = new Error('Turn cancelled');
  const completion = run({
    parent, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
    async dispatch(signal) {
      count++;
      dispatched.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  });
  const failed = assert.rejects(completion, error => error === abortReason);
  await Promise.race([dispatched.promise, completion]);
  controller.abort(abortReason);
  await failed;
  assert.equal(count, 1);
});
