import { readRhinoImageSettings, resolveRhinoImageSettings, RHINO_IMAGE_SETTINGS_KEY, type RhinoImageSettings } from '../../rhino/rhinoImageSettings';
import { useDesignMemoryConversationRequest } from '../../designMemory/navigation';
import { invoke } from '@tauri-apps/api/core';
import { confirm } from '@tauri-apps/plugin-dialog';
import { useCallback, useEffect, useRef, useState } from 'react';
import { blobToDataUrl } from '../../../utils/canvasImageData';
import type { AgentCanvasSelectionItem } from '../../agentModel';
import type { PendingChatAttachment } from '../model/chatTypes';
import { isInlineChatAttachmentText, readableChatAttachmentName } from '../attachments/chatAttachmentPages';
import { getChatLocalFileExtension } from '../attachments/chatLocalFileAttachments';
import { createChatVisionAttachmentResolver } from '../attachments/chatVisionAttachmentResolver';
import { useCanvasChatVisibility } from '../runtime/canvasChatVisibility';
import {
  useCanvasWorkflowConversationRequest,
  useCanvasWorkflowProgress,
} from '../runtime/canvasWorkflowProgress';
import { useChatRuntime, type UseChatRuntimeOptions } from '../runtime/useChatRuntime';
import { ChatView, type ChatViewProps } from './ChatView';
import { chatModuleApiScopes, useDrawerNativeExtensions } from '../../drawer/drawerNativeExtensions';
import { useNativeDesktopPetChat } from '../runtime/desktopPluginChat';
import { useCloudAccount } from '../../cloudAccountContext';
import { useAutomationConversation, useDrawerAutomationRunner } from '../../drawer/drawerAutomation';
import { getWorkflowChatBinding, saveWorkflowChatBinding } from '../storage/workflowChatStorage';
import type { WorkflowResultCardData } from '../../agentModel';
import { createCanvasWorkflowSnapshot, workflowSnapshotHash } from '../attachments/chatWorkflowAttachments';
import { assertRhinoResultTarget, getRhinoTools, prepareCanvasRhinoTurn, useRhinoBridge, withRhinoTools } from '../../rhino/useRhinoBridge';

export type ChatHostProps = Omit<ChatViewProps, 'runtime'> & {
  visible: boolean;
  productProfile?: 'chat' | 'canvas';
  getActiveCanvasId?: () => string | undefined;
  canvasId?: string;
  imageQualities?: string[];
  model: string;
  runtimeImageModel?: string;
  runtimeImageModelOptions?: UseChatRuntimeOptions['imageModelOptions'];
  runtimeImageAspectRatioOptions?: string[];
  runtimeImageResolutionOptions?: string[];
  approvalMode?: UseChatRuntimeOptions['approvalMode'];
  executeTool: UseChatRuntimeOptions['executeTool'];
  onNotice?: UseChatRuntimeOptions['onNotice'];
  onGeneratedMediaReady?: UseChatRuntimeOptions['onGeneratedMediaReady'];
  onBatchStarted?: UseChatRuntimeOptions['onBatchStarted'];
  onBatchMediaReady?: UseChatRuntimeOptions['onBatchMediaReady'];
  onBatchCompleted?: UseChatRuntimeOptions['onBatchCompleted'];
  resolveSelectedItems?: () => AgentCanvasSelectionItem[];
  resolveRhinoSelectedItems?: () => AgentCanvasSelectionItem[];
};

async function prepareFileAttachment(attachment: PendingChatAttachment): Promise<PendingChatAttachment> {
  if (!readableChatAttachmentName(attachment)) return attachment;
  const stored = await invoke<{ path: string; reference: { attachmentId: string; name: string; bytes: number } } | null>(
    'desktop_harness_store_chat_attachment', { path: attachment.path },
  );
  const path = stored?.path ?? attachment.path;
  const fileMetadata = () => invoke<Record<string, unknown>>('chat_file_attachment_metadata', { path });
  const metadata = isInlineChatAttachmentText(path)
    ? await invoke<Record<string, unknown>>('chat_read_text_attachment', { path }).catch(fileMetadata)
    : await fileMetadata();
  const prior = attachment.metadataJson ? JSON.parse(attachment.metadataJson) as Record<string, unknown> : {};
  return { ...attachment, path, metadataJson: JSON.stringify({ ...prior, ...metadata, ...(stored && { dshFile: stored.reference }) }) };
}

