import { ThemeView } from '../../drawer/components/WorkbenchThemeViews';
import { refreshGithubSkills } from '../skills/githubSkillClient';
import { collectChatHtmlArtifacts, type ChatHtmlArtifact } from '../html/chatHtmlArtifacts';
import { ChatHtmlPreview } from './ChatHtmlPreview';
import { ChatDocumentPreview, canPreviewChatDocument, type ChatDocumentSource } from './ChatDocumentPreview';
import { attachmentGalleryImage } from './ChatAttachmentList';
import { ChatImageGallery } from './ChatImageGallery';
import { ChatActivityRing } from './ChatActivityRing';
import { ChatWorkbenchHistory } from './ChatWorkbenchHistory';
import { ChatHomeShortcuts, type ChatHomeModule, type ChatHomePlugins } from './ChatHomeShortcuts';
import { ChatWorkbenchPreview, type WorkbenchDocumentTab, type WorkspaceRenderer, type WorkspaceTab } from './ChatWorkbenchPreview';
import { ChatPermissionPicker, ChatWorkspaceControls } from './ChatWorkspaceControls';
import { ChatWorkspaceHome } from './ChatWorkspaceHome';
import { publicPageFollowupAnchor } from '../runtime/chatPublicPageSource';
import { latestChatUsageMessage, tokenUsageScope } from '../runtime/walletChargeUsage';
import { matchesVisibleUiReference, prepareEmbeddedBrowserHandoff, resolveEmbeddedBrowserIntent, standaloneBrowserDraft } from '../browser/chatEmbeddedBrowserIntent';
import { useChatBrowserPreview, type BrowserBridge, type WorkbenchBrowserWindow } from '../browser/useChatBrowserPreview';
import { ChatProjectDialog } from './ChatProjectDialog';
import { goalPrompt } from '../tools/dshGoalProgress';
import { ChatProjectGit } from './ChatProjectGit';
import { addChatProject, assignChatProject, readChatHistoryPreferences, updateChatHistoryPreferences, useChatHistoryPreferences } from '../storage/chatWorkbenchHistoryPreferences';
import { conversationDisplayTitle } from '../model/chatConversationTitle';
import { chatTurnOrder } from '../model/chatTurnOrder';
import { Activity, Bot, Check, Database, FolderOpen, Gauge, KeyRound, MessageSquarePlus, PanelLeft, PanelRight, Sparkles, Trash2, Upload, Workflow, X } from 'lucide-react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type SetStateAction } from 'react';
import type { WorkbenchPluginDraft } from '../../drawer/components/WorkbenchPluginWorkspace';
import { DrawerChatStatusPhrases } from './ChatThinkingPanel';
import { chatModuleApiScopes, useDrawerChatStatusPlugin, useDrawerNativeExtensions, type NativePluginEntry } from '../../drawer/drawerNativeExtensions';
import { useNativeChatPluginApi } from '../runtime/nativePluginApi';
import { createPortal } from 'react-dom';
import type { AgentCanvasSelectionItem, WorkflowResultCardData } from '../../agentModel';
import { deliveredFiles } from '../runtime/chatDeliveryLedger';
import { fileCardKey, getGeneratedMediaFromToolCall, type ChatGeneratedMedia, type ChatImageModelOption, type ChatMessage, type PendingChatAttachment } from '../model/chatTypes';
import { getVisibleSelectionChatAttachments, selectionToChatAttachments } from '../attachments/chatSelectionAttachments';
import { getAssetById } from '../../../services/assetsApi';
import type { BufferItem } from '../../../types';
import { createDrawerChatAttachments, drawerAttachmentSource, CHAT_ATTACHMENT_DROP, CHAT_ATTACHMENT_HOVER, createPendingChatAttachments, type ChatAttachmentDrop } from '../attachments/chatLocalFileAttachments';
import { saveChatAttachmentFiles } from '../attachments/chatClipboardAttachments';
import { ChatLinkNavigation } from './chatLinkNavigation';
import { listenForChatLinks } from '../browser/chatOpenLink';
import { DRAWER_ITEM_DRAG_TYPE, getWebImageFromDataTransfer } from '../../dragData';
import {
  createCanvasWorkflowSnapshot,
  createWorkflowAttachment,
  getSelectedWorkflowAttachmentLabel,
  getWorkflowSelectionKey,
  type ChatWorkflowAttachmentOption,
  type ChatWorkflowAttachmentSnapshot,
} from '../attachments/chatWorkflowAttachments';
import { clearChatWorkflowDraft, loadChatWorkflowDraft, saveChatWorkflowDraft } from '../attachments/chatWorkflowDraftStore';
import { setCanvasChatSidebarWidth } from '../runtime/canvasChatVisibility';
import { CHAT_SKILLS_CHANGED_EVENT, getSelectedChatSkill, isChatAutoMatchEnabled, loadSelectableChatSkills, selectChatSkill, suggestChatSkill, type ChatSkill } from '../skills/chatSkills';
import { isAutomaticChatModel, normalizeSupportedChatModel, readLastChatModel, rememberChatModel, resolveAvailableChatModels, subscribeLastChatModel } from '../runtime/chatModelSelection';
import type { useChatRuntime } from '../runtime/useChatRuntime';
import type { ChatWorkbenchModule } from '../tools/chatWorkbenchActions';
import { ChatComposer, type WorkspaceCommand } from './ChatComposer';
import { chooseSkillMention, skillMentions, type MentionCatalog, type SkillMention } from './chatComposerMenu';
import { discoverDshProjectSkill } from '../tools/dshWorkspaceTools';
import { ChatTaskPlan } from './ChatTaskPlan';
import { syncChatPlanningWorkspace } from '../tools/chatTaskPlan';
import { ChatQuestionPanel } from '../interaction/ChatQuestionPanel';
import { ChatToolApproval } from './ChatToolApproval';
import { reviewChatApproval } from '../runtime/chatHarnessApproval';
import { getSelectedDshSkill } from '../skills/dshSelectedSkill';
import { useDesktopPluginChat, usePublishDesktopPluginContext } from '../runtime/desktopPluginChat';
import { getWorkspacePermission, readWorkspacePreferences, saveWorkspacePreferences, workspacePermissionChanged, type WorkspacePermission, type WorkspacePreferences } from '../runtime/chatWorkspace';
import { exportChatWorkspace } from '../storage/chatWorkspaceExport';
import { listChatMessages, readChatHistory } from '../storage/chatStorage';
import { ChatAgentPanel } from './ChatAgentPanel';
import { isChatAgentCreationFollowup, isChatAgentCreationRequest } from '../tools/chatToolDefinitions';
import { ChatMessageList } from './ChatMessageList';
import { interruptedPrototypeBrief } from '../prototypes/prototypeDeliveryPolicy';
import { createChatThinkingStepId } from '../runtime/chatThinkingRuntime';
import { isPausedChatTask } from '../runtime/chatPausedTask';
import { confirm } from '../../../app/components/AppConfirmation';
import { open } from '@tauri-apps/plugin-dialog';
import { selectConversationRange } from '../model/conversationSelection';
import './chat.css';

type ChatRuntime = ReturnType<typeof useChatRuntime>;
type HtmlPreviewSelection = { conversationId: string; selectedId?: string; followLatest: boolean };
type DocumentPreviewSelection = { conversationId: string; tabs: WorkbenchDocumentTab[]; activeId: string };
const WorkflowIcon = () => <Workflow size={14} />;

export type ChatWorkbenchProps = {
  active: boolean;
  historyTarget: HTMLElement | null;
  onHistorySelect: () => void;
  newConversationRequested?: boolean;
  onNewConversationHandled?: () => void;
  pluginDraft?: WorkbenchPluginDraft;
  onPluginDraftApplied?: (id: string) => void;
  onOpenModule?: (module: ChatHomeModule) => void;
  homeModuleOrder?: readonly ChatHomeModule[];
  onWorkspaceScope?: (path: string) => void;
  onNavigateModule?: (module: ChatWorkbenchModule) => void;
  homePlugins?: ChatHomePlugins;
  floatingBrowser?: WorkbenchBrowserWindow;
  onOpenBrowser?: BrowserBridge['openBrowser'];
};

export type ChatViewProps = {
  runtime: ChatRuntime;
  permissionCard?: { kind?: 'permission' | 'rhino-restart'; conversationId: string; reason: string; resolve: (approved: boolean) => void };
  variant: 'canvas' | 'drawer';
  browserBridge?: BrowserBridge;
  workbench?: ChatWorkbenchProps;
  visible?: boolean;
  width?: number;
  topOffset?: number;
  onWidthChange?: (width: number) => void;
  onClose: () => void;
  selectedItems: AgentCanvasSelectionItem[];
  modelOptions?: string[];
  modelOptionsLoading?: boolean;
  onRefreshModelOptions?: () => void | Promise<unknown>;
  imageModel: string;
  imageModelOptions?: ChatImageModelOption[];
  onImageModelChange: (model: string) => void;
  imageAspectRatio: string;
  imageAspectRatioOptions?: ChatImageModelOption[];
  onImageAspectRatioChange: (aspectRatio: string) => void;
  imageQuality?: string;
  imageQualityOptions?: ChatImageModelOption[];
  onImageQualityChange?: (quality: string) => void;
  imageMaskMode?: 'off' | 'on';
  onImageMaskModeChange?: (value: 'off' | 'on') => void;
  imageMaskAttachmentId?: string;
  onImageMaskAttachmentChange?: (id: string) => void;
  imageResolution: string;
  imageResolutionOptions?: ChatImageModelOption[];
  onImageResolutionChange: (resolution: string) => void;
  onAddGeneratedToCanvas?: (media: ChatGeneratedMedia) => void;
  onClearSelectedItems?: () => void;
  workflowResult?: WorkflowResultCardData;
  workflowAttachmentOptions?: ChatWorkflowAttachmentOption[];
  resolveSelectedWorkflowSnapshot?: (nodeId: string) => ChatWorkflowAttachmentSnapshot | undefined;
};

const CANVAS_CHAT_HISTORY_WIDTH = 116;
const CANVAS_CHAT_EDGE_GAP = 8;

