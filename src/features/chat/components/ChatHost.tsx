import { readRhinoImageSettings, resolveRhinoImageSettings, RHINO_IMAGE_SETTINGS_KEY, type RhinoImageSettings } from '../../rhino/rhinoImageSettings';
import { useDesignMemoryConversationRequest } from '../../designMemory/navigation';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { prepareChatImageAttachment } from '../attachments/prepareChatImageAttachment';
import type { AgentCanvasSelectionItem } from '../../agentModel';
import type { PendingChatAttachment } from '../model/chatTypes';
import { getChatLocalFileExtension } from '../attachments/chatLocalFileAttachments';
import { prepareFileAttachment } from '../attachments/chatFileImage';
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
import { assertRhinoResultTarget, getRhinoTools, prepareCanvasRhinoTurn, shouldForkRhinoTarget, useRhinoBridge, withRhinoTools } from '../../rhino/useRhinoBridge';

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

const prepareChatAttachment = async (attachment: PendingChatAttachment) => {
  const jsonFile = attachment.type === 'file' && getChatLocalFileExtension(attachment.path) === 'json';
  if (['file', 'video', 'audio'].includes(attachment.type) && !jsonFile) return prepareFileAttachment(attachment);
  if (attachment.type === 'workflow' || jsonFile) {
    const source = attachment.path.trim();
    if (!source || /^workflow:\/\//i.test(source)) return attachment;
    const isJson = getChatLocalFileExtension(source) === 'json';
    const payload = await invoke<unknown>('read_canvas_template_json', isJson ? { path: source, workflowOnly: true } : { path: source })
      .catch(error => { if (jsonFile) return null; throw error; });
    if (isJson && payload === null) {
      return prepareFileAttachment({ ...attachment, type: 'file' });
    }
    const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
    const workflow = Array.isArray(record.workflows) ? record.workflows[0] : record.workflow ?? record;
    const workflowRecord = workflow && typeof workflow === 'object' ? workflow as Record<string, unknown> : {};
    const nodes = Array.isArray(workflowRecord.nodes) ? workflowRecord.nodes : [];
    const snapshot = createCanvasWorkflowSnapshot(nodes, String(workflowRecord.label || source.split(/[\\/]/).pop() || '导入工作流'), 'file');
    const structureHash = workflowSnapshotHash({ ...snapshot, metadata: { workflows: record.workflows || workflow } });
    return { ...attachment, type: 'workflow' as const, path: `workflow://${structureHash}`, metadataJson: JSON.stringify({ snapshot, structureHash, raw: payload }) };
  }
  return prepareChatImageAttachment(attachment);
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
  const { account, chatAccountKey, scheduleQuotaRefresh } = useCloudAccount();
  const canvasChatVisible = useCanvasChatVisibility();
  const canvasWorkflowResult = useCanvasWorkflowProgress(chatAccountKey);
  const workflowConversationRequest = useCanvasWorkflowConversationRequest(chatAccountKey);
  const inCanvas = viewProps.variant === 'canvas';
  const resolvedVisible = visible && (!inCanvas || canvasChatVisible);
  const [imageQuality, setImageQuality] = useState('');
  const [imageMaskMode, setImageMaskMode] = useState<'off' | 'on'>('off');
  const [imageMaskAttachmentId, setImageMaskAttachmentId] = useState('');
  const effectiveImageQuality = imageQualities.includes(imageQuality) ? imageQuality : imageQualities[0] || '';
  const [permissionCards, setPermissionCards] = useState<Record<string, NonNullable<ChatViewProps['permissionCard']>>>({});
  const requestDecision = (
    conversationId: string, signal: AbortSignal, kind: 'permission' | 'rhino-restart', reason: string,
  ) =>
    new Promise<boolean>(resolve => {
      if (signal.aborted) return resolve(false);
      const finish = (approved: boolean) => {
        signal.removeEventListener('abort', cancel);
        setPermissionCards(cards => {
          if (cards[conversationId]?.resolve !== finish) return cards;
          const next = { ...cards };
          delete next[conversationId];
          return next;
        });
        resolve(approved);
      };
      const cancel = () => finish(false);
      signal.addEventListener('abort', cancel, { once: true });
      setPermissionCards(cards => ({ ...cards, [conversationId]: { kind, conversationId, reason, resolve: finish } }));
      if (kind !== 'permission') return;
      // Notify once per request, never on a re-render or when revisiting the chat.
      // Keep the task, conversation and permission decision inside the app.
      if (isTauri() && /Windows/i.test(navigator.userAgent) && globalThis.Notification?.permission !== 'denied') {
        void invoke('show_system_notification', {
          title: '聊天任务需要完全权限',
          body: '请回到应用，在聊天输入框上方选择是否切换权限。',
        }).catch(() => { /* The in-app prompt remains usable without a system notification. */ });
      }
    });
  const confirmPermission: NonNullable<UseChatRuntimeOptions['confirmFullPermission']> = (reason, conversationId, signal) =>
    requestDecision(conversationId, signal, 'permission', reason);
  const confirmRhinoRestart = (conversationId: string, signal: AbortSignal) =>
    requestDecision(conversationId, signal, 'rhino-restart', '上次启动时未发送建模任务。原启动记录会保留，可能仍有一个空白的 Rhino 进程在运行。');
  const runtimeOptions: UseChatRuntimeOptions = {
    chatAccountKey,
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
    confirmFullPermission: viewProps.workbench || inCanvas ? confirmPermission : undefined,
    confirmRhinoRestart,
    productProfile: productProfile ?? (inCanvas ? 'canvas' : 'chat'),
    conversationScope: inCanvas ? 'canvas' : 'desktop',
    resumeVisible: resolvedVisible && Boolean(account && model.trim()) && !viewProps.modelOptionsLoading,
    getActiveCanvasId,
    rhinoCanvasId: canvasId,
    prepareCanvasRhinoTurn: (conversationId, text, continuation) => prepareCanvasRhinoTurn(conversationId, canvasId, text, continuation),
    shouldForkRhinoTarget: (conversationId, text) => shouldForkRhinoTarget(conversationId, canvasId, text),
  });
  useDrawerAutomationRunner(!inCanvas && !runtime.loading && model.trim() && account
    ? account.email || account.enterprise?.userId || 'wallet' : null, runtime.executeAutomationRun);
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
    const saved = getWorkflowChatBinding(canvasId);
    const binding = saved && runtime.conversations.some(item => item.id === saved.conversationId) ? saved : undefined;
    setWorkflowConversationId(binding?.conversationId || '');
    setSavedWorkflowResult(binding?.result);
    activeWorkflowBindingRef.current = binding || null;
    if (binding && !pendingMemorySelection) {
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
        permissionCard={permissionCards[runtime.activeConversationId || '']}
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
