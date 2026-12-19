import { CANVAS_AGENT_TOOL_DEFINITIONS, isCanvasAgentToolReadOnly } from '../../canvasAgentTools';
import { validateLegacyAgentAction } from '../../appAgent/commands/commandValidator';
import { evaluateLegacyActionPermission } from '../../appAgent/commands/permissionGate';
import { parseChatToolResult, type ChatToolExecutionContext } from '../model/chatTypes';
import type { WorkspacePermission } from '../runtime/chatWorkspace';

// Only product commands backed by the desktop bridge. Media generation, analysis and
// workflow execution keep their existing metered entry points and execution receipts.
const names = new Set([
  'app_get_context', 'app_get_ui_snapshot', 'app_navigate', 'drawer_manage',
  'drawer_get_analysis_coverage', 'drawer_plan_organization', 'drawer_apply_organization',
  'calendar_manage', 'canvas_get_context', 'canvas_manage', 'canvas_add_text',
  'canvas_apply_workflow', 'canvas_run_text_agent', 'canvas_create_design_pipeline',
  'canvas_connect_nodes', 'canvas_organize', 'canvas_create_preset', 'canvas_update_prompt',
  'canvas_create_text_agent', 'canvas_create_workflow_draft', 'canvas_update_workflow_draft', 'canvas_run_workflow',
  'get_inspiration_analysis_job',
]);
const canvasLinks = [
  { type: 'function' as const, function: {
    name: 'canvas_list_installable_skills', description: 'List locally available Skills by ID for installation on the active canvas.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  } },
  { type: 'function' as const, function: {
    name: 'canvas_install_skill', description: 'Enable the requested Skill for the active canvas, including new canvas chats. Use the exact ID from canvas_list_installable_skills or the installationId from a successful skill call.',
    parameters: { type: 'object', additionalProperties: false, required: ['skillId'],
      properties: { skillId: { type: 'string' } } },
  } },
  { type: 'function' as const, function: {
    name: 'canvas_list_plugins', description: 'List bundled plugins and active installed DSH plugins that can be linked to this canvas.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  } },
  { type: 'function' as const, function: {
    name: 'canvas_enable_plugin', description: 'Enable or disable the requested plugin on the active canvas by exact ID from canvas_list_plugins. Use enabled false to unlink. This does not run the plugin.',
    parameters: { type: 'object', required: ['pluginId'], additionalProperties: false, properties: { pluginId: { type: 'string' }, enabled: { type: 'boolean' } } },
  } },
];
export const isDshCanvasLinkAction = (name: string) => ['canvas_run_workflow', 'canvas_create_text_agent', 'canvas_apply_workflow', 'canvas_run_text_agent', 'canvas_create_design_pipeline'].includes(name) || canvasLinks.some(t => t.function.name === name);
export const isDshDrawerAction = (name: string) => names.has(name) || isDshCanvasLinkAction(name);
export const isReadOnlyDrawerAction = (name: string) => ['canvas_list_installable_skills', 'canvas_list_plugins'].includes(name)
  || names.has(name) && isCanvasAgentToolReadOnly(name);
export const dshDrawerActions = CANVAS_AGENT_TOOL_DEFINITIONS.filter(tool => names.has(tool.function.name)).map(tool => {
  if (tool.function.name === 'drawer_apply_organization') return { ...tool, function: { ...tool.function,
    description: '执行用户要求的整理计划。必须先调用 drawer_plan_organization 预览，使用其返回的 planId。仅预览时不要执行。' } };
  if (tool.function.name === 'canvas_run_workflow') {
    return { ...tool, function: { ...tool.function,
      description: 'Run an existing workflow node already on the active canvas when requested. Read canvas_get_context first for the exact node ID. Existing workspace permissions and wallet billing apply.',
      parameters: { type: 'object', additionalProperties: false, required: ['nodeIds'], properties: {
        nodeIds: { type: 'array', minItems: 1, maxItems: 1, items: { type: 'string' } },
      } },
    } };
  }
  if (tool.function.name === 'canvas_create_text_agent') {
    const properties = tool.function.parameters.properties as Record<string, unknown>;
    return { ...tool, function: { ...tool.function,
      description: 'Create a text agent node only when the user explicitly requests a node on the bound canvas. A reusable Chat agent belongs in the agent list via create_agent, and can be linked to a canvas chat via canvas_install_skill. For a requested node, supply complete instructions and use the returned node ID to confirm creation. The node is saved without running.',
      parameters: { type: 'object', additionalProperties: false, required: ['prompt'], properties: {
        prompt: { type: 'string', minLength: 1, maxLength: 32000 },
        inputIds: properties.inputIds,
        designAgentConfig: properties.designAgentConfig,
      } },
    } };
  }
  if (tool.function.name !== 'canvas_manage') return tool;
  // Node execution has separate metered APIs. This tool edits the canvas itself.
  const properties = tool.function.parameters.properties as Record<string, { enum?: string[] }>;
  return { ...tool, function: { ...tool.function, parameters: { ...tool.function.parameters, properties: {
    ...properties, action: { ...properties.action, enum: properties.action.enum?.filter(action => action !== 'run_nodes') },
  } } } };
}).concat(canvasLinks);

// Require an exact scope for destructive operations. A model-selected ID or
// the current selection alone cannot establish the user's intent.
function requestedRemoval(args: Record<string, unknown>, request: string) {
  if (args.action === 'clear_canvas') return /^(?:清空(?:当前|这张|这个)?画布|把(?:当前|这张|这个)?画布清空|clear (?:the |this |current )?canvas)$/iu.test(request);
  const match = /^(?:删除|删掉|移除|delete\s+|remove\s+)(?:当前)?(画布节点|节点|素材|文件夹|日程|nodes?|items?|folder|schedule)\s*(?:ID\s*[:：]\s*)?([\w.-]+(?:[\s、,，]+[\w.-]+)*)$/iu.exec(request);
  if (!match) return false;
  const action = /节点|node/iu.test(match[1]) ? 'delete_nodes' : /文件夹|folder/iu.test(match[1]) ? 'delete_folder'
    : /日程|schedule/iu.test(match[1]) ? 'delete_schedule' : 'delete_items';
  if (action !== args.action) return false;
  const ids = action === 'delete_folder' ? [args.folderId] : action === 'delete_schedule' ? [args.scheduleId] : args.targetIds;
  const requested = match[2].split(/[\s、,，]+/u);
  return Array.isArray(ids) && ids.length === requested.length && new Set(requested).size === ids.length && requested.every(id => ids.includes(id));
}

function requestedOrganization(request: string, args: Record<string, unknown>, context?: ChatToolExecutionContext) {
  if (typeof args.planId !== 'string' || !args.planId || args.minimumConfidence != null && Number(args.minimumConfidence) < 0.74) return false;
  const named = /^(?:执行|应用)(?:抽屉)?整理(?:方案|计划)\s*[:：]?\s*([\w-]+)$/u.exec(request);
  if (named) return named[1] === args.planId;
  if (!context || !/^(?:(?:执行|应用)(?:刚才|这个|上一个|刚刚预览的)的?整理(?:方案|计划)|按(?:照)?(?:刚才的|这个|上一个)(?:预览|整理方案|整理计划)(?:执行|整理))$/u.test(request)) return false;
  const latest = context.recentMessages.filter(m => m.conversationId === context.conversationId && m.role === 'assistant')
    .flatMap(m => m.toolCalls).reverse().find(call => call.toolName === 'drawer_plan_organization');
  const receipt = latest?.status === 'completed' && parseChatToolResult(latest.resultJson);
  return !!receipt && typeof receipt === 'object' && 'planId' in receipt && receipt.planId === args.planId;
}

function requestedCanvasLink(text: string, plugin: boolean, enable: boolean) {
  if (/(?:不要|别|暂不|先不|不用|无需|不必|禁止|不需要).{0,12}(?:安装|启用|使用|停用|禁用|关闭|加载|绑定)|\b(?:do not|don't|never)\s+(?:install|enable|disable|use)/iu.test(text)) throw new Error('用户已要求不执行这项画布操作。');
  if (/怎么|如何|教程|说明|是否|[?？]|(?:how to|explain)/iu.test(text)) return false;
  if (!(plugin ? /插件|plug-?in/iu : /技能|skills?/iu).test(text)) return false;
  return enable ? /安装|启用|使用|加载|绑定|打开|接入|\b(?:install|enable|use|link)\b/iu.test(text)
    : /停用|禁用|关闭|解绑|取消关联|\b(?:disable|unlink)\b/iu.test(text);
}

export function drawerActionPermission(name: string, args: Record<string, unknown>, permission: WorkspacePermission,
  userText: string, approvalMode?: 'auto' | 'ask', context?: ChatToolExecutionContext) {
  const tool = dshDrawerActions.find(candidate => candidate.function.name === name);
  if (!tool || (permission === 'read_only' && !isReadOnlyDrawerAction(name))) throw new Error('当前会话不能执行此软件操作。');
  const schema = tool.function.parameters as { properties: Record<string, { enum?: unknown[] }>; required?: string[] };
  if (name === 'canvas_run_workflow' && (!Array.isArray(args.nodeIds) || args.nodeIds.length !== 1
    || typeof args.nodeIds[0] !== 'string' || !args.nodeIds[0].trim() || args.nodeIds[0].length > 160)) {
    throw new Error('请选择并明确指定画布上的一个工作流节点。');
  }
  if (Object.keys(args).some(key => !Object.prototype.hasOwnProperty.call(schema.properties, key)) ||
      schema.required?.some(key => args[key] == null) ||
      Object.entries(args).some(([key, value]) => schema.properties[key]?.enum && !schema.properties[key].enum!.includes(value))) {
    throw new Error('软件操作与本轮提供的参数不匹配。');
  }
  if (name === 'canvas_list_installable_skills' || name === 'canvas_list_plugins') {
    return evaluateLegacyActionPermission({ tool: 'canvas_get_context', arguments: {} });
  }
  if (name === 'canvas_create_text_agent' &&
      (typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 32000)) {
    throw new Error('请提供可复用的文字智能体指令，长度不能超过 32000 字符。');
  }
  if (name === 'canvas_install_skill') {
    if (typeof args.skillId !== 'string' || !args.skillId.trim() || args.skillId.length > 160) throw new Error('缺少可用的 Skill 标识。');
    return { riskLevel: 'safe_write' as const, requiresConfirmation: permission !== 'full' || !requestedCanvasLink(userText, false, true), reasons: ['canvas-skill-installation'] };
  }
  if (name === 'canvas_enable_plugin') {
    if (typeof args.pluginId !== 'string' || !args.pluginId.trim() || args.pluginId.length > 160) throw new Error('缺少可用的插件标识。');
    if (args.enabled !== undefined && typeof args.enabled !== 'boolean') throw new Error('插件开关必须为布尔值。');
    return { riskLevel: 'safe_write' as const, requiresConfirmation: permission !== 'full' || !requestedCanvasLink(userText, true, args.enabled !== false), reasons: ['canvas-plugin-activation'] };
  }
  const action = { tool: name, arguments: args };
  const validation = validateLegacyAgentAction(action, undefined, userText);
  if (!validation.valid) throw new Error(validation.errors.join('；'));
  const decision = evaluateLegacyActionPermission(action, { userText, approvalMode });
  if (permission === 'full' && (decision.riskLevel === 'destructive' || name === 'drawer_apply_organization')) {
    if (/(?:不要|别|暂不|先不|不用|无需|禁止|不需要).{0,10}(?:清空|删|移除|执行整理|移动)|仅预览|只看预览|\b(?:do not|don't|never)\s+(?:delete|clear|remove)/iu.test(userText)) throw new Error('用户已要求保留现有内容。');
    const request = userText.trim().replace(/^(?:请你?|帮我|给我|麻烦你?|直接|please\s+){1,3}/iu, '').replace(/[。.!！]$/u, '').trim();
    const explicit = name === 'drawer_apply_organization' ? requestedOrganization(request, args, context) : requestedRemoval(args, request);
    if (explicit) return { ...decision, requiresConfirmation: false, reasons: ['full-access-explicit-target'] };
  }
  return name.startsWith('canvas_') && !isReadOnlyDrawerAction(name) && decision.riskLevel !== 'costly'
    ? { ...decision, requiresConfirmation: decision.requiresConfirmation || permission !== 'full' } : decision;
}
