import { isStoredFilePath, isSuccessfulFileResult, type ChatGeneratedFile, type ChatMessage, type ChatToolCall } from '../model/chatTypes';
import type { ArtifactCandidates } from '../context/chatRuntimeContext';
import { explicitlyResetsVisualContext, isVisualRevisionFollowup } from '../context/chatVisualIntent';
import { deliveredFiles, isLocalFileWriter } from './chatDeliveryLedger';
import { readChatTaskPlan } from '../tools/chatTaskPlan';
import { SEARCH_TOOLS, mentionedTools } from '../tools/chatToolSearch';
import { GITHUB_SKILL_TOOL_NAMES } from '../skills/githubSkillTools';
import { desktopSetupKind } from './desktopChatInstructions';

function receipt(call: ChatToolCall) {
  try { return JSON.parse(call.resultJson || '{}') ?? {}; } catch { return {}; }
}

// A standalone greeting skips historical material, but retains tool discovery.
export function standaloneGreeting(user: ChatMessage, history: readonly ChatMessage[]) {
  if (user.attachments.length || !/^(?:hi|hey|hello|你好|您好|嗨|哈[罗喽啰]|早上好|下午好|晚上好)[!！。.~～\s]*$/iu.test(user.content.trim())) return false;
  let checkedPlan = false;
  const finishedJobs = new Set<string>();
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i];
    if (message.conversationId !== user.conversationId) continue;
    if (message.status === 'streaming') return false;
    for (let j = message.toolCalls.length - 1; j >= 0; j--) {
      const call = message.toolCalls[j];
      if (['running', 'pending', 'awaiting-approval'].includes(call.status)) return false;
      if (call.status === 'error' && receipt(call).outcomeUnknown === true) return false;
      if (call.toolName === 'todo_write' && !checkedPlan) {
        const plan = readChatTaskPlan(call);
        if (plan?.some(item => item.status !== 'completed')) return false;
        checkedPlan = !!plan;
      }
      if (['run_command', 'job_output', 'job_kill'].includes(call.toolName)) {
        const result = receipt(call);
        const jobId = result.job?.id ?? result.jobId;
        if (result.pending && !finishedJobs.has(jobId)) return false;
        if (call.status === 'completed' && jobId && result.pending === false) finishedJobs.add(jobId);
      }
    }
  }
  return true;
}

const officeTypes = /(?:\b(?:pptx?|powerpoint|word|docx?|xlsx?|excel|pdf|odt|ods|odp|csv)\b|演示[稿文]|幻灯片|文档|表格|工作簿)/i;
const followup = /(?:继续|接着|上次|刚才|上面|之前|再来|原来|导出|转换|转成|转为|另存|改|调整|修改|优化|完善|补充|重试|接上|换成|这个|那[份个]|\b(?:continue|resume|retry|previous|change|edit|update|convert|export|save as|that|it)\b)/i;
const resetsTopic = (text: string) => explicitlyResetsVisualContext(text) || /另一个任务|不要沿用|从头开始|新建(?:一个)?(?:工程|项目)|\bnew project\b/i.test(text);
const revision = /(?:上[一个]?版|初版|第[一二三四五六七八九十\d]+版|旧版|原版|\b(?:v\d+|older version|first version)\b)/i;
const refersToWork = (text: string) => followup.test(text) || revision.test(text) || isVisualRevisionFollowup(text)
  || /换掉|替换|去掉|移除|删掉|沿用|原工程|源文件|工程文件|工程.{0,16}能用|动画镜头|加个镜头|\b(?:replace|remove|original project)\b/i.test(text);
