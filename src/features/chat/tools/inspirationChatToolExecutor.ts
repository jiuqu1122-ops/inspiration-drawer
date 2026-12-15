import { processChatMediaAttachment } from './processChatMediaAttachment';
import { withChatImageSlot, executeChatImageOutputs } from './chatImageOutputOperation';
import { validateSvgToolArguments, svgCreationFailure } from './chatSvgTool';
import { collectChatHtmlArtifacts } from '../html/chatHtmlArtifacts';
import { applyPrototypeMotions } from '../prototypes/prototypeMotion';
import { executeGithubSkillTool, isGithubSkillTool } from '../skills/githubSkillTools';
import { createPrototypePackage } from '../prototypes/prototypePackage';
import { parsePrototype } from '../prototypes/prototypeSchema';
import { canUseCanvasItemAsFrameInterpolationVideoInput, canUseCanvasItemAsImageEnhancementInput, canUseCanvasItemAsVideoEnhancementInput } from '../../../utils/canvasItemSelectors';
import type { CanvasImageItem } from '../../canvasModel';
import { getGeneratedMediaFromToolCall, parseChatToolResult, type ChatGeneratedMedia, type ChatToolExecutor, type ChatToolExecutionContext } from '../model/chatTypes';
import { executeBatchImageOperation } from './batchImageOperation';
import { executeImageVariantOperation } from './imageVariantOperation';
import { normalizeChatToolName } from './chatToolNames';
import { CREATE_DSH_PLUGIN, executeChatPluginDraft } from './chatPluginDraft';
import { executeWebSearchBatch, fetchChatWeb, type searchChatWeb } from './chatWebSearch';
import { isDshDrawerAction } from './dshDrawerActions';
import { listAvailableDshCanvasPlugins, setAvailableDshCanvasPlugin } from './dshCanvasPlugins';
import { preparePresentationFileRequest } from '../presentations/preparePresentationRequest';
import { createChatSkill, importChatSkillMarkdown, loadChatSkills, saveChatSkill, selectChatSkill, setCanvasInstalledChatSkill } from '../skills/chatSkills';
import { getSelectedDshSkill, selectDshSkill } from '../skills/dshSelectedSkill';
import { importChatAgentKnowledgeAttachment, removeChatAgentKnowledgeFiles, resolveAgentKnowledgeAttachments, type ChatAgentKnowledgeFile } from '../skills/chatAgentKnowledge';

import type { CanvasWorkflowTemplate } from '../../canvasTemplates';
import { getCanvasWorkflowTemplateFromNode } from '../../../utils/canvasItemSelectors';
import { readAttachedWorkflows, workflowDetails, deriveWorkflow, type ChatWorkflowSource } from './chatWorkflowEditing';
import type { resolveWorkflowImageModel } from './workflowImageModelResolver';

type WorkflowDescriptor = Pick<CanvasWorkflowTemplate, 'id' | 'label'> & Partial<CanvasWorkflowTemplate>;

function moduleTemplateId(item: CanvasImageItem) {
  const snapshot = item.ai?.workflow;
  return snapshot && typeof snapshot === 'object' && 'id' in snapshot && typeof snapshot.id === 'string'
    ? snapshot.id : item.ai?.presetId;
}

type ChatCanvasMediaToolType = 'frame-interpolation' | 'image-enhancement' | 'video-enhancement' | 'image-fusion';

const uniqueIds = (values: string[]) => [...new Set(values.map(value => value.trim()).filter(Boolean))];

const findRecentGeneratedMedia = (context: ChatToolExecutionContext, mediaId: string) => {
  if (!mediaId) return undefined;
  for (const message of [...context.recentMessages].reverse()) {
    for (const call of [...message.toolCalls].reverse()) {
      const media = getGeneratedMediaFromToolCall(call).find(item => item.id === mediaId || item.assetId === mediaId);
      if (media) return media;
    }
  }
  return undefined;
};

