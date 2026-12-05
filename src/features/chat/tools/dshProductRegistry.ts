import type { ChatExecutionSource } from '../model/chatTypes';
import { ASK_USER_QUESTION } from '../interaction/chatInteraction';
import { workspaceAllowsTool, type WorkspacePermission } from '../runtime/chatWorkspace';
import { GITHUB_SKILL_TOOL_NAMES, hasCanvasRhinoSkillForTurn, isGithubSkillResourceTool, isGithubSkillTool } from '../skills/githubSkillTools';
import { getRhinoNativeTool, liveRhinoToolDefinitions, rhinoToolDefinitions } from '../../rhino/rhinoProtocol';
import { isDiscoveredComputerTool, isDiscoveredProjectRunner, isHarnessMcpTool, LOCAL_COMPUTER, validateHarnessLocalTool } from './chatHarnessTools';
import { CHAT_TASK_PLAN_TOOL } from './chatTaskPlan';
import { CHAT_TOOL_DEFINITIONS } from './chatToolDefinitions';
import { FORMA_MODEL, formaModelTool, formaWorkflow } from './chatFormaModel';
import { dshDrawerActions, isDshCanvasLinkAction } from './dshDrawerActions';
import { isDiscoveredDshPluginTool } from './dshInstalledPlugins';

export type DshProductToolDefinition = (typeof CHAT_TOOL_DEFINITIONS)[number];

/** Public names implemented by the fully wired Inspiration executor. Groups are conveniences,
 * not grants: a partial executor can supply individual names instead of enabling a group. */
export const DSH_PRODUCT_TOOL_GROUPS = {
  web: ['web_search', 'collect_web_images'],
  files: ['create_file', 'create_svg'],
  modeling: [FORMA_MODEL],
  prototypes: ['create_ui_prototype', 'get_ui_prototype', 'animate_ui_prototype'],
  layeredPsd: ['create_layered_psd'],
  assets: ['search_assets'],
  canvas: ['get_canvas_selection', 'add_to_canvas', 'create_canvas_generator'],
  media: ['generate_image', 'generate_image_variants', 'edit_image', 'batch_image_operation', 'generate_video',
    'interpolate_video', 'enhance_image', 'enhance_video', 'fuse_images'],
  workflows: ['derive_workflow', 'list_workflows', 'create_workflow', 'run_workflow'],
  agents: ['create_agent'],
  githubSkills: GITHUB_SKILL_TOOL_NAMES,
} as const;
const publicProductNames = new Set<string>(Object.values(DSH_PRODUCT_TOOL_GROUPS).flat());

export interface DshProductCatalogOptions {
  /** Actual executor for this turn, not the type of window displaying it. */
  executionSource: ChatExecutionSource;
  productProfile?: 'chat' | 'canvas';
  /** Resolved by the host, never taken from tool arguments. Planning can only narrow it. */
  permission: WorkspacePermission;
  planning?: boolean;
  /** Exact public product names backed by this executor, including any required approval UI. */
  capabilities?: Iterable<string>;
  /** Host capability or per-turn network restriction. Can only narrow the manifest. */
  webSearchAvailable?: boolean;
  /** From getHarnessLocalTools for this conversation. Omit if local dispatch is not wired. */
  localTools?: readonly DshProductToolDefinition[];
  /** From getRhinoTools on the bound turn only. Native names are checked against that conversation. */
  rhinoTools?: readonly DshProductToolDefinition[];
  conversationId?: string;
  /** Used only for a canvas Rhino turn's explicitly pinned skill resource reads. */
  messageId?: string;
  /** From discoverChatQuestion, only if the dedicated single-question turn handler is installed. */
  questionTool?: DshProductToolDefinition;
  /** From chatTaskPlanDefinition, only if conversation-scoped planning dispatch is installed. */
  taskPlanTool?: DshProductToolDefinition;
}

