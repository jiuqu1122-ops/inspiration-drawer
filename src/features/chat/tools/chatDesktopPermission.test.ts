import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { WorkspacePermission } from '../runtime/chatWorkspace';
import { routeChatToolCall } from './chatToolRouter';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const context = { executionSource: 'desktop' as const, userText: '查看窗口', conversationId: 'c', messageId: 'm', toolCallId: 't', recentMessages: [] };
const route = (operation: string, permission?: WorkspacePermission, extra = {}) => routeChatToolCall({
  name: 'desktop_control', args: { operation, appId: 'MSEdge', windowId: '133718', ...extra }, context,
  workspacePermission: permission, executor: vi.fn(),
});
beforeEach(() => { vi.mocked(invoke).mockReset().mockResolvedValue({}); });

describe('会话桌面权限', () => {
  it.each(['list_windows', 'observe'])('完全权限直接执行只读 %s', async operation => {
    expect((await route(operation, 'full')).requiresApproval).toBe(false);
    expect(invoke).toHaveBeenCalledOnce();
  });
  it.each(['workspace', 'read_only', undefined] as const)('非完全权限 %s 直接检查窗口，但不允许输入', async permission => {
    expect((await route('observe', permission, { workspacePermission: 'full' })).requiresApproval).toBe(false);
    await expect(route('click', permission, { x: 1, y: 1, workspacePermission: 'full' })).rejects.toThrow('执行范围');
    expect(invoke).toHaveBeenCalledOnce();
  });
  it.each(['focus', 'click', 'type', 'press_key'])('完全权限直接执行 %s', async operation => {
    expect((await route(operation, 'full', { x: 1, y: 1, text: 'Hello', key: 'u' })).requiresApproval).toBe(false);
    expect(invoke).toHaveBeenCalledOnce();
  });
  it('切换窗口时不把缺失的目标当作整应用激活', async () => {
    await expect(route('focus', 'full', { windowId: '' })).rejects.toThrow('明确选择');
    expect(invoke).not.toHaveBeenCalled();
  });
  it('前台校验失败不重发快捷键，并返回可读原因', async () => {
    vi.mocked(invoke).mockRejectedValueOnce('FOREGROUND_REQUIRED: input target not in front');
    await expect(routeChatToolCall({ name: 'desktop_control', args: { operation: 'press_key', appId: 'MSEdge', windowId: '133718', key: 'u' },
      approved: true, workspacePermission: 'full', context, executor: vi.fn() })).rejects.toThrow('目标窗口不在前台');
    expect(invoke).toHaveBeenCalledOnce();
  });
});