const officeFiles = new Set(['doc','docx','xls','xlsx','ppt','pptx','odt','ods','odp','pdf','csv']);
const aliases: Record<string, string> = { ppt: 'pptx', powerpoint: 'pptx', word: 'docx', excel: 'xlsx' };
const formatOf = (name: string) => aliases[name.toLowerCase()] ?? name.toLowerCase();
// Parse a single conversion, not a mixed request to create/edit and export.
// Resolve source and destination formats independently of the document type.
function conversionGoal(text: string) {
  // Ignore courtesy markers at the boundaries. Keep the whole source clause
  // for validation so that an edit plus an export still requires both outputs.
  const request = text.trim()
    .replace(/^(?:麻烦(?:你|您)?|请(?:你|您)?|please\b)[，,\s]*/i, '')
    .replace(/[。.!！]+$/, '').trim()
    .replace(/(?:[，,]\s*)?(?:谢谢(?:你|您)?|thank you|thanks|please)$/i, '').trim()
    .replace(/(?:吧|一下)$/, '').trim();
  const normalized = request.replace(/\s+/g, ' ');
  const match = normalized.match(/^(?:export|convert|save) (.+?) (?:to|as) (?:an? )?\.?([a-z0-9]+)$/i)
    ?? normalized.match(/^(.*?)(?:导出|另存|转(?:换)?|export|convert|save) ?(?:成|为|to|as)? ?(?:一[份个]|an? )? ?\.?([a-z0-9]+) ?(?:格式|文件)?$/i);
  if (!match) return;
  const input = match[1].replace(/(?:请|帮我|麻烦|再|把|将|刚才|上面|之前|这个|这份|那份|的|原|文件|文档|演示稿|幻灯片|表格|它|\b(?:please|the|previous|this|that|it)\b|[\s.])/gi, '');
  const source = formatOf(input);
  const target = formatOf(match[2]);
  if ((!source || officeFiles.has(source)) && officeFiles.has(target)) return { source, target };
}

export function addDiscoveries(names: Set<string>, call: ChatToolCall) {
  if (call.status !== 'completed') return;
  names.add(call.toolName);
  if (call.toolName !== SEARCH_TOOLS) return;
  const result = receipt(call);
  if (!result.isError && Array.isArray(result.tools)) for (const row of result.tools) {
    if (typeof row?.name === 'string') names.add(row.name);
  }
}

const refinement = /^(?:请|麻烦|帮我|那就|你|\s)*(?:继续|接着|再)?(?:优化|完善|改进|润色|修改)(?:一下|下|吧|啊|它|上[一个]版|这个文件)*[！!。.]?$/u;

// A working file is not a delivery. Require a fresh read in the same workspace
// before relying on a version or content from a previous turn.
function workingFile(message: ChatMessage) {
  const candidates = new Map<string, { path: string; version?: string; revision: string }>();
  for (const call of message.toolCalls) {
    const project = call.toolName === 'local_project';
    if (!project && !['write', 'edit'].includes(call.toolName)) continue;
    const result = receipt(call);
    if (call.status !== 'completed' || call.messageId !== message.id || !isSuccessfulFileResult(result)
      || result.reusedCompletedReceipt || !isStoredFilePath(result.path) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(result.path)
      || typeof result.hostProjectRevision !== 'string' || !result.hostProjectRevision) continue;
    if (project) {
      if (!['create', 'update'].includes(String(result.operation)) || typeof result.version !== 'string' || !result.version) continue;
    } else if (result.source !== 'dsh-native' || result.nativeTool !== call.toolName) continue;
    candidates.set(result.path, { path: result.path, revision: result.hostProjectRevision,
      ...(project && typeof result.version === 'string' && { version: result.version }) });
  }
  if (candidates.size === 1) return [...candidates.values()][0];
}

type PriorWork = {
  names: Set<string>;
  file?: Pick<ChatGeneratedFile, 'id' | 'name' | 'path' | 'format'>;
  target?: string;
  working?: ReturnType<typeof workingFile>;
  candidates?: ArtifactCandidates;
};
type DeliveryGroup = { messageId: string; files: ChatGeneratedFile[] };
const normalized = (path: string) => path.replace(/\\/g, '/').toLowerCase();
function namedInput(userText: string) {
  // A requested output name is not an input selection.
  const input = normalized(userText.replace(/^\s*(?:export|convert)\s+(.+?)\s+to\s+.+$/i, '$1')
    .split(/导出|另存|转成|转为|转换为|\b(?:export|save as|convert to)\b/i, 1)[0]);
  return /[^\s./]\.[a-z0-9]{1,12}(?![\w-])/i.test(input) ? input : undefined;
}
function mentionedFile(text: string, file: ChatGeneratedFile) {
  // An explicit path must match as a path. "room.blend" must not resolve
  // against "other-room.blend" or a different directory with the same name.
  return [file.path, file.name].some(value => {
    const needle = normalized(value);
    let at = text.indexOf(needle);
    while (at !== -1) {
      const end = at + needle.length;
      if (!/[\w./-]/.test(text.charAt(at - 1)) && !/[\w/-]/.test(text.charAt(end))
        && !(text.charAt(end) === '.' && /\w/.test(text.charAt(end + 1)))) return true;
      at = text.indexOf(needle, at + 1);
    }
    return false;
  });
}

