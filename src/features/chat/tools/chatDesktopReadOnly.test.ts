import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { getHarnessLocalTools, validateHarnessLocalTool } from './chatHarnessTools';
import { routeChatToolCall } from './chatToolRouter';
import type { WorkspacePermission } from '../runtime/chatWorkspace';
import type { ChatToolExecutionContext } from '../model/chatTypes';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), Channel: class {} }));
const context: ChatToolExecutionContext = { executionSource: 'desktop', userText: '', conversationId: 'c', messageId: 'm', toolCallId: 't', recentMessages: [] };
const name = 'desktop_control', appId = 'Fixture', windowId = '9007199254740993', elementId = '42/-10/2';
const args = { operation: 'list_actions', appId, windowId, elementId };
const route = (workspacePermission: WorkspacePermission | undefined, approved = false, operation = 'list_actions') => routeChatToolCall({
  name, args: { ...args, operation, workspacePermission: 'full' }, context, workspacePermission, approved, executor: vi.fn(),
});
beforeEach(() => { vi.mocked(invoke).mockReset(); });

describe('Windows CUA read-only object surface', () => {
  it.each(['read_only', 'workspace', 'full'] as const)('offers only the intended operations at %s', async p => {
    vi.mocked(invoke).mockImplementation(async cmd => cmd === 'desktop_harness_computer_available');
    const tool = (await getHarnessLocalTools('c', p)).find(t => t.function.name === name)!;
    const schema = tool.function.parameters as { properties: { operation: { enum: string[] }, windowId: { pattern: string } } };
    const reads = ['get_capabilities', 'list_apps', 'list_windows', 'observe', 'list_actions', 'screenshot'];
    expect(schema.properties.operation.enum).toEqual(p === 'full' ? [...reads, 'focus', 'click', 'type', 'press_key'] : reads);
    expect(new RegExp(schema.properties.windowId.pattern).test(windowId)).toBe(true);
    expect(new RegExp(schema.properties.windowId.pattern).test('123.0')).toBe(false);
  });
  it.each(['workspace', 'read_only', undefined] as const)('executes read-only window inspection within %s', async p => {
    for (const operation of ['get_capabilities', 'observe', 'list_actions']) {
      expect((await route(p, false, operation)).requiresApproval).toBe(false);
    }
    expect(invoke).toHaveBeenCalledTimes(3);
  });
  it.each([['full', false], ['read_only', true]] as const)('passes only through the existing local-tool route (%s, approved=%s)', async (p, approved) => {
    expect((await route(p, approved)).requiresApproval).toBe(false);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('desktop_harness_local_tool', {
      conversationId: 'c', requestId: 't', tool: name, args: { ...args, workspacePermission: 'full' }, onAppAccess: expect.any(Object),
    });
  });
  it('does not replay or focus if an older native helper refuses a read', async () => {
    vi.mocked(invoke).mockRejectedValueOnce('FOREGROUND_REQUIRED: unavailable');
    await expect(route('full')).rejects.toThrow('未返回指定窗口的内容');
    expect(invoke).toHaveBeenCalledOnce();
  });
  it('requires the exact string window and current UIA control identifiers; no generic action/JS/screenshot surface', () => {
    for (const invalid of [null, undefined, 42, '', '0', '01', '+42', '0x2A', ' 42', '42.0']) {
      for (const operation of ['observe', 'list_actions', 'screenshot', 'click', 'focus', 'type', 'press_key']) {
        expect(() => validateHarnessLocalTool(name, { ...args, operation, windowId: invalid })).toThrow('目标窗口');
      }
    }
    for (const value of ['', 'Button 7', 42, {}, '42/2\n42/1']) {
      expect(() => validateHarnessLocalTool(name, { ...args, elementId: value })).toThrow('控件');
    }
    for (const operation of ['cua_run_code', 'launchApp', 'performAction', 'activate', 'getState', 'sendKeyEvent']) {
      expect(() => validateHarnessLocalTool(name, { operation })).toThrow('不支持');
    }
  });
});
