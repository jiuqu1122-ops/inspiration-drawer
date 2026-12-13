import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import FsLocal from '@deepseek-ai/dsh-fs-local';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import NodePtc from '@deepseek-ai/dsh-ptc-runtime-node';
import SandboxLocal from '@deepseek-ai/dsh-sandbox-local';
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy';
import SessionStore from '@deepseek-ai/dsh-session-store';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import Subagents from '@deepseek-ai/dsh-subagent';
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import WorkingDirectory from '@deepseek-ai/dsh-working-directory';
import WorkflowPtc from '@deepseek-ai/dsh-workflow-ptc';

const providerName = 'drawer-product-workflow';
const paidTemplate = 'run-canvas-workflow';
export const DSH_WORKFLOW_DEPENDENCY_TEMPLATE = 'inspect-workflow-dependencies';
const receiptMarker = 'registered-stage-returned';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nodeId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(value);

function readDependencies(input) {
  if (!record(input) || Object.keys(input).length !== 1 || !Array.isArray(input.nodes) || !input.nodes.length || input.nodes.length > 64) {
    throw new Error('Provide 1 to 64 workflow nodes');
  }
  const graph = new Map();
  for (const node of input.nodes) {
    if (!record(node) || !nodeId(node.id) || Object.keys(node).some(key => key !== 'id' && key !== 'dependsOn') || graph.has(node.id)) {
      throw new Error('Workflow node IDs must be valid and unique');
    }
    const dependencies = Object.hasOwn(node, 'dependsOn') ? node.dependsOn : [];
    if (!Array.isArray(dependencies) || dependencies.length > input.nodes.length || !dependencies.every(nodeId)
        || new Set(dependencies).size !== dependencies.length || dependencies.includes(node.id)) {
      throw new Error(`Invalid dependencies for ${node.id}`);
    }
    graph.set(node.id, dependencies);
  }
  for (const [id, dependencies] of graph) {
    const missing = dependencies.find(dependency => !graph.has(dependency));
    if (missing) throw new Error(`Workflow node ${id} depends on unknown node ${missing}`);
  }
  return graph;
}

function dependencyBatches(graph) {
  const completed = new Set();
  const batches = [];
  while (completed.size < graph.size) {
    const ready = [];
    for (const [id, dependencies] of graph) {
      if (!completed.has(id) && dependencies.every(dependency => completed.has(dependency))) ready.push(id);
    }
    if (!ready.length) throw new Error('Workflow dependencies contain a cycle');
    batches.push(ready);
    for (const id of ready) completed.add(id);
  }
  return { nodeCount: graph.size, batches };
}

const templates = new Map([
  [paidTemplate, {
    description: 'Run the approved canvas workflow',
    stages: [{ title: 'Product workflow', run: ({ dispatch }, signal) => dispatch(signal) }],
  }],
  [DSH_WORKFLOW_DEPENDENCY_TEMPLATE, {
    description: 'Inspect a workflow graph and identify which nodes can run in parallel',
    stages: [
      { title: 'Validate workflow nodes', run: ({ input }) => readDependencies(input) },
      { title: 'Resolve dependency batches', run: ({ output }) => dependencyBatches(output) },
    ],
  }],
]);
const stagePrompt = (templateId, index) => `${templateId}/${index + 1}`;
const maxStages = Math.max(...[...templates.values()].map(template => template.stages.length));

function workflowScript(templateId, stages) {
  // Only bundled stage IDs/titles become code. Product input and results stay in the host.
  return stages.map(({ title }, index) => `phase(${JSON.stringify(title)});
if (await agent(${JSON.stringify(stagePrompt(templateId, index))}) !== ${JSON.stringify(receiptMarker)}) throw new Error('Registered stage failed');`)
    .concat(`return ${JSON.stringify(receiptMarker)};`).join('\n');
}