function priorFiles(message: ChatMessage, revise = false) {
  const nativeOutputs = message.toolCalls.filter(call => {
    if (call.messageId !== message.id) return false;
    if (revise && isLocalFileWriter(call.toolName)) return true;
    if (!['present', 'document_convert', 'document_recalculate'].includes(call.toolName)) return false;
    const result = receipt(call);
    return result.source === 'dsh-native' && result.nativeTool === call.toolName;
  });
  return deliveredFiles(nativeOutputs, { verifyPresentInputs: true })
    .filter(file => file.path.length <= 1024 && file.name.length <= 255 && file.id.length <= 500 && file.format.length <= 32
      && !/\p{Cc}/u.test(file.name + file.id) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(file.path))
    .map(({ id, name, path, format }) => ({ id, name, path, format }));
}

export type EarlierDeliveryIndex = { conversationId: string; userId: string; groups: DeliveryGroup[]; complete: boolean };

// Piggyback on the bounded older-document page walk. Never cache raw tool
// results or old human messages and never mistake a partial search for uniqueness.
export function earlierDeliveryLookup(recent: readonly ChatMessage[], latest: ChatMessage) {
  const input = namedInput(latest.content);
  if (!input || latest.role !== 'user' || resetsTopic(latest.content) || !refersToWork(latest.content)
    || latest.attachments.some(file => file.type !== 'image') || /https?:\/\/|\bwww\./i.test(input)
    || !/[^\s./]\.(?:[a-z][a-z0-9]{0,11}|3dm|3mf)(?![\w-])/i.test(input)) return;
  const boundary = (message: ChatMessage) => message.role === 'user' ? resetsTopic(message.content)
    : message.status === 'cancelled' || message.toolCalls.some(call => call.resultJson?.includes('outcomeUnknown') && receipt(call).outcomeUnknown);
  if (recent.some(message => message.conversationId === latest.conversationId && boundary(message))) return;
  const index: EarlierDeliveryIndex = { conversationId: latest.conversationId, userId: latest.id, groups: [], complete: false };
  let remaining = 8;
  return {
    index,
    visit(message: ChatMessage) {
      if (message.conversationId !== latest.conversationId || message.createdAt >= latest.createdAt) return true;
      if (boundary(message)) return false;
      if (message.role !== 'assistant' || message.status === 'streaming') return true;
      const files = priorFiles(message).filter(file => mentionedFile(input, file)).slice(0, remaining);
      if (files.length) index.groups.push({ messageId: message.id, files });
      remaining -= files.length;
      return remaining > 0;
    },
    finish() { index.complete = true; },
  };
}

// Rank for inclusion only. Preserve chronology and never treat a file type
// as proof of which program, input or action the user intended.
function candidateGroups(groups: DeliveryGroup[], mentioned: Set<ChatGeneratedFile>) {
  const cost = (file: ChatGeneratedFile) => mentioned.has(file) ? 0
    : /^(?:png|jpg|jpeg|webp|bmp|gif|avif|mp4|mov|webm|mkv|avi)$/i.test(file.format) ? 3
    : /^(?:fbx|obj|pdf|stl|glb|gltf|zip)$/i.test(file.format) ? 2 : 1;
  const result: ArtifactCandidates = [];
  const seen = new Set<string>();
  const encoder = new TextEncoder();
  let remaining = 3072;
  const rows = groups.flatMap((group, index) => group.files.map(file => ({ index, file })));
  const selected = new Set<ChatGeneratedFile>();
  for (const { index, file } of rows.sort((a, b) => cost(a.file) - cost(b.file) || a.index - b.index)) {
    const key = normalized(file.path);
    if (seen.has(key)) continue;
    const bytes = encoder.encode(JSON.stringify({ name: file.name, path: file.path, messageId: groups[index].messageId })).length + 16;
    if (bytes > remaining) continue;
    remaining -= bytes;
    seen.add(key);
    selected.add(file);
    if (selected.size === 8) break;
  }
  for (const group of groups) {
    const files = group.files.filter(file => selected.has(file)).map(({ name, path }) => ({ name, path }));
    if (files.length) result.push({ messageId: group.messageId, files });
  }
  return result.length ? result : undefined;
}