export const ChatView = memo(function ChatView({
  runtime,
  permissionCard,
  variant,
  browserBridge,
  workbench,
  visible = true,
  width,
  topOffset = 0,
  onWidthChange,
  onClose,
  selectedItems,
  modelOptions = [],
  modelOptionsLoading = false,
  onRefreshModelOptions,
  imageModel,
  imageModelOptions = [],
  onImageModelChange,
  imageAspectRatio,
  imageAspectRatioOptions = [],
  onImageAspectRatioChange,
  imageQuality,
  imageQualityOptions,
  onImageQualityChange,
  imageMaskMode = 'off',
  onImageMaskModeChange,
  imageMaskAttachmentId = '',
  onImageMaskAttachmentChange,
  imageResolution,
  imageResolutionOptions = [],
  onImageResolutionChange,
  onAddGeneratedToCanvas,
  onClearSelectedItems,
  workflowResult,
  workflowAttachmentOptions = [],
  resolveSelectedWorkflowSnapshot,
}: ChatViewProps) {
  const inWorkbench = variant === 'drawer' && workbench?.active;
  const inCanvas = variant === 'canvas';
  const useWorkbenchStyle = Boolean(inWorkbench || inCanvas);
  const [workspace, setWorkspace] = useState<{ id: string; path: string }>();
  const [workspaceError, setWorkspaceError] = useState('');
  const [attachmentImports, setAttachmentImports] = useState<ReadonlyMap<string, number>>(() => new Map());
  const attachmentImportControllers = useRef(new Map<string, AbortController>());
  useEffect(() => () => {
    for (const controller of attachmentImportControllers.current.values()) controller.abort();
  }, []);
  const [workspaceNotice, setWorkspaceNotice] = useState('');
  const [permissionSelection, setPermissionSelection] = useState<{ id: string; value: WorkspacePermission }>();
  const [preferenceSelection, setPreferenceSelection] = useState<{ id: string; value: WorkspacePreferences }>();
  const [permissionOpen, setPermissionOpen] = useState(false);
  const [workspaceDialog, setWorkspaceDialog] = useState<'goal' | 'feedback' | 'reference' | null>(null);
  const [workspaceDraft, setWorkspaceDraft] = useState('');
  const [workspaceJob, setWorkspaceJob] = useState(false);
  const [projectDialogAnchor, setProjectDialogAnchor] = useState<HTMLElement | null>(null);
  const projects = useChatHistoryPreferences();
  const [referenceQuery, setReferenceQuery] = useState('');
  const referenceDraft = useRef<{ id: string; value: string; clean: string } | undefined>(undefined);
  const sessionId = runtime.activeConversationId || '';
  const rhinoRestart = permissionCard?.kind === 'rhino-restart';
  const activeConversationIdRef = useRef(runtime.activeConversationId);
  activeConversationIdRef.current = runtime.activeConversationId;
  const preferences = preferenceSelection?.id === sessionId ? preferenceSelection.value : readWorkspacePreferences(sessionId);
  const permission = permissionSelection?.id === sessionId ? permissionSelection.value : 'workspace';
  const choosingWorkspace = useRef(false);
  useEffect(() => {
    if (!visible || !runtime.activeConversationId) return;
    let current = true;
    const id = runtime.activeConversationId;
    setWorkspaceError('');
    void invoke<string | null>('desktop_harness_project', { conversationId: id }).then(path => {
      if (current) setWorkspace({ id, path: path ?? '' });
    }).catch(error => { if (current) setWorkspaceError(String(error)); });
    return () => { current = false; };
  }, [visible, runtime.activeConversationId]);
  useEffect(() => {
    if (!visible || !sessionId || !useWorkbenchStyle) return;
    let current = true;
    void getWorkspacePermission(sessionId).then(value => {
      if (current) setPermissionSelection({ id: sessionId, value });
    }).catch(error => { if (current) setWorkspaceError(String(error)); });
    const syncPermission = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; value: WorkspacePermission }>).detail;
      if (detail?.id !== sessionId) return;
      current = false; // An earlier permission read must not overwrite the confirmed switch.
      setPermissionSelection(detail);
    };
    window.addEventListener(workspacePermissionChanged, syncPermission);
    return () => {
      current = false;
      window.removeEventListener(workspacePermissionChanged, syncPermission);
    };
  }, [visible, sessionId, useWorkbenchStyle]);
  const projectPath = workspace?.id === runtime.activeConversationId ? workspace.path : '';
  const onWorkspaceScope = workbench?.onWorkspaceScope;
  useEffect(() => {
    if (visible && workspace && workspace.id === sessionId) onWorkspaceScope?.(workspace.path);
  }, [visible, workspace, sessionId, onWorkspaceScope]);
  const projectName = projects.projects.find(project => project === projects.assignment[sessionId]) || '';
  const chooseWorkspace = async (id = runtime.activeConversationId) => {
    setWorkspaceError('');
    try {
      const path = await invoke<string | null>('desktop_harness_choose_project', { conversationId: id });
      if (path) setWorkspace({ id, path });
    } catch (error) { setWorkspaceError(String(error)); }
  };
  const shellRef = useRef<HTMLElement>(null);
  const browserPreview = useChatBrowserPreview(sessionId, visible, variant, browserBridge);
  const browserPreviewRef = useRef(browserPreview);
  browserPreviewRef.current = browserPreview;
  const floatingBrowser = browserBridge?.window;
  const creatingBrowserSession = useRef(false);
  const browserReview = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => browserReview.current?.abort(), [sessionId, visible]);
  const [previewWidth, setPreviewWidth] = useState(45);
  const [previewMode, setPreviewMode] = useState<WorkspaceTab>('workspace');
  const [localInput, setLocalInput] = useState('');
  const [workbenchInputs, setWorkbenchInputs] = useState(() => new Map<string, string>());
  const handlingNewConversation = useRef(false);
  const newConversationRequested = workbench?.newConversationRequested;
  const onNewConversationHandled = workbench?.onNewConversationHandled;
  const { activeConversation, activeConversationId, activityById, loading, messages, newConversation } = runtime;
  useEffect(() => {
    if (!visible || !inWorkbench || loading || !newConversationRequested || handlingNewConversation.current) return;
    handlingNewConversation.current = true;
    const reuseDraft = activeConversationId && activeConversation?.title === '新对话'
      && !activeConversation.firstUserMessage && !messages.length && !activityById?.has(activeConversationId)
      && !projects.assignment[activeConversationId] && !projects.sectionAssignment[activeConversationId]
      && !projects.pinned.includes(activeConversationId);
    void (async () => {
      if (!reuseDraft) await newConversation();
      requestAnimationFrame(() => shellRef.current?.querySelector<HTMLTextAreaElement>('[data-chat-composer-input]')?.focus());
    })().catch(error => setWorkspaceError(String(error))).finally(() => {
      handlingNewConversation.current = false;
      onNewConversationHandled?.();
    });
  }, [visible, inWorkbench, loading, newConversationRequested, activeConversation, activeConversationId, activityById, messages,
    newConversation, projects, onNewConversationHandled]);
  const perConversationDrafts = Boolean(workbench) || inCanvas;
  const input = perConversationDrafts ? workbenchInputs.get(sessionId) ?? '' : localInput;
  const latestDraft = useRef(input);
  latestDraft.current = input;
  const setInput = useCallback((update: SetStateAction<string>) => {
    if (!perConversationDrafts) {
      setLocalInput(update);
      return;
    }
    setWorkbenchInputs(previous => {
      const current = previous.get(sessionId) ?? '';
      const next = typeof update === 'function' ? update(current) : update;
      if (next === current) return previous;
      const drafts = new Map(previous);
      if (next) drafts.set(sessionId, next);
      else drafts.delete(sessionId);
      return drafts;
    });
  }, [perConversationDrafts, sessionId]);
  const [localPage, setLocalPage] = useState<{ conversationId: string; artifact: ChatHtmlArtifact }>();
  const htmlArtifacts = useMemo(() => [
    ...collectChatHtmlArtifacts(runtime.messages, sessionId),
    ...(localPage?.conversationId === sessionId ? [localPage.artifact] : []),
  ], [runtime.messages, sessionId, localPage]);
  const [htmlPreview, setHtmlPreview] = useState<HtmlPreviewSelection | null>(null);
  useEffect(() => {
    if (!inWorkbench || !visible || !sessionId || !runtime.registerUiReferenceReader || !isTauri()) return;
    let attached = true;
    const unregister = runtime.registerUiReferenceReader(async (requested, conversationId, signal) => {
      const current = () => attached && !signal.aborted && activeConversationIdRef.current === conversationId;
      if (!current()) return;
      const preview = browserPreviewRef.current;
      if (!matchesVisibleUiReference(requested, preview.getVisibleUrl())) {
        preview.open(requested, conversationId, () => setHtmlPreview({ conversationId, followLatest: false }));
      }
      const deadline = Date.now() + 9000;
      while (current() && Date.now() < deadline) {
        const panel = browserPreviewRef.current;
        const url = panel.getVisibleUrl();
        if (url && matchesVisibleUiReference(requested, url)) {
          const structure = await panel.readVisibleStructure(url).catch(() => undefined);
          if (!current()) return;
          if (structure && browserPreviewRef.current.getVisibleUrl() === url) return JSON.parse(structure);
        }
        await new Promise(resolve => window.setTimeout(resolve, 250));
      }
    });
    return () => { attached = false; unregister(); };
  }, [inWorkbench, visible, sessionId, runtime.registerUiReferenceReader]);
  const [documentPreview, setDocumentPreview] = useState<DocumentPreviewSelection | null>(null);
  const documents = documentPreview?.conversationId === sessionId ? documentPreview : null;
  const activeDocument = documents?.tabs.find(tab => tab.id === documents.activeId);
  useEffect(() => {
    setDocumentPreview(current => current?.conversationId === sessionId ? current : null);
  }, [sessionId]);
  const openHtmlPreview = useCallback((id?: string) => {
    setPreviewMode('html');
    setHtmlPreview({ conversationId: runtime.activeConversationId || '', selectedId: id, followLatest: !id || id === htmlArtifacts[htmlArtifacts.length - 1]?.id });
  }, [runtime.activeConversationId, htmlArtifacts]);
  const isCurrentDocumentSession = () => activeConversationIdRef.current === sessionId
    && runtime.getConversationState().activeConversationId === sessionId;
  const openDocumentPreview = (source: ChatDocumentSource, originConversationId = sessionId) => {
    if (!sessionId || originConversationId !== sessionId || !isCurrentDocumentSession()
      || (source.kind !== 'changes' && !canPreviewChatDocument(source.name))) return;
    const id = JSON.stringify([source.kind, source.path, ...(source.kind === 'changes' ? [source.index] : [])]);
    setDocumentPreview(current => {
      const tabs = inWorkbench && current?.conversationId === sessionId ? current.tabs : [];
      return { conversationId: sessionId, tabs: tabs.some(tab => tab.id === id) ? tabs : [...tabs, { id, source }], activeId: id };
    });
    if (inWorkbench) setHtmlPreview(current => current?.conversationId === sessionId
      ? current : { conversationId: sessionId, followLatest: true });
    setPreviewMode('document');
  };
  const selectDocument = (id: string) => {
    if (!isCurrentDocumentSession() || !documents?.tabs.some(tab => tab.id === id)) return;
    setDocumentPreview({ ...documents, activeId: id });
    setPreviewMode('document');
  };
  const closeDocument = (id: string) => {
    if (!documents || !isCurrentDocumentSession()) return;
    const index = documents.tabs.findIndex(tab => tab.id === id);
    if (index < 0) return;
    const tabs = documents.tabs.filter(tab => tab.id !== id);
    const activeId = documents.activeId === id ? (tabs[index] || tabs[index - 1])?.id : documents.activeId;
    setDocumentPreview(activeId ? { ...documents, tabs, activeId } : null);
    if (!activeId && previewMode === 'document') setPreviewMode(inWorkbench ? 'workspace' : 'html');
  };
  const closePreview = () => {
    setHtmlPreview(current => current?.conversationId === sessionId ? null : current);
    setDocumentPreview(current => current?.conversationId === sessionId ? null : current);
  };
  const [selectedConversationIds, setSelectedConversationIds] = useState<string[]>([]);
  const conversationSelectionAnchor = useRef('');
  const deleteSelectedConversations = async (ids: string[]) => {
    if (!ids.length || !await confirm(`确认删除 ${ids.length} 个对话？`, { title: '删除对话', kind: 'warning' })) return [];
    const deleted = await runtime.deleteConversations(ids);
    setSelectedConversationIds(current => current.filter(id => !deleted.includes(id)));
    return deleted;
  };
  useEffect(() => { setSelectedConversationIds(current => current.filter(id => runtime.conversations.some(item => item.id === id))); }, [runtime.conversations]);
  const [skills, setSkills] = useState<ChatSkill[]>(loadSelectableChatSkills);
  useEffect(() => {
    if ((inWorkbench || inCanvas) && visible) void refreshGithubSkills().catch(() => {});
  }, [inCanvas, inWorkbench, visible]);
  const [skillRevision, setSkillRevision] = useState(0);
  const [agentPanelOpen, setAgentPanelOpen] = useState(false);
  const creatingAgentSession = useRef(false);
  const [attachmentDragging, setAttachmentDragging] = useState(false);
  const [suggestedSkill, setSuggestedSkill] = useState<ChatSkill | null>(null);
  const [attachments, setAttachments] = useState<PendingChatAttachment[]>([]);
  const displacedDraftAttachments = useRef(new Map<string, PendingChatAttachment[]>());
  const attachmentTargetRef = useRef<HTMLDivElement>(null);
  const [ignoredSelectionAttachmentIds, setIgnoredSelectionAttachmentIds] = useState<string[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [workflowPickerOpen, setWorkflowPickerOpen] = useState(false);
  const [workflowCandidateActive, setWorkflowCandidateActive] = useState(false);
  const [workflowCandidateBaselineKey, setWorkflowCandidateBaselineKey] = useState('');
  const attachmentOwnerRef = useRef(runtime.activeConversationId);
  const [loadedAttachmentOwner, setLoadedAttachmentOwner] = useState<string>();
  const resizeRef = useRef<{ startX: number; startWidth: number } | null>(null);
  useEffect(() => {
    const refresh = () => { setSkills(loadSelectableChatSkills()); setSkillRevision(value => value + 1); setSuggestedSkill(null); };
    window.addEventListener(CHAT_SKILLS_CHANGED_EVENT, refresh);
    window.addEventListener('storage', refresh);
    return () => { window.removeEventListener(CHAT_SKILLS_CHANGED_EVENT, refresh); window.removeEventListener('storage', refresh); };
  }, []);
  const selectedSkill = useMemo(
    () => getSelectedChatSkill(runtime.activeConversationId),
    [runtime.activeConversationId, skillRevision],
  );
  const nativeSkill = getSelectedDshSkill(runtime.activeConversationId);
  const activeSkillName = selectedSkill?.name ?? nativeSkill?.name;
  const [skillCatalog, setSkillCatalog] = useState<{ id: string; path: string; catalog: MentionCatalog }>();
  const loadCatalog = visible && useWorkbenchStyle && !!sessionId && isTauri();
  useEffect(() => {
    if (!loadCatalog) return;
    let disposed = false;
    void discoverDshProjectSkill(sessionId).then(catalog => {
      if (!disposed) setSkillCatalog({ id: sessionId, path: projectPath, catalog });
    });
    return () => { disposed = true; };
  }, [loadCatalog, sessionId, projectPath, skillRevision]);
  const currentCatalog = skillCatalog?.id === sessionId && skillCatalog.path === projectPath ? skillCatalog : undefined;
  const mentions = useMemo(() => skillMentions(skills, inCanvas, currentCatalog?.catalog), [skills, inCanvas, currentCatalog]);
  const resolveAgentSession = async () => {
    if (runtime.loading || creatingAgentSession.current) return;
    const activeId = runtime.getConversationState().activeConversationId || '';
    if (activeId !== sessionId) return;
    if (activeId) return activeId;
    creatingAgentSession.current = true;
    try {
      const { id } = await runtime.newConversation();
      if (runtime.getConversationState().activeConversationId === id) {
        if (perConversationDrafts) setWorkbenchInputs(previous => {
          const draft = previous.get('');
          if (!draft || previous.has(id)) return previous;
          const next = new Map(previous);
          next.delete('');
          return next.set(id, draft);
        });
        return id;
      }
    } catch (error) {
      setWorkspaceError(String(error));
    } finally {
      creatingAgentSession.current = false;
    }
  };
  const chooseMention = async (item: SkillMention) => {
    try {
      const id = await resolveAgentSession();
      if (!id) return false;
      const chosen = await chooseSkillMention(id, item, () =>
        runtime.getConversationState().activeConversationId === id && latestDraft.current === input);
      if (chosen) { setSuggestedSkill(null); setAgentPanelOpen(false); setWorkspaceError(''); }
      return chosen;
    } catch (error) {
      if (activeConversationIdRef.current === sessionId) setWorkspaceError(String(error));
      return false;
    }
  };
  const toggleAgentPanel = async () => {
    if (agentPanelOpen) setAgentPanelOpen(false);
    else if (await resolveAgentSession()) setAgentPanelOpen(true);
  };
  useEffect(() => { setSuggestedSkill(null); }, [runtime.activeConversationId]);
  useEffect(() => {
    const previousOwner = attachmentOwnerRef.current;
    if (previousOwner && previousOwner !== runtime.activeConversationId && attachments.length) {
      const draft = displacedDraftAttachments.current.get(previousOwner) ?? [];
      displacedDraftAttachments.current.set(previousOwner, [...new Map([...draft, ...attachments].map(item => [item.path, item])).values()]);
    }
    attachmentOwnerRef.current = runtime.activeConversationId;
    setWorkflowCandidateActive(false);
    setWorkflowCandidateBaselineKey('');
    setWorkflowPickerOpen(false);
    const saved = inCanvas ? loadChatWorkflowDraft(runtime.activeConversationId) : [];
    const displaced = displacedDraftAttachments.current.get(runtime.activeConversationId || '') ?? [];
    const draft = [...new Map([...saved, ...displaced].map(item => [item.path, item])).values()];
    displacedDraftAttachments.current.delete(runtime.activeConversationId || '');
    // The first Canvas conversation can be created from the composer or Skill panel.
    setAttachments(previous => !previousOwner && previous.length ? previous : draft);
    setLoadedAttachmentOwner(runtime.activeConversationId);
  }, [inCanvas, runtime.activeConversationId]);
  const appliedPluginDraft = useRef('');
  const incomingPluginDraft = workbench?.pluginDraft;
  const acknowledgePluginDraft = workbench?.onPluginDraftApplied;
  useEffect(() => {
    if (!visible || !inWorkbench || runtime.loading || !incomingPluginDraft
      || appliedPluginDraft.current === incomingPluginDraft.id) return;
    appliedPluginDraft.current = incomingPluginDraft.id;
    if (sessionId && attachments.length) displacedDraftAttachments.current.set(sessionId, attachments);
    void runtime.newConversation().then(async conversation => {
      setWorkbenchInputs(previous => new Map(previous).set(conversation.id, incomingPluginDraft.prompt));
      if (incomingPluginDraft.autoSend) {
        await runtime.sendMessage(incomingPluginDraft.prompt, [], undefined, () => {
          setWorkbenchInputs(previous => new Map(previous).set(conversation.id, ''));
        }, undefined, 'desktop', conversation.id);
        return;
      }
      requestAnimationFrame(() => shellRef.current?.querySelector<HTMLTextAreaElement>('[data-chat-composer-input]')?.focus());
    }).catch(error => setWorkspaceError(`无法打开插件草稿：${String(error)}`))
      .finally(() => acknowledgePluginDraft?.(incomingPluginDraft.id));
  }, [visible, inWorkbench, runtime.loading, runtime.newConversation, runtime.sendMessage, sessionId, attachments, incomingPluginDraft, acknowledgePluginDraft]);
  useEffect(() => {
    if (!inCanvas || loadedAttachmentOwner !== runtime.activeConversationId) return;
    saveChatWorkflowDraft(runtime.activeConversationId, attachments);
  }, [attachments, inCanvas, loadedAttachmentOwner, runtime.activeConversationId]);
  const [pendingModels, setPendingModels] = useState(() => new Map<string, string>());
  const pendingModel = pendingModels.get(sessionId);
  const [queuedTurns, setQueuedTurns] = useState<{ id: string; conversationId: string; text: string; draft?: string; sourceAnchor?: string;
    attachments: PendingChatAttachment[]; model: string; createdAt: number; waitingFor?: string; inserting?: 'submitting' | 'native'; paused?: boolean }[]>([]);
  const drainingTurns = useRef(new Set<string>());
  const submitting = useRef(new Set<string>());
  const submitInsertion = useCallback((turn: typeof queuedTurns[number]) => {
    const { id, conversationId, text, attachments, createdAt } = turn;
    if (submitting.current.has(id)) return;
    submitting.current.add(id);
    const applied = () => setQueuedTurns(current => current.filter(item => item.id !== id));
    const settled = (accepted: boolean, paused = false) => {
      submitting.current.delete(id);
      setQueuedTurns(current => current.map(item => item.id === id ? { ...item, waitingFor: undefined,
        inserting: accepted ? 'native' : undefined, paused: paused || item.paused } : item));
    };
    void runtime.insertIntoActiveTurn(conversationId, id, text, applied, attachments, createdAt)
      .then(accepted => settled(accepted), () => settled(false, true));
  }, [runtime.insertIntoActiveTurn]);
  const pauseQueue = useCallback((conversationId: string) => {
    setQueuedTurns(current => current.map(turn => turn.conversationId === conversationId ? { ...turn, paused: true } : turn));
  }, []);
  const lastModel = useSyncExternalStore(subscribeLastChatModel, readLastChatModel, () => '');
  const savedModel = normalizeSupportedChatModel(activeConversation?.model);
  const pinnedModel = pendingModel || (!inCanvas && !isAutomaticChatModel(savedModel) ? savedModel : '');
  const model = pinnedModel || lastModel || (!modelOptions.length ? savedModel : '');
  const chatModelOptions = useMemo(
    () => resolveAvailableChatModels(modelOptions, model),
    [model, modelOptions],
  );
  const normalizedModel = normalizeSupportedChatModel(model);
  const effectiveModel = chatModelOptions.find(option => (
    option.toLowerCase() === normalizedModel.toLowerCase()
  )) || pinnedModel || chatModelOptions[0] || '';

  // Changing the model cannot alter a live request. Apply the selection to its
  // own conversation when its turn ends, including while another chat is open.
  const { setConversationModel, busy, canInsertIntoActiveTurn } = runtime;
  useEffect(() => {
    if (!pendingModels.size || loading) return;
    const ready = [...pendingModels].filter(([id]) =>
      !activityById?.has(id) && !(id === sessionId && (busy || canInsertIntoActiveTurn))
      && !queuedTurns.some(turn => turn.conversationId === id && !turn.paused));
    if (!ready.length) return;
    for (const [id, value] of ready) void setConversationModel(value, id);
    setPendingModels(previous => {
      const next = new Map(previous);
      for (const [id, value] of ready) if (next.get(id) === value) next.delete(id);
      return next;
    });
  }, [pendingModels, loading, activityById, sessionId, busy, canInsertIntoActiveTurn, queuedTurns, setConversationModel]);
  const selectionAttachments = useMemo(() => selectionToChatAttachments(selectedItems), [selectedItems]);
  const selectionAttachmentIds = useMemo(
    () => new Set(selectionAttachments.map(item => item.id)),
    [selectionAttachments],
  );
  const composerAttachments = useMemo(() => {
    const visibleSelectionAttachments = getVisibleSelectionChatAttachments(
      selectionAttachments,
      workflowCandidateActive,
      ignoredSelectionAttachmentIds,
    );
    return [...visibleSelectionAttachments, ...attachments.filter(item => !selectionAttachmentIds.has(item.id))]
      .filter((item, index, items) => items.findIndex(candidate => candidate.path === item.path) === index);
  }, [attachments, ignoredSelectionAttachmentIds, selectionAttachmentIds, selectionAttachments, workflowCandidateActive]);
  const addDroppedAttachments = useCallback(({ paths, imageUrls, drawerAsset }: ChatAttachmentDrop & { drawerAsset?: BufferItem }, source: 'drop' | 'paste' = 'drop') => {
    const urls = imageUrls?.filter(url => /^(?:https?:\/\/|data:image\/)/i.test(url)) || [];
    const sources = drawerAsset ? [drawerAttachmentSource(drawerAsset)].filter(Boolean) : [...paths, ...urls];
    const added = drawerAsset ? createDrawerChatAttachments([drawerAsset], composerAttachments)
      : createPendingChatAttachments(sources, composerAttachments);
    if (added.length) {
      setSuggestedSkill(null);
      setAttachments(current => [
        ...current,
        ...added.filter(item => !current.some(existing => existing.path === item.path))
          .map(item => urls.includes(item.path) ? { ...item, type: 'image', mimeType: undefined } : item),
      ]);
    }
    if (!sources.length) setWorkspaceError(source === 'paste' ? '剪贴板里没有支持的图片或文件。' : '拖入的内容没有可添加的图片或文件。');
  }, [composerAttachments]);
  useEffect(() => {
    const target = attachmentTargetRef.current;
    if (!visible || !target) return;
    const onHover = (event: Event) => setAttachmentDragging((event as CustomEvent<boolean>).detail);
    const onDrop = (event: Event) => {
      event.preventDefault();
      setAttachmentDragging(false);
      addDroppedAttachments((event as CustomEvent<ChatAttachmentDrop>).detail);
    };
    target.addEventListener(CHAT_ATTACHMENT_HOVER, onHover);
    target.addEventListener(CHAT_ATTACHMENT_DROP, onDrop);
    return () => {
      target.removeEventListener(CHAT_ATTACHMENT_DROP, onDrop);
      target.removeEventListener(CHAT_ATTACHMENT_HOVER, onHover);
    };
  }, [addDroppedAttachments, visible]);
  useEffect(() => {
    if (!visible) setAttachmentDragging(false);
  }, [visible]);
  const selectedWorkflowAttachmentLabel = useMemo(
    () => getSelectedWorkflowAttachmentLabel(selectedItems),
    [selectedItems],
  );
  const workflowSelectionKey = useMemo(
    () => getWorkflowSelectionKey(selectedItems),
    [selectedItems],
  );
  const addWorkflowAttachment = useCallback((option: ChatWorkflowAttachmentOption) => {
    const attachment = createWorkflowAttachment(option.snapshot, option.label);
    setAttachments(current => current.some(item => item.path === attachment.path) ? current : [...current, attachment]);
    setWorkflowCandidateActive(false);
    setWorkflowCandidateBaselineKey('');
    setWorkflowPickerOpen(false);
  }, []);
  const selectionAttachmentKey = selectionAttachments.map(item => item.id).join('|');
  useEffect(() => {
    const currentIds = new Set(selectionAttachmentKey ? selectionAttachmentKey.split('|') : []);
    setIgnoredSelectionAttachmentIds(current => {
      const next = current.filter(id => currentIds.has(id));
      return next.length === current.length ? current : next;
    });
  }, [selectionAttachmentKey]);
  useEffect(() => {
    if (!workflowCandidateActive || workflowSelectionKey === workflowCandidateBaselineKey) return;
    if (selectedItems.length === 0) {
      setWorkflowCandidateBaselineKey(workflowSelectionKey);
      return;
    }
    const selectedWorkflow = selectedItems.length === 1 && selectedItems[0].type === 'workflow'
      ? resolveSelectedWorkflowSnapshot?.(selectedItems[0].id) : undefined;
    const snapshot = selectedWorkflow ?? createCanvasWorkflowSnapshot(
      selectedItems.map(item => ({ ...item })),
      selectedWorkflowAttachmentLabel,
      'selection',
    );
    const attachment = createWorkflowAttachment(snapshot);
    setAttachments(current => current.some(item => item.path === attachment.path)
      ? current
      : [...current, attachment]);
    setIgnoredSelectionAttachmentIds(current => Array.from(new Set([
      ...current,
      ...selectionAttachments.map(item => item.id),
    ])));
    setWorkflowCandidateActive(false);
    setWorkflowCandidateBaselineKey('');
    setWorkflowPickerOpen(false);
  }, [resolveSelectedWorkflowSnapshot, selectedItems, selectedWorkflowAttachmentLabel, selectionAttachments, workflowCandidateActive, workflowCandidateBaselineKey, workflowSelectionKey]);
  useEffect(() => {
    const move = (event: PointerEvent) => {
      if (!resizeRef.current || !onWidthChange) return;
       onWidthChange(Math.max(420, Math.min(640, resizeRef.current.startWidth + resizeRef.current.startX - event.clientX)));
    };
    const up = () => { resizeRef.current = null; };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
  }, [onWidthChange]);
  const canvasMainWidth = width || 480;
  const canvasRenderedWidth = canvasMainWidth + (historyOpen ? CANVAS_CHAT_HISTORY_WIDTH : 0);
  useEffect(() => {
    if (variant !== 'canvas') return;
    setCanvasChatSidebarWidth(canvasRenderedWidth + CANVAS_CHAT_EDGE_GAP);
  }, [canvasRenderedWidth, variant]);
  const conversationQueue = queuedTurns.filter(turn => turn.conversationId === sessionId);
  const activeQueue = conversationQueue.filter(turn => !turn.paused);
  const pausedDrafts = conversationQueue.filter(turn => turn.paused && !turn.inserting);
  const recoveringCount = conversationQueue.filter(turn => turn.paused && turn.inserting === 'native').length;
  const takeBackDraft = () => {
    const draft = pausedDrafts[0];
    if (!draft || activeConversationIdRef.current !== draft.conversationId) return;
    const text = draft.draft ?? draft.text;
    setInput(current => [text, current].filter(Boolean).join('\n\n'));
    setAttachments(current => [...current, ...draft.attachments.filter(item => !current.some(other => other.path === item.path))]);
    setQueuedTurns(current => current.filter(item => item.id !== draft.id));
  };
  const queuedCount = activeQueue.length;
  const insertingCount = activeQueue.filter(turn => turn.inserting || turn.waitingFor).length;
  const acceptedCount = activeQueue.filter(turn => turn.inserting === 'native').length;
  const visibleMessages = useMemo(() => {
    const existing = new Set(runtime.messages.map(message => message.id));
    const additions: ChatMessage[] = [];
    for (const turn of queuedTurns) {
      const id = `chat-user-steering-${turn.id}`;
      if ((!turn.inserting && (!turn.waitingFor || turn.paused)) || turn.conversationId !== runtime.activeConversationId || existing.has(id)) continue;
      additions.push({
        id, conversationId: turn.conversationId, role: 'user', content: turn.text || '请查看附件。',
        status: 'completed', createdAt: turn.createdAt, toolCalls: [],
        attachments: turn.attachments.map(attachment => ({ ...attachment, messageId: id, createdAt: turn.createdAt })),
      });
    }
    return chatTurnOrder([...runtime.messages, ...additions]);
  }, [queuedTurns, runtime.activeConversationId, runtime.messages]);
  const streamingId = [...runtime.messages].reverse().find(m =>
    m.conversationId === sessionId && m.role === 'assistant' && m.status === 'streaming')?.id;
  useEffect(() => {
    if (runtime.loading) return;
    const pending = queuedTurns.filter(item => item.conversationId === sessionId && !item.paused);
    // Bind early messages to this assistant only. Drain in order when the native
    // session opens, including messages typed while an attachment was uploading.
    if (runtime.canInsertIntoActiveTurn && streamingId && !pendingModel) {
      const next = pending.find(item => item.inserting !== 'native');
      if (next?.waitingFor === streamingId && !next.inserting && next.model === effectiveModel) {
        setQueuedTurns(current => current.map(item => item.id === next.id ? { ...item, inserting: 'submitting' } : item));
        submitInsertion(next);
      }
      return;
    }
    if (runtime.busy || runtime.canInsertIntoActiveTurn || drainingTurns.current.has(sessionId)) return;
    const turn = pending[0];
    if (!turn || pending.some(item => item.inserting === 'submitting')) return;
    const reply = [...runtime.messages].reverse().find(item => item.conversationId === sessionId && item.role === 'assistant');
    // A native acceptance is durable even if the round ended before the applied receipt.
    // The next user-initiated request reconciles that journal. Never send it a second time here.
    if (pending.some(item => item.inserting === 'native') || reply?.status === 'cancelled' || reply?.status === 'error') {
      pauseQueue(sessionId);
      return;
    }
    drainingTurns.current.add(sessionId);
    const removeFromQueue = () => setQueuedTurns(current => current.filter(item => item.id !== turn.id));
    const dispatch = async () => {
      let accepted = false;
      const onAccepted = () => { accepted = true; removeFromQueue(); };
      try {
        const lostSource = turn.sourceAnchor && publicPageFollowupAnchor(turn.text, turn.conversationId, runtime.messages) !== turn.sourceAnchor;
        const sent = !lostSource && await runtime.sendMessage(turn.text, turn.attachments, turn.model, onAccepted, undefined, 'desktop', turn.conversationId);
        if (sent) accepted = true;
        if (!accepted && activeConversationIdRef.current === sessionId) setWorkspaceError(lostSource
          ? '排队期间网页上下文已改变。请确认目标页面后重新发送追问。' : '追加消息发送失败，已暂停发送。');
      } finally {
        drainingTurns.current.delete(sessionId);
        if (accepted) removeFromQueue();
        else pauseQueue(sessionId);
      }
    };
    void dispatch().catch(error => { if (activeConversationIdRef.current === sessionId) setWorkspaceError(String(error)); });
  }, [queuedTurns, sessionId, runtime.busy, runtime.canInsertIntoActiveTurn, runtime.loading, runtime.messages, runtime.sendMessage, pauseQueue,
    streamingId, submitInsertion, pendingModel, effectiveModel]);
  const standaloneDraft = useMemo(() => input.trim() ? standaloneBrowserDraft(input, sessionId, runtime.messages) : null,
    [input, sessionId, runtime.messages]);
  const sourceAnchor = !inCanvas && !composerAttachments.length && (!standaloneDraft || standaloneDraft.kind === 'clarify')
    ? publicPageFollowupAnchor(input, sessionId, runtime.messages) : undefined;
  const canSteerDraft = runtime.canAppendToActiveTurn && !sourceAnchor && !standaloneDraft && !queuedCount && !composerAttachments.length
    && !pendingModel;
  const insertionEligible = !sourceAnchor && !standaloneDraft && !pendingModel && new TextEncoder().encode(input.trim()).length <= 12_000;
  const canInsertDraft = runtime.canInsertIntoActiveTurn && insertionEligible && activeQueue.every(turn => turn.inserting === 'native');
  const canWaitForTurn = runtime.busy && !!streamingId && insertionEligible
    && activeQueue.every(turn => turn.inserting || turn.waitingFor === streamingId);
  const send = async (skipSuggestion = false, targetConversationId?: string) => {
    if (attachmentImports.has(sessionId)) return;
    let sourceConversationId = targetConversationId || sessionId;
    let content = input;
    let browser = resolveEmbeddedBrowserIntent({ text: input, conversationId: sessionId, messages: runtime.messages, getVisibleUrl: browserPreview.getVisibleUrl });
    if (browser.kind !== 'none') {
      if (browserReview.current) return;
      const controller = new AbortController();
      browserReview.current = controller;
      try {
        if (!await runtime.reviewRequestRoute('embedded-browser', input, runtime.messages, effectiveModel, controller.signal)) browser = { kind: 'none' };
        if (controller.signal.aborted || runtime.getConversationState().activeConversationId !== sessionId || latestDraft.current !== input) return;
      } catch (error) {
        if (!controller.signal.aborted) setWorkspaceError(String(error));
        return;
      } finally {
        browserReview.current = undefined;
      }
    }
    if (browser.kind === 'clarify') { setWorkspaceNotice(browser.message); return; }
    if (browser.kind === 'open') {
      if (runtime.loading || runtime.getConversationState().activeConversationId !== sessionId) {
        setWorkspaceNotice('对话正在切换，请稍后重新发送。'); return;
      }
      const handoff = prepareEmbeddedBrowserHandoff(input, browser.url, sessionId, inCanvas, Boolean(composerAttachments.length));
      if (!sourceConversationId && 'content' in handoff) {
        if (creatingBrowserSession.current) return;
        creatingBrowserSession.current = true;
        try { sourceConversationId = (await runtime.newConversation()).id; }
        catch (error) { setWorkspaceError(String(error)); return; }
        finally { creatingBrowserSession.current = false; }
        if (runtime.getConversationState().activeConversationId !== sourceConversationId) return;
      }
      if (browser.source !== 'visible' || sourceConversationId !== sessionId) browserPreview.open(browser.url, sourceConversationId, inWorkbench ? () => {
        setHtmlPreview({ conversationId: sourceConversationId, followLatest: false });
      } : undefined);
      if ('notice' in handoff) { setWorkspaceNotice(handoff.notice); return; }
      setWorkspaceNotice('');
      content = handoff.content;
    }
    if (runtime.busy || runtime.canInsertIntoActiveTurn || queuedCount || drainingTurns.current.has(sessionId)) {
      const nextRequirement = input.trim();
      if (!nextRequirement && !composerAttachments.length) return;
      const conversationId = runtime.activeConversationId;
      if (!conversationId || activeConversationIdRef.current !== conversationId) return;
      if (standaloneDraft?.kind === 'source') {
        if (inCanvas || composerAttachments.length) {
          setWorkspaceNotice('请在工作台聊天中单独发送不带附件的网页源码请求。草稿已保留。'); return;
        }
        content = standaloneDraft.content;
      }
      setInput(current => current.trim() === nextRequirement ? '' : current);
      // A browser request needs its own tool-free source read, never a steering message in a desktop run.
      if (canSteerDraft && await runtime.appendToActiveTurn(nextRequirement)) return;
      const id = crypto.randomUUID();
      const createdAt = Date.now();
      const inserting = Boolean(canInsertDraft && browser.kind === 'none');
      const waitingFor = !inserting && canWaitForTurn && browser.kind === 'none' ? streamingId : undefined;
      const queued = { id, conversationId, sourceAnchor, text: content.trim(), draft: content !== input ? input : undefined,
        attachments: composerAttachments, model: effectiveModel, createdAt, waitingFor, inserting: inserting ? 'submitting' as const : undefined };
      setQueuedTurns(current => [...current, queued]);
      if (inserting) submitInsertion(queued);
      if (activeConversationIdRef.current === conversationId) {
        setAttachments([]);
        const usedSelection = composerAttachments.filter(item => selectionAttachmentIds.has(item.id));
        if (usedSelection.length > 0) {
          setIgnoredSelectionAttachmentIds(current => Array.from(new Set([
            ...current,
            ...usedSelection.map(item => item.id),
          ])));
          onClearSelectedItems?.();
        }
      }
      return;
    }
    if (inCanvas && browser.kind === 'none' && !isChatAutoMatchEnabled() && !selectedSkill && !nativeSkill && !skipSuggestion && input.trim()
      && !isChatAgentCreationRequest(input)
      && !isChatAgentCreationFollowup(runtime.messages, input)) {
      const candidate = suggestChatSkill(input, skills);
      if (candidate) { setSuggestedSkill(candidate); return; }
    }
    setSuggestedSkill(null);
    const pendingInput = input;
    const pendingAttachments = composerAttachments;
    const sentSelectionAttachmentIds = pendingAttachments
      .filter(attachment => selectionAttachmentIds.has(attachment.id))
      .map(attachment => attachment.id);
    setInput('');
    setAttachments([]);
    setWorkflowCandidateActive(false);
    setWorkflowCandidateBaselineKey('');
    setWorkflowPickerOpen(false);
    clearChatWorkflowDraft(sourceConversationId);
    let accepted = false;
    const sent = await runtime.sendMessage(
      content,
      pendingAttachments,
      effectiveModel,
      receipt => {
        accepted = true;
        if (recoveringCount && receipt.conversationId === sessionId) {
          setQueuedTurns(current => current.filter(item => !(item.conversationId === sessionId && item.paused && item.inserting === 'native')));
        }
        if (sentSelectionAttachmentIds.length === 0) return;
        setIgnoredSelectionAttachmentIds(current => Array.from(new Set([
          ...current,
          ...sentSelectionAttachmentIds,
        ])));
        onClearSelectedItems?.();
      },
      undefined, undefined, browser.kind === 'open' || targetConversationId ? sourceConversationId : undefined,
    );
    if (!sent && !accepted && activeConversationIdRef.current === sourceConversationId) {
      setInput(current => current || pendingInput);
      setAttachments(current => current.length > 0
        ? current
        : pendingAttachments.filter(item => !selectionAttachmentIds.has(item.id)));
    }
  };
  // Hosts without in-card continuation can start a new message from the saved answer.
  const answeredMessage = runtime.messages[runtime.messages.length-1];
  const resumePrototype = !!interruptedPrototypeBrief(runtime.messages, answeredMessage);
  const resumeAfterExit = isPausedChatTask(answeredMessage) || answeredMessage?.status === 'error' && answeredMessage.thinkingSteps?.some(step =>
    step.id === createChatThinkingStepId(answeredMessage.id, 'renderer-exit') && step.status === 'completed');
  const canContinueAnswer = (!inCanvas || resumeAfterExit) && !runtime.busy && !runtime.loading && !input.trim() && !composerAttachments.length && !queuedCount
    && !runtime.resumePrompt && answeredMessage?.role==='assistant' && answeredMessage.conversationId===sessionId
    && (resumeAfterExit || resumePrototype || (!runtime.dshQuestionsContinue && answeredMessage.status==='completed'
      && answeredMessage.toolCalls.some(c=>c.toolName==='ask_user_question' && c.status==='completed')));
  const continuingAnswer = useRef('');
  const continueAnswer = async () => {
    if(!canContinueAnswer || !sessionId || continuingAnswer.current===answeredMessage.id || runtime.getConversationState().activeConversationId!==sessionId) return;
    continuingAnswer.current=answeredMessage.id;
    const continuation = resumeAfterExit ? '请根据已有进度继续。先核对结果不明的步骤，不要重复执行或重新提交已发出的生成任务。'
      : resumePrototype ? '继续' : '按刚才的回答继续完成原任务。';
    try { await runtime.sendMessage(continuation, [], effectiveModel, undefined, undefined, 'desktop', sessionId); }
    finally { if(continuingAnswer.current===answeredMessage.id) continuingAnswer.current=''; }
  };
  const loadOlderMessages = useCallback(() => {
    void runtime.loadOlderMessages();
  }, [runtime.loadOlderMessages]);
  const retryLastMessage = useCallback((messageId: string, canvasImageId?: string) => {
    void runtime.retryLast(messageId, reason => reason === 'rhino-new-draft' ? confirm(
      '上次启动后，无法确认 Rhino 窗口和空白文档，建模还没开始。重试会将原需求和附件带到新对话，另开 Rhino 窗口创建独立草稿。原对话和原窗口保持不变。',
      { title: '在新对话中重试建模？', okLabel: '新建对话并重试', cancelLabel: '取消', kind: 'warning' },
    ) : confirm(
      reason === 'upstream'
        ? '上一轮结果尚未确认。重新生成会发起新请求，可能再次消耗积分。是否继续？'
        : '上一轮包含工具操作。重新生成可能再次执行操作或消耗积分。是否继续？',
      { title: '重新生成', kind: 'warning' },
    ), canvasImageId);
  }, [runtime.retryLast]);
  const regenerateMedia = useCallback((media: ChatGeneratedMedia, messageId: string) => {
    retryLastMessage(messageId, inCanvas && media.type === 'image' ? media.id : undefined);
  }, [inCanvas, retryLastMessage]);
  const editMedia = useCallback((media: ChatGeneratedMedia) => {
    setInput('继续编辑这张图：');
    if (media.path || media.url) {
      setAttachments([{
        id: `edit-${media.id}`,
        type: 'image',
        path: media.path || media.url || '',
        thumbnailPath: media.thumbnail,
      }]);
    }
  }, [setInput]);
  const shellStyle = variant === 'canvas'
    ? { width: canvasRenderedWidth, top: `var(--canvas-chat-top, ${topOffset}px)` }
    : undefined;
  const showHtmlPreview = visible && htmlPreview?.conversationId === sessionId;
  const showDocumentPreview = visible && previewMode === 'document' && Boolean(activeDocument);
  const showPreview = showHtmlPreview || showDocumentPreview;
  const [imagePreview, setImagePreview] = useState<{ conversationId: string; id: string; related?: ChatGeneratedMedia[] }>();
  const sentImagePreview = imagePreview?.id.startsWith('attachment:');
  const needResults = showPreview && previewMode === 'media';
  const needGallery = visible && imagePreview?.conversationId === sessionId && !sentImagePreview && !imagePreview?.related;
  const previewResults = useMemo(() => {
    // Do not parse every past tool output again on each streaming update
    // when neither the results tab nor the conversation gallery is open.
    if (!needResults && !needGallery) return { media: [], files: [] };
    const messages = runtime.messages.filter(message => message.conversationId === sessionId);
    const media = messages.flatMap(message => message.toolCalls.flatMap(getGeneratedMediaFromToolCall));
    const files = needResults ? messages
      .flatMap(message => deliveredFiles(message.toolCalls))
      .filter(file => !['html', 'htm'].includes(file.format)) : [];
    return {
      media: [...new Map(media.map(item => [item.id, item])).values()],
      files: [...new Map(files.map(item => [fileCardKey(item), item])).values()],
    };
  }, [runtime.messages, sessionId, needResults, needGallery]);
  const galleryImages = useMemo(() => sentImagePreview
    ? runtime.messages.filter(message => message.conversationId === sessionId)
      .flatMap(message => message.attachments.filter(item => item.type === 'image' && item.path).map(attachmentGalleryImage))
    : (imagePreview?.related ?? previewResults.media).filter(item => item.type === 'image'),
    [sentImagePreview, runtime.messages, sessionId, previewResults.media, imagePreview?.related]);
  const openImagePreview = useCallback((media: ChatGeneratedMedia, related?: ChatGeneratedMedia[]) => {
    setImagePreview({ conversationId: runtime.activeConversationId, id: media.id, related });
  }, [runtime.activeConversationId]);
  const updatePreviewWidth = (width: number) => setPreviewWidth(Math.max(32, Math.min(66, width)));
  const newWorkbenchConversation = async (directory?: string, onCreated?: (id: string) => void) => {
    const conversation = await runtime.newConversation();
    workbench?.onHistorySelect();
    if (directory) {
      setWorkspaceError('');
      const path = await invoke<string>('desktop_harness_choose_project', { conversationId: conversation.id, directory });
      if (runtime.getConversationState().activeConversationId === conversation.id) setWorkspace({ id: conversation.id, path });
    }
    onCreated?.(conversation.id);
  };
  const welcome = useWorkbenchStyle && !runtime.loading && !runtime.messages.length && !workflowResult;
  const planMessage = runtime.busy
    ? [...runtime.messages].reverse().find(message => message.role === 'assistant' && message.status === 'streaming')
    : undefined;
  const assistants = runtime.messages.filter(message => message.conversationId === sessionId && message.role === 'assistant');
  const latestAssistant = assistants[assistants.length - 1];
  const usageMessage = latestChatUsageMessage(assistants, sessionId);
  const lastUsage = usageMessage?.usage;
  const usageScope = lastUsage && tokenUsageScope(lastUsage);
  const elapsed = (usageMessage?.generationCompletedAt || 0) - (usageMessage?.generationStartedAt || 0);
  const tokensPerSecond = lastUsage?.outputTokens && elapsed >= 100 && !usageMessage?.toolCalls.length
    ? Math.round(1000 * lastUsage.outputTokens / elapsed) : undefined;
  const ensureWorkbenchSession = async () => runtime.getConversationState().activeConversationId || (await runtime.newConversation()).id;
  const bindProjectFolder = async (id: string, directory?: string) => {
    const path = await invoke<string | null>('desktop_harness_choose_project', { conversationId: id, directory, clear: !directory });
    if (runtime.getConversationState().activeConversationId === id) setWorkspace({ id, path: path ?? '' });
  };
  const moveToProject = async (id: string, name: string) => {
    const { projectFolders } = readChatHistoryPreferences();
    await bindProjectFolder(id, name && Object.prototype.hasOwnProperty.call(projectFolders, name) ? projectFolders[name] : undefined);
    updateChatHistoryPreferences(current => assignChatProject(current, id, name));
  };
  const selectProject = async (name: string) => {
    if (choosingWorkspace.current || (!name && !sessionId)) return;
    choosingWorkspace.current = true;
    setWorkspaceError('');
    try { await moveToProject(await ensureWorkbenchSession(), name); }
    catch (error) { setWorkspaceError(String(error)); }
    finally { choosingWorkspace.current = false; }
  };
  const createProject = async (name: string, folder: string) => {
    if (readChatHistoryPreferences().projects.some(project => project.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      throw new Error('这个名称已存在。');
    }
    if (inWorkbench) {
      const id = await ensureWorkbenchSession();
      await bindProjectFolder(id, folder || undefined);
      addChatProject(name, folder);
      updateChatHistoryPreferences(current => assignChatProject(current, id, name));
    } else addChatProject(name, folder);
  };
  const dismissProjectDialog = () => {
    const anchor = projectDialogAnchor;
    setProjectDialogAnchor(null);
    requestAnimationFrame(() => anchor?.focus({ preventScroll: true }));
  };
  const openWorkbenchProject = async () => {
    if (choosingWorkspace.current || runtime.loading) return;
    choosingWorkspace.current = true;
    try {
      if (inWorkbench) {
        const path = await open({ directory: true, multiple: false, title: '添加项目文件夹' });
        if (typeof path !== 'string') return;
        const id = await ensureWorkbenchSession();
        const { projects, projectFolders } = readChatHistoryPreferences();
        const existing = projects.find(project => projectFolders[project] === path);
        await bindProjectFolder(id, path);
        const base = path.split(/[\\/]/).filter(Boolean).pop() || '本地文件夹';
        let name = existing ?? base;
        if (!existing) {
          for (let suffix = 2; projects.some(project => project.toLocaleLowerCase() === name.toLocaleLowerCase()); suffix++) name = `${base} (${suffix})`;
          addChatProject(name, path);
        }
        updateChatHistoryPreferences(current => assignChatProject(current, id, name));
        return;
      }
      const id = await ensureWorkbenchSession();
      await chooseWorkspace(id);
    } catch (error) {
      setWorkspaceError(String(error));
    } finally {
      choosingWorkspace.current = false;
    }
  };
  const startDraft = (prompt: string) => {
    setInput(prompt);
    setSuggestedSkill(null);
    shellRef.current?.querySelector<HTMLTextAreaElement>('[data-chat-composer-input]')?.focus();
  };
  const preferenceWrites = useRef(new Map<string, Promise<void>>());
  const applyPreferences = async (id: string, patch: Partial<WorkspacePreferences>) => {
    // Serialize rapid plan/goal edits per conversation; the local preference
    // store persists the official projection, it does not impersonate it.
    const prior = preferenceWrites.current.get(id) ?? Promise.resolve();
    const write = prior.catch(() => {}).then(async () => {
      let value = { ...readWorkspacePreferences(id), ...patch };
      if ('planning' in patch || 'goal' in patch) {
        const projected = await syncChatPlanningWorkspace(id, value);
        value = { ...value, ...projected };
      }
      saveWorkspacePreferences(id, value);
      if (activeConversationIdRef.current === id) setPreferenceSelection({ id, value });
    });
    preferenceWrites.current.set(id, write);
    try { await write; }
    finally { if (preferenceWrites.current.get(id) === write) preferenceWrites.current.delete(id); }
  };
  const updatePreferences = async (patch: Partial<WorkspacePreferences>) => {
    try { await applyPreferences(await ensureWorkbenchSession(), patch); }
    catch (error) { setWorkspaceError(String(error)); }
  };
  const activeGoals = useRef(new Map<string, AbortController>());
  const [goalStatuses, setGoalStatuses] = useState<ReadonlyMap<string, { running: boolean; detail: string }>>(() => new Map());
  const goalStatus = goalStatuses.get(sessionId);
  const showGoalStatus = (id: string, running: boolean, detail: string) =>
    setGoalStatuses(current => new Map(current).set(id, { running, detail }));
  useEffect(() => () => {
    for (const controller of activeGoals.current.values()) controller.abort();
  }, []);
  async function startGoal(goal: string) {
    if (runtime.busy || preferences.planning || !goal || queuedCount) return;
    try {
      const id = await ensureWorkbenchSession();
      if (activeGoals.current.has(id)) return;
      const run = new AbortController();
      const running = activeGoals.current;
      running.set(id, run);
      setWorkspaceDialog(null);
      showGoalStatus(id, true, '正在保存目标');
      let detail = '目标推进已暂停。';
      try {
        await applyPreferences(id, { goal });
        for (let round = 1; !run.signal.aborted; round += 1) {
          const current = readWorkspacePreferences(id);
          if (current.goal !== goal || current.planning || !runtime.getConversationState().conversations.some(item => item.id === id && !item.archived)) break;
          showGoalStatus(id, true, `目标推进 · 第 ${round} 轮`);
          const before = new Set(runtime.messagesForConversation(id).map(message => message.id));
          const sent = await runtime.sendMessage(`${goalPrompt}（第 ${round} 轮）。请依据现有结果推进。`, [], effectiveModel, undefined, undefined, 'desktop', id);
          const reply = [...runtime.messagesForConversation(id)].reverse().find(message => message.role === 'assistant' && !before.has(message.id));
          if (run.signal.aborted) break;
          if (!sent || reply?.status !== 'completed') {
            detail = '本轮未能完成，请查看执行记录。';
            break;
          }
          const call = reply.toolCalls.find(call => call.toolName === 'goal_progress' && call.status === 'completed');
          const status = JSON.parse(call?.resultJson || '{}') as { state?: string; detail?: string };
          if (status.state !== 'continue') {
            const label = status.state === 'completed' ? '目标已完成' : '目标推进已暂停';
            detail = status.detail ? `${label} · ${status.detail}` : label;
            break;
          }
        }
      } catch (error) {
        detail = `目标推进已暂停 · ${String(error)}`;
      } finally {
        running.delete(id);
        showGoalStatus(id, false, detail);
      }
    } catch (error) { setWorkspaceError(String(error)); }
  }
  const stopCurrentTurn = () => {
    activeGoals.current.get(sessionId)?.abort();
    pauseQueue(sessionId);
    void runtime.stop(sessionId);
  };
  const choosePermission = async (value: WorkspacePermission) => {
    if (!rhinoRestart && permissionCard?.conversationId === sessionId && value === 'full') {
      permissionCard.resolve(true);
      return;
    }
    try {
      const id = await ensureWorkbenchSession();
      const saved = await getWorkspacePermission(id, value);
      setPermissionSelection({ id, value: saved });
      if (saved !== 'read_only' && readWorkspacePreferences(id).planning) {
        await applyPreferences(id, { planning: false });
      }
    } catch (error) { setWorkspaceError(String(error)); }
  };
  const showWorkspace = (query = '') => {
    setReferenceQuery(query);
    setPreviewMode('workspace');
    setHtmlPreview({ conversationId: sessionId, followLatest: true });
  };
  const applyReference = (reference: string) => {
    if (activeConversationIdRef.current !== sessionId) return;
    setWorkspaceDialog(null);
    const pending = referenceDraft.current;
    const draft = pending?.id === sessionId && pending.value === latestDraft.current ? pending.clean : latestDraft.current;
    referenceDraft.current = undefined;
    startDraft(draft.trimEnd() + (draft.trim() ? '\n\n' : '') + reference + '\n');
  };
  const referenceConversation = async (id: string, title: string) => {
    setWorkspaceJob(true);
    try {
      const { messages } = await listChatMessages(id, { limit: 8 });
      const excerpt = messages.filter(message => message.status === 'completed' && ['user', 'assistant'].includes(message.role))
        .map(message => `${message.role === 'user' ? '用户' : '助手'}：${message.content}`).join('\n\n').slice(-6000);
      if (!excerpt) throw new Error('该会话还没有可引用的消息');
      applyReference(`参考会话「${title}」最近的对话，仅作背景资料\n${excerpt}`);
    } catch (error) { setWorkspaceError(String(error)); }
    finally { setWorkspaceJob(false); }
  };
  const exportConversation = async (item: Parameters<typeof exportChatWorkspace>[0]) => {
    try {
      const result = await exportChatWorkspace(item);
      if (!result) return;
      setWorkspaceNotice(`会话已导出，包含 ${result.files} 个附件原件。`);
      if (result.missing.length) setWorkspaceError(`未能打包以下附件：${result.missing.join('、')}`);
    } catch (error) { setWorkspaceError(`导出失败：${String(error)}`); }
  };
  const runWorkspaceCommand = async (command: WorkspaceCommand) => {
    setWorkspaceNotice('');
    setWorkspaceError('');
    if (command === 'agent') { await toggleAgentPanel(); return; }
    if (command === 'permission') { setPermissionOpen(true); return; }
    if (command === 'plan') { await updatePreferences({ planning: !preferences.planning }); return; }
    if (command === 'goal' || command === 'feedback') {
      setWorkspaceDraft(command === 'goal' ? preferences.goal : localStorage.getItem(`drawer_chat_feedback_v1:${sessionId}`) || '');
      setWorkspaceDialog(command);
      return;
    }
    if (!runtime.activeConversation || workspaceJob) return;
    setWorkspaceJob(true);
    try {
      if (command === 'compact') {
        const compacted = await runtime.compactConversation(sessionId);
        setWorkspaceNotice(compacted ? '已更新会话摘要，历史消息仍可查看。' : '当前没有需要压缩的消息。');
      }
      if (command === 'export') await exportConversation(runtime.activeConversation);
    } catch (error) { setWorkspaceError(String(error)); }
    finally { setWorkspaceJob(false); }
  };
  const liveApproval = useRef(runtime.pendingToolApproval);
  liveApproval.current = runtime.pendingToolApproval;
  const resolvePresentedApproval = async (id: string, allow: boolean, installPluginDraft?: boolean, allowPluginForTurn?: boolean) => {
    const call = liveApproval.current;
    if (!call || call.id !== id || !sessionId || activeConversationIdRef.current !== sessionId) return;
    const approved = await reviewChatApproval(sessionId, call, allow);
    if (liveApproval.current !== call || activeConversationIdRef.current !== sessionId) return;
    await runtime.resolveToolApproval(id, approved, installPluginDraft, allowPluginForTurn);
  };
  const activeAgentControl = activeSkillName && <button type="button" className="chat-workspace-context__project chat-current-agent"
    title={`当前智能体 · ${activeSkillName}`} aria-label={`当前智能体：${activeSkillName}，点击切换`}
    aria-expanded={agentPanelOpen} disabled={runtime.loading} onClick={() => void toggleAgentPanel()}>
    <Sparkles size={14} /><span>{activeSkillName}</span></button>;
  const workspaceControls = inWorkbench && <ChatWorkspaceControls agent={activeAgentControl} busy={runtime.loading} projectPath={projectPath} projectName={projectName} projects={projects.projects} preferences={preferences}
    onMode={mode => void updatePreferences({ mode })} onProject={name => void selectProject(name)} onAddFolder={() => void openWorkbenchProject()} onNewProject={setProjectDialogAnchor}
    onPlan={() => void runWorkspaceCommand('plan')} onGoal={() => void runWorkspaceCommand('goal')}
    git={inWorkbench && !inCanvas && sessionId && projectPath ? <ChatProjectGit key={`${sessionId}:${projectPath}`}
      conversationId={sessionId} projectPath={projectPath} writable={!preferences.planning && permission !== 'read_only'}
      busy={runtime.busy || runtime.canInsertIntoActiveTurn} bind={path => bindProjectFolder(sessionId, path)} /> : undefined} />;
  const htmlPreviewPanel = showHtmlPreview && htmlPreview && <ChatHtmlPreview
    docked={inWorkbench}
    key={htmlPreview.conversationId} artifacts={htmlArtifacts} selectedId={htmlPreview.selectedId} followLatest={htmlPreview.followLatest}
    conversationId={htmlPreview.conversationId} onClose={() => setHtmlPreview(null)}
    onSelect={id => setHtmlPreview(current => current && { ...current, selectedId: id, followLatest: false })}
    onFollowLatest={followLatest => setHtmlPreview(current => current && { ...current, followLatest })}
  />;
  const nativeChat = (inCanvas || Boolean(workbench)) && isTauri();
  const desktopChatHost = variant === 'drawer' && nativeChat;
  const nativeExtensions = useDrawerNativeExtensions(desktopChatHost);
  useNativeChatPluginApi(desktopChatHost && !runtime.loading && nativeExtensions.some(plugin =>
    chatModuleApiScopes.some(scope => plugin.moduleGrants?.includes(scope))), {
    runtime, model: effectiveModel, models: chatModelOptions, bindProject: moveToProject,
    showSession: () => workbench?.onHistorySelect(),
  });
  useDesktopPluginChat(desktopChatHost && nativeExtensions.some(plugin => plugin.desktopChatEnabled),
    runtime.loading, runtime, effectiveModel);
  usePublishDesktopPluginContext(desktopChatHost && !runtime.loading && nativeExtensions.some(plugin => plugin.desktopChatContextEnabled),
    runtime, effectiveModel);
  const chatStatusPlugin = useDrawerChatStatusPlugin();
  const chatStatus = nativeExtensions.find(plugin => plugin.name === chatStatusPlugin)?.chatStatus;
  const nativeActions = (placement: NativePluginEntry['placement']) => nativeExtensions.flatMap(plugin =>
    plugin.entries.flatMap(entry => typeof entry.prompt === 'string' && entry.placement === placement ? [{
      id: `${plugin.name}:${entry.id}`, label: entry.label, plugin: plugin.name,
      run: () => {
        if ((activeConversationIdRef.current || '') !== sessionId) return;
        const prompt = entry.prompt;
        if (!prompt) return;
        setInput(previous => previous.trim() ? `${previous.trimEnd()}\n\n${prompt}` : prompt);
        setSuggestedSkill(null);
      },
    }] : []));
  const composerPluginActions = nativeActions('composer');
  const workspaceHome: WorkspaceRenderer = (onOpenUrl, onOpenCode, bookmarks) => <ChatWorkspaceHome key={sessionId}
    conversationId={sessionId} projectPath={projectPath} permission={permission} planning={preferences.planning}
    initialQuery={referenceQuery} onChooseProject={() => void openWorkbenchProject()} onCreateSession={ensureWorkbenchSession}
    onOpenUrl={onOpenUrl} onOpenCode={onOpenCode} onPreviewDocument={openDocumentPreview} bookmarks={bookmarks} nativeActions={nativeActions('sidebar')}
    onReferenceFile={path => applyReference(`参考工作区文件 ${JSON.stringify(path)}，请在回答前读取它。`)}
    onPreviewPage={artifact => {
      const conversationId = runtime.getConversationState().activeConversationId;
      setLocalPage({ conversationId, artifact });
      setHtmlPreview({ conversationId, selectedId: artifact.id, followLatest: false });
      setPreviewMode('html');
    }} />;
  const gallery = visible && imagePreview?.conversationId === runtime.activeConversationId && galleryImages.some(item => item.id === imagePreview.id) && (
    <ChatImageGallery images={galleryImages} selectedId={imagePreview.id} onSelect={id => setImagePreview({ ...imagePreview, id })}
      onClose={() => setImagePreview(undefined)} onEdit={editMedia} />
  );
  const acceptsAttachmentDrag = (event: DragEvent<HTMLElement>) => (
    event.dataTransfer.types.includes(DRAWER_ITEM_DRAG_TYPE) || event.dataTransfer.types.includes('Files') || event.dataTransfer.types.includes('text/uri-list')
  );
  const importAttachments = async (files: File[], source: 'drop' | 'paste') => {
    if (attachmentImportControllers.current.has(sessionId)) {
      setWorkspaceError('已有附件正在添加，可以等它完成后继续。');
      return;
    }
    const controller = new AbortController();
    const imports = attachmentImportControllers.current;
    const stillCurrent = () => (activeConversationIdRef.current || '') === sessionId;
    const showProgress = (fraction?: number) => setAttachmentImports(current => {
      const next = new Map(current);
      if (fraction === undefined) next.delete(sessionId);
      else next.set(sessionId, fraction);
      return next;
    });
    imports.set(sessionId, controller);
    showProgress(0);
    try {
      const result = files.length
        ? await saveChatAttachmentFiles(files, controller.signal, showProgress)
        : { paths: await invoke<string[]>('read_chat_clipboard_file_paths'), error: '', cancelled: controller.signal.aborted };
      if (!stillCurrent()) {
        if (result.paths.length) {
          const draft = displacedDraftAttachments.current.get(sessionId) ?? [];
          displacedDraftAttachments.current.set(sessionId, [...draft, ...createPendingChatAttachments(result.paths, draft)]);
        }
        return;
      }
      if (!files.length && !result.paths.length) return;
      setWorkspaceError('');
      if (result.paths.length) addDroppedAttachments({ paths: result.paths }, source);
      if (result.error) setWorkspaceError(`部分附件添加失败：${result.error}`);
      if (result.cancelled) setWorkspaceNotice(result.paths.length ? '已取消剩余附件，已完成的文件已添加。' : '已取消添加附件。');
    } catch (cause) {
      if (stillCurrent() && !controller.signal.aborted) setWorkspaceError(`添加附件失败：${String(cause)}`);
    } finally {
      imports.delete(sessionId);
      showProgress();
    }
  };
  const handleAttachmentPaste = async (files: File[]) => {
    if (!visible || (!files.length && !isTauri()) || (activeConversationIdRef.current || '') !== sessionId) return;
    await importAttachments(files, 'paste');
  };
  const handleAttachmentDrop = async (event: DragEvent<HTMLElement>) => {
    setAttachmentDragging(false);
    const drawerItemId = event.dataTransfer.getData(DRAWER_ITEM_DRAG_TYPE);
    const files = Array.from(event.dataTransfer.files);
    const image = !drawerItemId && !files.length ? getWebImageFromDataTransfer(event.dataTransfer) : null;
    if (!drawerItemId && !files.length && !image?.url) return;
    event.preventDefault();
    event.stopPropagation();
    const conversationId = activeConversationIdRef.current;
    try {
      if (drawerItemId) {
        const asset = await getAssetById(drawerItemId);
        if (activeConversationIdRef.current !== conversationId) return;
        if (!asset || asset.isDirectory || !['image', 'video', 'file'].includes(asset.type) || !drawerAttachmentSource(asset)) {
          setWorkspaceError('这条抽屉素材没有可添加的原文件。');
          return;
        }
        setWorkspaceError('');
        addDroppedAttachments({ paths: [], drawerAsset: asset });
      } else if (image?.url) {
        addDroppedAttachments({ paths: [], imageUrls: [image.url] });
      } else {
        await importAttachments(files, 'drop');
      }
    } catch (cause) {
      if (activeConversationIdRef.current === conversationId) setWorkspaceError(`添加附件失败：${String(cause)}`);
    }
  };
  const openChatLink = inWorkbench ? (url: string) => browserPreview.openDock(url, sessionId, () => {
    setPreviewMode('browser');
    setHtmlPreview({ conversationId: sessionId, followLatest: true });
  }) : undefined;
  useLayoutEffect(() => {
    if (!visible || !openChatLink) return;
    return listenForChatLinks(sessionId, openChatLink);
  }, [openChatLink, sessionId, visible]);
  return (
    <ChatLinkNavigation.Provider value={openChatLink}>
    <DrawerChatStatusPhrases.Provider value={chatStatus?.phrases ?? []}>
    <section
      ref={shellRef}
      className={`chat-shell chat-shell--${inWorkbench ? 'workbench' : variant}${useWorkbenchStyle ? ' chat-shell--styled' : ''} ${historyOpen ? 'is-history-open' : 'is-history-closed'}${showPreview ? ' has-preview' : ''}`}
      style={{ ...shellStyle, ...(inWorkbench && showPreview ? { gridTemplateColumns: `minmax(0, 1fr) 7px minmax(0, ${previewWidth}%)` } : {}), ...(visible ? {} : { visibility: 'hidden', pointerEvents: 'none' }) }}
      data-chat-view="true"
      aria-hidden={!visible}
    >
      {variant === 'canvas' && onWidthChange && (
        <div className="chat-resize" onPointerDown={event => { resizeRef.current = { startX: event.clientX, startWidth: width || 480 }; }} />
      )}
      {workbench?.historyTarget && createPortal(
        <ChatWorkbenchHistory conversations={runtime.conversations} activeId={runtime.activeConversationId} activityById={runtime.activityById}
          emptyActive={!runtime.loading && !runtime.messages.length}
          onNew={newWorkbenchConversation}
          onNewProject={setProjectDialogAnchor} onMoveProject={moveToProject}
          onSelect={id => { runtime.selectConversation(id); workbench.onHistorySelect(); }}
          onRename={runtime.renameConversation} onArchive={runtime.archiveConversation} onRestore={runtime.restoreConversation}
          onExport={exportConversation}
          onCopy={async (item, text) => {
            const title = conversationDisplayTitle(item);
            const messages = text ? await readChatHistory(item.id) : [];
            await writeText([title, ...messages.filter(message => message.content.trim()).map(message => (
              `${message.role === 'user' ? '你' : '助手'}\n${message.content}`
            ))].join('\n\n'));
          }}
          onError={setWorkspaceError}
          onDelete={async id => (await deleteSelectedConversations([id])).includes(id)} />,
        workbench.historyTarget,
      )}
      {projectDialogAnchor && createPortal(<ChatProjectDialog onDismiss={dismissProjectDialog} onCreate={createProject} />,
        shellRef.current?.closest('.drawer-theme') || document.body)}
      {!inWorkbench && <aside className={`chat-history ${historyOpen ? 'is-open' : ''}`}>
        <div className="chat-history__head">
          <button type="button" className="chat-new" onClick={() => void runtime.newConversation()}><MessageSquarePlus size={14} />新对话</button>
          {variant === 'drawer' && <button type="button" className="chat-icon-button" onClick={() => setHistoryOpen(false)}><X size={14} /></button>}
        </div>
        {selectedConversationIds.length > 0 && <button type="button" className="chat-new" onClick={() => void deleteSelectedConversations(selectedConversationIds)}>删除所选（{selectedConversationIds.length}）</button>}
        <div className="chat-history__list">
          {runtime.conversations.map(conversation => (
            <div key={conversation.id} className={`chat-history__item ${selectedConversationIds.includes(conversation.id) || conversation.id === runtime.activeConversationId ? 'is-active' : ''}`}>
              <button type="button" onClick={event => {
                if (event.shiftKey) { setSelectedConversationIds(current => selectConversationRange(runtime.conversations.map(item => item.id), conversationSelectionAnchor.current, conversation.id, current)); return; }
                conversationSelectionAnchor.current = conversation.id;
                setSelectedConversationIds([]);
                runtime.selectConversation(conversation.id); if (variant === 'drawer') setHistoryOpen(false);
              }}>
                <span>{conversationDisplayTitle(conversation)}</span><ChatActivityRing phase={runtime.activityById?.get(conversation.id)} /><small>{new Date(conversation.updatedAt).toLocaleDateString()}</small>
              </button>
              <button type="button" className="chat-history__delete" onClick={() => void deleteSelectedConversations([conversation.id])} title="删除会话"><Trash2 size={12} /></button>
            </div>
          ))}
        </div>
      </aside>}
      {!inWorkbench && variant === 'drawer' && historyOpen && <button type="button" className="chat-history-backdrop" onClick={() => setHistoryOpen(false)} aria-label="关闭会话列表" />}
      <div ref={attachmentTargetRef} data-chat-attachment-target={visible ? '' : undefined}
        className={`chat-main${welcome ? ' chat-main--welcome' : ''}`}
        onDragOver={event => {
          if (!acceptsAttachmentDrag(event)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
          setAttachmentDragging(true);
        }}
        onDragLeave={event => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setAttachmentDragging(false);
        }}
        onDrop={event => { void handleAttachmentDrop(event); }}>
        {attachmentDragging && <div className="chat-attachment-highlight" role="status">
          <span><Upload size={14} aria-hidden="true" />松开添加附件</span>
        </div>}
        <header className="chat-header">
          <div className="chat-header__title">
            {!inWorkbench && <button
              type="button"
              className="chat-icon-button chat-history-toggle"
              onPointerDown={event => event.stopPropagation()}
              onClick={() => setHistoryOpen(value => !value)}
              title="会话历史"
              aria-label={historyOpen ? '收起会话历史' : '展开会话历史'}
            ><PanelLeft size={16} /></button>}
            <span className="chat-brand"><Bot size={15} /></span>
            <div className="chat-header__conversation">
              <strong>{welcome ? 'Chat' : runtime.activeConversation ? conversationDisplayTitle(runtime.activeConversation) : 'Chat'}</strong>
              {!inWorkbench && activeAgentControl}
            </div>
            {!welcome && !runtime.loading && workspaceControls}
          </div>
          <div className="chat-header__actions">
            {!inWorkbench && <button type="button" className={inCanvas ? 'chat-icon-button' : 'chat-agent-trigger chat-workspace-trigger'} onClick={() => void openWorkbenchProject()}
              disabled={runtime.loading} title={projectPath || '选择本地项目文件夹'} aria-label="选择本地项目文件夹">
              <FolderOpen size={14} />{!inCanvas && <span>{projectPath.split(/[\\/]/).filter(Boolean).pop() || '本地项目'}</span>}
            </button>}
            <button type="button" className={useWorkbenchStyle ? 'chat-icon-button chat-workspace-toggle' : 'chat-agent-trigger'} onClick={() => {
              if (showPreview) return closePreview();
              if (inWorkbench) showWorkspace(); else openHtmlPreview();
            }} title={inWorkbench ? '工作区面板' : '成果预览'} aria-label={inWorkbench ? '工作区面板' : '成果预览'} aria-expanded={showPreview}><PanelRight size={15} />{!useWorkbenchStyle && <span>预览</span>}</button>
            {(inCanvas || inWorkbench) && <button type="button" className={`chat-icon-button ${activeSkillName ? 'is-active' : ''}`} disabled={runtime.loading} onClick={() => void toggleAgentPanel()} title={activeSkillName ? `Skill · ${activeSkillName}` : '选择智能体和 Skills'} aria-label="选择智能体和 Skills" aria-expanded={agentPanelOpen}><Sparkles size={14} /></button>}
            {!inWorkbench && <button type="button" className="chat-icon-button" onClick={onClose} title="关闭聊天"><X size={16} /></button>}
          </div>
        </header>
        {(inCanvas || inWorkbench) && agentPanelOpen && <ChatAgentPanel key={runtime.activeConversationId} canvas={inCanvas} conversationId={runtime.activeConversationId} skills={skills} selectedSkill={selectedSkill} onClose={() => setAgentPanelOpen(false)} onChange={() => { setSkills(loadSelectableChatSkills()); setSkillRevision(value => value + 1); setSuggestedSkill(null); }} />}
        {welcome ? <h1 className="chat-workbench-welcome">{inCanvas ? '在画布上聊点什么？' : '今天想做什么？'}</h1> : <ChatMessageList
          messages={visibleMessages}
          reconnectLabels={runtime.reconnectLabels}
          visible={visible}
          loading={runtime.loading}
          loadingOlder={runtime.loadingOlder}
          hasMore={runtime.hasMoreMessages}
          onLoadOlder={loadOlderMessages}
          onPreviewHtml={openHtmlPreview}
          onPreviewDocument={openDocumentPreview}
          onRetry={retryLastMessage}
          retryDisabled={runtime.busy}
          onOpenBrowser={openChatLink}
          onAddToCanvas={onAddGeneratedToCanvas}
          onRegenerateMedia={regenerateMedia}
          onPreviewMedia={openImagePreview}
          onEditMedia={editMedia}
          workflowResult={workflowResult}
        />}
        <div className="chat-composer-wrap">
          {workspaceError && <div className="chat-agent-import-feedback" role="status">{workspaceError}<button type="button" onClick={() => setWorkspaceError('')} aria-label="关闭提示"><X size={12} /></button></div>}
          {workspaceNotice && <div className="chat-agent-import-feedback" role="status">{workspaceNotice}<button type="button" onClick={() => setWorkspaceNotice('')} aria-label="关闭通知"><X size={12} /></button></div>}
          {workspaceDialog && <div className="chat-workspace-dialog" role="dialog" aria-label={workspaceDialog === 'reference' ? '引用文件或会话' : workspaceDialog === 'goal' ? '会话目标' : '记录反馈'}
            onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); setWorkspaceDialog(null); } }}>
            <header><strong>{workspaceDialog === 'reference' ? '引用文件或会话' : workspaceDialog === 'goal' ? '会话目标' : '记录反馈'}</strong><button type="button" onClick={() => setWorkspaceDialog(null)} aria-label="关闭"><X size={14} /></button></header>
            {workspaceDialog === 'reference' ? <>
              <input autoFocus aria-label="查找会话" placeholder="查找会话" value={workspaceDraft} onChange={event => setWorkspaceDraft(event.target.value)} />
              {inWorkbench && <button type="button" onClick={() => { setWorkspaceDialog(null); showWorkspace(workspaceDraft); }}><FolderOpen size={14} />查找项目文件</button>}
              {runtime.conversations.filter(item => item.id !== sessionId && item.title.toLowerCase().includes(workspaceDraft.toLowerCase())).slice(0, 6).map(item =>
                <button type="button" disabled={workspaceJob} key={item.id} onClick={() => void referenceConversation(item.id, conversationDisplayTitle(item))}>{conversationDisplayTitle(item)}</button>)}
            </> : <form onSubmit={event => {
              event.preventDefault();
              if (workspaceDialog === 'goal') void updatePreferences({ goal: workspaceDraft.trim() });
              else void ensureWorkbenchSession().then(id => {
                localStorage.setItem(`drawer_chat_feedback_v1:${id}`, workspaceDraft.trim());
                setWorkspaceNotice('反馈已保存到本机。');
              }).catch(error => setWorkspaceError(String(error)));
              setWorkspaceDialog(null);
            }}>
              <textarea rows={3} autoFocus aria-label={workspaceDialog === 'goal' ? '长期目标' : '反馈内容'} maxLength={4000} value={workspaceDraft} onChange={event => setWorkspaceDraft(event.target.value)} placeholder={workspaceDialog === 'goal' ? '这段会话最终要完成什么？' : '记录当前会话的问题或建议'} />
              {workspaceDialog === 'goal' && inWorkbench && !inCanvas && <button type="button"
                disabled={runtime.busy || goalStatus?.running || preferences.planning || !workspaceDraft.trim()}
                onClick={() => void startGoal(workspaceDraft.trim())}>自动推进</button>}
              <button type="submit" disabled={workspaceDialog === 'feedback' && !workspaceDraft.trim()}>{workspaceDialog === 'goal' && !workspaceDraft.trim() ? '清除目标' : '保存'}</button>
            </form>}
          </div>}
          {goalStatus && <div className="chat-composer-queue chat-goal-status" role="status">
            <span>{goalStatus.detail}</span>{goalStatus.running && <button type="button" onClick={stopCurrentTurn}>暂停</button>}
          </div>}
          {suggestedSkill && <div className="chat-agent-suggestion" role="status">
            <span>这条消息可能适合 <strong>{suggestedSkill.name}</strong>。是否{selectedSkill ? '切换' : '启用'}？</span>
            <button type="button" onClick={() => void resolveAgentSession().then(conversationId => {
              if (!conversationId) return;
              selectChatSkill(conversationId, suggestedSkill.id);
              return send(true, conversationId);
            })}><Check size={12} />{selectedSkill ? '切换' : '启用'}并发送</button>
            <button type="button" onClick={() => void send(true)}>{selectedSkill ? '保持当前并发送' : '直接发送'}</button>
            <button type="button" onClick={() => setSuggestedSkill(null)} aria-label="取消发送"><X size={12} /></button>
          </div>}
          {workflowPickerOpen && <div className="chat-workflow-picker" role="dialog" aria-label="选择画布工作流">
            <div className="chat-workflow-picker__head"><strong>添加工作流快照</strong><button type="button" onClick={() => { setWorkflowPickerOpen(false); setWorkflowCandidateActive(false); setWorkflowCandidateBaselineKey(''); }}><X size={13} /></button></div>
            {workflowCandidateActive && <div className="chat-workflow-picker__hint" role="status">请在画布中点击要添加的工作流节点或节点组，选中后会自动加入附件。</div>}
            {workflowAttachmentOptions.map(option => <button type="button" key={option.id} onClick={() => addWorkflowAttachment(option)}><WorkflowIcon />{option.label}<span>{option.source} · {option.snapshot.nodes.length} 个节点</span></button>)}
            {!workflowCandidateActive && selectedItems.length === 0 && workflowAttachmentOptions.length === 0 && <p>请先选择画布节点或导入模板。</p>}
          </div>}
          {useWorkbenchStyle && <ChatTaskPlan key={planMessage?.id} message={planMessage} />}
          {runtime.resumePrompt && <div className="chat-composer-queue chat-goal-status" role="status">
            <span>已保留上次进度，继续处理可能消耗积分。</span>
            <button type="button" onClick={() => runtime.resumePrompt?.(false)}>暂不继续</button>
            <button type="button" onClick={() => runtime.resumePrompt?.(true)}>从当前进度继续</button>
          </div>}
          {queuedCount > 0 && <p className="chat-composer-queue" role="status">{[
            acceptedCount > 0 && `已收到 ${acceptedCount} 条补充，等待模型处理`,
            insertingCount > acceptedCount && `${insertingCount - acceptedCount} 条追加需求将在下一步插入`,
            queuedCount > insertingCount && `${queuedCount - insertingCount} 条追加消息等待发送`,
          ].filter(Boolean).join(' · ')}</p>}
          {recoveringCount > 0 && <p className="chat-composer-queue" role="status">
            {recoveringCount} 条追加需求已由本地会话接收，下次发送时会自动核对，无需重发。
          </p>}
          {pausedDrafts.length > 0 && <div className="chat-composer-queue chat-goal-status" role="status">
            <span>{pausedDrafts.length} 条追加消息已暂停发送</span>
            <button type="button" onClick={takeBackDraft} title="将最早一条追加消息放到当前草稿前面">取回草稿</button>
          </div>}
          {!runtime.loading && !runtime.pendingToolApproval && runtime.pendingQuestion?.conversationId === sessionId && <ChatQuestionPanel
            key={runtime.pendingQuestion.callId} card={runtime.pendingQuestion} onAnswer={runtime.answerQuestion} onCancel={runtime.cancelQuestion} onSkip={runtime.skipQuestion}
          />}
          {canContinueAnswer && <button className="chat-continue-answer" type="button" onClick={() => void continueAnswer()}>
            {resumeAfterExit || resumePrototype ? '从当前进度继续（新请求将计费） →' : '按刚才的回答继续任务 →'}
          </button>}
          {!runtime.loading && runtime.pendingToolApproval && <ChatToolApproval
            key={`${sessionId}:${runtime.pendingToolApproval.id}`}
            call={runtime.pendingToolApproval}
            onResolve={resolvePresentedApproval}
          />}
          {composerPluginActions.length > 0 && <div className="chat-native-plugin-actions" aria-label="输入区插件操作">
            {composerPluginActions.map(action => <button type="button" key={action.id} title={action.plugin} onClick={action.run}>{action.label}</button>)}
          </div>}
          {permissionCard?.conversationId === sessionId && <section className="chat-approval chat-permission-popover"
            key={sessionId + ':' + permissionCard.kind}
            role="dialog" aria-label={rhinoRestart ? 'Rhino 重试确认' : '会话权限确认'} aria-live="polite"
            onKeyDown={event => {
              if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
              event.stopPropagation();
              permissionCard.resolve(false);
            }}>
            <div className="chat-prompt__header">
              {rhinoRestart
                ? <span><Workflow size={14} aria-hidden="true" />Rhino 建模</span>
                : <span><KeyRound size={14} aria-hidden="true" />会话权限</span>}
              <button type="button" className="chat-prompt__close" aria-label="关闭并取消"
                onClick={() => permissionCard.resolve(false)}><X size={16} aria-hidden="true" /></button>
            </div>
            <div className="chat-approval__copy">
              <h2>{rhinoRestart ? '在本对话中用新草稿重试建模？' : '这项操作需要完全权限'}</h2>
              <p>{permissionCard.reason}</p>
              <p>{rhinoRestart ? '确认后将启动新的 Rhino 进程，使用独立的空白文档。' : '允许此会话访问本机文件、运行命令和调用已配置的 MCP 工具。'}</p>
            </div>
            <div className="chat-approval__actions">
              <button type="button" onClick={() => permissionCard.resolve(false)}>{rhinoRestart ? '取消' : '保持当前权限'}</button>
              <button type="button" className="chat-approval__allow" onClick={() => permissionCard.resolve(true)}>
                {rhinoRestart ? '新建草稿并重试' : '切换并继续'}
              </button>
            </div>
          </section>}
          <ChatComposer
            workbench={useWorkbenchStyle}
            canvas={inCanvas}
            workbenchWelcome={Boolean(welcome)}
            workspaceContext={welcome && workspaceControls}
            permissionControl={useWorkbenchStyle && <ChatPermissionPicker permission={permission} planning={preferences.planning} disabled={runtime.loading}
              open={permissionOpen} onOpen={setPermissionOpen} onChange={value => void choosePermission(value)} />}
            onWorkspaceCommand={useWorkbenchStyle ? command => void runWorkspaceCommand(command) : undefined}
            mentions={mentions}
            mentionsLoading={loadCatalog && !currentCatalog}
            onOpenMentions={!sessionId && useWorkbenchStyle ? () => { void resolveAgentSession(); } : undefined}
            onChooseMention={useWorkbenchStyle ? chooseMention : undefined}
            nativeMenuActions={nativeActions('menu')}
            onReference={useWorkbenchStyle ? (query, clean) => {
              referenceDraft.current = { id: sessionId, value: input, clean };
              setWorkspaceDraft(query);
              setWorkspaceDialog('reference');
            } : undefined}
            value={input}
            onChange={value => { setInput(value); setSuggestedSkill(null); }}
            attachments={composerAttachments}
            onPasteAttachments={handleAttachmentPaste}
            importingAttachments={attachmentImports.has(sessionId)}
            attachmentImportProgress={attachmentImports.get(sessionId)}
            onCancelAttachmentImport={() => attachmentImportControllers.current.get(sessionId)?.abort()}
            onAttachmentsChange={next => {
              setSuggestedSkill(null);
              const nextIds = new Set(next.map(item => item.id));
              if (imageMaskAttachmentId && !nextIds.has(imageMaskAttachmentId)) onImageMaskAttachmentChange?.('');
              setIgnoredSelectionAttachmentIds(selectionAttachments
                .filter(item => !nextIds.has(item.id))
                .map(item => item.id));
              setAttachments(next.filter(item => !selectionAttachmentIds.has(item.id)));
            }}
            onSend={() => void send()}
            onStop={stopCurrentTurn}
            busy={runtime.busy || runtime.canInsertIntoActiveTurn}
            canAppendToActiveTurn={canSteerDraft || canInsertDraft || canWaitForTurn}
            stoppable={runtime.stoppable}
            model={effectiveModel}
            reasoningConversationId={nativeChat && visible ? sessionId : undefined}
            modelOptions={chatModelOptions}
            modelOptionsLoading={modelOptionsLoading}
            onRefreshModelOptions={onRefreshModelOptions}
            onModelChange={value => {
              rememberChatModel(value);
              if (!sessionId) return;
              const running = busy || canInsertIntoActiveTurn || activityById?.has(sessionId);
              if (running || pendingModel) setPendingModels(previous => {
                const next = new Map(previous);
                if (running && value !== savedModel) next.set(sessionId, value);
                else next.delete(sessionId);
                return next;
              });
              if (!running) void setConversationModel(value, sessionId);
            }}
            imageModel={imageModel}
            imageModelOptions={imageModelOptions}
            onImageModelChange={onImageModelChange}
            imageAspectRatio={imageAspectRatio}
            imageAspectRatioOptions={imageAspectRatioOptions}
            onImageAspectRatioChange={onImageAspectRatioChange}
            imageQuality={imageQuality}
            imageQualityOptions={imageQualityOptions}
            onImageQualityChange={onImageQualityChange}
            imageMaskMode={imageMaskMode}
            onImageMaskModeChange={onImageMaskModeChange}
            imageMaskAttachmentId={imageMaskAttachmentId}
            onImageMaskAttachmentChange={onImageMaskAttachmentChange}
            imageResolution={imageResolution}
            imageResolutionOptions={imageResolutionOptions}
            onImageResolutionChange={onImageResolutionChange}
            onChooseWorkflow={inCanvas ? () => {
              setWorkflowCandidateBaselineKey(workflowSelectionKey);
              setWorkflowCandidateActive(true);
              setWorkflowPickerOpen(true);
            } : undefined}
          />
          {welcome && inWorkbench && !runtime.busy && <ThemeView slot="idle" />}
          {welcome && inWorkbench && workbench.onOpenModule && (
            <ChatHomeShortcuts onOpenModule={workbench.onOpenModule} plugins={workbench.homePlugins} moduleOrder={workbench.homeModuleOrder} />
          )}
          {useWorkbenchStyle && !welcome && (latestAssistant || runtime.busy) && <div className="chat-workspace-usage" aria-label="Token 用量">
            {lastUsage ? <>
              {usageMessage !== latestAssistant && <span>上次记录</span>}
              {lastUsage.settledCredits != null && <span title="这条回复的对话和生图费用合计，按服务端实际结算更新">
                已结算 {lastUsage.settledCredits} 积分{lastUsage.imageCredits != null && `（含生图 ${lastUsage.imageCredits} 积分）`}
              </span>}
              {usageScope && <span title={lastUsage.tokensByRequest
                ? '按请求去重汇总本条回复和实际发生的子任务。输入含各次重复上下文，缺失的用量不估算。'
                : '旧版仅保留最后一次返回的 Token 数，不能据此推算整条回复用量。'}>{usageScope}</span>}
              {Boolean(tokensPerSecond) && <span title="已记录的平均输出速度"><Gauge size={13} />{tokensPerSecond} tok/s</span>}
              {lastUsage.cachedTokens != null && !!lastUsage.inputTokens && <span title="已命中缓存的输入 Token 占比"><Database size={13} />缓存命中 {Math.round(100 * lastUsage.cachedTokens / lastUsage.inputTokens)}%</span>}
              {lastUsage.inputTokens != null && <span><Activity size={13} />{lastUsage.inputTokens.toLocaleString()} 输入 Token</span>}
              {lastUsage.outputTokens != null && <span>{lastUsage.outputTokens.toLocaleString()} 输出 Token</span>}
            </> : <span>{runtime.busy ? '等待 Token 用量' : '暂无 Token 用量'}</span>}
          </div>}
        </div>
      </div>
      {inWorkbench && showPreview && <div className="chat-preview-divider" role="separator" tabIndex={0}
        aria-label="调整预览宽度" aria-orientation="vertical" aria-valuemin={32} aria-valuemax={66} aria-valuenow={Math.round(previewWidth)}
        onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
        onPointerMove={event => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const bounds = shellRef.current?.getBoundingClientRect();
          if (bounds) updatePreviewWidth((bounds.right - event.clientX) / bounds.width * 100);
        }}
        onKeyDown={event => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          updatePreviewWidth(previewWidth + (event.key === 'ArrowLeft' ? 3 : -3));
        }} />}
      {inWorkbench && showPreview ? <ChatWorkbenchPreview key={sessionId} ref={browserPreview.attachDock}
        mode={previewMode === 'document' && !activeDocument ? 'workspace' : previewMode} onModeChange={setPreviewMode}
        onExpand={() => setPreviewWidth(width => width < 60 ? 66 : 45)}
        browserObscured={Boolean(floatingBrowser && !floatingBrowser.minimized)} workspace={workspaceHome}
        onClose={closePreview} html={htmlPreviewPanel} {...previewResults}
        documents={{ conversationId: sessionId, tabs: documents?.tabs ?? [], activeId: documents?.activeId,
          onOpen: openDocumentPreview, onSelect: selectDocument, onClose: closeDocument }}
        onAddToCanvas={onAddGeneratedToCanvas} onEdit={editMedia} onPreviewMedia={openImagePreview} />
        : showDocumentPreview && activeDocument ? <ChatDocumentPreview key={`${sessionId}:${activeDocument.id}`}
          conversationId={sessionId} source={activeDocument.source} onClose={() => closeDocument(activeDocument.id)} />
        : htmlPreviewPanel}
      {gallery}
    </section>
    </DrawerChatStatusPhrases.Provider>
    </ChatLinkNavigation.Provider>
  );
}, (previous, next) => previous.visible === false && next.visible === false
  && !previous.workbench?.historyTarget && !next.workbench?.historyTarget
  && !previous.browserBridge?.window && !next.browserBridge?.window);