export const resolveChatMediaCanvasInputIds = (input: {
  canvasItems: CanvasImageItem[];
  selectedIds: string[];
  toolType: ChatCanvasMediaToolType;
  requestedInputIds?: string[];
  mediaId?: string;
  media?: ChatGeneratedMedia;
}) => {
  const maxInputs = input.toolType === 'image-fusion' ? 2 : 1;
  const isValid = (item?: CanvasImageItem) => (
    input.toolType === 'frame-interpolation'
      ? canUseCanvasItemAsFrameInterpolationVideoInput(item)
      : input.toolType === 'video-enhancement'
        ? canUseCanvasItemAsVideoEnhancementInput(item)
        : canUseCanvasItemAsImageEnhancementInput(item)
  );
  const resolveRequestedId = (requestedId: string) => {
    const direct = input.canvasItems.find(item => item.id === requestedId && isValid(item));
    if (direct) return direct.id;
    const byProvenance = input.canvasItems.find(item => (
      item.chatGeneratedMedia?.mediaId === requestedId && isValid(item)
    ));
    if (byProvenance) return byProvenance.id;
    const mediaAssetId = input.media && (input.media.id === requestedId || input.media.assetId === requestedId)
      ? input.media.assetId
      : undefined;
    const assetId = mediaAssetId || requestedId;
    const bySourceAsset = input.canvasItems.find(item => item.item.sourceItemId === assetId && isValid(item));
    if (bySourceAsset) return bySourceAsset.id;
    return input.canvasItems.find(item => item.item.id === assetId && isValid(item))?.id;
  };
  const requested = uniqueIds(input.requestedInputIds || [])
    .map(resolveRequestedId)
    .filter((id): id is string => !!id);
  if (input.requestedInputIds?.length) {
    if (requested.length !== uniqueIds(input.requestedInputIds).length) throw new Error('指定的画布素材不存在或类型不匹配。');
    return uniqueIds(requested).slice(0, maxInputs);
  }
  if (input.mediaId) {
    const byProvenance = input.canvasItems.find(item => (
      item.chatGeneratedMedia?.mediaId === input.mediaId && isValid(item)
    ));
    if (byProvenance) return [byProvenance.id];
    const assetId = input.media?.assetId || input.mediaId;
    const bySourceAsset = input.canvasItems.find(item => item.item.sourceItemId === assetId && isValid(item));
    if (bySourceAsset) return [bySourceAsset.id];
    const byItemAsset = input.canvasItems.find(item => item.item.id === assetId && isValid(item));
    if (byItemAsset) return [byItemAsset.id];
    throw new Error('画布上找不到指定的生成素材。');
  }
  return uniqueIds(input.selectedIds)
    .filter(id => isValid(input.canvasItems.find(item => item.id === id)))
    .slice(0, maxInputs);
};