// Receipts only guide tool selection. They never grant access or count as a new delivery.
export function priorWork(history: readonly ChatMessage[], conversationId: string, userText: string, attached = false,
  earlier?: EarlierDeliveryIndex): PriorWork {
  const names = new Set<string>();
  if (!userText || resetsTopic(userText)) return { names };
  const input = namedInput(userText) ?? '';
  const named = !!input;
  const continuing = refersToWork(userText);
  if (!continuing && !named) return { names };
  const user = (attached || earlier) && [...history].reverse().find(message => message.conversationId === conversationId && message.role === 'user');
  if (attached) {
    if (!user?.attachments.length || user.attachments.some(item => item.type !== 'image')
      || (!named && !revision.test(userText) && !/继续|沿用|原工程|原文件|原场景|之前|上次|刚才|\b(?:previous|continue|original)\b/i.test(userText))) return { names };
  }
  const { source, target } = conversionGoal(userText) ?? {};
  const revise = refinement.test(userText.trim());
  const groups: DeliveryGroup[] = [];
  let reachedAssistant = false;
  let exactOnly = false;
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i];
    if (message.conversationId !== conversationId) continue;
    if (message.role === 'user' && reachedAssistant) {
      if (resetsTopic(message.content)) break;
      if (!message.id.startsWith('chat-user-steering-') && !refersToWork(message.content)) {
        if (!named) break;
        // A filename can bridge an unrelated exchange. Its sibling files,
        // tools and project details must stay behind the topic boundary.
        exactOnly = true;
      }
    }
    if (message.role !== 'assistant' || message.status === 'streaming') continue;
    // An explicit conversion like "把刚才的 PPT 导出 PDF" can reach past
    // dialogue. A bare "继续优化" must not cross a change of topic.
    if (message.status === 'cancelled' || message.toolCalls.some(c => receipt(c).outcomeUnknown)) break;
    if (source && target && !message.toolCalls.length && !reachedAssistant) continue;
    reachedAssistant = true;
    if (!attached && continuing && !exactOnly) for (const call of message.toolCalls) {
      if (call.messageId === message.id) addDiscoveries(names, call);
    }
    if (groups.length && (target || (groups.length >= 4 && !named))) continue;
    const files = priorFiles(message, revise).filter(file => (!source || formatOf(file.format) === source)
      && (!exactOnly || mentionedFile(input, file)));
    if (files.length) groups.push({ messageId: message.id, files });
    if (!attached && revise && !groups.length && message.toolCalls.length) {
      if (deliveredFiles(message.toolCalls).length) break;
      return { names, working: workingFile(message) };
    }
  }
  const lookup = named && earlier?.conversationId === conversationId && earlier.userId === user?.id ? earlier : undefined;
  if (lookup) for (const group of lookup.groups) {
    if (groups.some(row => row.messageId === group.messageId)) continue;
    const files = group.files.filter(file => mentionedFile(input, file));
    if (files.length) groups.push({ messageId: group.messageId, files });
  }
  if (!groups.length) return { names };
  const latest = groups[0].files;
  const mentioned = new Set(named ? groups.flatMap(group => group.files.filter(file => mentionedFile(input, file))) : []);
  if (!continuing && !mentioned.size) return { names };
  const explicit = lookup?.complete !== false && mentioned.size === 1 && !/不要|不用|别用|忽略|\b(?:not|ignore|exclude)\b/i.test(input);
  const implicit = latest.length === 1 && (target || (!named && groups.length === 1 && !revision.test(userText)));
  if (attached || (!explicit && !implicit)) return { names, candidates: candidateGroups(groups, mentioned) };
  const { id, name, path, format } = explicit ? [...mentioned][0] : latest[0];
  return { names, file: { id, name, path, format },
    target: target && officeFiles.has(format) && target !== format ? target : undefined };
}

