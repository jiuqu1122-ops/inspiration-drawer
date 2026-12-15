import { createHash } from 'node:crypto';
import policy from './alpha4-policy.json' with { type: 'json' };
import { createRequire } from 'node:module';
import { isAbsolute, resolve } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LlmRegistry from '@deepseek-ai/dsh-llm';
import SessionStore from '@deepseek-ai/dsh-session-store';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjections from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import * as Todo from '@deepseek-ai/dsh-tool-todo';
import Tools, { projectToolSchema } from '@deepseek-ai/dsh-tools';

const requireHost = createRequire(import.meta.url);
const TODO = 'todo_write';
const MAX_ITEMS = 32, MAX_CONTENT = 240;
const MAX_SCOPES = 64, MAX_PENDING = 32, MAX_WORKSPACE_EVENTS = 256;
const contexts = new Map();
const scopes = new Map();
const fields = new Map([
  ['planning_todo_schema', []], ['planning_todo_read', ['messageId']],
  ['planning_todo_write', ['messageId', 'callId', 'args']],
  ['planning_workspace_sync', ['planning', 'goal']],
]);

function onlyKeys(value, allowed) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && Object.keys(value).every(key => allowed.includes(key));
}
function validId(value, maxBytes) {
  return typeof value === 'string' && value.length <= maxBytes && value.trim().length > 0
    && Buffer.byteLength(value) <= maxBytes && !/[\u0000-\u001f\u007f]/u.test(value);
}
function validate(request) {
  const extra = fields.get(request?.operation);
  if (!extra || !onlyKeys(request, ['id', 'operation', 'conversationId', ...extra])) throw new Error('无效的计划操作或额外字段');
  if (!validId(request.conversationId, 160) || (extra.includes('messageId') && !validId(request.messageId, 160))) {
    throw new Error('任务清单需要有效的所属会话和消息标识');
  }
  if (request.operation === 'planning_workspace_sync') {
    if (typeof request.planning !== 'boolean' || typeof request.goal !== 'string' || request.goal.length > 4000
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(request.goal)) throw new Error('计划模式或会话目标无效');
  } else if (request.operation === 'planning_todo_write') {
    if (!validId(request.callId, 300)) throw new Error('任务清单缺少有效的工具调用标识');
    const args = request.args;
    // Bound even padded text and unknown/nested fields before making the native call's JSON string.
    // The registered tool still owns enum validation, trimming, deduplication, logging and counts.
    if (!onlyKeys(args, ['todos']) || !Array.isArray(args.todos) || args.todos.length > MAX_ITEMS
      || !args.todos.every(item => onlyKeys(item, ['content', 'status']) && typeof item.content === 'string'
        && item.content.length <= 1024 && item.content.trim().length <= MAX_CONTENT
        && typeof item.status === 'string' && item.status.length <= 16)) throw new Error('任务清单参数无效或超出大小限制');
  }
}

// Two fixed compositions. Neither reads a profile, installs adapters or starts a model turn.
// The workspace controller's conditional exit tool is never registered in the todo executor.
async function contextFor(kind) {
  if (contexts.has(kind)) return contexts.get(kind);
  const domain = kind === 'todo' ? ['dsh-tool-todo'] : ['dsh-goal', 'dsh-plan-mode'];
  for (const pkg of ['cordis', 'dsh-agent', 'dsh-agent-loop', 'dsh-llm', 'dsh-tools', 'dsh-tool-registry-native', 'dsh-system-prompt', 'dsh-session', 'dsh-session-store', 'dsh-session-data-persisted', 'dsh-session-projection', ...domain]) {
    if (requireHost(`@deepseek-ai/${pkg}/package.json`).version !== (pkg === 'cordis' ? '4.2.0-alpha.3' : '0.2.3-alpha.4')) {
      throw new Error(`计划能力与锁定的 Harness 版本不符：${pkg}`);
    }
  }
  const ctx = new Context();
  try {
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionData); // No persistence backend: planning mirrors remain memory-only.
    await ctx.plugin(SessionProjections);
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false });
    await ctx.plugin(Tools);
    await ctx.plugin(NativeRegistry);
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(LlmRegistry); // Empty service required by the official Agent factory.
    await ctx.plugin(AgentLoop, { agents: [] });
    if (kind === 'todo') {
      await ctx.plugin(Todo, { allowParallelInProgress: true });
    } else {
      const [{ default: PlanMode }, { default: Goal }] = await Promise.all([
        import('@deepseek-ai/dsh-plan-mode'), import('@deepseek-ai/dsh-goal'),
      ]);
      await ctx.plugin(PlanMode, { section: policy.plan.join('\n\n') });
      await ctx.plugin(Goal, { defaultMaxGoalRounds: 1 });
    }
    contexts.set(kind, ctx);
    return ctx;
  } catch (error) {
    await ctx.fiber.dispose();
    throw error;
  }
}

