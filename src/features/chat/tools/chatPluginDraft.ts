import { toolFailureReason } from '../model/chatFailureReason';
import { invoke } from '@tauri-apps/api/core';
import { getGeneratedFilesFromToolCall, getGeneratedMediaFromToolCall, isSuccessfulFileResult, parseChatToolResult,
  type ChatMessage, type ChatToolCall, type ChatToolExecutionContext, type ChatGeneratedFile } from '../model/chatTypes';
import { ToolInputIssue } from '../../toolInputIssue';
import { isModuleSlot } from '../../drawer/workbenchModulePreferences';
import { drawerBundlesChanged, moduleApiScopes, themeSlots, type ModuleApiScope, type NativePluginEntry } from '../../drawer/drawerNativeExtensions';

export const CREATE_DSH_PLUGIN = 'create_dsh_plugin';
export const PLUGIN_DRAFT_REPAIR = 'plugin_draft_repair';
export const MAX_PLUGIN_DRAFT_REPAIRS = 2;
export const UNSAVED_PLUGIN_DRAFT = '这次还没生成可保存的插件包，现有插件未改动。';

type DraftIssue = { section: 'draft' | 'source' | 'panel'; line?: number; message: string };
export class ChatPluginDraftRepairError extends Error {
  constructor(public readonly issue: DraftIssue) {
    super(issue.message);
  }
}

const legacySyntaxError = /插件(界面|源码)的 JavaScript 语法有误/u;

export function isInternalPluginRepair(call: ChatToolCall) {
  if (call.status !== 'error' || (call.toolName !== CREATE_DSH_PLUGIN && call.toolName !== 'finish_task')) return false;
  const result = parseChatToolResult(call.resultJson ?? '') as { kind?: unknown; error?: unknown } | null;
  return result?.kind === PLUGIN_DRAFT_REPAIR || (call.toolName === CREATE_DSH_PLUGIN
    && typeof result?.error === 'string' && legacySyntaxError.test(result.error));
}
export function latestRejectedPluginDraft(calls: readonly ChatToolCall[]) {
  const last = [...calls].reverse().find(call => call.toolName === CREATE_DSH_PLUGIN);
  return last && isInternalPluginRepair(last) ? last : undefined;
}

// A few compatible providers return a named, empty call followed by an unnamed
// argument object. Keep it as data. A fresh, explicitly named call must claim
// the draft and pass the ordinary validation, confirmation and persistence path.
export function detachedPluginDraft(calls: readonly ChatToolCall[]) {
  const tail = calls[calls.length - 1];
  const header = calls[calls.length - 2];
  if (!tail || !header || tail.messageId !== header.messageId || header.toolName !== CREATE_DSH_PLUGIN
    || tail.toolName !== 'tool' || ![tail, header].every(c => c.status === 'pending' || c.status === 'error')) return;
  const round = /^dsh-r(\d+)-t2-/.exec(tail.id)?.[1];
  if (!round || !header.id.startsWith('dsh-r' + round + '-t1-') || header.argumentsJson.trim() !== '{}') return;
  const args = parseChatToolResult(tail.argumentsJson);
  if (!args || typeof args !== 'object' || Array.isArray(args)) return;
  try { validateChatPluginDraft(args as Record<string, unknown>); } catch { return; }
  return tail;
}

export function rejectedPluginMessage(call: ChatToolCall) {
  return '插件包未生成。' + toolFailureReason(call);
}

// Keep the full draft as data so a repair does not have to reconstruct the plugin from a summary.
export function pluginRepairContext(call: ChatToolCall) {
  const draft = parseChatToolResult(call.argumentsJson);
  const diagnosis = toolFailureReason(call);
  return JSON.stringify({ diagnosis, draft }).slice(0, 150_000);
}