export function productToolInstructions(offered: ReadonlySet<string>) {
  return [
    'Choose tools by the user’s goal, conversation context and the schemas available in this turn. Answer directly when no tool is needed.',
    'Use writes only for the requested changes. Start a paid action only when the user explicitly requests that action; asking for advice, a plan or a prompt is not a request to run it. Ask if the scope is unclear.',
    'Tool availability is not authorization. Respect planning mode, workspace limits, sandbox, billing and required host approvals. A clarification or a task plan is not approval.',
    'Do not substitute another tool to bypass a restriction. Bound Rhino operations must pass the existing document, argument and geometry checks.',
    offered.has('enhance_image') && 'For an uploaded image that needs 高清化, upscaling or sharpening, search for enhance_image and pass its attachmentId when available.',
    offered.has(FORMA_MODEL) && formaWorkflow,
    'Use actual results to verify the requested deliverables. Do not repeat a successful write or paid action merely to get a receipt; report what is missing if it cannot be verified.',
    offered.has('web_search') && [
      'For web research, use verified page excerpts for claims. Search results without an excerpt are leads.',
      'When you need a known official source, pass its bare domain in web_search.sourceDomain. Search each official domain separately. Keep each scoped query to one focused topic and, when time matters, one representative year likely to find a relevant publication. Keep the full requested period for evaluating coverage and do not list all its years in the query.',
      'If a publisher verifies only part of the requested period, report those findings with the publisher, a link to the source, and the period it actually covers. State which requested years or data remain unverified and do not extrapolate into those gaps.',
    ].join('\n'),
  ].filter(Boolean).join('\n');
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function isToolDefinition(tool: DshProductToolDefinition | undefined): tool is DshProductToolDefinition {
  return tool?.type === 'function' && typeof tool.function?.name === 'string'
    && typeof tool.function.description === 'string' && isRecord(tool.function.parameters)
    && tool.function.parameters.type === 'object';
}

function hasListArgument(tool: DshProductToolDefinition | undefined, name: string, key: 'questions' | 'todos'): tool is DshProductToolDefinition {
  if (!isToolDefinition(tool) || tool.function.name !== name) return false;
  const properties = tool.function.parameters.properties;
  return isRecord(properties) && Object.keys(properties).length === 1 && isRecord(properties[key]) && properties[key].type === 'array';
}

const localOperations = {
  [FORMA_MODEL]: ['build', 'read'],
  local_project: ['list', 'read', 'mkdir', 'write', 'replace', 'insert', 'run', 'ssh'],
  desktop_control: ['get_capabilities', 'list_apps', 'list_windows', 'observe', 'list_actions', 'screenshot', 'focus', 'click', 'type', 'press_key'],
};

function scopedLocalTool(tool: DshProductToolDefinition, permission: WorkspacePermission, conversationId?: string): DshProductToolDefinition | undefined {
  const { name, parameters } = tool.function;
  if (!workspaceAllowsTool(name, undefined, permission)) return;
  if (isDiscoveredDshPluginTool(tool, conversationId)) {
    return permission === 'full' || !conversationId?.startsWith('canvas-chat-conversation-') ? tool : undefined;
  }
  // These are already-discovered, full-permission MCP delegates; never offer the management RPCs.
  if (isHarnessMcpTool(name)) return tool;
  if (name === LOCAL_COMPUTER) return permission === 'full' && isDiscoveredComputerTool(tool, conversationId) ? tool : undefined;
  if (name !== 'local_project' && name !== 'desktop_control') return;
  const properties = parameters.properties;
  if (!isRecord(properties) || !isRecord(properties.operation) || properties.operation.type !== 'string' || !Array.isArray(properties.operation.enum)) return;
  // Intersect rather than recreate: a limited/older executor can implement fewer operations.
  const discovered = new Set<unknown>(properties.operation.enum);
  const projectRun = isDiscoveredProjectRunner(tool, conversationId) && isRecord(properties.command) && properties.command.type === 'string';
  const operations = localOperations[name].filter(op => discovered.has(op) && (op !== 'run' || projectRun)
    && (op !== 'ssh' || (projectRun && isRecord(properties.ssh) && properties.ssh.type === 'object'))
    && workspaceAllowsTool(name, { operation: op }, permission));
  if (!operations.length) return;
  const fields = name === 'local_project'
    ? ['path', 'offset', 'version', ...(operations.includes('write') ? ['content'] : []),
      ...(operations.includes('replace') ? ['oldText'] : []),
      ...(operations.some(op => op === 'replace' || op === 'insert') ? ['newText'] : []),
      ...(operations.includes('insert') ? ['afterLine'] : []),
      ...(operations.some(op => op === 'run' || op === 'ssh') ? ['command', 'timeoutMs'] : []),
      ...(operations.includes('ssh') ? ['ssh'] : [])]
    : ['appId', 'windowId', 'elementId', 'maxElements', 'maxDepth', 'details', 'includeMenus', 'offset',
      ...(operations.includes('click') ? ['x', 'y'] : []),
      ...(operations.includes('type') ? ['text'] : []), ...(operations.includes('press_key') ? ['key', 'modifiers'] : [])];
  return { type: 'function', function: {
    name, description: name === 'local_project'
      ? 'Use absolute paths or paths relative to the session working directory. DSH enforces the selected execution scope. Before editing, read the file and pass its version. Use nextOffset and the same version to continue reading.'
        + (operations.includes('run') ? ' Use the exact PowerShell command for run.' : '')
        + (operations.includes('ssh') ? ' For an authorized non-interactive SSH command prefer operation ssh. Pass connection settings in ssh and the command to run on the remote host in command. Reuse the configured SSH alias, identity and trusted host key. Use the filenames as arguments without reading private key contents. The host can try alternate local routes only after a verified pre-authentication transport failure. Use the actual exit code and output, and never repeat a remote command whose outcome is uncertain.' : '')
      : 'Use exact app, window and element IDs from discovery; never substitute the foreground window. After per-application authorization, use observe for the native accessibility tree and screenshot for an image of that window. Both can work in the background. Screen coordinates use window-local native pixels, not a resized model image. Input requires Full access and a foreground window; never replay uncertain input.',
    parameters: { ...parameters, additionalProperties: false, properties: {
      operation: { ...properties.operation, enum: operations },
      ...Object.fromEntries(fields.filter(key => Object.prototype.hasOwnProperty.call(properties, key)).map(key => [key, properties[key]])),
    } },
  } };
}

/** Discovery only: no I/O, executor, approval token, forced tool choice, or user-text router.
 * On dispatch, match the offered name/operation, re-read the current workspace policy and use
 * the existing product router. Discovery does not authorize a write, expenditure, or Rhino call. */
export function buildDshProductToolCatalog(options: DshProductCatalogOptions): DshProductToolDefinition[] {
  const { executionSource, conversationId, messageId } = options;
  if (executionSource !== 'desktop' && executionSource !== 'rhino') return [];
  const permission = options.planning ? 'read_only' : options.permission;
  if (permission !== 'read_only' && permission !== 'workspace' && permission !== 'full') return [];
  const capabilities = new Set(options.capabilities);
  const tools = new Map<string, DshProductToolDefinition>();
  const add = (tool: DshProductToolDefinition) => {
    if (tool.function.name === 'web_search' && (options.webSearchAvailable === false || !capabilities.has('web_search'))) return;
    if (!tools.has(tool.function.name)) tools.set(tool.function.name, tool);
  };
  for (const tool of CHAT_TOOL_DEFINITIONS) {
    const name = tool.function.name;
    if (!publicProductNames.has(name) || !capabilities.has(name) || !workspaceAllowsTool(name, undefined, permission)) continue;
    if (executionSource === 'rhino') {
      if (['create_layered_psd', 'derive_workflow', 'collect_web_images'].includes(name)) continue;
      if (isGithubSkillTool(name) && !(isGithubSkillResourceTool(name) && conversationId && messageId
        && hasCanvasRhinoSkillForTurn(conversationId, messageId))) continue;
    }
    add(tool);
  }
  if (executionSource === 'desktop') {
    if (conversationId && (options.productProfile === 'chat' || options.productProfile === 'canvas') && capabilities.has(FORMA_MODEL)) {
      add(formaModelTool(permission === 'read_only'));
    }
    for (const tool of options.localTools ?? []) {
      if (!isToolDefinition(tool)) continue;
      const scoped = scopedLocalTool(tool, permission, conversationId);
      if (scoped) add(scoped);
    }
    if (hasListArgument(options.taskPlanTool, CHAT_TASK_PLAN_TOOL, 'todos')
      && workspaceAllowsTool(CHAT_TASK_PLAN_TOOL, undefined, permission)) add(options.taskPlanTool);
    // As in openChatQuestionTurn, this is a read-only clarification outside workspace execution,
    // including in planning mode. Its dedicated handler must reject sibling calls and never grant approval.
    if (hasListArgument(options.questionTool, ASK_USER_QUESTION, 'questions')) add(options.questionTool);
  } else if (conversationId) {
    const readTools = getRhinoNativeTool('rhino_native_headless_build', conversationId)
      ? rhinoToolDefinitions : [...liveRhinoToolDefinitions, ...rhinoToolDefinitions];
    for (const extra of options.rhinoTools ?? []) {
      if (!isToolDefinition(extra)) continue;
      const name = extra.function.name;
      if (!workspaceAllowsTool(name, undefined, permission)) continue;
      const readTool = readTools.find(tool => tool.function.name === name &&
        (tool.function.parameters === extra.function.parameters || JSON.stringify(tool.function.parameters) === JSON.stringify(extra.function.parameters)));
      const native = name.startsWith('rhino_native_') ? getRhinoNativeTool(name, conversationId) : undefined;
      const canonical = readTool ?? (native && { type: 'function' as const, function: {
        name, description: native.description, parameters: native.inputSchema,
      } });
      // Never replace a differently scoped or stale schema with a wider live one. getRhinoTools
      // normally supplies this same schema instance; serialized copies of it also work.
      if (canonical && (canonical.function.parameters === extra.function.parameters
        || JSON.stringify(canonical.function.parameters) === JSON.stringify(extra.function.parameters))) add(canonical);
    }
  }
  // A per-turn caller may further restrict a schema; never hand it shared mutable definitions.
  return structuredClone([...tools.values()]);
}

/** Rejection check for dispatchers, not an execution/approval decision. In particular a local
 * tool name alone cannot admit an operation absent from its per-turn schema. The existing
 * router, live workspace policy and all argument/approval/Rhino validators still run next. */
export function assertDshToolCallOffered(tools: readonly DshProductToolDefinition[], name: string, args: unknown): void {
  const offered = tools.find(tool => tool.function.name === name);
  if (!offered || !isRecord(args)) throw new Error('DSH 未提供该工具，或工具参数不是对象。');
  if (name === LOCAL_COMPUTER) { validateHarnessLocalTool(name, args); return; }
  if (name !== 'local_project' && name !== 'desktop_control' && name !== FORMA_MODEL) return;
  const properties = offered.function.parameters.properties;
  if (typeof args.operation !== 'string' || !localOperations[name].includes(args.operation) || !isRecord(properties)
    || !isRecord(properties.operation) || !Array.isArray(properties.operation.enum) || !properties.operation.enum.includes(args.operation)
    || Object.keys(args).some(key => !Object.prototype.hasOwnProperty.call(properties, key))) {
    throw new Error('DSH 本轮未提供该工具操作。');
  }
  if (name === 'local_project') validateHarnessLocalTool(name, args);
}

export interface DshProductRegistryOptions extends Omit<DshProductCatalogOptions, 'rhinoTools' | 'taskPlanTool'> {
  conversationId: string;
  additionalTools?: readonly DshProductToolDefinition[];
  planTool?: DshProductToolDefinition;
  githubSkillsEnabled?: boolean;
  desktopFileToolsEnabled?: boolean;
  drawerActionsEnabled?: boolean;
  canvasTargetAvailable?: boolean;
  hasPrototypeArtifact?: boolean;
}

/** Adapter for ChatHost's Inspiration executor. The default manifest below describes that
 * concrete executor, not every DSH session. Other executors must supply their implemented
 * names (an empty list for none). Feature flags only narrow the manifest. */
export function buildDshProductRegistry(options: DshProductRegistryOptions): { tools: DshProductToolDefinition[]; instructions: string } {
  const capabilities = [...(options.capabilities ?? publicProductNames)].filter(name => {
    if (isGithubSkillTool(name)) {
      if (!options.githubSkillsEnabled) return false;
      // Chat can source a package for a canvas. Project Skill loading uses the official tool.
      return options.productProfile !== 'chat' || ['search_github_skills', 'inspect_github_skill', 'install_github_skill'].includes(name);
    }
    if (name === 'create_svg' || name === 'create_layered_psd') return options.desktopFileToolsEnabled === true;
    if (name === 'get_ui_prototype' || name === 'animate_ui_prototype') return options.hasPrototypeArtifact === true;
    return true;
  });
  const tools = buildDshProductToolCatalog({ ...options, capabilities, rhinoTools: options.additionalTools, taskPlanTool: options.planTool });
  if (options.drawerActionsEnabled && options.executionSource === 'desktop') {
    const permission = options.planning ? 'read_only' : options.permission;
    tools.push(...structuredClone(dshDrawerActions.filter(tool => (
      (!isDshCanvasLinkAction(tool.function.name) || options.canvasTargetAvailable)
      && workspaceAllowsTool(tool.function.name, undefined, permission)
    ))));
  }
  return {
    tools,
    instructions: productToolInstructions(new Set(tools.map(tool => tool.function.name))),
  };
}