type TurnNeeds = {
  text: string; prior: ReturnType<typeof priorWork>; attachments: boolean; office: boolean; cad?: boolean;
  project: boolean; rhino: boolean; blender: boolean; model: boolean; generatedReference?: boolean;
};

export function usesOffice({ text, prior, office }: Pick<TurnNeeds, 'text' | 'prior' | 'office'>) {
  return office || officeTypes.test(text) || !!(prior.file && officeFiles.has(prior.file.format));
}

// Preloading is additive. It never narrows the catalog passed to search_tools.
// Intersect with the live authorized tools again on every request.
export function initialToolNames(needs: TurnNeeds, available: ReadonlySet<string>) {
  const { text, prior } = needs;
  const names = new Set([SEARCH_TOOLS]);
  const add = (...items: string[]) => items.forEach(name => names.add(name));
  if (prior.target) add('document_convert', 'document_render', 'present', 'read');
  else {
    if (usesOffice(needs)) add('skill', 'read', 'write', 'edit', 'run_command', 'present', 'document_render',
      'load_workspace_dependencies', 'document_convert', 'document_recalculate', 'read_image', 'view_image', 'import_attachment');
    if (needs.project || prior.working || prior.file || prior.candidates || /代码|工作区|仓库|文件|编程|终端|脚本|项目|开发|应用|程序|软件|原型|网站|源码|\b(?:git|code|repository|project|script|file|terminal|app|demo|prototype|website)\b/i.test(text))
      add('local_project', 'read', 'write', 'edit', 'run_command', 'present');
  }
  if (needs.attachments || /附件|上传|\battachments?\b/i.test(text)) add('read_chat_attachment', 'import_attachment', 'read_image', 'view_image');
  if (needs.generatedReference) add('edit_image');
  if (available.has('list_chat_images')) add('list_chat_images', 'edit_image');
  if (needs.cad && !needs.rhino && !needs.blender)
    add('inspect_cad', 'import_attachment', 'load_workspace_dependencies', 'write', 'edit', 'run_command', 'present');
  if (/https?:\/\/|网页|联网|搜索|查[找看询]|最新|今日|新闻|调研|搜[一下索]|\b(?:research|search|news|web|latest|today)\b/i.test(text)) add('web_search', 'web_fetch');
  if (/图片|图像|照片|插画|配图|画[一个张幅]|\b(?:image|photo|illustration)\b/i.test(text)) add('generate_image', 'edit_image', 'collect_web_images', 'read_image');
  if (/视频|动画|音频|\b(?:video|audio|animation)\b/i.test(text)) add('read_media', 'generate_video', 'local_video');
  if (/浏览器|\bbrowser\b/i.test(text)) add('open_browser');
  if (/技能|\bskills?\b/i.test(text)) add('skill', ...GITHUB_SKILL_TOOL_NAMES);
  if (desktopSetupKind(text) === 'figma_plugin') add('plugin_manager', 'request_full_permission');
  else if (/\bmcp\b/i.test(text)) add('list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource');
  if (needs.rhino) add('rhino_get_context', 'rhino_native_get_context', 'rhino_native_list_objects',
    'rhino_read_modeling_skill_resource', 'rhino_native_headless_inspect', 'rhino_native_headless_build',
    'rhino_native_run_python', 'rhino_native_run_csharp', 'rhino_native_run_command', 'rhino_native_drawer_subd_build',
    'rhino_review_viewport', 'rhino_native_get_viewport_image', 'rhino_assess_reference_view');
  if (needs.blender) add('blender_environment', 'blender_review_render', 'mcp__blender__get_scene_info', 'mcp__blender__execute_code');
  if (needs.model) add('create_forma_model');
  if (needs.rhino || needs.blender || needs.model) add('read_image', 'present', 'run_command');
  for (const name of mentionedTools(text, available)) add(name);
  if (names.has('run_command')) add('job_list', 'job_output', 'job_kill');
  if (names.size > 1) add('ask_user_question', 'todo_write', 'finish_task', 'request_full_permission');
  if (!prior.target) for (const name of prior.names) add(name);
  return [...names].filter(name => available.has(name));
}