const packageName = /^[a-z0-9][a-z0-9-]{1,47}$/;
const callbackName = /^[a-z][\w-]{0,63}$/i;
const callbackToolField = { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{0,63}$' };

// Resolve only short, unambiguous edits. A fresh request, a question or another
// target in the same sentence must not inherit the last package's identity.
function asksForPluginRevision(text: string) {
  const request = text.trim().replace(/[。！!.]+$/u, '').trim();
  return /^(?:请|麻烦|帮我|给我)?(?:继续|接着|再|进一步)?(?:优化|完善|改进|改良|修复)(?:一下)?(?:(?:刚才的?|上一个|上一版的?|这[个款]|该)?(?:插件(?:的界面|面板)?|面板|界面|它))?(?:一下|吧)?$/u.test(request)
    || /^(?:please )?(?:keep (?:improving|optimizing|refining)|(?:improve|optimize|refine)(?: (?:it|(?:the|this) (?:plugin|panel)))?)(?: further)?$/iu.test(request);
}

// Only the user's request can authorize installation. Never infer it from
// package metadata, an attachment, a tool result or the assistant's proposal.
export function requestedPluginDraft(context: ChatToolExecutionContext): 'save' | 'install' | undefined {
  const current = context.userText.trim();
  const continuation = /^(?:(?:对|是的|好的?|可以|yes)[，,。！!\s]*(?:就)?(?:装进灵感抽屉|用灵感抽屉|灵感抽屉|安装|启用)?|(?:继续|接着)(?:做|修复|写|完成)?|按刚才的方案继续|continue|fix it)[。！!.]?$/iu;
  if (asksForPluginRevision(current) && !continuation.test(current)) return;
  const prior = continuation.test(current) && [...context.recentMessages].reverse().find(m =>
    m.role === 'user' && m.conversationId === context.conversationId && m.content.trim() !== current);
  if (prior && context.recentMessages.some(m => m.conversationId === context.conversationId && m.role === 'assistant'
    && m.createdAt >= prior.createdAt && m.toolCalls.some(call => call.toolName === CREATE_DSH_PLUGIN && call.status === 'completed'))) return;
  const request = prior ? prior.content + '\n' + current : current;
  if (/(?:不要|别|先不|暂不|无需|不用|禁止|不需要).{0,8}(?:开发|创建|生成|打包|保存|写入|做|写)|只(?:需|要)?(?:讲解|说明|分析|咨询|提供思路|看方案)|(?:怎么|如何).{0,18}(?:做|写|创建|开发)|\b(?:how to|explain|do not|don't)\s+(?:build|create|save|write|make)\b/iu.test(request)) return;
  if (/(?:chrome|firefox|rhino|figma|blender|vscode|photoshop|浏览器|犀牛)\s*(?:的)?\s*(?:插件|扩展|plug-?in|extension)/iu.test(request)
    && !/(?:适配|移植|转换|迁移).{0,12}(?:灵感抽屉|drawer|dsh)/iu.test(request)) return;
  if (!/(?:插件|扩展|plug-?in|extension)/iu.test(request)
    || !/(?:开发|创建|做|写|制作|生成|保存|打包|适配|移植|改造|修复|更新|挂到|接进|当成|改成|改为|\b(?:build|create|make|write|save|package|adapt|fix|update)\b)/iu.test(request)
    || /(?:插件|扩展)(?:的)?(?:说明|文档|使用指南|安装教程|教程|介绍|方案|提示词)/u.test(request)) return;
  if (/(?:不要|不用|无需|先不|暂不|不必|别|禁止|不需要|我自己).{0,12}(?:装|启用|使用|运行)|只(?:需|要)?(?:保存|打包|生成|创建)|(?:安装|启用)(?:说明|教程|指南|步骤)|(?:怎么|如何|是否).{0,6}(?:安装|启用)|\b(?:do not|don't|without|never|how to)\s+(?:install|enable|use|run)/iu.test(request)) return 'save';
  return /(?:并且?|然后|顺便|直接|立即|马上|帮我|给我|再|一起|完成后|做好后|[，,。；;\s])\s*(?:把(?:它|插件))?(?:安装(?!包)|启用|装上|装好|使用(?:它|这个插件|该插件|(?=[，,。！!]|$)))|(?:装进|挂到|装到)\s*灵感抽屉|(?:直接|马上|立即)(?:使用|用起来)|\b(?:install|enable|use)\s+(?:it|this plugin)|\band\s+(?:install|enable)\b/iu.test(current)
    ? 'install' : 'save';
}

export const chatPluginDraftTool = {
  type: 'function' as const,
  function: {
    name: CREATE_DSH_PLUGIN,
    description: 'Build an installable plugin for 灵感抽屉 using its DeepSeek Harness runtime only when the user requests a plugin for this host. For a complex panel, discover stage_plugin_panel and submit short sections across separate model rounds, then reference the assembled code using panel.source="@staged-panel:N". Implement the requested regions, states and interactions before packaging. Provide complete panel code for embedded pages or visual controls, source for Chat tools, or both. The host validates the draft and selects the destination. Full access saves a requested draft directly and installs it only on an explicit request to install or use it. Workspace mode offers a save or install choice. Report only what the actual test, save and installation receipts verify.',
    parameters: {
      type: 'object', additionalProperties: false,
      required: ['name', 'description'],
      properties: {
        name: { type: 'string', pattern: packageName.source, description: 'New lowercase npm package name using only letters, digits and hyphens. Only for a tested revision, reuse the exact saved name with panel.source="@tested-panel". The host sets the version.' },
        description: { type: 'string', minLength: 1, maxLength: 300, description: 'The concrete purpose of this Harness plugin.' },
        source: { type: 'string', minLength: 1, maxLength: 32000, description: 'Optional host-side JavaScript ESM for Chat tools. Export const inject = ["tools"] and export function apply(ctx). Register with ctx.tools.register({name,description,parameters,output,execute}); parameters are field schemas, output has a schema and render(_args,value) returning text blocks. No external dependencies or Markdown fences.' },
        panel: {
          type: 'object', additionalProperties: false, required: ['title', 'source'],
          description: 'Optional embedded plugin page. The host automatically registers the sidebar entry and page. For an ordinary embedded panel use only name, description and panel. Omit drawer and the root version field. Read real input content when implementing file import.',
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 60, description: 'The short visible name for the plugin sidebar and page.' },
            source: { type: 'string', minLength: 1, maxLength: 96000, description: 'Complete standalone function Panel({ React, openChatDraft }) { ... } using React.createElement and React hooks. No JSX, imports, module exports, Markdown fences. Use var(--drawer-panel-bg), workspace, surface, text, muted, border, hover and radius with the same --drawer-panel- prefix. These adapt to the host theme. Use data-drawer-action="primary" or "secondary" on buttons and data-drawer-control on inputs to get host styles. Never hardcode light backgrounds or text colors for the app chrome. User-selected swatch colors may render as given. For a CAD panel with a working OBJ mesh importer, use a single file input accepting .obj (and .stl if implemented). The host adds .stp/.step and Rhino .3dm selection and hands the panel a triangulated millimeter OBJ. Use its actual faces in the viewer and section. For pointer interactions, copy coordinates and the current drag state before scheduling React state updates; releasing the pointer clears the ref. openChatDraft(prompt) opens an unsent Drawer chat draft.' },
          },
        },
        readme: { type: 'string', minLength: 1, maxLength: 2400, description: 'Optional Markdown explaining the input, behavior, example and expected output.' },
        drawer: {
          type: 'object', additionalProperties: false, required: ['version'],
          description: 'Optional native integration. Draft entries are available in Drawer UI. Optional observer/reviewer tool names must be registered by this same source module. After a user enables project callbacks, each receives phase, workspace, conversationId, requestId, receipts. Return an object with optional feedback and (review only) needsReview. This is a diagnostic callback, with no user approvals or commands delegated inside it.',
          properties: {
            version: { type: 'integer', enum: [1] },
            themeViews: { type: 'object', minProperties: 1, additionalProperties: false,
              properties: Object.fromEntries(themeSlots.map(slot => [slot, { type: 'string', minLength: 1, maxLength: 32000 }])),
              description: 'Self-contained HTML/CSS/JS components mounted in native slots. No remote imports. Use drawer-theme-state events (detail.busy) in composer. For intro completion use parent.postMessage({type:"drawer-theme-finished"},"*"). Users select the installed plugin in Appearance → Theme components.' },
            desktopChat: { type: 'boolean', enum: [true], description: 'For a server adapter for an existing desktop chat window. Requires a source module that calls ctx.drawerDesktopChat.send(ctx, text) only after a real user send.' },
            moduleApi: { type: 'array', uniqueItems: true, maxItems: moduleApiScopes.length,
              items: { type: 'string', enum: moduleApiScopes },
              description: 'Declare native modules used by this source module. Inject drawerCanvas, drawerLibrary, drawerNotes, drawerCalendar, drawerSchedule, or drawerCmf. Each resource requires its own user grant.' },
            chatStatus: { type: 'object', additionalProperties: false, required: ['label', 'phrases'],
              description: 'Opt-in native chat waiting-status preset. Rotates plain phrases without changing progress, approvals or conversation contents.',
              properties: { label: { type: 'string', maxLength: 50 },
                phrases: { type: 'array', minItems: 1, maxItems: 24, items: { type: 'string', maxLength: 80 } } } },
            workbenchModules: { type: 'array', maxItems: 4,
              description: 'Offer this authored panel as a replacement for selected native module pages. Users select it in workspace settings.',
              items: { type: 'object', additionalProperties: false, required: ['module', 'panel'], properties: {
                module: { type: 'string', enum: ['canvas', 'drawer', 'notes', 'calendar'] },
                panel: { type: 'string', description: 'Use drawer-authored- followed by this draft package name.' },
              } } },
            observeTool: callbackToolField, reviewTool: callbackToolField,
            entries: { type: 'array', maxItems: 8, items: { type: 'object', additionalProperties: false,
              required: ['id', 'label', 'placement'], properties: { id: callbackToolField,
                label: { type: 'string', maxLength: 50 }, placement: { type: 'string', enum: ['sidebar', 'composer', 'menu', 'rail'] },
                panel: { type: 'string', description: 'For rail entries, use the authored panel ID instead of a prompt.' },
                prompt: { type: 'string', maxLength: 1200, description: 'Draft text inserted only when the user clicks this entry.' } } } },
          },
        },
      },
    },
  },
};

const validText = (value: unknown, length: number, bytes: number): value is string => typeof value === 'string'
  && !!value.trim() && !value.includes('\0') && value.length <= length && new TextEncoder().encode(value).length <= bytes;

function validateDrawerDeclaration(value: unknown, panelId: string | undefined) {
  if (value === undefined) return undefined;
  const invalid = (message = '请使用有效的原生插件入口和回调声明。') => new ChatPluginDraftRepairError({ section: 'draft', message });
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const { version, observeTool, reviewTool, entries = [], chatStatus, themeViews, workbenchModules, desktopChat, moduleApi = [], ...extra } = value as Record<string, unknown>;
  if (version !== 1) throw invalid('原生扩展版本字段须为 drawer.version（值为 1）。普通插件页面只需 name、description、panel，侧栏入口由宿主自动注册。');
  if (Object.keys(extra).length || !Array.isArray(entries) || entries.length > 8
    || [observeTool, reviewTool].some(tool => tool !== undefined && (typeof tool !== 'string' || !callbackName.test(tool)))) throw invalid();
  const seen = new Set<string>();
  const checked = entries.map((entry): NativePluginEntry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid();
    const { id, label, placement, prompt, panel, ...extra } = entry;
    if (Object.keys(extra).length || typeof id !== 'string' || !callbackName.test(id) || seen.has(id)
      || !validText(label, 50, 200) || !['sidebar', 'composer', 'menu', 'rail'].includes(placement)) throw invalid();
    seen.add(id);
    if (panel !== undefined) {
      if (placement !== 'rail' || !panelId || panel !== panelId || prompt !== undefined) {
        throw invalid('指向页面的入口必须使用 placement="rail"，panel 须为 drawer-authored- 加包名。普通页面可直接省略 drawer。');
      }
      return { id, label: label.trim(), placement, panel: panelId };
    }
    if (!validText(prompt, 1200, 4800)) throw invalid();
    return { id, label: label.trim(), placement, prompt: prompt.trim() };
  });
  let status: { label: string; phrases: string[] } | undefined;
  if (chatStatus !== undefined) {
    if (!chatStatus || typeof chatStatus !== 'object' || Array.isArray(chatStatus)) throw invalid();
    const { label, phrases, ...extra } = chatStatus as Record<string, unknown>;
    if (Object.keys(extra).length || !validText(label, 50, 200)
      || !Array.isArray(phrases) || !phrases.length || phrases.length > 24
      || phrases.some(phrase => !validText(phrase, 80, 320) || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(phrase))) throw invalid();
    status = { label: label.trim(), phrases: phrases.map(phrase => phrase.trim()) };
  }
  let replacements: { module: string; panel: string }[] | undefined;
  if (workbenchModules !== undefined) {
    if (!panelId || !Array.isArray(workbenchModules) || workbenchModules.length > 4) throw invalid();
    const slots = new Set();
    replacements = workbenchModules.map(value => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
      const { module, panel, ...extra } = value as Record<string, unknown>;
      if (Object.keys(extra).length || typeof module !== 'string' || !isModuleSlot(module)
        || panel !== panelId || slots.has(module)) throw invalid();
      slots.add(module);
      return { module, panel };
    });
  }
  if (themeViews !== undefined && (!themeViews || typeof themeViews !== 'object' || Array.isArray(themeViews)
    || !Object.keys(themeViews).length || Object.entries(themeViews).some(([slot, html]) =>
      !themeSlots.some(key => slot === key) || !validText(html, 32000, 32000)))) throw invalid();
  if (desktopChat !== undefined && desktopChat !== true) throw invalid();
  if (!Array.isArray(moduleApi) || moduleApi.some(scope => !moduleApiScopes.includes(scope as ModuleApiScope))
    || new Set(moduleApi).size !== moduleApi.length) throw invalid();
  return { version: 1, ...(themeViews && { themeViews }), ...(desktopChat === true && { desktopChat }), ...(moduleApi.length && { moduleApi }),
    ...(replacements?.length && { workbenchModules: replacements }), ...(status && { chatStatus: status }),
    ...(typeof observeTool === 'string' && { observeTool }), ...(typeof reviewTool === 'string' && { reviewTool }), entries: checked };
}

export function validateChatPluginDraft(args: Record<string, unknown>) {
  const { name, description, source, readme, panel } = args;
  const authoredPanel = typeof name === 'string' && panel !== undefined ? 'drawer-authored-' + name : undefined;
  const invalid = (message: string) => new ChatPluginDraftRepairError({ section: 'draft', message });
  const unknown = Object.keys(args).filter(key => !['name', 'description', 'source', 'readme', 'panel', 'drawer'].includes(key));
  if (unknown.length) throw invalid('不支持的插件字段 ' + unknown.join('、').slice(0, 100)
    + (unknown.includes('version') ? '。包版本由宿主填写。普通页面只需 name、description、panel，省略 version 和 drawer。' : '。'));
  const drawer = validateDrawerDeclaration(args.drawer, authoredPanel);
  if (typeof name !== 'string' || !packageName.test(name)) throw invalid('包名需为 2 至 48 位小写字母、数字或连字符，以字母或数字开头。');
  if (!validText(description, 300, 900)) throw invalid('请填写插件用途，最多 300 个字符、900 字节。');
  if (source !== undefined && !validText(source, 32000, 64000)) throw invalid('工具源码须为非空文本，最多 32000 个字符、64000 字节。');
  if (source === undefined && ((panel === undefined && !drawer?.entries.length && !drawer?.chatStatus && !drawer?.themeViews)
    || drawer?.observeTool || drawer?.reviewTool || drawer?.desktopChat || drawer?.moduleApi?.length)) throw invalid('草稿缺少实现。提供界面 panel 或工具源码 source，原生回调和模块接口需要 source。');
  if (readme !== undefined && !validText(readme, 2400, 8000)) throw invalid('插件说明须为非空文本，最多 2400 个字符、8000 字节。');
  let checkedPanel: { title: string; source: string; revisionOf?: string } | undefined;
  if (panel !== undefined) {
    if (!panel || typeof panel !== 'object' || Array.isArray(panel)) {
      throw new ChatPluginDraftRepairError({ section: 'panel', message: 'panel 必须是包含 title 和 source 的对象。' });
    }
    const { title, source: panelSource, revisionOf } = panel as Record<string, unknown>;
    if (Object.keys(panel).some(key => !['title','source','revisionOf'].includes(key))
      || (revisionOf !== undefined && (typeof revisionOf !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(revisionOf)))
      || !validText(title, 60, 180)) throw new ChatPluginDraftRepairError({ section: 'panel', message: '界面仅支持 title 和 source，标题需为 1 至 60 个字符。' });
    if (!validText(panelSource, 96000, 128000)) throw new ChatPluginDraftRepairError({ section: 'panel', message: '界面源码须为非空文本，最多 96000 个字符、128000 字节。' });
    if (!/^function\s+Panel\s*\(/u.test(panelSource.trim())) {
      throw new ChatPluginDraftRepairError({ section: 'panel', message: '请提供标题和完整的 function Panel(...) 主体。去掉 JSX、模块导入和 Markdown 代码围栏。' });
    }
    checkedPanel = { title, source: panelSource, ...(typeof revisionOf === 'string' && { revisionOf }) };
  }
  return { name, description, ...(source !== undefined && { source }), ...(readme !== undefined && { readme }),
    ...(checkedPanel && { panel: checkedPanel }), ...(drawer && { drawer }) };
}

// Catch a metadata-only file picker before presenting it as a working importer.
// Where a reader, decoder or host-side implementation exists, its behavior needs a real file test.
export function checkPluginFileImport(draft: ReturnType<typeof validateChatPluginDraft>, request: string) {
  const panel = draft.panel?.source;
  if (!panel || draft.source || !/(?:导入|读取|解析|import|load).{0,50}(?:模型|几何|网格|mesh|model|OBJ|STL)/iu.test(request)) return;
  const explicitlyNeedsGeometry = /变形|偏差|剖面|截面|形变|deform|cross.section/iu.test(request);
  const describedLimitation = /(?:未(?:将|把)|不(?:会)?(?:将|把)).{0,20}(?:网格|几何|顶点).{0,20}(?:变形|计算|剖面)|(?:未(?:实现|使用)|不支持).{0,8}(?:网格变形|网格剖切)|(?:变形|剖面).{0,12}(?:不使用|不读取|不依赖).{0,12}(?:网格|顶点|几何)/iu.test(panel);
  if (explicitlyNeedsGeometry && describedLimitation) throw new ChatPluginDraftRepairError({ section: 'panel',
    message: '草稿说明了导入的网格没有参与用户要求的运算。保留输入的顶点与面，用其坐标计算预测形状和真实截面。保留对物理精度的说明。' });
  const metadataPicker = /\.files\b/.test(panel) && /\.(?:name|size)\b/.test(panel);
  const handlesFileContent = /\b(?:FileReader(?:Sync)?|Response|FormData|Worker|createObjectURL|arrayBuffer|readAs\w+|createImageBitmap|fetch|postMessage)\b|\.(?:text|stream|bytes|slice|load\w*|parse\w*|decode\w*)\s*\(/u.test(panel);
  if (metadataPicker && !handlesFileContent) throw new ChatPluginDraftRepairError({ section: 'panel',
    message: '文件选择器只展示了文件信息，未发现读取模型内容的实现。读取文件中的真实几何，让视图、计算和剖面随导入的网格更新。' });
}

export async function getChatPluginDraftWorkspace(conversationId: string) {
  return invoke<string>('desktop_harness_capability', {
    conversationId, request: { operation: 'plugin_draft_workspace' },
  });
}

type PluginDraftContext = Pick<ChatToolExecutionContext, 'conversationId' | 'messageId' | 'toolCallId' | 'signal'>;

function callPluginDraft<T>(operation: 'plugin_draft_prepare' | 'plugin_draft_create',
  draft: ReturnType<typeof validateChatPluginDraft>, project: string, context: PluginDraftContext) {
  const { conversationId, messageId, toolCallId: callId, signal } = context;
  signal?.throwIfAborted();
  if (!callId) throw new Error('插件草稿缺少有效的聊天调用。');
  return invoke<T>('desktop_harness_capability', { conversationId, request: {
    operation, messageId, callId, expectedRoot: project, draft,
  } });
}

export async function prepareChatPluginDraft(draft: ReturnType<typeof validateChatPluginDraft>, project: string, context: PluginDraftContext) {
  let proposal: { prepared: boolean; repair?: DraftIssue };
  try {
    proposal = await callPluginDraft<typeof proposal>('plugin_draft_prepare', draft, project, context);
  } catch (reason) {
    const legacy = legacySyntaxError.exec(String(reason));
    if (legacy) throw new ChatPluginDraftRepairError({ section: legacy[1] === '界面' ? 'panel' : 'source', message: 'JavaScript 语法有误，请重新检查完整源码。' });
    throw reason;
  }
  if (proposal?.prepared === false && proposal.repair) throw new ChatPluginDraftRepairError(proposal.repair);
  if (proposal?.prepared !== true) throw new Error('未能准备这个插件草稿，请重新发起。');
}

export type ChatPluginDraftReceipt = {
  saved: true;
  name: string;
  version: string;
  panelTitle?: string;
  installSpec: string;
  files: ChatGeneratedFile[];
  installation?: { installed: boolean; message: string };
};

type PluginDraft = ReturnType<typeof validateChatPluginDraft>;

function isSavedDraftReceipt(draft: PluginDraft, value: unknown): value is ChatPluginDraftReceipt {
  if (!isSuccessfulFileResult(value) || !Array.isArray(value.files) || value.files.length !== 1) return false;
  const file = value.files[0];
  const previous = draft.panel?.revisionOf?.split('.');
  const version = previous ? [previous[0], previous[1], Number(previous[2]) + 1].join('.') : '0.1.0';
  return value.saved === true && value.name === draft.name && value.version === version
    && value.panelTitle === draft.panel?.title.trim()
    && file?.name === draft.name + '-' + version + '.tgz' && file.format === 'tgz'
    && typeof file.path === 'string' && /^[A-Za-z]:[\\/]/.test(file.path)
    && value.installSpec === 'file:' + file.path;
}

function previousPlugin(history: readonly ChatMessage[], conversationId: string, messageId: string, userText: string) {
  if (!asksForPluginRevision(userText)) return;
  const index = history.findIndex(m => m.id === messageId && m.role === 'assistant' && m.conversationId === conversationId);
  if (index !== history.length - 1 || index < 2) return;
  const user = history[index - 1], answer = history[index - 2];
  if (user.conversationId !== conversationId || user.role !== 'user' || user.status !== 'completed'
    || user.attachments.length || user.content.trim() !== userText.trim()
    || answer.conversationId !== conversationId || answer.role !== 'assistant' || answer.status !== 'completed') return;
  const completed = answer.toolCalls.filter(call => call.status === 'completed');
  const saved = completed.filter(call => call.toolName === CREATE_DSH_PLUGIN);
  if (saved.length !== 1 || saved[0].messageId !== answer.id || completed.some(call => call !== saved[0]
    && (['create_agent', 'create_workflow'].includes(call.toolName)
      || getGeneratedFilesFromToolCall(call).length || getGeneratedMediaFromToolCall(call).length))) return;
  const receipt = parseChatToolResult(saved[0].resultJson);
  try {
    const draft = validateChatPluginDraft(JSON.parse(saved[0].argumentsJson));
    if (isSavedDraftReceipt(draft, receipt) && isChatPluginArchive(receipt.files[0])) return { draft, version: receipt.version };
  } catch { /* A missing or truncated draft cannot be revised safely. */ }
}

// Give the model the package identity, never the old install instruction or source.
export function savedPluginRevision(history: readonly ChatMessage[], conversationId: string, messageId: string, userText: string) {
  const saved = previousPlugin(history, conversationId, messageId, userText);
  if (saved) return { name: saved.draft.name, version: saved.version, canReplay: !!saved.draft.panel };
}

export function directPluginDraftIntent(context: ChatToolExecutionContext, draft: PluginDraft) {
  if (!asksForPluginRevision(context.userText)) return requestedPluginDraft(context);
  const saved = previousPlugin(context.recentMessages, context.conversationId, context.messageId, context.userText);
  // A rejected first draft still follows its original repair flow. It has no
  // saved package to revise and cannot carry an installation into this turn.
  const previous = context.recentMessages[context.recentMessages.length - 3];
  if (!saved && !draft.panel?.revisionOf && previous?.role === 'assistant' && previous.conversationId === context.conversationId) {
    const rejected = latestRejectedPluginDraft(previous.toolCalls);
    const first = parseChatToolResult(rejected?.argumentsJson) as { name?: string } | undefined;
    if (rejected?.messageId === previous.id && first?.name === draft.name && requestedPluginDraft(context)) return 'save';
  }
  if (!saved) throw new ToolInputIssue('没有找到上一轮唯一可核实的插件包，不能按这条指令保存新版。');
  if (!saved.draft.panel) throw new ToolInputIssue('当前只支持复测并升级带面板的插件。这个插件没有面板，未保存新版。');
  const { panel, ...rest } = draft;
  const { panel: original, ...base } = saved.draft;
  if (!panel || panel.revisionOf !== saved.version || panel.title !== original.title
    || panel.source === original.source.replace(/\r\n/g, '\n') || JSON.stringify(rest) !== JSON.stringify(base)) {
    throw new ToolInputIssue('请在上一版同名插件上用 test_plugin_panel 修改并复测面板，再用 @tested-panel 保存，不要替换包名、版本或其他能力。');
  }
  const turn = context.recentMessages[context.recentMessages.length - 1];
  const test = [...turn.toolCalls].reverse().find(call => call.toolName === 'test_plugin_panel');
  const result = parseChatToolResult(test?.resultJson);
  if (test?.messageId !== context.messageId || test.status !== 'completed' || !isSuccessfulFileResult(result)
    || result.name !== draft.name || result.passed !== true || result.sourceRef !== '@tested-panel') {
    throw new ToolInputIssue('未核实本轮同名插件修改后的复测结果，请先用 test_plugin_panel 复测通过。');
  }
  return 'save';
}

export function describeSavedChatPlugin(call: ChatToolCall) {
  if (call.toolName !== CREATE_DSH_PLUGIN || call.status !== 'completed') return;
  const receipt = parseChatToolResult(call.resultJson ?? '') as Partial<ChatPluginDraftReceipt> | null;
  if (receipt?.saved !== true || typeof receipt.name !== 'string' || !packageName.test(receipt.name)
    || typeof receipt.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(receipt.version)) return;
  const draft = parseChatToolResult(call.argumentsJson) as {
    name?: unknown; description?: unknown; drawer?: { entries?: unknown };
  } | null;
  const entries = draft?.name === receipt.name && Array.isArray(draft.drawer?.entries)
    ? (draft.drawer.entries as Partial<NativePluginEntry>[]).slice(0, 8).flatMap(entry =>
      typeof entry?.label === 'string' && ['sidebar', 'composer', 'menu', 'rail'].includes(entry.placement ?? '')
        ? [{ label: entry.label.slice(0, 50), placement: entry.placement }]
        : [])
    : [];
  return {
    name: receipt.name,
    version: receipt.version,
    saved: true,
    installationReceipt: typeof receipt.installation?.message === 'string' ? receipt.installation.message.slice(0, 200) : undefined,
    description: draft?.name === receipt.name && typeof draft.description === 'string' ? draft.description.slice(0, 300) : undefined,
    nativeDraftEntries: entries,
  };
}

export function isChatPluginArchive(file: ChatGeneratedFile) {
  const archiveId = /^plugin-draft-([a-f0-9]{20})$/u.exec(file.id)?.[1];
  return Boolean(archiveId && file.format === 'tgz' && /^[a-z0-9][a-z0-9-]{1,47}-\d+\.\d+\.\d+\.tgz$/u.test(file.name)
    && /^[A-Za-z]:[\\/]/u.test(file.path) && file.path.replace(/\\/g, '/').endsWith(`/dsh-plugins/${archiveId}/${file.name}`));
}

export async function installChatPluginArchive(file: ChatGeneratedFile, locations: readonly string[] = [], conversationId?: string): Promise<NonNullable<ChatPluginDraftReceipt['installation']>> {
  if (!isChatPluginArchive(file)) throw new Error('无法识别这个聊天插件包。');
  const result = await invoke<{ application: string; enabled?: boolean; error?: { message?: string; diagnostic?: string } }>(
    'desktop_harness_capability', { ...(conversationId && { conversationId }), request: { operation: 'plugin_install_authored', archiveId: file.id.slice('plugin-draft-'.length), path: file.path } },
  );
  if (typeof window !== 'undefined' && ['applied', 'already-installed', 'overridden'].includes(result?.application)) {
    window.dispatchEvent(new Event(drawerBundlesChanged));
  }
  const where = locations.length ? '。入口：' + locations.join('、') : '。可在「已安装」中查看';
  switch (result?.application) {
    case 'applied': return { installed: true, message: '已安装并启用' + where + '。' };
    case 'already-installed': return { installed: true, message: result.enabled ? '插件已安装' + where + '。' : '插件已安装，目前已停用。' };
    case 'restart-required': return { installed: true, message: '插件已安装，重启后生效。' };
    case 'overridden': return { installed: true, message: '插件配置已保存，请在插件管理中查看启用状态。' };
    case 'cancelled': return { installed: false, message: '安装已取消。' };
    default: throw new Error(result?.error?.diagnostic || result?.error?.message || '未收到有效的插件安装回执。');
  }
}

export async function executeChatPluginDraft(args: Record<string, unknown>, context: ChatToolExecutionContext): Promise<ChatPluginDraftReceipt> {
  const directRoot = context.workspacePermission === 'full' ? context.preparedPluginDraftRoot : undefined;
  const project = directRoot ?? context.approvedPluginDraftRoot;
  if (!project) throw new Error('请先确认插件草稿和保存工作区。');
  const draft = validateChatPluginDraft(args);
  const receipt = await callPluginDraft<ChatPluginDraftReceipt>('plugin_draft_create', draft, project, context);
  if (!isSavedDraftReceipt(draft, receipt)) throw new Error('没有收到有效的插件包保存回执，请检查工作区。');
  if (!context.installPluginDraft) return receipt;
  try {
    context.signal?.throwIfAborted();
    const placementLabels = { composer: '聊天输入区', menu: '添加与命令菜单', sidebar: '工作区右栏', rail: '主侧栏' };
    const locations = new Set<string>(draft.drawer?.entries.map(entry => placementLabels[entry.placement]) ?? []);
    if (draft.panel) locations.add('侧栏「插件」');
    if (draft.drawer?.themeViews) locations.add('设置 → 外观 → 主题组件');
    if (draft.drawer?.chatStatus) locations.add('设置「外观」');
    if (draft.drawer?.workbenchModules?.length) locations.add('设置「工作区模块」');
    if (draft.drawer?.desktopChat) locations.add('插件设置「启用桌宠聊天」');
    else if (draft.source) locations.add('聊天工具与插件回调');
    return { ...receipt, installation: await installChatPluginArchive(receipt.files[0], [...locations], directRoot ? context.conversationId : undefined) };
  } catch (reason) {
    return { ...receipt, installation: { installed: false, message: `安装未完成。${reason instanceof Error ? reason.message : String(reason)}` } };
  }
}

export function chatPluginDraftReceiptText(receipt: ChatPluginDraftReceipt) {
  return [
    `已保存插件包 **${receipt.name}**，版本 ${receipt.version}。`,
    ...(receipt.installation ? [receipt.installation.message] : []),
    ...(!receipt.installation?.installed ? ['点击下方文件卡的「安装插件」即可安装并启用。'] : []),
    ...(receipt.panelTitle ? [`启用后，可从侧边栏「插件」打开「${receipt.panelTitle}」。`] : []),
  ].join('\n\n');
}
