import { CANVAS_AGENT_TOOL_DEFINITIONS, isCanvasAgentToolReadOnly } from '../../canvasAgentTools';
import { validateLegacyAgentAction } from '../../appAgent/commands/commandValidator';
import { evaluateLegacyActionPermission } from '../../appAgent/commands/permissionGate';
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
    name: 'canvas_install_skill', description: 'Enable a Skill for the active canvas, including new canvas chats. Use the exact ID from canvas_list_installable_skills or the installationId from a successful skill call. User confirmation is required.',
    parameters: { type: 'object', additionalProperties: false, required: ['skillId'],
      properties: { skillId: { type: 'string' } } },
  } },
  { type: 'function' as const, function: {
    name: 'canvas_list_plugins', description: 'List bundled plugins and active installed DSH plugins that can be linked to this canvas.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  } },
  { type: 'function' as const, function: {
    name: 'canvas_enable_plugin', description: 'Enable or disable a plugin for this canvas using its exact ID from canvas_list_plugins. Use enabled false to unlink. Linking and running tools require separate user confirmations.',
    parameters: { type: 'object', required: ['pluginId'], additionalProperties: false, properties: { pluginId: { type: 'string' }, enabled: { type: 'boolean' } } },
  } },
];
export const isDshCanvasLinkAction = (name: string) => ['canvas_run_workflow', 'canvas_create_text_agent', 'canvas_apply_workflow', 'canvas_run_text_agent', 'canvas_create_design_pipeline'].includes(name) || canvasLinks.some(t => t.function.name === name);
export const isDshDrawerAction = (name: string) => names.has(name) || isDshCanvasLinkAction(name);
export const isReadOnlyDrawerAction = (name: string) => ['canvas_list_installable_skills', 'canvas_list_plugins'].includes(name)
  || names.has(name) && isCanvasAgentToolReadOnly(name);
export const dshDrawerActions = CANVAS_AGENT_TOOL_DEFINITIONS.filter(tool => names.has(tool.function.name)).map(tool => {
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

export function drawerActionPermission(name: string, args: Record<string, unknown>, permission: WorkspacePermission,
  userText: string, approvalMode?: 'auto' | 'ask') {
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
    return { riskLevel: 'safe_write' as const, requiresConfirmation: true, reasons: ['canvas-skill-installation'] };
  }
  if (name === 'canvas_enable_plugin') {
    if (typeof args.pluginId !== 'string' || !args.pluginId.trim() || args.pluginId.length > 160) throw new Error('缺少可用的插件标识。');
    if (args.enabled !== undefined && typeof args.enabled !== 'boolean') throw new Error('插件开关必须为布尔值。');
    return { riskLevel: 'safe_write' as const, requiresConfirmation: true, reasons: ['canvas-plugin-activation'] };
  }
  const action = { tool: name, arguments: args };
  const validation = validateLegacyAgentAction(action, undefined, userText);
  if (!validation.valid) throw new Error(validation.errors.join('；'));
  const decision = evaluateLegacyActionPermission(action, { userText, approvalMode });
  return name.startsWith('canvas_') && !isReadOnlyDrawerAction(name) && decision.riskLevel !== 'costly'
    ? { ...decision, requiresConfirmation: decision.requiresConfirmation || permission !== 'full' } : decision;
}
