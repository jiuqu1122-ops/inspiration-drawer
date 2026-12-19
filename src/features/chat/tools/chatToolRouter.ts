import { ToolInputIssue } from '../../toolInputIssue';
import { ASK_USER_QUESTION } from '../interaction/chatInteraction';
import { workspaceAllowsTool, type WorkspacePermission } from '../runtime/chatWorkspace';
import { validateSvgToolArguments } from './chatSvgTool';
import { proposeLayeredPsd } from './chatLayeredPsd';
import { isGithubSkillTool, mayUseGithubSkillTool, validateGithubSkillTool } from '../skills/githubSkillTools';
import { parsePrototype } from '../prototypes/prototypeSchema';
import { assertGeometryCorrection } from '../../rhino/rhinoGeometryRecovery';
import { assertRhinoScriptPreflight } from '../../rhino/rhinoRuntime';
import { awaitingDraftAppend } from '../../rhino/rhinoOfficialClient';
import { resolveRhinoInputs } from '../../rhino/rhinoOfficialInputs';
import { inspectRhinoRepairScript } from '../../../../src-tauri/harness-host/features/rhino-native-repair-plan.mjs';
import { assertSafePlanarRoute, SAFE_PROFILE_TOOL } from '../../rhino/rhinoSafeModeling';
import { RhinoNativeArgumentError } from '../../rhino/rhinoArgumentRecovery';
import { evaluateLegacyActionPermission } from '../../appAgent/commands/permissionGate';
import type { LegacyAgentAction } from '../../appAgent/commands/commandTypes';
import type { ChatToolExecutionContext, ChatToolExecutor } from '../model/chatTypes';
import { compactChatToolResult } from './chatToolResult';
import { executeFormaModel, explicitlyRequestsForma, FORMA_MODEL } from './chatFormaModel';
import { defersVisualGeneration, isImagePromptTextRequest } from '../context/chatVisualIntent';
import { isChatAgentCreationFollowup, isChatAgentCreationRequest, shouldComposeImageVariants, shouldUseIndependentImageVariants } from './chatToolDefinitions';
import { normalizeImageVariants } from './imageVariantNormalization';
import { normalizeChatToolName } from './chatToolNames';
import { isCanvasChatImageCall, isChatImageCreationTool } from './canvasImageApproval';
import { getRhinoNativeTool, isRhinoNativeTool, isRhinoReadTool } from '../../rhino/rhinoProtocol';
import { validateRhinoNativeArguments } from '../../rhino/rhinoWorkflow';
import { canUseHarnessLocalTools, executeHarnessLocalTool, isHarnessLocalTool, LOCAL_COMPUTER, validateHarnessLocalTool } from './chatHarnessTools';
import { CHAT_TASK_PLAN_TOOL, updateChatTaskPlan } from './chatTaskPlan';
import { drawerActionPermission, isDshDrawerAction } from './dshDrawerActions';
import { invokeDshInstalledPluginTool, isDshInstalledPluginTool, isDshPluginManagementTool, type PluginRunProposal } from './dshInstalledPlugins';
import { collectChatDocumentAttachments, READ_CHAT_ATTACHMENT, readChatAttachmentBatch } from '../attachments/chatAttachmentPages';
import { agentKnowledgeAttachmentIntent, resolveAgentKnowledgeAttachments } from '../skills/chatAgentKnowledge';
import { CREATE_DSH_PLUGIN, checkPluginFileImport, directPluginDraftIntent, getChatPluginDraftWorkspace, prepareChatPluginDraft, validateChatPluginDraft } from './chatPluginDraft';
import { APPLY_DRAWER_THEME } from './chatDrawerAdaptation';
import { applyDrawerTheme, parseDrawerTheme } from '../../drawer/drawerVisualStyle';
import { defaultAutomationTimeZone, describeAutomation, listAutomation, saveAutomation } from '../../drawer/drawerAutomation';
import { parseAutomationProposal, SCHEDULE_CREATE, SCHEDULE_LIST } from './chatAutomation';