// A message owns its todo session. A conversation owns its workspace mirror. Neither is a
// second history store: SQLite receipts and saved workspace preferences outlive this bounded LRU.
async function scopeFor(ctx, key, kind) {
  let entry = scopes.get(key);
  if (entry) {
    scopes.delete(key);
    if (kind === 'workspace' && entry.handle.agent.session.seq >= MAX_WORKSPACE_EVENTS) {
      await entry.handle.dispose(); // the sync request supplies the complete desired preferences
      entry = undefined;
    }
  }
  if (!entry) {
    if (scopes.size >= MAX_SCOPES) {
      const [oldKey, old] = scopes.entries().next().value;
      scopes.delete(oldKey);
      await old.handle.dispose();
    }
    const handle = await ctx.agents.create({ sessionId: key, setup(agentCtx) {
      agentCtx.tools.restrict({ allow: kind === 'todo' ? [TODO] : [] });
    } });
    entry = { handle, receipts: new Map() };
  }
  scopes.set(key, entry);
  return entry;
}

function definition(ctx) {
  const definition = ctx.tools.get(TODO);
  if (!definition) throw new Error('官方任务清单工具不可用');
  const tool = projectToolSchema(definition, true);
  // The detached schema publishes product limits without changing the registered definition.
  tool.parameters.additionalProperties = false;
  const list = tool.parameters.properties.todos;
  list.maxItems = MAX_ITEMS;
  Object.assign(list.items.properties.content, { minLength: 1, maxLength: MAX_CONTENT });
  return { type: 'function', function: tool };
}

async function writeTodo(ctx, entry, { callId, args }, signal) {
  const { agent } = entry.handle;
  const raw = JSON.stringify({ todos: args.todos.map(({ content, status }) => ({ content, status })) });
  const digest = createHash('sha256').update(raw).digest('hex');
  const previous = entry.receipts.get(callId);
  if (previous) {
    if (previous.digest !== digest) throw new Error('同一任务调用标识不可用于不同的参数');
    return structuredClone(previous.receipt); // even a delayed replay must not roll the latest projection back
  }
  // The official tool replaces the projection. Receipt count is not a task
  // budget: long projects legitimately report many distinct progress updates.
  const timeout = AbortSignal.timeout(5000);
  const { results } = await ctx.tools.execute({
    agent, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, maxParallelToolCalls: 1,
    calls: [{ type: 'tool-call', id: callId, name: TODO, arguments: raw }],
  });
  const result = results[0]?.result;
  if (!result || result.isError) throw new Error(result?.content.find(block => block.type === 'text')?.text?.slice(0, 512) || '官方任务清单执行失败');
  const { todos } = ctx.sessionProjections.snapshot(agent.session, ['todos']).values;
  if (!Array.isArray(todos) || !result.value?.counts) throw new Error('官方任务清单没有返回投影或计数');
  const receipt = { todos, counts: result.value.counts };
  entry.receipts.set(callId, { digest, receipt });
  return structuredClone(receipt);
}

function syncWorkspace(ctx, agent, { planning, goal }) {
  // No turn is open: set() commits and injects a non-waking notice. Never run /plan, /goal or a round driver.
  ctx.planMode.set(agent, planning);
  const current = ctx.goals.get(agent);
  const objective = goal.trim();
  if (current && !objective) ctx.goals.clear(agent, current);
  else if (current && current.objective !== objective) ctx.goals.edit(agent, current, { objective });
  else if (!current && objective) {
    ctx.goals.create(agent, { objective });
    ctx.goals.disarm(agent);
  }
  const view = ctx.sessionProjections.snapshot(agent.session, ['plan', 'goal']).values;
  if (!view.plan || view.plan.pending || !Object.hasOwn(view, 'goal')) throw new Error('官方计划或目标投影不可用');
  return { planning: view.plan.active, goal: view.goal?.goal.objective ?? '' };
}

// Serial admission also orders overlapping writes and prevents eviction of an in-flight Agent.
let tail = Promise.resolve();
let pending = 0;
export async function handlePlanning(request, { directory, signal }) {
  signal?.throwIfAborted();
  validate(request);
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw new Error('无效的宿主数据目录');
  if (pending >= MAX_PENDING) throw new Error('计划操作队列已满');
  // Capture only validated JSON before queueing; request IDs are correlation only, never authority.
  const { id: _id, ...input } = request;
  const args = structuredClone(input);
  const kind = args.operation === 'planning_workspace_sync' ? 'workspace' : 'todo';
  const key = createHash('sha256').update(JSON.stringify([resolve(directory), kind, args.conversationId, args.messageId ?? null])).digest('hex');
  pending++;
  const run = tail.then(async () => {
    signal?.throwIfAborted();
    const ctx = await contextFor(kind);
    signal?.throwIfAborted();
    if (args.operation === 'planning_todo_schema') return definition(ctx);
    if (args.operation === 'planning_todo_read') {
      const entry = scopes.get(key);
      if (!entry) return { todos: null };
      scopes.delete(key); scopes.set(key, entry);
      return { todos: ctx.sessionProjections.snapshot(entry.handle.agent.session, ['todos']).values.todos };
    }
    const entry = await scopeFor(ctx, key, kind);
    signal?.throwIfAborted();
    return kind === 'workspace' ? syncWorkspace(ctx, entry.handle.agent, args) : writeTodo(ctx, entry, args, signal);
  });
  tail = run.catch(() => {});
  try { return await run; } finally { pending--; }
}
