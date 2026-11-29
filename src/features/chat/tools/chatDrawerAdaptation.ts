import { invoke } from '@tauri-apps/api/core';
import { themePaletteSchema, themeTargets } from '../../drawer/drawerVisualStyle';
import { parseChatToolResult, type ChatToolCall } from '../model/chatTypes';
import { CREATE_DSH_PLUGIN } from './chatPluginDraft';

export const INSPECT_DRAWER_PLUGIN_HOST = 'inspect_drawer_plugin_host';
export const APPLY_DRAWER_THEME = 'apply_drawer_theme';
export const DRAWER_PLUGIN_ADAPTATION_REQUEST = '请把下方插件的实际功能适配到灵感抽屉。';
export const PLUGIN_ADAPTATION_PREFLIGHT = 'plugin_adaptation_preflight';

export function isPluginAdaptationPreflight(call: ChatToolCall) {
  return call.status === 'error' && [APPLY_DRAWER_THEME, CREATE_DSH_PLUGIN].includes(call.toolName)
    && (parseChatToolResult(call.resultJson) as { kind?: unknown } | null)?.kind === PLUGIN_ADAPTATION_PREFLIGHT;
}

export const drawerPluginHostTool = {
  type: 'function' as const,
  function: {
    name: INSPECT_DRAWER_PLUGIN_HOST,
    description: 'Read local plugin installation status and native integration capabilities. Use this to verify installed plugins, including themes and UI-only packages. Pass the exact package name when known. The callable-tools and canvas plugin lists cannot establish installation status.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      integration: { type: 'string', enum: ['native', 'standalone', 'both'],
        description: 'Classify the intended deliverable from the user’s goal: native host features, a standalone tool or page, or both.' },
      pluginName: { type: 'string', minLength: 1, maxLength: 214, description: 'Exact installed package name without a version, such as dsh-theme-holo or @scope/plugin.' },
    } },
  },
};

export const drawerThemeTool = {
  type: 'function' as const,
  function: {
    name: APPLY_DRAWER_THEME,
    description: 'Propose a native appearance theme. Select workspace for the whole workbench, including canvas, library, schedule, tools, settings and shared controls. Use chat, sidebar or notes for targeted changes. Provide readable light and dark palettes. Application follows the session permission. Do not use to add a panel, inject CSS, change layout, or execute upstream code.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['name', 'targets', 'light', 'dark'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 44 },
        targets: { type: 'array', minItems: 1, maxItems: Object.keys(themeTargets).length, uniqueItems: true,
          items: { type: 'string', enum: Object.keys(themeTargets) } },
        light: themePaletteSchema, dark: themePaletteSchema,
      },
    },
  },
};

type PluginInventory = {
  bundles: { name: string; version?: string; installed: boolean; enabled: boolean; error?: object; rows?: { entryId: string }[] }[];
  plugins: { entryId: string; enabled?: boolean; fiberPhase?: string }[];
};

export async function readDrawerPluginInventory(pluginName?: string) {
  try {
    const { bundles, plugins } = await invoke<PluginInventory>('desktop_harness_capability', { request: { operation: 'plugin_list' } });
    const active = new Set(plugins.filter(plugin => plugin.enabled && plugin.fiberPhase === 'active').map(plugin => plugin.entryId));
    const installed = bundles.filter(bundle => bundle.installed);
    const matching = pluginName ? installed.filter(bundle => bundle.name.toLowerCase() === pluginName.toLowerCase()) : installed;
    return { status: 'verified', requestedName: pluginName, totalInstalled: installed.length, truncated: matching.length > 40,
      entries: matching.slice(0, 40).map(bundle => ({ name: bundle.name, version: bundle.version, installed: true,
        enabled: bundle.enabled, activeHostEntry: bundle.rows?.some(row => active.has(row.entryId)) ?? false,
        hasLoadError: Boolean(bundle.error) })) };
  } catch {
    return { status: 'unavailable', requestedName: pluginName, reason: '暂时无法读取本机插件管理记录。' };
  }
}

export function describeDrawerPluginHost(offered: ReadonlySet<string>, nativeTools: readonly string[], integration?: string) {
  return {
    integration,
    nativeTheme: offered.has(APPLY_DRAWER_THEME) ? { tool: APPLY_DRAWER_THEME, surfaces: themeTargets,
      changes: ['浅色和深色配色'], scope: '宿主现有界面，用户确认后即生效' } : null,
    nativeOperations: nativeTools.filter(name => offered.has(name)),
    nativePluginIntegration: offered.has(CREATE_DSH_PLUGIN) ? { tool: CREATE_DSH_PLUGIN, field: 'drawer', version: 1,
      callbacks: ['项目命令结果观察', '项目结束前检查'], placements: ['工作区右栏', '输入区', '添加与命令菜单'],
      scope: '原生入口可填入对话草稿。回调需要启用对应已安装版本的授权。' } : null,
    extensionPackage: integration !== 'native' && offered.has(CREATE_DSH_PLUGIN) ? { tool: CREATE_DSH_PLUGIN,
      entries: ['可在聊天中调用的 Harness 工具', '可从插件侧栏打开的独立页面'],
      scope: '自有工具和页面。页面可打开未发送的聊天草稿，由原生聊天处理宿主操作。' } : null,
    limitations: ['第三方 DSH Web 的 DOM、界面插槽和服务不等同于灵感抽屉的原生组件。',
      '项目命令沿用工作区绑定和审批。用户可在工作区右栏管理项目服务。插件回调只能观察命令结果和提出复查，无通用拦截、任意组件注入或宿主重启接口。',
      '是否能接入原生功能，请依据本轮返回的能力和工具回执。布局替换、任意 CSS/脚本注入及缺失的上游服务需要宿主提供对应接口。'],
  };
}
