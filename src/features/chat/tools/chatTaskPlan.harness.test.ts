import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatToolCall, ChatToolExecutionContext } from '../model/chatTypes';
import { chatTaskPlanDefinition, countChatTasks, readChatTaskPlan, syncChatPlanningWorkspace } from './chatTaskPlan';
import { routeChatToolCall } from './chatToolRouter';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const ipc = vi.mocked(invoke);
const context: ChatToolExecutionContext = { executionSource: 'desktop', conversationId: 'c', messageId: 'm', toolCallId: 'call', userText: '', recentMessages: [] };
const args = { todos: [{ content: '  draft  ', status: 'in_progress' }] };
const receipt = { todos: [{ content: 'draft', status: 'in_progress' }], counts: { pending: 0, inProgress: 1, completed: 0 } };
const executor = vi.fn();
const route = (input = {}) => routeChatToolCall({ name: 'todo_write', context, args, executor, workspacePermission: 'read_only', ...input });
const tool = { type: 'function', function: { name: 'todo_write', description: 'host description', parameters: { type: 'object' } } };
beforeEach(() => { ipc.mockReset(); executor.mockReset(); });

describe('desktop todo protocol', () => {
  it('uses only the fixed native operation and trusted IDs; even in read-only mode, never calls a product executor', async () => {
    const onExecuting = vi.fn();
    ipc.mockImplementationOnce(async () => { expect(onExecuting).toHaveBeenCalledOnce(); return receipt; });
    expect(await route({ onExecuting })).toEqual({ requiresApproval: false, permission: { riskLevel: 'read', requiresConfirmation: false, reasons: [] }, result: receipt });
    expect(ipc).toHaveBeenCalledExactlyOnceWith('desktop_harness_capability', {
      conversationId: 'c', request: { operation: 'planning_todo_write', messageId: 'm', callId: 'call', args: { todos: receipt.todos } },
    });
    expect(executor).not.toHaveBeenCalled();
  });

  it('preserves bridge failures, never manufactures a success from args or retries a write', async () => {
    ipc.mockRejectedValueOnce(new Error('host down')).mockResolvedValueOnce(null).mockResolvedValueOnce({ todos: [] });
    await expect(route()).rejects.toThrow('host down');
    await expect(route()).rejects.toThrow('回执');
    await expect(route()).rejects.toThrow('回执');
    expect(ipc).toHaveBeenCalledTimes(3); expect(executor).not.toHaveBeenCalled();
  });

  it('rejects missing IDs, non-desktop calls, unoffered fields and cancellation before dispatch', async () => {
    for (const patch of [{ executionSource: 'rhino' }, { conversationId: '' }, { messageId: '' }, { toolCallId: '' }]) {
      await expect(route({ context: { ...context, ...patch } })).rejects.toThrow();
    }
    for (const extra of [{ conversationId: 'other' }, { goal: 'other' }, { name: 'run_code' }, { operation: 'planning_workspace_sync' }]) {
      await expect(route({ args: { ...args, ...extra } })).rejects.toThrow('参数');
    }
    await expect(route({ args: { todos: [{ content: ' '.repeat(2048) + 'x', status: 'pending' }] } })).rejects.toThrow('大小限制');
    const abort = new AbortController();
    await expect(route({ context: { ...context, signal: abort.signal }, onExecuting: () => abort.abort(new Error('stopped')) })).rejects.toThrow('stopped');
    expect(ipc).not.toHaveBeenCalled(); expect(executor).not.toHaveBeenCalled();
  });

  it('prepares only a host-described todo and isolates human workspace preferences from tool arguments', async () => {
    ipc.mockResolvedValueOnce(tool).mockResolvedValueOnce({ planning: true, goal: 'human' });
    expect(await chatTaskPlanDefinition('c', { planning: true, goal: ' human ' })).toEqual({ tool, workspace: { planning: true, goal: 'human' } });
    expect(ipc.mock.calls).toEqual([
      ['desktop_harness_capability', { conversationId: 'c', request: { operation: 'planning_todo_schema' } }],
      ['desktop_harness_capability', { conversationId: 'c', request: { operation: 'planning_workspace_sync', planning: true, goal: ' human ' } }],
    ]);
    ipc.mockResolvedValueOnce({ ...tool, function: { ...tool.function, name: 'run_code' } }).mockResolvedValueOnce({ planning: false, goal: 'other' });
    expect(await chatTaskPlanDefinition('c', { planning: true, goal: '' })).toEqual({ tool: undefined, workspace: undefined });
    ipc.mockRejectedValue(new Error('offline'));
    expect(await chatTaskPlanDefinition('c', { planning: true, goal: '' })).toEqual({ tool: undefined, workspace: undefined });
  });

  it('can apply a human plan or goal with a single IPC, without a tool schema or model turn', async () => {
    ipc.mockResolvedValueOnce({ planning: false, goal: '' });
    expect(await syncChatPlanningWorkspace('c', { planning: false, goal: '' })).toEqual({ planning: false, goal: '' });
    expect(ipc).toHaveBeenCalledExactlyOnceWith('desktop_harness_capability', { conversationId: 'c', request: { operation: 'planning_workspace_sync', planning: false, goal: '' } });
  });

  it('renders old SQLite receipts without counts or a running host; empty and invalid receipts are distinct', () => {
    const call: ChatToolCall = { id: 't', messageId: 'm', toolName: 'todo_write', argumentsJson: '{}', resultJson: JSON.stringify({ todos: receipt.todos }), status: 'completed', createdAt: 1 };
    expect(readChatTaskPlan(call)).toEqual(receipt.todos);
    expect(countChatTasks(readChatTaskPlan(call)!)).toEqual(receipt.counts);
    expect(readChatTaskPlan({ ...call, resultJson: '{"todos":[]}' })).toEqual([]);
    expect(readChatTaskPlan({ ...call, status: 'error' })).toBeUndefined();
    expect(readChatTaskPlan({ ...call, resultJson: 'broken' })).toBeUndefined();
    expect(ipc).not.toHaveBeenCalled();
  });
});
