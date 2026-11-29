import { invoke } from '@tauri-apps/api/core';
import { z } from 'zod';
import type { ChatToolCall, ChatToolExecutionContext } from '../model/chatTypes';

export const CHAT_TASK_PLAN_TOOL = 'todo_write';
const statuses = ['pending', 'in_progress', 'completed'] as const;
const todoList = z.array(z.strictObject({
  content: z.string().trim().min(1).max(240),
  status: z.enum(statuses),
})).max(32).refine(items => new Set(items.map(item => item.content)).size === items.length, '任务名称不能重复');
const argumentsSchema = z.strictObject({ todos: todoList });
export type ChatTask = z.infer<typeof todoList>[number];

const count = z.number().int().min(0).max(32);
const receiptSchema = z.strictObject({
  todos: todoList,
  counts: z.strictObject({ pending: count, inProgress: count, completed: count }),
});
const toolSchema = z.object({
  type: z.literal('function'),
  function: z.object({
    name: z.literal(CHAT_TASK_PLAN_TOOL), description: z.string().min(1), parameters: z.record(z.string(), z.unknown()),
  }),
});
const workspaceSchema = z.object({ planning: z.boolean(), goal: z.string().max(4000) });
type PlanningPreferences = z.infer<typeof workspaceSchema>;

function planningRequest(conversationId: string, request: Record<string, unknown>) {
  return invoke<unknown>('desktop_harness_capability', { conversationId, request });
}

/** Mirror a human UI selection without fetching tools, prompting an agent or changing desktop permissions. */
export async function syncChatPlanningWorkspace(conversationId: string, { planning, goal }: PlanningPreferences) {
  const result = await planningRequest(conversationId, { operation: 'planning_workspace_sync', planning, goal });
  const state = workspaceSchema.safeParse(result).data;
  if (!state || state.planning !== planning || state.goal !== goal.trim()) throw new Error('官方计划或目标投影与本次设置不一致');
  return state;
}

// No static todo fallback. A missing mirror never weakens the product's local workspace policy.
export async function chatTaskPlanDefinition(conversationId: string, preferences: PlanningPreferences) {
  const [tool, workspace] = await Promise.all([
    planningRequest(conversationId, { operation: 'planning_todo_schema' }).then(raw => toolSchema.safeParse(raw).data).catch(() => undefined),
    syncChatPlanningWorkspace(conversationId, preferences).catch(() => undefined),
  ]);
  return { tool, workspace };
}

export async function updateChatTaskPlan(args: unknown, context: ChatToolExecutionContext, onExecuting?: () => void | Promise<void>) {
  const { executionSource, conversationId, messageId, toolCallId: callId, signal } = context;
  if (executionSource !== 'desktop' || !conversationId || !messageId || !callId) throw new Error('任务清单需要所属的桌面会话、消息和调用标识');
  signal?.throwIfAborted();
  const raw = args && typeof args === 'object' && 'todos' in args ? args.todos : undefined;
  if (Array.isArray(raw) && (raw.length > 32 || raw.some(item => typeof item?.content === 'string' && item.content.length > 1024))) {
    throw new Error('任务清单参数超出大小限制');
  }
  const parsed = argumentsSchema.safeParse(args);
  if (!parsed.success) throw new Error('任务清单参数无效，请提供完整且无重复的任务及有效状态。');
  await onExecuting?.();
  signal?.throwIfAborted();
  const result = await planningRequest(conversationId, { operation: 'planning_todo_write', messageId, callId, args: parsed.data });
  const receipt = receiptSchema.safeParse(result);
  if (!receipt.success) throw new Error('官方任务清单未返回有效回执');
  return receipt.data;
}

// History (including pre-Harness receipts with no counts) remains entirely offline.
export function countChatTasks(todos: ChatTask[]) {
  return {
    pending: todos.filter(item => item.status === 'pending').length,
    inProgress: todos.filter(item => item.status === 'in_progress').length,
    completed: todos.filter(item => item.status === 'completed').length,
  };
}

export function readChatTaskPlan(call: ChatToolCall) {
  if (call.toolName !== CHAT_TASK_PLAN_TOOL || call.status !== 'completed' || !call.resultJson) return undefined;
  try {
    const parsed = todoList.safeParse(JSON.parse(call.resultJson)?.todos);
    if (parsed.success) return parsed.data;
  } catch { /* Keep other receipts visible when saved data cannot be decoded. */ }
  return undefined;
}