async function mountRuntime(ctx, runtimeDirectory, pending) {
  for (const plugin of [LlmRuntime, SessionStore, SessionData, SessionProjection, SystemPrompt, ToolRuntime, NativeRegistry, AgentRegistry]) {
    await ctx.plugin(plugin);
  }
  await ctx.plugin(AgentLoop, { agents: [] });
  await ctx.plugin(FsLocal, { cwd: runtimeDirectory });
  await ctx.plugin(SubprocessLocal);
  await ctx.plugin(WorkingDirectory, { defaultDirectory: runtimeDirectory });
  await ctx.plugin(SandboxPolicy, { mode: 'read-only', workspaceRoot: runtimeDirectory });
  await ctx.plugin(SandboxLocal);
  await ctx.plugin(NodePtc, { executionMode: 'vm-script' });
  await ctx.plugin(Subagents);
  await ctx.plugin(WorkflowPtc, { provider: providerName, maxTotalAgents: maxStages, maxConcurrentAgents: 1 });

  ctx.subagents.registerProvider({
    name: providerName,
    inheritsParentContext: false,
    capabilities: {},
    async start({ parent, prompt, signal }) {
      const invocation = pending.get(parent);
      const stage = invocation?.template.stages[invocation.next];
      if (!stage || invocation.running || invocation.failure || prompt.length !== 1 || prompt[0].type !== 'text'
          || prompt[0].text !== stagePrompt(invocation.templateId, invocation.next)) {
        throw new Error('No matching product workflow dispatch');
      }
      signal.throwIfAborted();
      invocation.running = true;
      const settled = Promise.resolve().then(async () => {
        signal.throwIfAborted();
        invocation.output = await stage.run(invocation, signal);
        invocation.next++;
      }).finally(() => { invocation.running = false; });
      return {
        id: randomUUID(),
        result: settled.then(
          () => ({ stopReason: 'completed', output: [{ type: 'text', text: receiptMarker }] }),
          error => {
            invocation.failure = { error };
            return { stopReason: signal.aborted ? 'aborted' : 'error', output: [] };
          },
        ),
        // Wait for host dispatch to drain. The caller already supplied the one-shot signal.
        async dispose() { await settled.catch(() => {}); },
      };
    },
  });
}

/**
 * Only the existing correlated run_workflow delegate belongs in dispatch. Its renderer approval,
 * cancellation, wallet classification and exact tool result are owned by the product path.
 * The private context registers no model adapter or public workflow-script tool.
 */
export async function installDshWorkflowProduct(ctx, { runtimeDirectory }) {
  if (typeof runtimeDirectory !== 'string' || !isAbsolute(runtimeDirectory)) {
    throw new Error('The product workflow requires an absolute host runtime directory');
  }
  // The official working-directory service contributes required prompt context even with
  // includeRuntimeContext disabled. A separate Cordis root keeps that context out of wallet turns.
  const workflowCtx = new Context();
  const pending = new WeakMap();
  const active = new WeakSet();
  const workflowAgents = new WeakMap();
  let mounted;
  ctx.effect(() => async () => {
    try { await mounted; }
    catch { /* Disposing the private root also releases a partially loaded composition. */ }
    await workflowCtx.fiber.dispose();
  });
  for (const event of ['workflow/start', 'workflow/phase', 'workflow/end']) {
    workflowCtx.on(event, (...args) => ctx.emit(event, ...args));
  }

  async function runTemplate({ templateId, parent, signal, input, dispatch }) {
    const template = templates.get(templateId);
    if (!template || !parent || ctx.agents.get(parent.id) !== parent || active.has(parent)
        || (templateId === paidTemplate ? typeof dispatch !== 'function' : dispatch !== undefined)) {
      throw new Error('Invalid registered workflow invocation');
    }
    signal.throwIfAborted();
    const invocation = { templateId, template, dispatch, input: globalThis.structuredClone(input), next: 0, running: false };
    active.add(parent);
    let workflowAgent;
    let run;
    try {
      await (mounted ??= mountRuntime(workflowCtx, runtimeDirectory, pending));
      signal.throwIfAborted();
      workflowAgent = workflowAgents.get(parent);
      if (!workflowAgent) {
        // An in-memory owner for the official engine. It carries no chat history or tools.
        ({ agent: workflowAgent } = await workflowCtx.agents.create({
          sessionId: randomUUID(),
          agentOptions: { provider: 'product-workflow-local', model: 'none' }, signal,
        }));
        workflowAgents.set(parent, workflowAgent);
      }
      signal.throwIfAborted();
      pending.set(workflowAgent, invocation);
      run = workflowCtx.workflowEngine.start({
        parent: workflowAgent, signal,
        script: workflowScript(templateId, template.stages),
        meta: { name: templateId, description: template.description, phases: template.stages.map(({ title }) => ({ title })) },
        maxTotalAgents: template.stages.length,
      });
      const result = await run.result;
      signal.throwIfAborted();
      if (invocation.failure) throw invocation.failure.error;
      // A canvas dispatch has already produced a scoped renderer receipt. Later PTC
      // bookkeeping cannot erase it or make it eligible for a second dispatch.
      if (templateId === paidTemplate && invocation.next === 1) return invocation.output;
      if (result.stopReason !== 'completed' || result.agentsStarted !== template.stages.length
          || result.value !== receiptMarker || invocation.next !== template.stages.length) {
        throw new Error('The official workflow did not verify all registered stages');
      }
      return invocation.output;
    } finally {
      try { await run?.dispose(); }
      finally {
        if (workflowAgent) pending.delete(workflowAgent);
        active.delete(parent);
      }
    }
  }

  function runProductWorkflow({ parent, signal, dispatch }) {
    return runTemplate({ templateId: paidTemplate, parent, signal, dispatch });
  }
  runProductWorkflow.inspectDependencies = ({ parent, signal, input }) =>
    runTemplate({ templateId: DSH_WORKFLOW_DEPENDENCY_TEMPLATE, parent, signal, input });
  return runProductWorkflow;
}
