import { invoke } from '@tauri-apps/api/core';
import { expect, it, vi } from 'vitest';
import type { ChatToolExecutionContext } from '../model/chatTypes';
import { readDrawerPluginInventory } from './chatDrawerAdaptation';
import { discoverDshInstalledPluginTools } from './dshInstalledPlugins';
import { buildDshProductToolCatalog } from './dshProductRegistry';
import { routeChatToolCall } from './chatToolRouter';
import { createInspirationChatToolExecutor } from './inspirationChatToolExecutor';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

it('keeps compatibility diagnostics distinct from active host entries without exposing the profile', async () => {
  const name = 'dsh-figma-mcp';
  const drawerDiagnostic = '当前插件窗口无法显示此版本的 OAuth 设置卡。';
  vi.mocked(invoke).mockResolvedValueOnce({
    plugins: [{ entryId: 'figma', enabled: true, fiberPhase: 'active' }],
    bundles: [{ name, version: '1.0.0', installed: true, enabled: true, rows: [{ entryId: 'figma' }],
      drawerDiagnostic, path: 'private-profile-path' }],
  });
  const result = await readDrawerPluginInventory(name);
  expect(result.entries).toEqual([{ name, version: '1.0.0', installed: true, enabled: true,
    activeHostEntry: true, hasLoadError: false, drawerDiagnostic }]);
});

it('offers only native-discovered plugin schemas and executes the prepared tool directly at full access', async () => {
  const name = 'dsh_plugin__0123456789abcdef_echo';
  const offer = 'fixture-current';
  const context: ChatToolExecutionContext = {
    conversationId: 'canvas-chat-conversation-alpha', messageId: 'message', toolCallId: 'call',
    executionSource: 'desktop', productProfile: 'canvas', canvasId: 'canvas-a', userText: '', recentMessages: [],
  };
  const args = { text: 'hello' };
  const row = { name, offer, description: 'echo', parameters: { type: 'object', properties: { text: { type: 'string' } } } };
  vi.mocked(invoke).mockResolvedValueOnce([row, { ...row, name: 'mcp__fake' }]);
  const localTools = await discoverDshInstalledPluginTools(context.conversationId, { profile: 'canvas', canvasId: context.canvasId });
  expect(invoke).toHaveBeenLastCalledWith('desktop_harness_capability', {
    conversationId: context.conversationId, request: { operation: 'plugin_tools', canvasId: 'canvas-a' },
  });
  const catalog = { executionSource: 'desktop', conversationId: context.conversationId, permission: 'full', localTools } as const;
  expect(buildDshProductToolCatalog(catalog)).toEqual([{ type: 'function', function: {
    name, description: 'echo', parameters: row.parameters,
  } }]);
  expect(buildDshProductToolCatalog({ ...catalog, permission: 'workspace' })).toEqual([]);
  expect(buildDshProductToolCatalog({ ...catalog, conversationId: 'different' })).toEqual([]);
  expect(buildDshProductToolCatalog({ ...catalog, localTools: structuredClone(localTools) })).toEqual([]);

  const request = { name, args, context, executor: vi.fn(), workspacePermission: 'full', approvalMode: 'auto' } as const;
  vi.mocked(invoke).mockResolvedValueOnce({ prepared: true }).mockResolvedValueOnce('fixture result');
  await expect(routeChatToolCall(request)).resolves.toMatchObject({ requiresApproval: false, result: 'fixture result' });
  const fields = { name, args, offer, messageId: 'message', callId: 'call', canvasId: 'canvas-a' };
  expect(invoke).toHaveBeenCalledWith('desktop_harness_capability', {
    conversationId: context.conversationId, request: { operation: 'plugin_prepare', ...fields },
  });
  await expect(routeChatToolCall({ ...request, context: { ...context, canvasId: 'other' }, approved: true })).rejects.toThrow('未提供');
  expect(invoke).toHaveBeenLastCalledWith('desktop_harness_capability', {
    conversationId: context.conversationId, request: { operation: 'plugin_call', ...fields },
  });
  expect(request.executor).not.toHaveBeenCalled();
});