const prepareChatAttachment = async (attachment: PendingChatAttachment) => {
  if (attachment.type === 'file') return prepareFileAttachment(attachment);
  if (attachment.type === 'workflow') {
    const source = attachment.path.trim();
    if (!source || /^workflow:\/\//i.test(source)) return attachment;
    const isJson = getChatLocalFileExtension(source) === 'json';
    const payload = await invoke<unknown>('read_canvas_template_json', isJson ? { path: source, workflowOnly: true } : { path: source });
    if (isJson && payload === null) {
      return prepareFileAttachment({ ...attachment, type: 'file' });
    }
    const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
    const workflow = Array.isArray(record.workflows) ? record.workflows[0] : record;
    const workflowRecord = workflow && typeof workflow === 'object' ? workflow as Record<string, unknown> : {};
    const nodes = Array.isArray(workflowRecord.nodes) ? workflowRecord.nodes : [];
    const snapshot = createCanvasWorkflowSnapshot(nodes, String(workflowRecord.label || source.split(/[\\/]/).pop() || '导入工作流'), 'file');
    const structureHash = workflowSnapshotHash(snapshot);
    return { ...attachment, path: `workflow://${structureHash}`, metadataJson: JSON.stringify({ snapshot, structureHash, raw: payload }) };
  }
  if (attachment.type !== 'image') return attachment;
  const source = attachment.path.trim();
  if (!source || !/^(?:https?:|data:|blob:|asset:)/i.test(source)) return attachment;
  let localPath = '';
  if (/^https?:\/\//i.test(source)) {
    localPath = await invoke<string>('cache_web_image', {
      url: source,
      name: `chat-attachment-${Date.now()}`,
    });
  } else {
    let dataUrl = source;
    if (!source.startsWith('data:')) {
      if (/^asset:/i.test(source)) {
        dataUrl = await invoke<string>('read_local_image_data_url', { path: source });
      } else {
        const response = await fetch(source);
        if (!response.ok) throw new Error('读取图片附件失败');
        dataUrl = await blobToDataUrl(await response.blob());
      }
    }
    const encodedType = dataUrl.match(/^data:image\/([a-zA-Z0-9.+-]+)[;,]/)?.[1]?.toLowerCase();
    const extension = encodedType === 'jpeg' ? 'jpg' : encodedType === 'svg+xml' ? 'svg' : encodedType || 'png';
    localPath = await invoke<string>('save_dropped_file', {
      fileName: `chat-attachment-${Date.now()}.${extension}`,
      dataUrl,
    });
  }
  return { ...attachment, path: localPath, thumbnailPath: localPath };
};

export function ChatHost({
  visible,
  productProfile,
  getActiveCanvasId,
  canvasId = 'default',
  imageQualities = [],
  model,
  runtimeImageModel,
  runtimeImageModelOptions,
  runtimeImageAspectRatioOptions,
  runtimeImageResolutionOptions,
  approvalMode,
  executeTool,
  onNotice,
  onGeneratedMediaReady,
  onBatchStarted,
  onBatchMediaReady,
  onBatchCompleted,
  resolveSelectedItems,
  resolveRhinoSelectedItems,
  imageModel,
  imageAspectRatio,
  imageResolution,
  ...viewProps
}: ChatHostProps) {
  const { account, scheduleQuotaRefresh } = useCloudAccount();
  const canvasChatVisible = useCanvasChatVisibility();
  const canvasWorkflowResult = useCanvasWorkflowProgress();
  const workflowConversationRequest = useCanvasWorkflowConversationRequest();
  const inCanvas = viewProps.variant === 'canvas';
  const resolvedVisible = visible && (!inCanvas || canvasChatVisible);
  const [imageQuality, setImageQuality] = useState('');
  const [imageMaskMode, setImageMaskMode] = useState<'off' | 'on'>('off');
  const [imageMaskAttachmentId, setImageMaskAttachmentId] = useState('');
  const effectiveImageQuality = imageQualities.includes(imageQuality) ? imageQuality : imageQualities[0] || '';
  const runtimeOptions: UseChatRuntimeOptions = {
    model,
    modelOptions: viewProps.modelOptions,
    imageModel: runtimeImageModel || imageModel,
    imageAspectRatio,
    imageResolution: imageResolution || undefined,
    imageModelOptions: runtimeImageModelOptions,
    imageAspectRatioOptions: runtimeImageAspectRatioOptions,
    imageResolutionOptions: runtimeImageResolutionOptions,
    imageQuality: effectiveImageQuality,
    imageMaskMode,
    imageMaskAttachmentId,
    approvalMode,
    executeTool: withRhinoTools(async (name, args, context) => {
      const result = await executeTool(name, args, context);
      if (name === 'calendar_manage' && ['open', 'jump_today', 'select_date'].includes(String(args.action))) {
        viewProps.workbench?.onNavigateModule?.('calendar');
      }
      return result;
    }, canvasId),
    openWorkbenchModule: viewProps.workbench?.onNavigateModule,
    drawerActionsEnabled: true,
    additionalTools: getRhinoTools,
    onNotice,
    confirmFullPermission: Boolean(viewProps.workbench && !inCanvas) ? (reason) => confirm(
      reason + '\n\n完全权限允许当前会话访问本机账户可访问的文件、运行命令和使用已配置的 MCP。是否切换当前会话？',
      { title: '需要切换权限才能继续', kind: 'warning', okLabel: '切换到完全权限', cancelLabel: '保持当前权限' },
    ) : undefined,
    onGeneratedMediaReady: inCanvas && onGeneratedMediaReady ? (media, origin) => {
      try { assertRhinoResultTarget(origin.conversationId, canvasId); }
      catch {
        onNotice?.('Rhino ??????????????????????????????');
        return;
      }
      return onGeneratedMediaReady(media, origin);
    } : undefined,
    onBatchStarted: inCanvas ? onBatchStarted : undefined,
    onBatchMediaReady: inCanvas ? onBatchMediaReady : undefined,
    onBatchCompleted: inCanvas ? onBatchCompleted : undefined,
    onWalletSettlementComplete: scheduleQuotaRefresh,
    prepareAttachment: prepareChatAttachment,
    createVisionAttachmentResolver: createChatVisionAttachmentResolver,
  };
  const runtime = useChatRuntime({
    ...runtimeOptions,
    productProfile: productProfile ?? (inCanvas ? 'canvas' : 'chat'),
    conversationScope: inCanvas ? 'canvas' : 'desktop',
    getActiveCanvasId,
    prepareCanvasRhinoTurn: inCanvas ? (conversationId, text) => prepareCanvasRhinoTurn(conversationId, canvasId, text) : undefined,
  });
  useDrawerAutomationRunner(!inCanvas && !runtime.loading && model.trim() && account ? account.email || 'wallet' : null, runtime.executeAutomationRun);
  const automationSelection = useAutomationConversation();
  const handledAutomationSelection = useRef(0);
  useEffect(() => {
    if (inCanvas || !resolvedVisible || runtime.loading || !automationSelection.id
      || handledAutomationSelection.current === automationSelection.sequence) return;
    handledAutomationSelection.current = automationSelection.sequence;
    void runtime.selectConversation(automationSelection.id);
  }, [inCanvas, resolvedVisible, runtime.loading, runtime.selectConversation, automationSelection]);
  const memoryConversationRequest = useDesignMemoryConversationRequest();
  const handledMemoryRequestRef = useRef(0);
  const pendingMemorySelection = resolvedVisible && memoryConversationRequest?.variant === viewProps.variant
    && handledMemoryRequestRef.current !== memoryConversationRequest.sequence;
  useEffect(() => {
    if (!memoryConversationRequest || !pendingMemorySelection || runtime.loading) return;
    handledMemoryRequestRef.current = memoryConversationRequest.sequence;
    void runtime.selectConversation(memoryConversationRequest.conversationId);
  }, [memoryConversationRequest, pendingMemorySelection, runtime.loading, runtime.selectConversation]);
  const [viewMounted, setViewMounted] = useState(resolvedVisible);
  const [workflowConversationId, setWorkflowConversationId] = useState('');
  const [savedWorkflowResult, setSavedWorkflowResult] = useState<WorkflowResultCardData | undefined>();
  const restoredWorkflowCanvasRef = useRef('');
  const activeWorkflowBindingRef = useRef<{ canvasId: string; nodeId: string } | null>(null);
  useEffect(() => {
    if (!inCanvas || !resolvedVisible || runtime.loading || restoredWorkflowCanvasRef.current === canvasId) return;
    restoredWorkflowCanvasRef.current = canvasId;
    const binding = getWorkflowChatBinding(canvasId);
    setWorkflowConversationId(binding?.conversationId || '');
    setSavedWorkflowResult(binding?.result);
    activeWorkflowBindingRef.current = binding || null;
    if (binding && !pendingMemorySelection && runtime.conversations.some(item => item.id === binding.conversationId)) {
      void runtime.selectConversation(binding.conversationId);
    }
  }, [canvasId, inCanvas, pendingMemorySelection, resolvedVisible, runtime.conversations, runtime.loading, runtime.selectConversation]);
  const handledWorkflowConversationRequestRef = useRef('');

  useEffect(() => {
    if (
      !inCanvas
      || runtime.loading
      || !workflowConversationRequest
      || workflowConversationRequest.canvasId !== canvasId
      || workflowConversationRequest.id === handledWorkflowConversationRequestRef.current
    ) return;
    handledWorkflowConversationRequestRef.current = workflowConversationRequest.id;
    const binding = getWorkflowChatBinding(canvasId, workflowConversationRequest.nodeId);
    activeWorkflowBindingRef.current = workflowConversationRequest;
    if (binding && runtime.conversations.some(item => item.id === binding.conversationId)) {
      setWorkflowConversationId(binding.conversationId);
      setSavedWorkflowResult(binding.result);
      runtime.selectConversation(binding.conversationId);
      return;
    }
    setWorkflowConversationId('');
    setSavedWorkflowResult(undefined);
    void runtime.newConversation(workflowConversationRequest.title)
      .then(conversation => {
        if (conversation) {
          saveWorkflowChatBinding({ canvasId, nodeId: workflowConversationRequest.nodeId, conversationId: conversation.id });
          if (activeWorkflowBindingRef.current === workflowConversationRequest) setWorkflowConversationId(conversation.id);
        }
      })
      .catch(error => {
        if (handledWorkflowConversationRequestRef.current === workflowConversationRequest.id) {
          handledWorkflowConversationRequestRef.current = '';
        }
        onNotice?.(`创建工作流会话失败：${String(error)}`);
      });
  }, [canvasId, inCanvas, onNotice, runtime.conversations, runtime.loading, runtime.newConversation, runtime.selectConversation, workflowConversationRequest]);

  useEffect(() => {
    const binding = activeWorkflowBindingRef.current;
    if (!binding || !workflowConversationId || !canvasWorkflowResult || canvasWorkflowResult.workflowNodeId !== binding.nodeId) return;
    saveWorkflowChatBinding({ ...binding, conversationId: workflowConversationId, result: canvasWorkflowResult });
    setSavedWorkflowResult(canvasWorkflowResult);
  }, [canvasWorkflowResult, workflowConversationId]);

  useEffect(() => {
    if (resolvedVisible) {
      setViewMounted(true);
      return;
    }
    if (inCanvas || viewMounted || runtime.loading) return;
    const mount = () => setViewMounted(true);
    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(mount, { timeout: 1_200 });
      return () => window.cancelIdleCallback(idleId);
    }
    const timer = window.setTimeout(mount, 400);
    return () => window.clearTimeout(timer);
  }, [inCanvas, resolvedVisible, runtime.loading, viewMounted]);

  const changeWidth = useCallback((width: number) => {
    viewProps.onWidthChange?.(width);
  }, [viewProps.onWidthChange]);

  const rhinoBridge = !inCanvas && (
    <RhinoChatBridge
      canvasId={canvasId}
      runtimeOptions={runtimeOptions}
      resolveSelectedItems={() => resolveRhinoSelectedItems?.() || resolveSelectedItems?.() || viewProps.selectedItems}
      imageModelOptions={viewProps.imageModelOptions}
    />
  );
  const mainChat = viewProps.variant === 'drawer' && Boolean(viewProps.workbench) && Boolean(account);
  useNativeDesktopPetChat(mainChat, runtime, model);
  const nativePlugins = useDrawerNativeExtensions(mainChat);
  const servesNativePlugins = nativePlugins.some(plugin =>
    chatModuleApiScopes.some(scope => plugin.moduleGrants?.includes(scope)));
  const showView = viewMounted || resolvedVisible || servesNativePlugins || Boolean(viewProps.workbench?.floatingBrowser);
  const selectedItems = resolvedVisible && resolveSelectedItems
    ? resolveSelectedItems()
    : viewProps.selectedItems;
  return (
    <>
      {rhinoBridge}
      {showView && <ChatView
        {...viewProps}
        runtime={runtime}
        visible={resolvedVisible}
        selectedItems={selectedItems}
        onWidthChange={viewProps.onWidthChange ? changeWidth : undefined}
        imageModel={imageModel}
        imageAspectRatio={imageAspectRatio}
        imageResolution={imageResolution}
        imageQuality={effectiveImageQuality}
        imageQualityOptions={imageQualities.map(value => ({ value, label: value }))}
        onImageQualityChange={setImageQuality}
        imageMaskMode={imageMaskMode}
        onImageMaskModeChange={setImageMaskMode}
        imageMaskAttachmentId={imageMaskAttachmentId}
        onImageMaskAttachmentChange={setImageMaskAttachmentId}
        workflowResult={inCanvas
          ? workflowConversationId === runtime.activeConversationId
            ? savedWorkflowResult
            : undefined
          : viewProps.workflowResult}
      />}
    </>
  );
}

