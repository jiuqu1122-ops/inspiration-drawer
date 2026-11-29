import { invoke } from '@tauri-apps/api/core';

const bundledPlugins = [
  { id: 'dsh-office', name: 'DeepSeek Office', version: '0.2.3-alpha.2', needsProjectFolder: true },
] as const;

const key = (canvasId: string) => `drawer_canvas_dsh_plugins_v1:${canvasId}`;

export function isDshCanvasPluginEnabled(canvasId: string, pluginId: string): boolean {
  const plugin = bundledPlugins.find(item => item.id === pluginId);
  if (!canvasId || !plugin) return false;
  try {
    const inventory: unknown = JSON.parse(localStorage.getItem(key(canvasId)) || '[]');
    return Array.isArray(inventory) && inventory.some(entry => entry?.id === plugin.id && entry.version === plugin.version);
  } catch { return false; }
}

export function listDshCanvasPlugins(canvasId: string) {
  return bundledPlugins.map(plugin => ({ ...plugin, enabled: isDshCanvasPluginEnabled(canvasId, plugin.id) }));
}

export function enableDshCanvasPlugin(canvasId: string, pluginId: string) {
  const plugins = listDshCanvasPlugins(canvasId);
  const plugin = plugins.find(item => item.id === pluginId);
  if (!canvasId || !plugin) throw new Error('这个插件没有随当前版本提供，无法在画布启用。');
  localStorage.setItem(key(canvasId), JSON.stringify(plugins.filter(item => item.id === pluginId || item.enabled)
    .map(({ id, version }) => ({ id, version }))));
  return { canvasId, ...plugin, enabled: isDshCanvasPluginEnabled(canvasId, pluginId) };
}

type CanvasPlugin = { id: string; name: string; version: string; enabled: boolean; needsProjectFolder: boolean };

export async function listAvailableDshCanvasPlugins(canvasId: string, conversationId: string): Promise<CanvasPlugin[]> {
  const installed = await invoke<CanvasPlugin[]>('desktop_harness_capability', {
    conversationId, request: { operation: 'plugin_canvas_list', canvasId },
  }).catch(() => []);
  return [...listDshCanvasPlugins(canvasId), ...(Array.isArray(installed) ? installed : [])];
}

export async function setAvailableDshCanvasPlugin(canvasId: string, conversationId: string, pluginId: string, enabled: boolean) {
  const bundled = bundledPlugins.find(plugin => plugin.id === pluginId);
  if (bundled) {
    if (enabled) return enableDshCanvasPlugin(canvasId, pluginId);
    const stillEnabled = listDshCanvasPlugins(canvasId).filter(plugin => plugin.enabled && plugin.id !== pluginId);
    localStorage.setItem(key(canvasId), JSON.stringify(stillEnabled.map(({ id, version }) => ({ id, version }))));
    return { canvasId, ...bundled, enabled: false };
  }
  if (enabled && !(await listAvailableDshCanvasPlugins(canvasId, conversationId)).some(plugin => plugin.id === pluginId)) {
    throw new Error('这个插件没有随当前版本提供，或没有可在画布使用的运行工具。');
  }
  const result = await invoke<CanvasPlugin[]>('desktop_harness_capability', {
    conversationId, request: { operation: 'plugin_canvas_set', canvasId, pluginId, enabled },
  });
  const plugin = result.find(plugin => plugin.id === pluginId);
  if (enabled && !plugin?.enabled) throw new Error('插件还未在画布启用。');
  return { canvasId, ...plugin, id: pluginId, enabled };
}