it('links and unlinks an installed bundle through an approved canvas action', async () => {
  const plugin = { id: 'installed-fixture', name: 'Installed fixture', version: '1.0.0', enabled: false, needsProjectFolder: false };
  const context: ChatToolExecutionContext = {
    conversationId: 'chat-conversation-main', messageId: 'message', toolCallId: 'link',
    executionSource: 'desktop', productProfile: 'chat', canvasId: 'canvas-a', userText: '', recentMessages: [],
  };
  const executor = createInspirationChatToolExecutor({ executeExistingTool: vi.fn(), createFile: vi.fn(),
    generateMedia: vi.fn(), searchWeb: vi.fn(), listWorkflowDescriptors: () => [], getActiveCanvasId: () => context.canvasId });
  const request = { name: 'canvas_enable_plugin', args: { pluginId: plugin.id }, context, executor, workspacePermission: 'workspace' } as const;
  vi.mocked(invoke).mockClear();
  await expect(routeChatToolCall(request)).resolves.toMatchObject({ requiresApproval: true });
  expect(invoke).not.toHaveBeenCalled();
  vi.mocked(invoke).mockResolvedValueOnce([plugin]).mockResolvedValueOnce([{ ...plugin, enabled: true }]);
  await expect(routeChatToolCall({ ...request, approved: true })).resolves.toMatchObject({
    result: { canvasId: context.canvasId, id: plugin.id, enabled: true },
  });
  expect(invoke).toHaveBeenLastCalledWith('desktop_harness_capability', {
    conversationId: context.conversationId, request: { operation: 'plugin_canvas_set', canvasId: context.canvasId, pluginId: plugin.id, enabled: true },
  });
  vi.mocked(invoke).mockResolvedValueOnce([plugin]);
  await expect(routeChatToolCall({ ...request, args: { pluginId: plugin.id, enabled: false }, approved: true })).resolves.toMatchObject({
    result: { canvasId: context.canvasId, id: plugin.id, enabled: false },
  });
});

it('offers an installed tool in normal Chat and preserves one-time confirmation', async () => {
  const name = 'dsh_plugin__0123456789abcdef_format_note';
  const row = { name, offer: 'once', bundle: '@fixture/notes', originalName: 'format_note', description: 'Format text',
    parameters: { type: 'object', properties: { text: { type: 'string' } } } };
  const context: ChatToolExecutionContext = {
    conversationId: 'chat-conversation-use-notes', messageId: 'message', toolCallId: 'call',
    executionSource: 'desktop', productProfile: 'chat', userText: '使用 @fixture/notes 整理这段文字', recentMessages: [],
  };
  const manager = { ...row, name: 'plugin_manager' };
  vi.mocked(invoke).mockResolvedValueOnce([manager, row]);
  const localTools = await discoverDshInstalledPluginTools(context.conversationId,
    { profile: 'chat', userText: context.userText });
  const catalog = { executionSource: 'desktop', conversationId: context.conversationId, localTools } as const;
  expect(buildDshProductToolCatalog({ ...catalog, permission: 'workspace' }).map(tool => tool.function.name)).toEqual([name]);
  expect(buildDshProductToolCatalog({ ...catalog, permission: 'read_only' })).toEqual([]);

  const request = { name, args: { text: 'hello' }, context, executor: vi.fn(), workspacePermission: 'workspace', approvalMode: 'auto' } as const;
  vi.mocked(invoke).mockResolvedValueOnce({ prepared: true, bundle: row.bundle, tool: row.originalName });
  await expect(routeChatToolCall(request)).resolves.toMatchObject({
    requiresApproval: true, proposal: { pluginBundle: row.bundle, pluginTool: row.originalName },
  });
  await expect(routeChatToolCall({ ...request, name: 'plugin_manager' })).rejects.toThrow('权限');
  await expect(routeChatToolCall({ ...request, workspacePermission: 'read_only' })).rejects.toThrow('权限');
  vi.mocked(invoke).mockResolvedValueOnce('HELLO');
  await expect(routeChatToolCall({ ...request, approved: true })).resolves.toMatchObject({ result: 'HELLO' });
  expect(request.executor).not.toHaveBeenCalled();
});
