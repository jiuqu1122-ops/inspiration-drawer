import { invoke } from '@tauri-apps/api/core';
import { parseChatToolResult, type ChatToolCall, type ChatToolExecutionContext } from '../model/chatTypes';
import type { DshProductToolDefinition } from './dshProductRegistry';

type PluginScope = { profile?: 'chat' | 'canvas'; canvasId?: string; userText?: string };
type NativePluginTool = DshProductToolDefinition['function'] & { offer: string; bundle?: string; originalName?: string;
  drawerCallback?: { observe: boolean; review: boolean; enabled: boolean } };
type Discovery = { canvasId?: string; tools: Map<string, NativePluginTool> };

const discoveries = new Map<string, Discovery>();
const discoveredDefinitions = new WeakMap<object, string>();
export const isDshPluginManagementTool = (name: string) => name === 'plugin_manager' || name === 'plugin_market';
export const isDshInstalledPluginTool = (name: string) => isDshPluginManagementTool(name)
  || /^dsh_plugin__[a-f0-9]{16}_[\w-]{1,32}$/.test(name);
export const isDiscoveredDshPluginTool = (tool: DshProductToolDefinition, conversationId?: string) =>
  !!conversationId && isDshInstalledPluginTool(tool.function.name) && discoveredDefinitions.get(tool) === conversationId;

export function projectPluginCallbacks(conversationId: string) {
  const hooks = [...(discoveries.get(conversationId)?.tools.values() ?? [])].map(tool => tool.drawerCallback);
  return { observe: hooks.some(hook => hook?.enabled && hook.observe), review: hooks.some(hook => hook?.enabled && hook.review) };
}

export type PluginRunProposal = { pluginBundle: string; pluginTool: string };

export function pluginApprovalBundle(call: ChatToolCall) {
  if (!isDshInstalledPluginTool(call.toolName) || isDshPluginManagementTool(call.toolName)) return;
  const result = parseChatToolResult(call.resultJson ?? '') as { proposal?: Partial<PluginRunProposal> } | null;
  const bundle = result?.proposal?.pluginBundle;
  return typeof bundle === 'string' && bundle.trim() ? bundle : undefined;
}

export function webpageScraperUrl(conversationId: string, name: string, args: Record<string, unknown>) {
  const tool = discoveries.get(conversationId)?.tools.get(name);
  if (tool?.bundle !== 'dsh-scrape-webpage' || tool.originalName !== 'scrape_webpage' || typeof args.url !== 'string') return;
  try {
    const url = new URL(args.url);
    if (!['http:', 'https:'].includes(url.protocol)) return;
    url.hash = '';
    return url.href;
  } catch { return; }
}

export async function discoverDshInstalledPluginTools(conversationId: string, options: PluginScope = {}) {
  const canvasId = options.profile === 'canvas' ? options.canvasId : undefined;
  if (!conversationId || conversationId.startsWith('rhino-chat-conversation-')
    || (conversationId.startsWith('canvas-chat-conversation-') !== !!canvasId)) return [];
  const rows = await invoke<NativePluginTool[]>('desktop_harness_capability', {
    conversationId, request: { operation: 'plugin_tools', ...(canvasId ? { canvasId } : {}) },
  }).catch(() => []);
  const tools = new Map<string, NativePluginTool>();
  if (Array.isArray(rows)) for (const row of rows) {
    if (!row || typeof row.name !== 'string' || !isDshInstalledPluginTool(row.name)
      || typeof row.offer !== 'string' || typeof row.description !== 'string' || row.parameters?.type !== 'object') continue;
    tools.set(row.name, row);
  }
  discoveries.delete(conversationId);
  if (discoveries.size >= 64) discoveries.delete(discoveries.keys().next().value!);
  discoveries.set(conversationId, { canvasId, tools });
  const text = options.userText?.toLowerCase() ?? '';
  const named = ({ bundle, originalName }: NativePluginTool) => [bundle, bundle?.split('/').pop(), originalName]
    .some(value => value && value.length >= 3 && text.includes(value.toLowerCase()));
  return [...tools.values()].filter(tool => !tool.drawerCallback).sort((a, b) => Number(named(b)) - Number(named(a)))
    .map(({ name, description, parameters }): DshProductToolDefinition => {
    const definition = { type: 'function' as const, function: { name, description, parameters } };
    discoveredDefinitions.set(definition, conversationId);
    return definition;
  });
}

export async function invokeDshInstalledPluginTool(name: string, args: Record<string, unknown>,
  context: ChatToolExecutionContext, approved: boolean) {
  const { conversationId, messageId, toolCallId: callId, signal } = context;
  const canvasId = context.productProfile === 'canvas' ? context.canvasId : undefined;
  signal?.throwIfAborted();
  const discovery = discoveries.get(conversationId);
  const tool = discovery?.tools.get(name);
  if (!callId || !messageId || !tool || discovery?.canvasId !== canvasId) throw new Error('当前会话未提供此插件工具，请重新发起。');
  const rpc = (operation: 'plugin_prepare' | 'plugin_call') => invoke<unknown>('desktop_harness_capability', {
    conversationId, request: { operation, name, args, offer: tool.offer, messageId, callId, ...(canvasId ? { canvasId } : {}) },
  });
  const stop = () => { void invoke('desktop_harness_capability', {
    conversationId, request: { operation: 'plugin_cancel', messageId, callId },
  }).catch(() => {}); };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    return await rpc(approved ? 'plugin_call' : 'plugin_prepare');
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}
