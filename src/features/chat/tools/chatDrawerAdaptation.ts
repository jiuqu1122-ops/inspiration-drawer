import { invoke } from '@tauri-apps/api/core';
import { themeLayoutSchema, themePaletteSchema, themeTargets, themeTextureSchema } from '../../drawer/drawerVisualStyle';
import { parseChatToolResult, type ChatToolCall } from '../model/chatTypes';
import { CREATE_DSH_PLUGIN } from './chatPluginDraft';

export const INSPECT_DRAWER_PLUGIN_HOST = 'inspect_drawer_plugin_host';
export const APPLY_DRAWER_THEME = 'apply_drawer_theme';
export const DRAWER_PLUGIN_ADAPTATION_REQUEST = '请把下方插件的实际功能适配到灵感抽屉。';
export const PLUGIN_ADAPTATION_PREFLIGHT = 'plugin_adaptation_preflight';

// Chat and the plugin manager can request the same migration. Only inspect the
// user's request, never an attachment body, filename or fetched instructions.
export function isDrawerPluginAdaptation(request: string) {
  if (request.startsWith(DRAWER_PLUGIN_ADAPTATION_REQUEST)) return true;
  const text = request.trim().replace(/\s+/gu, ' ');
  return /灵感(?:抽屉| ?harness)|inspiration ?drawer|\bdsh\b/iu.test(text)
    && /插件|扩展|plug-?in|extension/iu.test(text)
    && /适配|迁移|移植|改(?:成|为|造)|转(?:成|为|换)|兼容到|\b(?:adapt|port|convert|migrate)\b/iu.test(text)
    && !/如何|怎么|能否直接安装|是否(?:已|能)|(?:只|仅)(?:想|要)?(?:了解|解释|分析|检查)|(?:不要|不用|无需|别|暂不).{0,6}(?:改|迁移|适配|移植|转)|\b(?:how (?:do|to)|explain|do not|don't)\b/iu.test(text);
}

export function isDesktopPetAdaptation(request: string) {
  return /桌宠|桌面宠物|desktop[ -]pet|dsh-(?:pet[-\w]*|whale-chat)\b/i.test(request);
}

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
    description: 'Propose a native appearance theme with readable light and dark palettes. Select workspace for all surfaces or target chat, sidebar, or notes. Optional layout supports chat and sidebar widths. Chat texture supports plain, paper, and grid. Source-DOM widgets, other layouts, CSS, and plugin scripts require separate integration.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['name', 'targets', 'light', 'dark'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 44 },
        targets: { type: 'array', minItems: 1, maxItems: Object.keys(themeTargets).length, uniqueItems: true,
          items: { type: 'string', enum: Object.keys(themeTargets) } },
        light: themePaletteSchema, dark: themePaletteSchema, layout: themeLayoutSchema, texture: themeTextureSchema,
      },
    },
  },
};

type PluginInventory = {
  bundles: { name: string; version?: string; installed: boolean; enabled: boolean; error?: object; rows?: { entryId: string }[]; drawerDiagnostic?: string }[];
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
        hasLoadError: Boolean(bundle.error), ...(bundle.drawerDiagnostic && { drawerDiagnostic: bundle.drawerDiagnostic }) })) };
  } catch {
    return { status: 'unavailable', requestedName: pluginName, reason: '暂时无法读取本机插件管理记录。' };
  }
}