function RhinoChatBridge({
  canvasId,
  runtimeOptions,
  resolveSelectedItems,
  imageModelOptions = [],
}: {
  canvasId: string;
  runtimeOptions: UseChatRuntimeOptions;
  resolveSelectedItems: () => AgentCanvasSelectionItem[];
  imageModelOptions?: ChatViewProps['imageModelOptions'];
}) {
  const [settings, setSettings] = useState(readRhinoImageSettings);
  const [imageMaskMode, setImageMaskMode] = useState<'off' | 'on'>('off');
  const output = resolveRhinoImageSettings(settings, imageModelOptions, runtimeOptions.imageModelOptions || []);
  const updateSetting = (key: keyof RhinoImageSettings, value: string) => {
    setSettings(previous => ({ ...previous, [key]: value }));
  };
  useEffect(() => {
    try { localStorage.setItem(RHINO_IMAGE_SETTINGS_KEY, JSON.stringify(settings)); } catch { /* Keep session preferences in memory. */ }
  }, [settings]);
  const runtime = useChatRuntime({
    ...runtimeOptions,
    conversationScope: 'rhino',
    defaultExecutionSource: 'rhino',
    imageModel: output.model,
    imageResolution: output.resolution,
    imageAspectRatio: output.aspectRatio,
    imageQuality: output.quality,
    imageResolutionOptions: output.resolutionOptions.map(option => option.value),
    imageAspectRatioOptions: output.aspectRatioOptions.map(option => option.value),
    imageMaskMode,
    imageMaskAttachmentId: undefined,
  });
  useRhinoBridge({
    runtime,
    canvasId,
    selectedItems: resolveSelectedItems,
    modelOptions: runtimeOptions.modelOptions || [],
    imageModel: output.model,
    imageModelOptions,
    imageAspectRatio: output.aspectRatio,
    imageAspectRatioOptions: output.aspectRatioOptions,
    imageResolution: output.resolution,
    imageResolutionOptions: output.resolutionOptions,
    imageQuality: output.quality,
    imageQualityOptions: output.qualityOptions,
    onImageAspectRatioChange: value => updateSetting('aspectRatio', value),
    onImageResolutionChange: value => updateSetting('resolution', value),
    onImageQualityChange: value => updateSetting('quality', value),
    imageMaskMode,
    onNotice: runtimeOptions.onNotice,
    onImageModelChange: value => updateSetting('model', value),
    onImageMaskModeChange: setImageMaskMode,
  });
  return null;
}
