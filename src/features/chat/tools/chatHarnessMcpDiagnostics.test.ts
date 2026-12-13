import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { executeHarnessLocalTool, getHarnessLocalTools, getHarnessMcpDiscoveryDiagnostics } from './chatHarnessTools';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), Channel: class {} }));
beforeEach(() => vi.mocked(invoke).mockReset());

it('keeps discovery failure visible and does not call it an absent installation', async () => {
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === 'desktop_harness_capability') throw new Error('MCP_CREDENTIALS_UNAVAILABLE');
    return false;
  });
  expect(await getHarnessLocalTools('mcp-failed', 'workspace')).toEqual([]);
  expect(getHarnessMcpDiscoveryDiagnostics('mcp-failed')[0]).toContain('MCP_CREDENTIALS_UNAVAILABLE');
  expect(getHarnessMcpDiscoveryDiagnostics('mcp-failed')[0]).toContain('不能据此判断服务器未安装');
});

it('records actual server failures and permission filtering without granting hidden tools', async () => {
  vi.mocked(invoke).mockImplementation(async command => command === 'desktop_harness_capability'
    ? { tools: [], restrictedToolCount: 10, servers: [{ name: 'broken', status: { state: 'reconnecting' },
      diagnostic: { code: 'MCP_COMMAND_NOT_FOUND', message: '找不到启动程序' } }] } : false);
  expect(await getHarnessLocalTools('mcp-filtered', 'workspace')).toEqual([]);
  expect(getHarnessMcpDiscoveryDiagnostics('mcp-filtered').join('\n')).toContain('MCP_COMMAND_NOT_FOUND');
  expect(getHarnessMcpDiscoveryDiagnostics('mcp-filtered').join('\n')).toContain('10 个 MCP 工具受会话权限限制');
  expect(vi.mocked(invoke).mock.calls.find(([command]) => command === 'desktop_harness_capability')?.[1]).toMatchObject({
    request: { referenceOnly: true, includeDiagnostics: true },
  });
});

it('preserves old-host arrays and clears an earlier diagnostic on successful rediscovery', async () => {
  vi.mocked(invoke).mockImplementation(async command => command === 'desktop_harness_capability'
    ? [{ name: 'mcp__fixture__read', parameters: { type: 'object' } }] : false);
  expect((await getHarnessLocalTools('mcp-failed', 'full')).map(tool => tool.function.name)).toEqual(['mcp__fixture__read']);
  expect(getHarnessMcpDiscoveryDiagnostics('mcp-failed')).toEqual([]);
});

it('exposes the scoped alpha.4 resource tools only under full permission and dispatches via MCP', async () => {
  const names = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];
  const discovery = [...names, 'read_mcp_other'].map(name => ({ name, parameters: {
    type: 'object', properties: { server: { type: 'string', enum: ['demo'] } },
  } }));
  vi.mocked(invoke).mockImplementation(async command => command === 'desktop_harness_capability' ? discovery : false);
  expect(await getHarnessLocalTools('resources', 'workspace')).toEqual([]);
  expect(await getHarnessLocalTools('resources', 'read_only')).toEqual([]);
  const tools = await getHarnessLocalTools('resources', 'full');
  expect(tools.map(tool => tool.function.name)).toEqual(names);
  expect(tools[0].function.parameters).toEqual(discovery[0].parameters);
  const args = { server: 'demo', uri: 'demo://view' };
  vi.mocked(invoke).mockResolvedValueOnce({ contents: [{ text: 'hello' }] });
  await expect(executeHarnessLocalTool('read_mcp_resource', args, {
    conversationId: 'resources', toolCallId: 'r1', userText: '', messageId: 'm1', recentMessages: [], workspacePermission: 'full',
  })).resolves.toEqual({ contents: [{ text: 'hello' }] });
  expect(invoke).toHaveBeenLastCalledWith('desktop_harness_capability', { conversationId: 'resources',
    request: { operation: 'mcp_call', name: 'read_mcp_resource', args, callId: 'r1' } });
});