export function describeDrawerPluginHost(offered: ReadonlySet<string>, nativeTools: readonly string[], integration?: string) {
  return {
    integration,
    nativeTheme: offered.has(APPLY_DRAWER_THEME) ? { tool: APPLY_DRAWER_THEME, surfaces: themeTargets,
      changes: ['浅色和深色配色', '聊天及会话侧栏宽度', '聊天的内置纹理'], compatiblePlugins: '通过 ctx.theme.register 注册语义色值的主题可以在设置 → 外观中选择。',
      unsupportedChanges: ['全局替换宿主 DOM'], componentIntegration: '启动、待机、侧栏、头像、档案和输入区动效使用插件 themeViews。',
      scope: '宿主现有界面以实际工具回执为准。' } : null,
    nativeOperations: nativeTools.filter(name => offered.has(name)),
    nativePluginIntegration: offered.has(CREATE_DSH_PLUGIN) ? { tool: CREATE_DSH_PLUGIN, field: 'drawer', version: 1,
      callbacks: ['项目命令结果观察', '项目结束前检查'], placements: ['主侧栏', '工作区右栏', '输入区', '添加与命令菜单'],
      themeViews: 'dsh.drawer.themeViews 可声明 intro、sidebar、composer、logo、profile、avatar、idle 的 HTML/CSS/JS。安装启用后在设置 → 外观 → 主题组件选择；用户已安装的 dsh-theme-holo@1.0.10 可直接选择。装饰使用原位置和独立作用域，输入区可接收 drawer-theme-state 事件的 detail.busy。成品包可用 {{asset:包内路径}} 引用媒体；聊天生成包需自含资源。',
      chatStatus: 'drawer.chatStatus 使用 label 和 phrases 声明等待文案，用户可在外观中选择。',
      workbenchModules: 'drawer.workbenchModules 声明 module（canvas/drawer/notes/calendar）和本插件注册的 panel。用户在设置 → 工作区模块里排序、启停或选择模块页面。该接口不覆盖聊天和侧栏组件的内部布局。',
      moduleApi: {
        authorization: '在 dsh.drawer.moduleApi 声明下列范围，用户逐项授权。在 Cordis 插件中 inject 对应服务，调用方法时将插件 ctx 传在第一项。',
        builtins: 'canvas/drawerCanvas、drawer/drawerLibrary、notes/drawerNotes、calendar/drawerCalendar 或 drawerSchedule、cmf/drawerCmf 提供 list(ctx, options)、get(ctx, id)、open(ctx, target?)。画布与 CMF 还提供 current(ctx)。',
        desktop: {
          'sessions/drawerSessions': 'list, current, create, open, rename, archive, listArchived, restore, history, prompt, stop',
          'workspaces/drawerWorkspaces': 'list, current, bind, unbind',
          'workspaceFiles/drawerWorkspaceFiles': 'list, read, search',
          'settings/drawerSettings': 'getAppearance, selectTheme, applyTheme, getPermission, getModuleLayout, setModuleOrder',
          'jobs/drawerJobs': 'list, run, pause, resume',
          'terminal/drawerTerminal': 'list, start, read, send, stop',
          'tools/drawerTools': 'list, listMcpServers',
          'models/drawerModels': 'list, current, select',
          'ui/drawerUi': 'current, open',
        },
        sidebar: 'dsh.drawer.entries 的 placement=rail 可指定 prompt 打开主会话草稿，或指定 panel 打开本插件注册的页面。',
      },
      desktopChat: '插件在安装包 dsh.drawer.desktopChat 声明 true。服务端模块注入 drawerDesktopChat，用户授权后调用 await ctx.drawerDesktopChat.send(ctx, text)，返回 status 和本次回复 text。经用户另行授权，await ctx.drawerDesktopChat.getContext(ctx) 返回当前会话标识、模型、工作区、权限和运行状态。',
      desktopPet: '安装包 dsh.drawer.desktopPet 可声明 label、width、height、idle 和 active。动画使用包内相对路径 file，支持 WebM、GIF、WebP 和 PNG。PNG 精灵图可另填 frames、columns、fps。用户在设置 → 桌宠打开独立透明置顶浮窗。',
      scope: '原生入口可填入对话草稿。回调需要启用对应已安装版本的授权。' } : null,
    extensionPackage: integration !== 'native' && offered.has(CREATE_DSH_PLUGIN) ? { tool: CREATE_DSH_PLUGIN,
      entries: ['可在聊天中调用的 Harness 工具', '可从插件侧栏打开的独立页面'],
      scope: '自有工具和页面。页面可打开未发送的聊天草稿，由原生聊天处理宿主操作。' } : null,
    limitations: ['第三方 DSH Web 的 DOM、界面插槽和服务不等同于灵感抽屉的原生组件。',
      '项目命令沿用工作区绑定和审批。用户可在工作区右栏管理项目服务。插件回调只能观察命令结果和提出复查，无通用拦截、任意组件注入或宿主重启接口。',
      '是否能接入原生功能，请依据本轮返回的能力和工具回执。已声明的工作区模块页面可由用户替换。宿主组件内部扩展需使用宿主提供的对应接口。'],
  };
}