const SUPPORTED_TOOLS = new Set([
  'create_svg', 'animate_ui_prototype', 'get_ui_prototype', 'create_ui_prototype', 'web_search', 'web_fetch', 'create_file', 'create_agent', 'get_canvas_selection', 'get_canvas_selected_shapes', 'search_assets', 'generate_image', 'generate_image_variants', 'edit_image', 'generate_video',
  'interpolate_video', 'enhance_image', 'enhance_video', 'fuse_images',
  'batch_image_operation', 'add_to_canvas', 'create_canvas_generator', 'create_workflow', 'derive_workflow', 'collect_web_images', 'list_workflows', 'run_workflow',
]);

const CANVAS_MEDIA_TOOLS = new Set([
  'generate_image',
  'generate_image_variants',
  'edit_image',
  'generate_video',
  'interpolate_video',
  'enhance_image',
  'enhance_video',
  'fuse_images',
  'batch_image_operation',
]);

const permissionActionForChatTool = (name: string, args: Record<string, unknown>): LegacyAgentAction => {
  if (name === 'create_agent') return { tool: name, arguments: args };
  if (name === 'create_svg' || name === 'animate_ui_prototype' || name === 'get_ui_prototype' || name === 'create_ui_prototype' || name === 'web_search' || name === 'web_fetch' || name === 'create_file' || name === 'get_canvas_selection' || name === 'get_canvas_selected_shapes' || name === 'search_assets' || name === 'list_workflows') {
    return { tool: name === 'search_assets' ? 'drawer_search_inspirations' : 'app_get_context', arguments: args };
  }
  if (name === 'run_workflow') return { tool: 'canvas_run_workflow', arguments: args };
  if (name === 'collect_web_images') return { tool: 'drawer_manage', arguments: { action: 'add_web_image' } };
  if (name === 'derive_workflow' || name === 'create_workflow') return { tool: 'canvas_create_workflow', arguments: { ...args, autoRun: false } };
  const mediaToolType = name === 'interpolate_video'
    ? 'frame-interpolation'
    : name === 'enhance_image'
      ? 'image-enhancement'
      : name === 'enhance_video'
        ? 'video-enhancement'
        : name === 'fuse_images'
          ? 'image-fusion'
          : '';
  if (mediaToolType) {
    return { tool: 'canvas_create_media_tool', arguments: { ...args, toolType: mediaToolType, autoRun: true } };
  }
  if (name === 'generate_image' || name === 'generate_image_variants' || name === 'edit_image' || name === 'generate_video' || name === 'batch_image_operation') {
    return { tool: 'canvas_create_generator', arguments: { ...args, autoRun: true } };
  }
  if (name === 'add_to_canvas') return { tool: 'drawer_manage', arguments: { ...args, action: 'add_items_to_canvas' } };
  return { tool: 'canvas_create_generator', arguments: { ...args, autoRun: false } };
};