export const createInspirationChatToolExecutor = (input: {
  psdImages?: import('./chatLayeredPsd').PsdImageAccess;
  executeExistingTool: (
    name: string,
    args: Record<string, unknown>,
    execution: { userRequest: string; verifyCanvasTarget?: () => void; workflowDraftScope?: string },
  ) => Promise<unknown>;
  generateMedia: (
    name: 'generate_image' | 'edit_image' | 'generate_video',
    args: Record<string, unknown>,
    execution: ChatToolExecutionContext,
  ) => Promise<unknown>;
  listWorkflowDescriptors: () => WorkflowDescriptor[];
  resolveWorkflowImageModel?: (model: string) => ReturnType<typeof resolveWorkflowImageModel>;
  listWorkflowImageModels?: () => string[];
  saveDerivedWorkflow?: (workflow: CanvasWorkflowTemplate, mode: ChatWorkflowSource['outputMode']) => string | undefined;
  collectWebImages?: (query: string, count: number, signal?: AbortSignal, sourceUrls?: string[]) => Promise<unknown>;
  searchWeb: typeof searchChatWeb;
  createPrototype?: typeof createPrototypePackage;
  createFile: (request: Record<string, unknown>) => Promise<unknown>;
  getCanvasItems?: () => CanvasImageItem[];
  getActiveCanvasId?: () => string | undefined;
  getSelectedCanvasIds?: () => string[];
}): ChatToolExecutor => {
 const withImageSlot = withChatImageSlot;
 return async (rawName, args, context) => {
  const generateMedia = (name: 'generate_image' | 'edit_image' | 'generate_video', generationArgs: Record<string, unknown>) => name === 'generate_video'
    ? input.generateMedia(name, generationArgs, context)
    : executeChatImageOutputs({ args: generationArgs, signal: context.signal, generate: slotArgs => withImageSlot(async () => {
      if (context.signal?.aborted) throw new Error('图片生成已取消。');
      return input.generateMedia(name, slotArgs, context);
    }) });
  const name = normalizeChatToolName(rawName);
  if (name === 'create_layered_psd') {
    if (!input.psdImages) throw new Error('当前 Chat 无法访问图层素材。');
    const { executeLayeredPsd } = await import('./chatLayeredPsd');
    return executeLayeredPsd(context, input.psdImages);
  }
  if (isGithubSkillTool(name)) return executeGithubSkillTool(name, args, context, input.searchWeb);
  const execution = { userRequest: context.userText };
  const assertCanvas = () => {
    if (!context.canvasId || context.canvasId !== input.getActiveCanvasId?.()) {
      throw new Error('目标画布已切换，请回到原画布后重新发起。');
    }
    return context.canvasId;
  };
  if (name === 'canvas_list_plugins') {
    const canvasId = assertCanvas();
    const plugins = await listAvailableDshCanvasPlugins(canvasId, context.conversationId);
    assertCanvas();
    return { canvasId, plugins };
  }
  if (name === 'canvas_enable_plugin') {
    context.signal?.throwIfAborted();
    return setAvailableDshCanvasPlugin(assertCanvas(), context.conversationId, String(args.pluginId), args.enabled !== false);
  }
  if (name === 'canvas_list_installable_skills') {
    const canvasId = assertCanvas();
    return { canvasId, skills: loadChatSkills().filter(skill => !skill.disabled && skill.github?.enabled !== false)
      .slice(0, 50).map(skill => ({ id: skill.id, name: skill.name, description: skill.description, version: skill.github?.version })) };
  }
  if (name === 'canvas_install_skill') {
    context.signal?.throwIfAborted();
    const canvasId = assertCanvas();
    const skillId = String(args.skillId);
    if (skillId.startsWith('project:') && !loadChatSkills().some(skill => skill.id === skillId)) {
      const call = context.recentMessages.filter(message => message.role === 'assistant' && message.conversationId === context.conversationId)
        .flatMap(message => message.toolCalls)
        .find(call => call.toolName === 'skill' && call.status === 'completed' && `project:${call.id}` === skillId);
      const loaded = parseChatToolResult(call?.resultJson) as Record<string, unknown> | undefined;
      if (!loaded || loaded.source !== 'project-skill' || loaded.installationId !== skillId
        || typeof loaded.name !== 'string' || !/^[a-z\d][a-z\d-]{0,63}$/.test(loaded.name)
        || typeof loaded.content !== 'string' || !loaded.content.trim() || loaded.content.length > 32768) {
        throw new Error('项目 Skill 需要先取得本会话的 DSH 加载回执。');
      }
      saveChatSkill({ id: skillId, name: loaded.name, description: '由 DSH 从项目加载', instructions: loaded.content, triggers: [],
        source: 'imported', sourceFile: 'project:SKILL.md', conversionNotes: [], updatedAt: Date.now() });
    }
    return { ...setCanvasInstalledChatSkill(canvasId, skillId), installed: true };
  }
  if (name === 'canvas_get_context') {
    const canvasId = input.getActiveCanvasId?.();
    if (context.canvasId) assertCanvas();
    const result = await input.executeExistingTool(name, args, execution);
    if (canvasId !== input.getActiveCanvasId?.()) throw new Error('读取期间画布已切换。');
    return input.getActiveCanvasId
      ? { canvasId, context: result,
        workflows: (input.getCanvasItems?.() || []).filter(item => item.ai?.type === 'workflow')
          .slice(0, 60).map(item => ({ nodeId: item.id, workflowId: moduleTemplateId(item),
            name: item.item.name, status: item.ai?.status })) }
      : result;
  }
  if (name === 'canvas_run_workflow') {
    context.signal?.throwIfAborted();
    const canvasId = assertCanvas();
    const nodeIds = args.nodeIds;
    if (!Array.isArray(nodeIds) || nodeIds.length !== 1 || typeof nodeIds[0] !== 'string') throw new Error('缺少明确的工作流节点。');
    const nodeId = nodeIds[0];
    const before = input.getCanvasItems?.().find(item => item.id === nodeId && item.ai?.type === 'workflow');
    if (!before) throw new Error('目标画布上没有这个工作流节点。');
    if (before.ai?.status === 'working') throw new Error('该工作流已在运行。');
    const receipt = await input.executeExistingTool(name, { nodeIds }, { ...execution, verifyCanvasTarget: () => {
      context.signal?.throwIfAborted();
      assertCanvas();
    } }) as { status?: string; requestedNodeId?: string; nodeId?: string; error?: string } | undefined;
    if (receipt?.requestedNodeId !== nodeId || !receipt.nodeId || receipt.status !== 'success') {
      throw new Error(receipt?.error || '尚未收到该工作流本次运行成功的回执。');
    }
    return { ...receipt, canvasId };
  }
  if (isDshDrawerAction(name)) {
    if (context.executionSource !== 'desktop') throw new Error('此软件操作需要桌面聊天会话。');
    // The context shown to a model is a bounded sample. For host verification
    // look up exactly the receipt IDs, including nodes beyond that sample.
    if (name === 'app_get_context' && context.hostReadback && 'nodeIds' in context.hostReadback && input.getCanvasItems) {
      assertCanvas();
      const requested = new Set(context.hostReadback.nodeIds);
      const nodes = input.getCanvasItems().filter(item => requested.has(item.id)).map(item => ({
        id: item.id, type: item.ai?.type || item.item.type, name: item.item.name,
        inputs: item.inputs || [], status: item.ai?.status, workflow: item.ai?.workflow, outputMode: item.ai?.workflowOutputMode,
      }));
      return { canvas: { nodes, nodeCount: nodes.length } };
    }
    if (input.getActiveCanvasId && name.startsWith('canvas_')) assertCanvas();
    if (name === 'canvas_create_workflow_draft' || name === 'canvas_update_workflow_draft') {
      return input.executeExistingTool(name, args, {
        ...execution, workflowDraftScope: JSON.stringify([context.conversationId, context.canvasId]),
        verifyCanvasTarget: () => {
          context.signal?.throwIfAborted();
          if (input.getActiveCanvasId) assertCanvas();
        },
      });
    }
    if (name === 'canvas_create_text_agent' && input.getActiveCanvasId) {
      const canvasId = assertCanvas();
      const receipt = await input.executeExistingTool(name, { ...args, autoRun: false }, execution);
      if (!receipt || typeof receipt !== 'object' || !('nodeId' in receipt) || typeof receipt.nodeId !== 'string' || !receipt.nodeId) {
        throw new Error('画布未确认创建智能体节点。');
      }
      return { ...receipt, canvasId };
    }
    return input.executeExistingTool(name, args, execution);
  }
  if (name === 'web_fetch') return fetchChatWeb(args);
  if (name === 'web_search') {
    return executeWebSearchBatch(args, input.searchWeb);
  }
  if (name === 'get_ui_prototype' || name === 'animate_ui_prototype') {
    const allowed=name==='get_ui_prototype'?['artifactId','offset','limit']:['artifactId','motions','replace'];
    if(Object.keys(args).some(key=>!allowed.includes(key))||typeof args.artifactId!=='string')throw new Error('原型工具参数无效');
    const artifact=collectChatHtmlArtifacts(context.recentMessages,context.conversationId).find(a=>a.id===args.artifactId&&a.prototype);
    if(!artifact?.prototype)throw new Error('指定可编辑原型不属于当前对话或尚未完成；不能读取其他对话或普通 HTML');
    if(name==='get_ui_prototype'){
      const offset=Number(args.offset||0),limit=Number(args.limit??60);
      if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>80)throw new Error('原型节点分页参数无效');
      return {artifactId:artifact.id,name:artifact.prototype.name,screens:artifact.prototype.screens,interactions:artifact.prototype.interactions,motions:artifact.prototype.motions||[],nodes:artifact.prototype.nodes.slice(offset,offset+limit).map(({imageData,...n})=>({...n,hasImage:Boolean(imageData)})),totalNodes:artifact.prototype.nodes.length,nextOffset:offset+limit<artifact.prototype.nodes.length?offset+limit:null};
    }
    if(args.replace!==undefined&&typeof args.replace!=='boolean')throw new Error('replace 需要布尔值');
    const prototype=applyPrototypeMotions(artifact.prototype,args.motions,args.replace===true);
    const result=await (input.createPrototype||createPrototypePackage)(prototype,context.conversationId);
    return {...result,prototypeDocument:prototype,sourceArtifactId:artifact.id,staticDesignPreserved:true};
  }
  if (name === 'create_ui_prototype') {
    return (input.createPrototype || createPrototypePackage)(parsePrototype(args.prototype), context.conversationId);
  }
  if(name==='create_svg'){
    validateSvgToolArguments(args);
    try {
      const result = await input.createFile({ ...args, format: 'svg', conversationId: context.conversationId });
      if (!result || typeof result !== 'object' || !('files' in result) || !Array.isArray(result.files) || result.files.length === 0) {
        throw new Error('原生文件工具没有返回可下载文件，不能视为已保存');
      }
      return { ...result, svgSource: args.content };
    } catch (error) {
      throw svgCreationFailure(error);
    }
  }
  if (name === 'create_file') {
    const result=await input.createFile({...preparePresentationFileRequest(args,context),conversationId:context.conversationId});
    return args.format==='svg'&&result&&typeof result==='object'?{...result,svgSource:args.content}:result;
  }
  if (name === CREATE_DSH_PLUGIN) return executeChatPluginDraft(args, context);
  if (name === 'create_agent') {
    context.signal?.throwIfAborted();
    const agentName = String(args.name || '').trim();
    const findExisting = () => loadChatSkills().find(skill => skill.name.toLocaleLowerCase() === agentName.toLocaleLowerCase());
    const existing = findExisting();
    const requestedKnowledge = resolveAgentKnowledgeAttachments(args.knowledgeAttachmentIds, context);
    const skill = existing || (() => {
      const adapted = importChatSkillMarkdown(String(args.instructions || ''), 'chat-created.md');
      return {
        ...createChatSkill(
          agentName,
          String(args.description || ''),
          adapted.instructions,
          Array.isArray(args.triggers) ? args.triggers.map(String) : [],
        ),
        conversionNotes: adapted.conversionNotes,
      };
    })();
    if (!existing) {
      const imported: ChatAgentKnowledgeFile[] = [];
      try {
        for (const file of requestedKnowledge) {
          context.signal?.throwIfAborted();
          try {
            imported.push(await importChatAgentKnowledgeAttachment(context.conversationId, file.attachmentId));
          } catch (error) {
            throw new Error(`无法将“${file.fileName}”加入知识库。${error instanceof Error ? error.message : String(error)}`);
          }
        }
        context.signal?.throwIfAborted();
        if (findExisting()) throw new Error('同名智能体已由其他操作创建，请打开现有智能体检查。');
        if (imported.length) skill.knowledgeFiles = imported;
        saveChatSkill(skill);
      } catch (error) {
        const unused = imported.filter(file => !loadChatSkills().some(saved => saved.knowledgeFiles?.some(knowledge => knowledge.id === file.id)));
        await removeChatAgentKnowledgeFiles(unused.map(file => file.id)).catch(() => {});
        throw error;
      }
      if (!loadChatSkills().some(saved => saved.id === skill.id && saved.instructions === skill.instructions
        && imported.every(file => saved.knowledgeFiles?.some(knowledge => knowledge.id === file.id)))) {
        throw new Error('未能从列表读回已保存的智能体和知识库。');
      }
    }
    const enabled = !skill.disabled && skill.github?.enabled !== false;
    const activate = enabled && (skill.source !== 'github' || context.productProfile !== 'chat') && args.activate === true
      && /(?:启用|使用|切换|开始用|马上用|立即用|activate|use\s+(?:it|this))/i.test(context.userText);
    if (activate) {
      selectChatSkill(context.conversationId, skill.id);
      if (getSelectedDshSkill(context.conversationId)) selectDshSkill(context.conversationId);
    }
    return {
      created: !existing,
      id: skill.id,
      ...(enabled && { installationId: skill.id }),
      name: skill.name,
      description: skill.description,
      triggers: skill.triggers,
      ...(skill.knowledgeFiles?.length && { knowledgeFiles: skill.knowledgeFiles.map(file => file.name) }),
      activated: activate,
      message: existing ? '同名智能体已存在，未重复创建或修改其知识库。' : '智能体已保存到列表。',
    };
  }
  if (name === 'get_canvas_selection') {
    return input.executeExistingTool('app_get_context', { scopes: ['canvas'], detail: 'compact' }, execution);
  }
  if (name === 'search_assets') {
    return input.executeExistingTool('drawer_search_inspirations', {
      query: String(args.query || '').trim(),
      topK: Math.min(8, Math.max(1, Number(args.limit) || 6)),
      ...(args.filter && typeof args.filter === 'object' ? args.filter as Record<string, unknown> : {}),
    }, execution);
  }
  if (name === 'generate_image' || name === 'edit_image' || name === 'generate_video') {
    return generateMedia(name, args);
  }
  const mediaToolType = name === 'interpolate_video'
    ? 'frame-interpolation'
    : name === 'enhance_image'
      ? 'image-enhancement'
      : name === 'enhance_video'
        ? 'video-enhancement'
        : name === 'fuse_images'
          ? 'image-fusion'
          : null;
  if (mediaToolType) {
    const requestedInputIds = name === 'fuse_images'
      ? (Array.isArray(args.inputIds)
          ? args.inputIds.map(String)
          : [args.baseImageId, args.styleImageId].map(value => String(value || '')).filter(Boolean))
      : [args.inputId].map(value => String(value || '')).filter(Boolean);
    const mediaId = String(args.mediaId || '').trim();
    if (args.attachmentId && (requestedInputIds.length || mediaId)) throw new Error('请仅指定一种输入来源。');
    if (mediaToolType !== 'image-fusion' && !requestedInputIds.length && !mediaId) {
      const attachmentResult = await processChatMediaAttachment(mediaToolType, args, context);
      if (attachmentResult) return attachmentResult;
    }
    const inputIds = resolveChatMediaCanvasInputIds({
      canvasItems: input.getCanvasItems?.() || [],
      selectedIds: input.getSelectedCanvasIds?.() || [],
      toolType: mediaToolType,
      requestedInputIds,
      mediaId,
      media: findRecentGeneratedMedia(context, mediaId),
    });
    return input.executeExistingTool('canvas_create_media_tool', {
      toolType: mediaToolType,
      inputIds,
      ...(args.scale === 2 || args.scale === 4 ? { scale: args.scale } : {}),
      autoRun: true,
    }, execution);
  }
  if (name === 'generate_image_variants') {
    return executeImageVariantOperation({
      args,
      signal: context.signal,
      onProgress: context.onProgress,
      generate: generationArgs => generateMedia('generate_image', generationArgs),
    });
  }
  if (name === 'batch_image_operation') {
    return executeBatchImageOperation({
      args,
      attachments: context.currentUserAttachments || [],
      signal: context.signal,
      onProgress: context.onProgress,
      generate: generationArgs => generateMedia('generate_image', generationArgs),
    });
  }
  if (name === 'add_to_canvas') {
    const assetId = String(args.assetId || args.mediaId || '').trim();
    if (!assetId) throw new Error('没有找到可发送到画布的媒体');
    return input.executeExistingTool('drawer_manage', {
      action: 'add_items_to_canvas',
      targetIds: [assetId],
    }, execution);
  }
  if (name === 'create_canvas_generator') {
    return input.executeExistingTool('canvas_create_generator', { ...args, autoRun: false }, execution);
  }
  if (name === 'create_workflow') {
    const label = String(args.label || '').trim();
    const steps = Array.isArray(args.steps) ? args.steps : [];
    if (!label || steps.length === 0) throw new Error('创建工作流需要名称和步骤');
    return input.executeExistingTool('canvas_create_workflow', {
      label,
      hint: typeof args.hint === 'string' ? args.hint : undefined,
      steps,
      inputIds: Array.isArray(args.inputIds) ? args.inputIds : [],
      autoRun: false,
    }, execution);
  }
  if (name === 'collect_web_images') {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const count = Number(args.count);
    if (!input.collectWebImages || !query || query.length > 500 || !Number.isInteger(count) || count < 1 || count > 30) throw new Error('收集图片需要关键词和 1–30 张的数量。');
    if (args.sourceUrls !== undefined) {
      if (!Array.isArray(args.sourceUrls) || args.sourceUrls.length > 12 || args.sourceUrls.some(url => typeof url !== 'string')) throw new Error('每次最多提供 12 个公开来源页。');
      return input.collectWebImages(query, count, context.signal, args.sourceUrls);
    }
    return input.collectWebImages(query, count, context.signal);
  }
  if (name === 'list_workflows' || name === 'derive_workflow') {
    if (name === 'list_workflows' && context.hostReadback && 'workflowId' in context.hostReadback) {
      // A saved workflow must still exist in the host catalog. Neither an
      // attachment nor an instance snapshot proves the template was saved.
      const { workflowId } = context.hostReadback;
      if (context.executionSource !== 'desktop' || workflowId !== args.workflowId) throw new Error('工作流核验目标不一致。');
      if (context.canvasId) assertCanvas();
      const saved = input.listWorkflowDescriptors().find(item => item.id === workflowId);
      if (!saved?.nodes?.length) throw new Error('工作流尚未出现在宿主目录中。');
      const offset = Number(args.offset);
      return { workflowId, label: saved.label, userInput: saved.userInput, totalNodes: saved.nodes.length, offset,
        nodes: saved.nodes.slice(offset, offset + Number(args.limit)).map(node => ({ ...node, inputs: node.inputs ?? [] })) };
    }
    const currentCanvas = context.canvasId && context.canvasId === input.getActiveCanvasId?.() ? input.getCanvasItems?.() ?? [] : [];
    const resolveCanvasWorkflow = (id: string): ChatWorkflowSource | undefined => {
      const module = currentCanvas.find(item => item.id === id);
      const template = getCanvasWorkflowTemplateFromNode(module);
      return template ? { template, outputMode: module?.ai?.workflowOutputMode === 'final' ? 'final' : 'all' } : undefined;
    };
    const files = readAttachedWorkflows(context, resolveCanvasWorkflow);
    if (args.sourceId && args.workflowId && args.sourceId !== args.workflowId) throw new Error('工作流来源 ID 冲突，请只指定一个明确来源。');
    const id = String((name === 'derive_workflow' ? args.sourceId : args.workflowId || args.sourceId) || '').trim();
    if (id) {
      const attachment = files.find(file => file.id === id);
      const module = resolveCanvasWorkflow(id);
      const saved = input.listWorkflowDescriptors().find(item => item.id === id);
      if ([attachment, module, saved].filter(Boolean).length > 1) throw new Error('此 ID 对应多个工作流来源，请核对附件、画布节点和模板的 ID。');
      const source = attachment ?? module;
      const workflow = source?.template ?? saved;
      if (!workflow?.nodes?.length) throw new Error('未找到完整工作流。请核对已返回的附件 ID、节点 ID 或模板 ID。已移除的节点不能再读取，可用保存回执的 workflowId 读取模板。');
      const template = { ...workflow, hint: workflow.hint || '', nodes: workflow.nodes };
      const outputMode = source?.outputMode ?? 'all';
      const sourceKind = attachment ? 'attachment' : module ? 'canvas' : 'catalog';
      if (name === 'list_workflows') return { workflowId: id, sourceKind, templateId: template.id,
        ...(module && { nodeId: id }), ...workflowDetails(template, args, outputMode),
        availableImageModels: input.listWorkflowImageModels?.() ?? [] };
      if (!input.saveDerivedWorkflow) throw new Error('当前宿主无法保存工作流。');
      if (context.canvasId) assertCanvas();
      context.signal?.throwIfAborted();
      const requestedModel = args.imageModel;
      const imageModel = typeof requestedModel === 'string' && requestedModel.trim()
        ? input.resolveWorkflowImageModel?.(requestedModel.trim()) : undefined;
      if (requestedModel !== undefined && (!imageModel || !imageModel.ok)) {
        const choices = imageModel?.availableModels ?? [];
        throw new Error(choices.length ? `当前图片模型目录无法唯一匹配「${String(requestedModel)}」。可选模型有 ${choices.join('、')}。`
          : '当前没有可核对的图片模型，请先在画布的生图节点里确认可用模型。');
      }
      const { variant, selectedOutputNodeIds, imageNodeIds } = deriveWorkflow(template, args, { outputMode, imageModel: imageModel?.ok ? imageModel.patch : undefined });
      const nodeId = input.saveDerivedWorkflow(variant, outputMode);
      return { sourceId: id, sourceKind, workflowId: variant.id, nodeId, label: variant.label, steps: variant.nodes.length, selectedOutputNodeIds, imageNodeIds,
        ...(imageModel?.ok && { imageModel: imageModel.label }), executed: false };
    }
    if (name === 'derive_workflow') throw new Error('请指定来源工作流 ID。');
    const modules = currentCanvas.filter(item => item.ai?.type === 'workflow').map(item => ({
        id: item.id, label: item.ai?.presetLabel || item.item.name || '画布工作流',
        hint: '当前画布节点', sourceKind: 'canvas', templateId: moduleTemplateId(item),
      }));
    const query = String(args.query || '').trim().toLowerCase();
    const limit = Math.min(20, Math.max(1, Number(args.limit) || 12));
    return {
      workflows: [...files.map(({ id, template }) => ({ id, label: template.label, hint: template.hint, sourceKind: 'attachment', templateId: template.id })),
        ...modules, ...input.listWorkflowDescriptors().map(item => ({ ...item, sourceKind: 'catalog', templateId: item.id }))]
        .filter(workflow => !query || `${workflow.label} ${workflow.hint || ''}`.toLowerCase().includes(query))
        .slice(0, limit)
        .map(({ id, label, hint, sourceKind, templateId }) => ({ id, name: label, description: hint, sourceKind, templateId })),
    };
  }
  if (name === 'run_workflow') {
    if (input.getActiveCanvasId) assertCanvas();
    const applied = await input.executeExistingTool('canvas_apply_workflow', {
      workflowId: args.workflowId,
      inputIds: Array.isArray(args.inputIds) ? args.inputIds : [],
      projectBrief: args.projectBrief,
    }, execution) as Record<string, unknown>;
    const nodeId = String(applied.nodeId || '').trim();
    if (!nodeId) throw new Error('工作流没有创建可运行节点');
    if (input.getActiveCanvasId) assertCanvas();
    const verifiedTarget = input.getActiveCanvasId ? { verifyCanvasTarget: () => {
      context.signal?.throwIfAborted();
      assertCanvas();
    } } : {};
    const result = await input.executeExistingTool('canvas_run_workflow', { nodeIds: [nodeId] }, { ...execution, ...verifiedTarget });
    if (input.getActiveCanvasId && (!result || typeof result !== 'object' || !('status' in result) || result.status !== 'success')) {
      const error = result && typeof result === 'object' && 'error' in result && typeof result.error === 'string' ? result.error : undefined;
      throw new Error(error || '尚未收到该工作流本次运行成功的回执。');
    }
    return { ...applied, result };
  }
  throw new Error(`不支持的 Chat 工具：${name}`);
};
};