export const routeChatToolCall = async (input: {
  name: string;
  args: Record<string, unknown>;
  context: ChatToolExecutionContext;
  executor: ChatToolExecutor;
  approvalMode?: 'ask' | 'auto';
  workspacePermission?: WorkspacePermission;
  approved?: boolean;
  approvePreparedPlugin?: (proposal: PluginRunProposal) => Promise<boolean>;
  onExecuting?: () => void | Promise<void>;
  openInteraction?: (args: Record<string, unknown>) => Promise<void>;
}) => {
  const name = normalizeChatToolName(input.name);
  if (name === FORMA_MODEL) {
    const { context, workspacePermission } = input;
    if (!explicitlyRequestsForma(context.userText)) throw new ToolInputIssue('本轮用户未指定使用 Forma，未调用该引擎。');
    if (context.executionSource !== 'desktop' || !['chat', 'canvas'].includes(context.productProfile ?? '')
      || !context.conversationId || !workspaceAllowsTool(name, input.args, workspacePermission ?? 'read_only')) {
      throw new ToolInputIssue('当前会话或工作区权限不允许此建模操作。');
    }
    await input.onExecuting?.();
    context.signal?.throwIfAborted();
    const result = await executeFormaModel(context.conversationId, input.args);
    return { requiresApproval: false, permission: { riskLevel: input.args.operation === 'read' ? 'read' as const : 'safe_write' as const,
      requiresConfirmation: false, reasons: ['conversation-model'] }, result };
  }
  if (name === SCHEDULE_CREATE || name === SCHEDULE_LIST) {
    const { context, workspacePermission, approved } = input;
    if (context.executionSource !== 'desktop' || context.productProfile !== 'chat') throw new ToolInputIssue('请在桌面主聊天中管理自动化。');
    if (name === SCHEDULE_LIST) {
      const permission = { riskLevel: 'read' as const, requiresConfirmation: false, reasons: [] };
      if (input.args.clockOnly === true) return { requiresApproval: false, permission, result: { now: new Date().toISOString(), timeZone: defaultAutomationTimeZone() } };
      const { tasks } = await listAutomation();
      return { requiresApproval: false, permission,
        result: { tasks: tasks.map(({ id, status, nextAt, spec }) => ({ id, status, nextAt, title: spec.title, timing: describeAutomation(spec) })) } };
    }
    if (!context.toolCallId || !['workspace', 'full'].includes(workspacePermission ?? '')) throw new ToolInputIssue('当前对话只能查看自动化。');
    const spec = parseAutomationProposal(input.args, context.conversationId);
    const permission = { riskLevel: 'safe_write' as const, requiresConfirmation: workspacePermission !== 'full', reasons: ['scheduled-wallet-chat'] };
    if (permission.requiresConfirmation && !approved) return { requiresApproval: true, permission, proposal: { automation: spec, timing: describeAutomation(spec) } };
    await input.onExecuting?.();
    context.signal?.throwIfAborted();
    return { requiresApproval: false, permission, result: await saveAutomation(spec) };
  }
  if (name === APPLY_DRAWER_THEME) {
    const { context, workspacePermission, approved } = input;
    if (context.executionSource !== 'desktop' || context.productProfile !== 'chat' || !context.toolCallId
      || !['workspace', 'full'].includes(workspacePermission ?? '')) throw new ToolInputIssue('请在可修改的桌面主聊天中应用原生主题。');
    const theme = parseDrawerTheme(input.args);
    const permission = { riskLevel: 'safe_write' as const, requiresConfirmation: workspacePermission !== 'full', reasons: ['native-drawer-theme'] };
    if (permission.requiresConfirmation && !approved) return { requiresApproval: true, permission, proposal: { drawerTheme: theme } };
    await input.onExecuting?.();
    context.signal?.throwIfAborted();
    const saved = applyDrawerTheme(theme);
    return { requiresApproval: false, permission, result: { applied: true, themeId: saved.id, name: saved.name,
      targets: saved.targets, ...(saved.layout && { layout: saved.layout }), ...(saved.texture && { texture: saved.texture }),
      settings: '设置 → 外观 → 界面风格' } };
  }
  if (name === CREATE_DSH_PLUGIN) {
    const { context, workspacePermission, approved } = input;
    if (context.executionSource !== 'desktop' || context.productProfile !== 'chat' || !context.toolCallId
      || !['workspace', 'full'].includes(workspacePermission ?? '')) {
      throw new ToolInputIssue('请在拥有写入权限的主聊天中创建灵感抽屉插件。');
    }
    const draft = validateChatPluginDraft(input.args);
    checkPluginFileImport(draft, context.userText);
    if (context.recentMessages.some(message => message.id === context.messageId
      && message.toolCalls.some(call => call.toolName === name && call.status === 'completed'))) {
      throw new ToolInputIssue('本轮插件包已保存，请查看已有结果。');
    }
    const direct = workspacePermission === 'full' && !approved;
    const intent = direct && directPluginDraftIntent(context, draft);
    if (direct && !intent) throw new ToolInputIssue('本次请求没有明确要求创建并保存灵感抽屉插件。请按用户原意处理，不要创建插件包。');
    const project = await getChatPluginDraftWorkspace(context.conversationId);
    if (!project) throw new Error('无法定位插件保存目录。');
    const permission = { riskLevel: 'safe_write' as const, requiresConfirmation: !direct, reasons: ['plugin-draft-workspace'] };
    if (!approved) {
      await prepareChatPluginDraft(draft, project, context);
      if (!direct) return { requiresApproval: true, permission, proposal: { pluginDraftRoot: project } };
    } else if (context.approvedPluginDraftRoot !== project) {
      throw new ToolInputIssue('工作区已切换，请在目标工作区重新创建插件。');
    }
    context.signal?.throwIfAborted();
    await input.onExecuting?.();
    return { requiresApproval: false, permission, result: await input.executor(name, draft, direct
      ? { ...context, workspacePermission, preparedPluginDraftRoot: project, installPluginDraft: intent === 'install' } : context) };
  }
  if (name === READ_CHAT_ATTACHMENT) {
    const { executionSource, conversationId } = input.context;
    if ((executionSource !== 'desktop' && executionSource !== 'rhino') || !conversationId) {
      throw new ToolInputIssue('附件只能在所属的对话中读取。');
    }
    const permission = { riskLevel: 'read' as const, requiresConfirmation: false, reasons: [] };
    await input.onExecuting?.();
    return { requiresApproval: false, permission, result: await readChatAttachmentBatch(
      conversationId, input.args, input.context.recentMessages, input.context.signal,
    ) };
  }
  if (isDshDrawerAction(name)) {
    if (input.context.executionSource !== 'desktop') throw new ToolInputIssue('该操作仅在抽屉或画布聊天中提供。');
    const permission = drawerActionPermission(name, input.args, input.workspacePermission ?? 'read_only', input.context.userText, input.approvalMode, input.context);
    if (permission.requiresConfirmation && !input.approved) return { requiresApproval: true, permission };
    await input.onExecuting?.();
    return { requiresApproval: false, permission, result: await input.executor(name, input.args, input.context) };
  }
  if (name === ASK_USER_QUESTION) {
    const { executionSource } = input.context;
    if (!input.openInteraction || (executionSource !== 'desktop' && executionSource !== 'rhino') || !input.context.conversationId
      || !input.context.messageId || !input.context.toolCallId || input.approved || !input.args
      || Object.keys(input.args).some(key => key !== 'questions') || !Array.isArray(input.args.questions)) {
      throw new Error('澄清只能在所属会话的独立提问中打开，不能作为批准或工具执行入口。');
    }
    await input.openInteraction(input.args);
    return { requiresApproval: false, permission: { riskLevel: 'read' as const, requiresConfirmation: false, reasons: ['clarification-only'] } };
  }
  if (name === CHAT_TASK_PLAN_TOOL) {
    const result = await updateChatTaskPlan(input.args, input.context, input.onExecuting);
    return { requiresApproval: false, permission: { riskLevel: 'read' as const, requiresConfirmation: false, reasons: [] }, result };
  }
  if (isDshInstalledPluginTool(name)) {
    const workspaceChat = input.workspacePermission === 'workspace' && input.context.productProfile === 'chat'
      && !isDshPluginManagementTool(name);
    if (input.context.executionSource !== 'desktop' || (input.workspacePermission !== 'full' && !workspaceChat)) {
      throw new ToolInputIssue('当前会话权限不允许调用这个插件工具。');
    }
    const direct = input.workspacePermission === 'full';
    const permission = { riskLevel: 'safe_write' as const, requiresConfirmation: !direct, reasons: ['native-dsh-plugin-tool'] };
    if (input.approved !== true) {
      const receipt = await invokeDshInstalledPluginTool(name, input.args, input.context, false) as
        { prepared?: boolean; bundle?: string; tool?: string } | null;
      if (!receipt?.prepared) throw new Error('未能准备本次插件调用。');
      const proposal = receipt.bundle && receipt.tool ? { pluginBundle: receipt.bundle, pluginTool: receipt.tool } : undefined;
      if (!direct && (isDshPluginManagementTool(name) || !proposal || !(await input.approvePreparedPlugin?.(proposal)))) {
        return { requiresApproval: true, permission, ...(proposal ? { proposal } : {}) };
      }
    }
    await input.onExecuting?.();
    return { requiresApproval: false, permission, result: compactChatToolResult(name,
      await invokeDshInstalledPluginTool(name, input.args, input.context, true)) };
  }
  if (isHarnessLocalTool(name)) {
    if (!canUseHarnessLocalTools(input.context.executionSource)) throw new ToolInputIssue('请在灵感抽屉桌面会话中使用本地工具。');
    if (name === LOCAL_COMPUTER && (input.workspacePermission !== 'full' || !input.context.conversationId?.startsWith('chat-conversation-'))) {
      throw new ToolInputIssue('请在拥有完全权限的主聊天中使用本机工具。');
    }
    const scope = input.workspacePermission ?? 'read_only';
    if (!workspaceAllowsTool(name, input.args, scope)) {
      throw new ToolInputIssue('当前 DSH 执行范围不允许此操作。');
    }
    const readOnly = validateHarnessLocalTool(name, input.args);
    // The native command rechecks the live session and selects the DSH sandbox.
    const permission = { riskLevel: readOnly ? 'read' as const : 'safe_write' as const, requiresConfirmation: false, reasons: ['local-harness'] };
    await input.onExecuting?.();
    return { requiresApproval: false, permission, result: await executeHarnessLocalTool(name, input.args, input.context) };
  }
  if (name === 'create_layered_psd') {
    if (input.context.executionSource !== 'desktop') throw new ToolInputIssue('请在桌面 Chat 使用图层拆分。');
    if (!['workspace', 'full'].includes(input.workspacePermission ?? 'read_only')) throw new ToolInputIssue('当前会话仅允许查看，不能拆分图层。');
    const permission = { riskLevel: 'safe_write' as const, requiresConfirmation: false, reasons: ['layer-split'] };
    const plan = input.approved === true ? input.context.approvedLayeredPsd : await proposeLayeredPsd(input.args, input.context);
    if (!plan) throw new Error('未找到图层拆分方案。');
    await input.onExecuting?.();
    return { requiresApproval: false, permission, result: await input.executor(name, input.args, { ...input.context, approvedLayeredPsd: plan }) };
  }
  if(name==='create_svg')validateSvgToolArguments(input.args);
  if (isChatImageCreationTool(name) && isImagePromptTextRequest(input.context.userText)) {
    throw new Error('The user requested image-prompt text, not image generation. Return the prompt as text unless a separate image-render request is present.');
  }
  if (name === 'create_agent') {
    if (input.workspacePermission === 'read_only') throw new ToolInputIssue('只读或计划模式不能保存智能体。');
    if (!isChatAgentCreationRequest(input.context.userText)
      && !isChatAgentCreationFollowup(input.context.recentMessages, input.context.userText)) {
      throw new ToolInputIssue('用户本轮没有要求新建智能体；提到已有或已完成的智能体只是背景。不要保存新智能体，请根据用户实际请求选择工具，例如制作封面或生成图片。');
    }
    if (input.context.recentMessages.some(message => message.id === input.context.messageId
      && message.toolCalls.some(call => call.toolName === 'create_agent' && call.status === 'completed'))) {
      throw new ToolInputIssue('本轮智能体创建已完成，不要重复保存；继续处理用户尚未完成的其他需求。');
    }
  }
  if (isGithubSkillTool(name)) {
    if (!mayUseGithubSkillTool(name, input.args, input.context)) throw new ToolInputIssue('GitHub Skills 仅支持桌面 Chat；画布建模仅可读取本轮选用的已安装技能资料。');
    validateGithubSkillTool(name, input.args);
    const writes = name === 'install_github_skill';
    const permission = { riskLevel: writes ? 'safe_write' as const : 'read' as const,
      requiresConfirmation: writes && input.workspacePermission !== 'full', reasons: [writes ? 'native-snapshot-bound-installation' : 'skills-package-read-only'] };
    await input.onExecuting?.();
    return { requiresApproval: false, result: compactChatToolResult(name, await input.executor(name, input.args,
      { ...input.context, workspacePermission: input.workspacePermission })), permission };
  }
  const rhinoTool = isRhinoReadTool(name) || isRhinoNativeTool(name, input.context.conversationId);
  if (rhinoTool && input.context.executionSource !== 'rhino') throw new Error('Rhino MCP tools require Rhino plugin mode or a bound canvas modeling turn.');
  if (!SUPPORTED_TOOLS.has(name) && !rhinoTool) throw new Error(`???? Chat ???${input.name}`);
  if (isRhinoNativeTool(name, input.context.conversationId)) {
    const native = getRhinoNativeTool(name, input.context.conversationId)!;
    const nativeArgs = resolveRhinoInputs(native, input.args);
    assertSafePlanarRoute(name, nativeArgs, isRhinoNativeTool(SAFE_PROFILE_TOOL, input.context.conversationId), input.context.userText);
    if (name === SAFE_PROFILE_TOOL) assertGeometryCorrection(input.args, input.context.recentMessages.flatMap(message => message.id === input.context.messageId ? message.toolCalls : []).filter(call => call.status !== 'running' && call.status !== 'pending'));
    if (native.transport === 'official-mcp' && name === 'rhino_native_run_python'
      && awaitingDraftAppend(input.context.conversationId, input.context.messageId)) {
      // The append interpreter supplies rg and math and rejects import statements.
      const invalid = inspectRhinoRepairScript(nativeArgs.script);
      if (invalid) throw new RhinoNativeArgumentError(invalid);
    } else assertRhinoScriptPreflight(name, nativeArgs);
    const validation = validateRhinoNativeArguments(native, nativeArgs);
    if (!validation.valid) throw new RhinoNativeArgumentError(validation.message);
    const permission = {
      riskLevel: native.readOnly ? 'read' : native.destructive ? 'destructive' : 'safe_write',
      // Native calls run directly after the host binds an explicit modeling turn.
      requiresConfirmation: false,
      reasons: [native.readOnly ? 'rhino-read-only' : 'rhino-native-document-change'],
    } as const;
    await input.onExecuting?.();
    return { requiresApproval: false, result: await input.executor(name, nativeArgs, input.context), permission };
  }
  if (isRhinoReadTool(name)) {
    await input.onExecuting?.();
    const permission = evaluateLegacyActionPermission({ tool: 'app_get_context', arguments: input.args }, { userText: input.context.userText, approvalMode: input.approvalMode });
    return { requiresApproval: false, result: await input.executor(name, input.args, input.context), permission };
  }
  if ((name === 'generate_image' || name === 'edit_image' || name === 'generate_video') && !String(input.args.prompt || '').trim()) {
    throw new ToolInputIssue('生成提示词不能为空');
  }
  if (name === 'generate_image' && Number(input.args.count) > 1
    && shouldUseIndependentImageVariants(input.context.userText)) {
    throw new ToolInputIssue('用户要求的是多个语义不同且独立出图的方案；请改用 generate_image_variants，为每个方案提供独立 prompt，并让每个任务只生成一张图。');
  }
  if (name === 'generate_image' && shouldComposeImageVariants(input.context.userText)) {
    input.args.count = 1;
  }
  if (name === 'generate_image_variants') {
    if (shouldComposeImageVariants(input.context.userText)) {
      throw new ToolInputIssue('用户明确要求把多个方案放在同一张图中；请改用 generate_image，使用一个包含同图布局的 prompt，并设置 count=1。');
    }
    const variants = normalizeImageVariants(input.args.variants);
    if (variants.length < 2) throw new ToolInputIssue('独立方案生图至少需要两个包含名称和提示词的 variants');
    input.args.variants = variants;
  }
  if (name === 'batch_image_operation') {
    if (!String(input.args.instruction || '').trim()) throw new ToolInputIssue('批量图片任务 instruction 不能为空');
    if (String(input.args.mode || 'one_per_image') !== 'one_per_image') {
      throw new ToolInputIssue('批量图片任务仅支持 one_per_image 模式');
    }
  }
  if (name === 'search_assets' && !String(input.args.query || '').trim()) throw new ToolInputIssue('素材搜索词不能为空');
  if (name === 'create_ui_prototype') input.args.prototype = parsePrototype(input.args.prototype);
  if (name === 'create_file' && (!String(input.args.fileName || '').trim() || !String(input.args.format || '').trim())) {
    throw new ToolInputIssue('生成文件需要文件名和格式');
  }
  if (name === 'create_agent' && (
    !String(input.args.name || '').trim()
    || !String(input.args.description || '').trim()
    || !String(input.args.instructions || '').trim()
    || !Array.isArray(input.args.triggers)
    || input.args.triggers.length === 0
    || !input.args.triggers.every(value => typeof value === 'string' && value.trim())
  )) {
    throw new ToolInputIssue('创建智能体需要名称、适用场景、触发关键词和技能指令');
  }
  let executionArgs = input.args;
  if (name === 'create_agent') {
    const files = resolveAgentKnowledgeAttachments(input.args.knowledgeAttachmentIds, input.context);
    const intent = agentKnowledgeAttachmentIntent(input.context.userText);
    if (files.length && input.workspacePermission === 'full') {
      // Full permission removes a prompt, but does not make temporary source
      // material part of the agent's permanent knowledge base. A generic
      // request for "the attachments" cannot silently include older uploads.
      const { knowledgeAttachmentIds: _temporary, ...withoutKnowledge } = input.args;
      const { conversationId, recentMessages, userText } = input.context;
      const uploads = recentMessages.filter(m => m.role === 'user' && m.conversationId === conversationId);
      const latest = collectChatDocumentAttachments(uploads.slice(-1));
      const named = collectChatDocumentAttachments(uploads).filter(f => userText.includes(f.fileName));
      const scope = named.length ? named : /附件|文档|这(?:份|个)文件|attachments?|documents?|this file/iu.test(userText) ? latest : [];
      const permitted = intent === 'include' ? files.filter(file => scope.some(item => item.attachmentId === file.attachmentId)) : [];
      executionArgs = permitted.length
        ? { ...withoutKnowledge, knowledgeAttachmentIds: permitted.map(file => file.attachmentId) } : withoutKnowledge;
    } else if (files.length && intent === 'exclude') {
      throw new ToolInputIssue('用户要求不保存知识库，请移除附件参数后再创建。');
    } else if (files.length && input.approved !== true && intent !== 'include') {
      return { requiresApproval: true, proposal: { knowledgeFiles: files.map(file => file.fileName) },
        permission: { riskLevel: 'safe_write' as const, requiresConfirmation: true, reasons: ['persistent-agent-knowledge'] } };
    }
    if (executionArgs.activate && /(?:不要|先不|暂不|别|无需|不用).{0,6}(?:启用|切换|使用)|\b(?:do not|don't|without)\s+(?:activate|enable|use)/iu.test(input.context.userText)) {
      executionArgs = { ...executionArgs, activate: false };
    }
  }
  if (name === 'create_workflow' && (
    !String(input.args.label || '').trim()
    || !Array.isArray(input.args.steps)
    || input.args.steps.length === 0
  )) {
    throw new ToolInputIssue('创建工作流需要名称和步骤');
  }
  const permission = evaluateLegacyActionPermission(permissionActionForChatTool(name, input.args), {
    userText: input.context.userText,
    approvalMode: input.approvalMode,
  });
  const canvasAction = CANVAS_MEDIA_TOOLS.has(name) || ['add_to_canvas', 'create_canvas_generator', 'create_workflow', 'derive_workflow', 'run_workflow'].includes(name);
  if (canvasAction && input.context.executionSource === 'desktop') {
    if (input.workspacePermission === 'read_only') throw new ToolInputIssue('当前会话仅允许查看画布。');
    const canvasImage = isCanvasChatImageCall(name, input.context);
    if (canvasImage && defersVisualGeneration(input.context.userText)) throw new ToolInputIssue('用户要求暂缓出图或仅提供文字说明。');
    const meteredExecution = CANVAS_MEDIA_TOOLS.has(name) || name === 'run_workflow';
    permission.requiresConfirmation = input.workspacePermission !== 'full' && !meteredExecution;
  } else if (CANVAS_MEDIA_TOOLS.has(name)) {
    permission.requiresConfirmation = false;
  }
  const requiresConfirmation = permission.requiresConfirmation;
  if (requiresConfirmation && input.approved !== true) {
    return { requiresApproval: true, permission };
  }
  await input.onExecuting?.();
  const result = await input.executor(name, executionArgs, input.context);
  return { requiresApproval: false, result: compactChatToolResult(name, result), permission };
};
