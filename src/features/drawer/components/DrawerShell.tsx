import { uiPreferences } from '../../../utils/uiPreferences';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { AnimatePresence,motion } from 'framer-motion';
import { Archive, Cable, CalendarDays, Camera, ChevronRight, FilePlus2, FolderPlus, Gift, Globe2, ImagePlus, Info, Layers3, Link2, List, LocateFixed, LogOut, PanelLeft, Plus, QrCode, Settings, SquarePen, StickyNote, Sun, Trash2, Wallet, Workflow } from 'lucide-react';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { clamp } from '../../common';
import { APP_DISPLAY_NAME, APP_ICON_URL } from '../../../app/appBrand';
import { DrawerAssetWindow } from './DrawerAssetWindow';
import { EnterpriseDialog } from './EnterpriseDialog';
import { ThemeView, ThemeViewProvider } from './WorkbenchThemeViews';
import { DrawerMain } from './DrawerMain';
import { DrawerSidebar, type DrawerSidebarScope } from './DrawerSidebar';
import { useWorkbenchWindowMaximized, WorkbenchRail, WorkbenchWindowControls, WorkbenchWindowResizeHandles, workbenchModules, type WorkbenchPage, type WorkbenchPanel } from './WorkbenchRail';
import { useWorkbenchPluginCatalog, WorkbenchPluginList, WorkbenchPluginWorkspace, type WorkbenchPluginDraft } from './WorkbenchPluginWorkspace';
import { WorkbenchModuleConfiguration } from './WorkbenchModuleSettings';
import { useDesktopPetPluginLifecycle } from './WorkbenchDesktopPetSettings';
import { builtinModuleApiScopes, shellModuleApiScopes, useDrawerNativeExtensions } from '../drawerNativeExtensions';
import { collectModuleProviders, defaultModuleLayout, isModuleSlot, moduleStorageKey,
  readModuleLayout, resolveModuleSelection, type ModuleLayout, type ModuleSlot } from '../workbenchModulePreferences';
import { WorkbenchPluginAdaptation } from './WorkbenchHarnessSettings';
import { WorkbenchDshSettings } from './WorkbenchDshSettings';
import { reduceBrowserWindow, type BrowserOrigin } from '../../chat/browser/chatBrowserWindow';
import type { WorkbenchBrowserHandle } from '../../chat/components/ChatWorkbenchPreview';
import type { ChatHostProps } from '../../chat/components/ChatHost';
import { OpenNetworkSettings } from '../../chat/components/ChatNetworkRepair';
import { WorkbenchAutomation } from './WorkbenchAutomation';
import { CmfWorkbench } from '../../cmf/CmfWorkbench';
import type { CmfProject } from '../../cmf/cmfProject';
import { getOriginalMediaSource } from '../../mediaSources';
import type { BufferItem } from '../../../types';
import { requestAutomationConversation, type AutomationEditorPreset } from '../drawerAutomation';
import { getLocalDateKey, startOfLocalDay } from '../../calendarModel';
import { useWorkbenchModuleApi } from '../workbenchModuleApi';
import { useNativeWorkbenchPluginApi } from '../nativeWorkbenchPluginApi';
import { chatBrowserBookmarkLabel, useChatBrowserBookmarks } from '../../chat/storage/chatBrowserBookmarks';
import type { WorkbenchAccountMenuOptions } from './WorkbenchAccountMenu';
import type { WorkbenchAppearance } from './WorkbenchSettings';



export type DrawerShellScope = Record<string, any>;

export function DrawerShell({ scope, canvasItemsRef, home, pluginsOpen, onPluginsOpenChange, onSnip, onUpdate, updateAction, onDismissQuickTools, onImportMaterials, appearance, getActiveCanvasId, assetStorageMode, openCanvasById }: {
  scope: DrawerShellScope;
  getActiveCanvasId?: ChatHostProps['getActiveCanvasId'];
  assetStorageMode: 'initializing' | 'sqlite' | 'json';
  openCanvasById: (id: string) => Promise<boolean>;
  appearance: WorkbenchAppearance;
  canvasItemsRef: { current: any[] };
  home: { active: boolean; setActive: (active: boolean) => void };
  pluginsOpen: boolean;
  onPluginsOpenChange: (open: boolean) => void;
  onSnip: () => Promise<unknown>;
  onUpdate: () => void;
  updateAction?: string | null;
  onDismissQuickTools: () => void;
  onImportMaterials: () => Promise<void>;
}) {
  const { activateSearch, activeChatImageAspectRatio, activeChatImageModel, activeChatImageModelChoice, activeChatImageResolution, chatImageModelRuntimeOptions, chatAutoImageAspectRatioValues, chatAutoImageResolutionValues, activeDrawerAiClassificationLabel, activeFolderId, activeSettingCategory, activeTab, activeThreeSceneId, activeThreeSceneIdRef, addCalendarScheduleItem, addCanvasAiGeneratorNode, addCanvasAiGeneratorNodeAtWorld, addCanvasAiGeneratorNodeForSources, addCanvasAiVideoGeneratorNode, addCanvasAiVideoGeneratorNodeAtWorld, addCanvasAiVideoGeneratorNodeForSources, addCanvasEnhancementNode, addCanvasEnhancementNodeAtWorld, addCanvasEnhancementNodeForSources, addCanvasFrameInterpolationNode, addCanvasFrameInterpolationNodeAtWorld, addCanvasFrameInterpolationNodeForSources, addCanvasImageFusionNode, addCanvasImageFusionNodeAtWorld, addCanvasSearchMediaCandidate, addCanvasTextInputForGenerator, addCanvasTextItem, addCanvasTextItemAtWorld, addCanvasThreeSceneGeneratorNode, addCanvasWorkflowTemplate, addChatMediaToCanvas, agentModels, agentModelsLoading, aiGeneratedImageFolderIds, analyzeCanvasThreeSceneNode, applyCanvasScaleStyles, appVersion, assetWindowOffset, assignDrawerImageToCanvasWorkflowSlot, assignSelectedImagesToCanvasWorkflowSlot, autoAiAnalysisProgress, autoScrollCanvasNearEdge, beginDrawerTextEditUndo, beginThreeSceneInteraction, blockInternalCanvasNativeDrag, broadcastFloatingNoteTextUpdate, broadcastFloatingNoteTitleUpdate, buildCanvasAgentSelectedItems, calendarDraftPriority, calendarDraftText, calendarEvents, calendarEventsByDay, calendarMonth, calendarMonthDays, calendarNotificationsEnabled, calendarOpenCount, calendarPageStyle, calendarScheduleNoteOptions, calendarSelectedDate, calendarTagFilter, calendarTagFilterLabel, calendarTagOptions, calendarTargetNoteLabel, cancelCanvasEnhancementEstimate, CANVAS_CONNECTION_HANDLE_OUTSET, CANVAS_GENERATED_LIST_RENDER_LIMIT, CANVAS_TEXT_CONTEXT_ROUTING_OPTIONS, canvasAgent, canvasAgentSelectedItems, canvasAgentSidebarWidth, canvasAiCloudImageModels, canvasAiCredentialSource, canvasAiExpandedOutputNodeIds, canvasAiPromptEditingId, canvasAiPromptEditorSessions, startCanvasAiPromptResize, canvasAiPromptPresets, canvasAiPromptPresetSelectOptions, canvasAiPromptTextAreaRefs, canvasAiProvider, canvasAiUnifiedImageModelOptions, canvasBrushEditor, canvasClipboardRef, canvasConnectedSourceIds, canvasConnectedTargetIds, canvasConnectionDraft, canvasConnectionDraftPath, canvasConnectionsForRender, canvasContentRef, canvasContextMenu, canvasDrawerSourceItemIds, canvasGeneratedDownloadableItems, canvasGeneratedItemsForList, canvasGeneratedItemsForRender, canvasGeneratedSelectedDownloadItems, canvasGeneratedSelectedIdSet, canvasGroupOutlinesForRender, canvasHoveredItemIdRef, canvasInputActionDraft, canvasInputActionDraftPath, canvasInputMenuForId, canvasInputPickTargetId, canvasInputPickTargetIdRef, canvasInteractionSurfaceRectRef, canvasItems, canvasItemsById, canvasListItems, canvasNavigatorPanelRef, canvasNavItems, canvasPanRef, canvasPresetEditingId, canvasPresetEditorMode, canvasPresetEditorTitle, canvasPresetNameDraft, canvasPresetPromptDraft, canvasPromptOptimizingId, canvasReferenceDragState, canvasReferenceReplaceTarget, canvasReferenceSuppressClickRef, canvasRenderableItems, canvasRenderScale, canvasScale, canvasScaledNodeRadius, canvasScaledSelectionRadius, canvasScaleRef, canvasSearchCandidateLimit, canvasSearchMediaResults, canvasSelectedBounds, canvasSelectedIds, canvasSelectedIdsRef, canvasSelectedIdsSet, canvasSelectionOverlayRef, canvasShortcut, canvasSingleSelectedBoxForRender, canvasSingleSelectedItemForRender, canvasSize, canvasSizeRef, canvasSizerRef, canvasSurfaceRef, canvasTextAgentRunningIds, canvasTextAreaRefs, canvasTextOutputAreaRefs, canvasToolbarRef, canvasToolbarTop, canvasTrashCount, canvasUploadInputRef, canvasWorkflowEditingAiCount, canvasWorkflowEditingId, canvasWorkflowEditingNodeCount, canvasWorkflowFileInputRef, canvasWorkflowHintDraft, canvasWorkflowNameDraft, canvasWorkflowSelectOptions, canvasWorkflowSingleEditGroupIds, canvasWorkflowSlotPickTarget, canvasWorkflowTemplates, canvasWorkingTimerTick, captureThreeSceneView, cardMediaHeight, cardWidth, centerCanvasItemInView, chatImageAspectRatioOptions, chatImageModelOptions, chatImageResolutionOptions, chooseLocalAudiosForCanvasGenerator, chooseLocalFilesForCanvasWorkflow, chooseLocalImagesForCanvasGenerator, chooseLocalImagesForCanvasWorkflowSlot, chooseLocalVideosForCanvasGenerator, clearIdleAutoClose, closeAllFloatingNotes, closeCanvasPresetEditor, closeCanvasWorkflowManager, closeFloatingNoteByLabel, closeFolderModal, closeTimerRef, cloudAccount, cloudAccountSyncError, collapseCanvasWorkflowGroup, commitCanvasAiPromptDraft, commitCanvasScaleSoon, commitCanvasTextDraft, commitCanvasTextOutputDraft, commitQuickText, completeChatBatchCanvasGroup, confirmCloudAccountLogout, connectCanvasItemsToGenerator, connectSelectedCanvasItemsToGenerator, copyCanvasAiOutputToCanvas, copyCanvasImageToSystemClipboard, copyCanvasItemsToAvailableClipboards, copyCanvasTextOutput, createBlankFloatingNote, createCanvasGroup, createChatBatchCanvasGroup, createFloatingNote, createFolderAndMoveSelected, createNewCanvasPage, creditRedemptionCode, creditRedemptionError, customCanvasAiPromptPresets, customCanvasWorkflows, deferredSearchQuery, deletedCanvasItems, deleteSelectedCanvasPromptPresets, deleteSelectedCanvasWorkflows, DESIGN_AGENT_ARTIFACT_OPTIONS, DESIGN_AGENT_ROLE_OPTIONS, DESIGN_AGENT_THINKING_MODE_OPTIONS, disconnectCanvasInput, displayItems, downloadBufferItems, downloadCanvasItemsByIds, draggingItemId, DRAWER_TOOL_BUTTON_BASE_CLASS, DRAWER_VIRTUALIZATION_THRESHOLD, drawerAgentSelectedItems, drawerAiAnalysisSummary, drawerAiClassificationDimension, drawerAiClassificationGroups, drawerAssetQueryKey, drawerCardActionContext, drawerClassificationView, drawerHeight, drawerScopedItems, drawerScrollNode, drawerShellClassName, drawerShellTransform, drawerState, eagleImportMode, eagleImportStatus, ENABLE_THREE_SCENE_CREATION, enableCanvasWorkflowSingleEditForItem, endDrawerTextEditUndo, endThreeSceneInteraction, ensureMediaThumbnail, enterCanvasMode, executeChatTool, exitThreeSceneInteraction, expandCanvasWorkflowModuleForEdit, exportAllCanvasPresets, exportAllCanvasWorkflows, exportCanvasWorkflowModuleInstance, exportCurrentCanvasPreset, exportCurrentCanvasWorkflow, fillChatBatchCanvasSlot, filteredCalendarEvents, fitCanvasViewToItems, focusFloatingNote, folderMoveSelectionIds, folderMoveTargetEntries, folderMoveTargetId, folders, generateCanvasAiGeneratorNode, generateCanvasWorkflowModuleNode, generatedImageCachePendingIdsRef, getCachedCanvasNavThumbnailSource, getCanvasActionIds, getCanvasAiErrorSummary, getCanvasAiNodeDesignSizeForItem, getCanvasAiResolvedModel, getCanvasAiUnifiedImageModelValue, getCanvasImageInputBufferItemsForNode, getCanvasItemNavPreview, getCanvasItemRenderedBox, getCanvasPrimaryImageItem, getStableCanvasImageSource, handleAddFolder, handleAppUpdatePromptClick, handleCanvasAiRunClick, handleCanvasAiRunPointerDown, handleCanvasDrop, handleCanvasGeneratorUpload, handleCanvasWorkflowFileUpload, handleCanvasWorkflowSlotDrop, handleCloseTextInput, handleDrawerCardWheel, handleDrawerItemSelect, handleDrawerPanelKeyDown, handleDrawerPanelMouseDown, handleDrawerPanelPointerDown, handleExportSelectedItems, handleOpenFolderModal, handleOpenTextInput, handleRecordShortcut, handleTogglePin, hasMoreAssets, importCanvasTemplateFile, importFromEagle, importFromEagleLibrary, installOllamaSilently, isAssetPageLoading, isAutoStart, isAutoStartChanging, isCanvasChromeHidden, isCanvasGeneratedListVisible, isCanvasGeneratedMultiSelect, isCanvasMode, isCanvasNavigatorVisible, isCanvasPointerInsideRef, isCanvasPresetEditorOpen, isCanvasSpacePressedRef, isCanvasTrashOpen, isCanvasWorkbenchActive, isCanvasWorkbenchMode, isCanvasWorkflowManagerOpen, isCheckingAppUpdate, isCloudAccountLoading, isCloudAccountLoggingOut, isCreatingBlankNote, isDark, isDataLoaded, isDrawerActive, isDrawerAgentOpen, isDrawerAiClassificationMode, isDrawerWorkbenchActive, isDrawerWorkbenchMode, isFolderSidebarLayout, isInstallingOllama, isInvalidFolderMoveTarget, isLicenseGateActive, isLicenseLoading, isLoadingCanvasTrash, isMainWorkbenchActive, isMainWorkbenchActiveRef, isMobileConnected, isMovingFolders, isOpen, isPinned, isPointerInsideDrawerRef, isRecording, isRecordingCanvas, isRecordingNote, isRecordingSearch, isRecordingSnip, isRecordingText, isRedeemingCredits, isResizingCards, isSearchActive, isSelectMode, isShortcutReveal, isStartupOverlayActive, isUtilityActiveTab, items, jumpCalendarToday, lastCanvasDragClientRef, lastDrawerPointerDownAtRef, lastSelectedDrawerItemIdRef, LICENSE_EDITION_LABELS, LICENSE_STATE_LABELS, licenseStatus, loadNextDrawerAssetPage, loadPreviousDrawerAssetPage, localVisionModelDownload, localVisionModelLastError, localVisionModelReadyRef, moveCalendarMonth, moveDrawerFoldersToParent, moveFolderName, moveFolderParent, moveSelectedItemsToFolder, newFolderName, newFolderParent, normalizedDeferredSearchQuery, noteShortcut, openCanvasBrushEditor, openCanvasBrushEditorFromSource, openCanvasContextMenu, openCanvasCreateMenu, openCanvasPresetEditor, openCanvasPresetManager, openCanvasReferenceAddMenu, openCanvasReferenceReplaceMenu, openCanvasTrash, openCanvasWorkflowManager, openCloudCreditUsage, openFloatingNoteCount, openFloatingNoteEntries, openInspirationSpace, openSelectedImagePreview, openSelectedVideoPreview, optimizeCanvasPrompt, orderedFolderEntries, organizeCanvasItems, pasteCanvasItems, pendingCanvasFusionRoleRef, preventCanvasNativeDrag, pushDrawerUndoSnapshot, quickAccessItems, quickText, redeemCloudCredits, refreshAgentModels, refreshCloudAccount, refreshNoteManager, removeCanvasConnection, removeCanvasItemsByIds, removeDrawerItemsFromDrawer, renameCanvasGroup, renderCalendarEvent, replaceCanvasWorkflowManagerWithSelection, replaceCanvasWorkflowSlotAssets, requestDeleteDrawerItems, requestExitCanvasMode, resizeCanvasAiPromptEditor, retryCanvasWorkflowOutput, retryLocalVisionModelDownload, rotateCanvasImageClockwise, runCanvasTextAgentNode, runCanvasWorkbenchWindowAction, runDrawerWorkbenchWindowAction, runSelectedCanvasWorkflowModules, saveCanvasAiCustomPromptPreset, saveCanvasWorkflowManagerChanges, saveSelectedCanvasWorkflow, scheduleAutoClose, scheduleCanvasAiPromptDraftCommit, scheduleCanvasTextDraftCommit, scheduleCanvasTextOutputDraftCommit, screenshotAutoPinNote, searchInputRef, searchQuery, searchShortcut, selectCanvasPresetForEdit, selectCanvasWorkflowForEdit, selectedCalendarEvents, selectedCalendarOpenCount, selectedCanvasAiGenerator, selectedCanvasConnectableCount, selectedCanvasPresetDeleteIds, selectedCanvasWorkflowDeleteIds, selectedIds, selectedImage, selectedVideo, setActiveDrawerAiClassificationLabel, setActiveSettingCategory, setActiveTab, setCalendarDraftPriority, setCalendarDraftText, setCalendarMonth, setCalendarSelectedDate, setCalendarTagFilter, setCalendarTargetNoteLabel, setCanvasAgentSidebarWidth, setCanvasAiPromptEditingId, setCanvasContextMenu, setCanvasDesignAgentConfig, setCanvasGeneratedSelectedIds, setCanvasInputMenuForId, setCanvasInputPickTargetId, setCanvasPresetNameDraft, setCanvasPresetPromptDraft, setCanvasReferenceReplacement, setCanvasSearchCandidateLimit, setCanvasShortcut, setCanvasSpacePressed, setCanvasTextContextRouting, setCanvasTextNodeMode, setCanvasWorkflowHintDraft, setCanvasWorkflowNameDraft, setCanvasWorkflowOutputMode, setCanvasWorkflowSlotPickTarget, setCardMediaHeight, setCardWidth, setChatImageAspectRatio, setChatImageModel, setChatImageResolution, setCreditRedemptionCode, setCreditRedemptionError, setDrawerAiClassificationDimension, setDrawerClassificationView, setDrawerItemQuickAccess, setDrawerScrollElement, setEagleImportMode, setFolderMoveTargetId, setIsCanvasChromeHidden, setIsCanvasGeneratedListVisible, setIsCanvasGeneratedMultiSelect, setIsCanvasNavigatorVisible, setIsCanvasTrashOpen, setIsDark, setIsDrawerAgentOpen, setIsRecording, setIsRecordingCanvas, setIsRecordingNote, setIsRecordingSearch, setIsRecordingSnip, setIsRecordingText, setIsResizingCards, setIsSearchActive, setIsSelectMode, setItems, setMoveFolderName, setNewFolderName, setNoteShortcut, setQuickText, setSearchQuery, setSearchShortcut, setSelectedCanvasPresetDeleteIds, setSelectedCanvasWorkflowDeleteIds, setSelectedIds, setShortcut, setShowAboutSoftware, setShowFolderModal, setShowMoveExistingFolderModal, setShowMoveFolderModal, setShowQR, setShowSettings, setShowStoragePath, setSnipShortcut, setTextShortcut, shortcut, shouldBlockAutoClose, showAboutSoftware, showAppUpdatePromptArrow, showContact, showFolderModal, showHelp, showMoveExistingFolderModal, showMoveFolderModal, showQR, showSettings, showStoragePath, showTextInput, showToast, snipMode, snipShortcut, startCanvasConnectionDrag, startCanvasGroupResize, startCanvasInputActionDrag, startCanvasItemDrag, startCanvasItemResize, startCanvasPan, startCanvasReferenceLongPress, startCanvasSelection, startDrawerItemPointerDrag, startDrawerTitleDrag, startPickCanvasImageForGenerator, startPreviewWindowDrag, startResizingCorner, startResizingHeight, startResizingRightCorner, startResizingWidth, startupAutoCloseSuppressedRef, TABS, textShortcut, threeSceneAnalyzingIds, toggleAutoStartSetting, toggleCalendarNotificationsSetting, toggleCanvasAiOutputsExpanded, toggleCanvasImageRule, toggleCanvasImageRulePanel, toggleCanvasWorkbenchMode, toggleDrawerSidebarLayout, toggleDrawerWorkbenchMode, toggleScreenshotAutoPinNoteSetting, toggleSettings, totalAssetCount, transitionStyle, ungroupCanvasItems, unscheduledCalendarEvents, updateCanvasAiGeneratorData, updateCanvasSelection, updateCollapsedCanvasWorkflowSlot, updateThreeScenePreview, updateThreeSceneReferenceOverlay, updateThreeSceneSpec, webImageCacheDir, WORKFLOW_SLOT_ASSET_DRAG_MIME, zoomCanvasAt } = scope;
  const [hoverPanel, setPanel] = useState<WorkbenchPanel | null>(null);
  const [enterpriseUser, setEnterpriseUser] = useState<string>();
  const enterprise = cloudAccount?.enterprise;
  const openEnterprise = enterprise ? () => setEnterpriseUser(enterprise.userId) : undefined;
  const enterpriseAction = openEnterprise ? {
    label: enterprise.owner ? '企业管理' : enterprise.username ? '企业额度与明细' : '企业额度与邀请',
    run: openEnterprise,
  } : undefined;
  const [browserWindow, dispatchBrowser] = useReducer(reduceBrowserWindow, undefined);
  const browserPreview = useRef<WorkbenchBrowserHandle>(null);
  const minimizeBrowser = () => dispatchBrowser({ type: 'minimize' });
  const [browserTarget, setBrowserTarget] = useState<HTMLDivElement | null>(null);
  const browserBookmarks = useChatBrowserBookmarks();
  const [floatingDrawer, setFloatingDrawer] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [automationOpen, setAutomationOpen] = useState(false);
  const [cmfOpen, setCmfOpen] = useState(false);
  const [cmfVisited, setCmfVisited] = useState(false);
  const [cmfSelectedImage, setCmfSelectedImage] = useState('');
  const cmfProject = useRef<CmfProject | null>(null);
  const storeCmfProject = useCallback((project: CmfProject | null) => { cmfProject.current = project; }, []);
  const [automationPreset, setAutomationPreset] = useState<AutomationEditorPreset>();
  const [sidebarOpen, setSidebarOpen] = useState(() => uiPreferences.getItem('drawer_workbench_sidebar_open'));
  const [chatSidebarOpen, setChatSidebarOpen] = useState(true);
  const [chatHistoryTarget, setChatHistoryTarget] = useState<HTMLDivElement | null>(null);
  const [newConversationRequested, setNewConversationRequested] = useState(false);
  const clearNewConversationRequest = useCallback(() => setNewConversationRequested(false), []);
  const [narrow, setNarrow] = useState(() => window.innerWidth < 720);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 719px)');
    const change = () => setNarrow(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  useDesktopPetPluginLifecycle();
  const [workspace, setWorkspace] = useState('');
  const [layout, setLayout] = useState(() => readModuleLayout(''));
  const [replacementModule, setReplacementModule] = useState<ModuleSlot>();
  const updateWorkspace = useCallback((path: string) => {
    if (moduleStorageKey(path) === moduleStorageKey(workspace)) return;
    setWorkspace(path);
    setLayout(readModuleLayout(path));
  }, [workspace]);
  const updateLayout = (next: ModuleLayout) => {
    uiPreferences.setJSON(moduleStorageKey(workspace), next);
    setLayout(next);
  };
  const resetLayout = () => {
    uiPreferences.removeItem(moduleStorageKey(workspace));
    setLayout(defaultModuleLayout());
  };
  const [selectedPlugin, setSelectedPlugin] = useState<string | null>(null);
  const closeDshSettings = useCallback(() => setSelectedPlugin(null), []);
  const [pinnedPlugins, setPinnedPlugins] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(uiPreferences.getItem('drawer_pinned_plugins') ?? '[]');
      return Array.isArray(saved) ? saved.filter(id => typeof id === 'string') : [];
    } catch { return []; }
  });
  useEffect(() => { uiPreferences.setJSON('drawer_pinned_plugins', pinnedPlugins); }, [pinnedPlugins]);
  const [homePluginPickerOpen, setHomePluginPickerOpen] = useState(false);
  const searchingMaterials = !isCanvasMode && Boolean(scope.isSearchActive);
  const page = isCanvasMode ? 'canvas' : searchingMaterials ? 'drawer' : home.active ? 'chat' : pluginsOpen ? 'plugins'
    : cmfOpen ? 'cmf' : automationOpen ? 'automation' : toolsOpen ? 'tools' : activeTab === 'notes' ? 'notes' : activeTab === 'calendar' ? 'calendar' : 'drawer';
  const showWindowChrome = !isCanvasMode || !isCanvasChromeHidden;
  const workbenchMaximized = useWorkbenchWindowMaximized();
  const pluginCatalog = useWorkbenchPluginCatalog(page === 'plugins' || (page === 'chat' && homePluginPickerOpen)
    || (showSettings && activeSettingCategory === 'harness-plugins'), isDark);
  const nativeExtensions = useDrawerNativeExtensions(isTauri());
  const moduleProviders = useMemo(() => collectModuleProviders(nativeExtensions, pluginCatalog.catalog?.entries ?? []),
    [nativeExtensions, pluginCatalog.catalog?.entries]);
  const modulePolicy = (id: ModuleSlot) => resolveModuleSelection(layout.selections[id], moduleProviders[id]);
  const arranged = [...layout.order];
  const sidebarModules = workbenchModules.flatMap(item => {
    if (!isModuleSlot(item.id)) return [item];
    const id = arranged.shift();
    if (!id || modulePolicy(id) === 'off') return [];
    const descriptor = workbenchModules.find(item => item.id === id);
    return descriptor ? [descriptor] : [];
  });
  const [pluginDraft, setPluginDraft] = useState<WorkbenchPluginDraft>();
  const receivedPluginDraft = useRef('');
  const pluginEntry = pluginCatalog.catalog?.entries.find(entry => entry.id === selectedPlugin);
  const [pluginSidebarOpen,setPluginSidebarOpen] = useState(!narrow);
  const sidebarExpanded = !showSettings && page !== 'cmf' && (page === 'chat' ? chatSidebarOpen
    : page === 'plugins' ? pluginSidebarOpen
    : sidebarOpen !== null ? sidebarOpen === 'true'
    : !narrow && page === 'drawer' && uiPreferences.getItem('drawer_workbench_library_sidebar') !== 'false');
  const panel = showSettings ? null : sidebarExpanded ? page : hoverPanel;
  useEffect(() => {
    if (panel !== 'canvas' && isCanvasTrashOpen) setIsCanvasTrashOpen(false);
  }, [panel, isCanvasTrashOpen, setIsCanvasTrashOpen]);
  useEffect(() => {
    if (!searchingMaterials) return;
    if (activeTab === 'notes' || activeTab === 'calendar') setActiveTab('all');
    setToolsOpen(false);
    setAutomationOpen(false);
    setCmfOpen(false);
    onPluginsOpenChange(false);
  }, [searchingMaterials, activeTab, setActiveTab, onPluginsOpenChange]);
  const toggleSidebar = () => {
    setPanel(null);
    if (page === 'chat') return setChatSidebarOpen(open => !open);
    if (page === 'plugins') return setPluginSidebarOpen(open => !open);
    const next = String(!sidebarExpanded);
    setSidebarOpen(next);
    uiPreferences.setItem('drawer_workbench_sidebar_open', next);
  };
  const navigate = (next: WorkbenchPage, replaces?: ModuleSlot) => {
    setReplacementModule(replaces);
    clearNewConversationRequest();
    setFloatingDrawer(false);
    setPanel(null);
    if (next === 'plugins') {
      minimizeBrowser();
    }
    setToolsOpen(next === 'tools');
    setAutomationOpen(next === 'automation');
    setCmfOpen(next === 'cmf');
    if (next === 'cmf') {
      setCmfVisited(true);
      if (page === 'canvas') {
        const item = scope.canvasItemsById.get(scope.canvasSelectedIds[0])?.item;
        setCmfSelectedImage(item?.type === 'image' ? getOriginalMediaSource(item) : '');
      } else if (page === 'drawer') {
        const item = scope.items.find((entry: BufferItem) => entry.type === 'image' && scope.selectedIds.includes(entry.id));
        setCmfSelectedImage(getOriginalMediaSource(item));
      }
    }
    if (next !== 'automation') setAutomationPreset(undefined);
    onPluginsOpenChange(next === 'plugins');
    setShowSettings(false);
    onDismissQuickTools();
    setShowFolderModal(false);
    setIsDrawerAgentOpen(false);
    if (next === 'canvas') {
      home.setActive(false);
      if (!isCanvasMode) {
        setIsSearchActive(false);
        setSearchQuery('');
        enterCanvasMode();
      }
      if (isCanvasChromeHidden) setIsCanvasChromeHidden(false);
      return;
    }
    if (isCanvasMode) requestExitCanvasMode();
    setIsSearchActive(false);
    setSearchQuery('');
    home.setActive(next === 'chat');
    if (next === 'notes') refreshNoteManager();
    if (next === 'drawer' && page === 'drawer') return;
    setActiveTab(next === 'notes' || next === 'calendar' ? next : 'all');
  };
  const openModule = (next: WorkbenchPage, floating = false) => {
    const selection = isModuleSlot(next) ? modulePolicy(next) : 'builtin';
    if (selection === 'off') return false;
    if (typeof selection === 'object' && isModuleSlot(next)) {
      setSelectedPlugin(selection.entry.id);
      navigate('plugins', next);
      return false;
    }
    if (next === 'drawer' && floating) {
      setPanel(null);
      setFloatingDrawer(open => !open);
    } else navigate(next);
    return true;
  };
  useNativeWorkbenchPluginApi(!isLicenseGateActive && nativeExtensions.some(extension =>
    shellModuleApiScopes.some(module => extension.moduleGrants?.includes(module))), { page, open: openModule, layout, updateLayout });
  useWorkbenchModuleApi(!isLicenseGateActive && nativeExtensions.some(extension =>
    builtinModuleApiScopes.some(module => extension.moduleGrants?.includes(module))), () => ({
    storage: assetStorageMode, assets: scope.items, calendar: scope.calendarEvents,
    canvasId: getActiveCanvasId?.(), canvas: canvasItemsRef.current, cmf: cmfProject.current,
    open: (module, target) => {
      if (isModuleSlot(module) && modulePolicy(module) !== 'builtin') return false;
      if (module === 'canvas' && target) return openCanvasById(target);
      if (module === 'calendar' && target) {
        const date = new Date(`${target}T00:00:00`);
        if (!Number.isFinite(date.getTime()) || getLocalDateKey(date.getTime()) !== target) throw new Error('无效的日历日期。');
        scope.setCalendarSelectedDate(date.getTime());
        date.setDate(1);
        scope.setCalendarMonth(date.getTime());
      }
      return openModule(module);
    },
  }));
  const activeReplacement = replacementModule ? modulePolicy(replacementModule) : undefined;
  const activeModule = typeof activeReplacement === 'object' && activeReplacement.entry.id === selectedPlugin && page === 'plugins'
    ? replacementModule : undefined;
  const routeChanges = {
    currentSlot: isModuleSlot(page) ? modulePolicy(page) : 'builtin',
    replacementLost: Boolean(replacementModule && page === 'plugins' && !activeModule),
    hideFloating: floatingDrawer && modulePolicy('drawer') !== 'builtin',
  };
  useEffect(() => {
    if (showSettings) return;
    if (routeChanges.hideFloating) setFloatingDrawer(false);
    if (routeChanges.currentSlot === 'off') navigate('chat');
    else if (typeof routeChanges.currentSlot === 'object') openModule(page);
    else if (routeChanges.replacementLost && replacementModule) {
      if (modulePolicy(replacementModule) === 'off') navigate('chat');
      else openModule(replacementModule);
    }
  });
  const openBrowser = (url?: string, origin?: BrowserOrigin) => {
    setPanel(null);
    dispatchBrowser({ type: 'open', url, origin });
  };
  const openPluginAdaptation = (prompt: string) => {
    setPluginDraft({ id: crypto.randomUUID(), prompt, autoSend: true });
    navigate('chat');
  };
  const nextPluginDraft = pluginCatalog.catalog?.draft;
  useEffect(() => {
    if (page !== 'plugins' || isLicenseGateActive || !nextPluginDraft
      || receivedPluginDraft.current === nextPluginDraft.id) return;
    receivedPluginDraft.current = nextPluginDraft.id;
    setPluginDraft(nextPluginDraft);
    navigate('chat');
    void invoke('desktop_harness_capability', {
      request: { operation: 'plugin_ui_draft_ack', draftId: nextPluginDraft.id },
    }).catch(() => {});
  }, [page, isLicenseGateActive, nextPluginDraft]);
  const openChatFromHistory = () => {
    navigate('chat');
    setPanel(null);
  };
  const petChatNavigation = useRef(openChatFromHistory);
  petChatNavigation.current = openChatFromHistory;
  useEffect(() => {
    if (!isTauri() || isLicenseGateActive) return;
    const subscription = listen('desktop-pet-open-chat', () => petChatNavigation.current());
    return () => { void subscription.then(dispose => dispose()).catch(() => {}); };
  }, [isLicenseGateActive]);
  const registeredRailEntries = nativeExtensions.flatMap(plugin => plugin.entries.flatMap(entry => {
    if (entry.placement !== 'rail') return [];
    const id = `${plugin.name}:${entry.id}`;
    if (entry.panel) {
      const panel = pluginCatalog.catalog?.entries.find(item => item.id === entry.panel && (
        item.module === plugin.name || plugin.modules?.includes(item.module ?? item.id) || item.id === `drawer-authored-${plugin.name}`
      ));
      return panel ? [{ id, label: entry.label, selected: page === 'plugins' && selectedPlugin === panel.id,
        run: () => { setSelectedPlugin(panel.id); navigate('plugins'); } }] : [];
    }
    const prompt = entry.prompt;
    return prompt ? [{ id, label: entry.label, selected: false,
      run: () => { setPluginDraft({ id: crypto.randomUUID(), prompt }); openChatFromHistory(); } }] : [];
  }));
  const openLibraryFolder = (id: string) => {
    if (page !== 'drawer' && !openModule('drawer')) return;
    scope.setActiveFolderId(id);
    setPanel(null);
  };
  const librarySidebarScope: DrawerSidebarScope = {
    activeFolderId: scope.activeFolderId,
    canvasMode: isCanvasMode,
    mainDrawerItemCount: scope.mainDrawerItemCount,
    grid: !scope.isFolderSidebarLayout,
    visibleFolderEntries: scope.visibleFolderEntries,
    allFolderEntries: scope.orderedFolderEntries,
    renderFolder: scope.renderDrawerFolderListItem,
    onOpenFolder: openLibraryFolder,
    onCreateFolder: () => { if (page !== 'drawer' && !openModule('drawer')) return; setPanel(null); handleOpenFolderModal(); },
    onMainPointerEnter: () => scope.handleDrawerFolderPointerEnter('all'),
    onMainPointerLeave: () => scope.handleDrawerFolderPointerLeave('all'),
    onMainPointerUp: () => scope.handleDrawerFolderPointerUp(undefined),
    onMainPointerDown: scope.startMainDrawerLongPress,
    finishMainPress: scope.finishMainDrawerPress,
    onMainDragOver: event => scope.handleDrawerItemDragOverFolder(event, 'all'),
    onMainDragLeave: event => scope.handleDrawerItemDragLeaveFolder(event, 'all'),
    onMainDrop: event => scope.handleDrawerItemDropToFolder(event, undefined),
    onOpenMain: event => {
      if (scope.mainDrawerLongPressTriggeredRef.current) return;
      if (isCanvasMode) {
        const rect = event.currentTarget.getBoundingClientRect();
        scope.requestAddFolderMediaToCanvas(undefined, '主抽屉', { x: rect.right + 10, y: rect.top });
        return;
      }
      openLibraryFolder('all');
    },
    quickAccessItems,
    onOpenQuickAccess: scope.openQuickAccessItem,
    onRemoveQuickAccess: item => {
      scope.pushDrawerUndoSnapshot('取消快速访问');
      scope.setDrawerItemQuickAccess(item, false);
    },
  };
  const openSettingsAt = useCallback((category: string) => {
    setPanel(null);
    setShowSettings(true);
    setActiveSettingCategory(category);
  }, [setShowSettings, setActiveSettingCategory]);
  const openNetworkSettings = useCallback(() => openSettingsAt('network'), [openSettingsAt]);
  const accountLabel = String(cloudAccount?.displayName || enterprise?.username || cloudAccount?.email || licenseStatus?.customer || '账户');
  const inviteCode = cloudAccount?.referral?.inviteCode;
  const account: WorkbenchAccountMenuOptions = {
    name: accountLabel,
    initial: (cloudAccount || licenseStatus?.customer) ? Array.from(accountLabel.trim())[0]?.toUpperCase() || '访' : '访',
    membership: cloudAccount?.membership?.plan?.name || (enterprise?.username ? '企业子账号' : cloudAccount ? '普通用户' : undefined),
    actions: [
      { label: '管理账号与额度', icon: Wallet, run: () => openSettingsAt('license') },
      ...(enterpriseAction ? [{ ...enterpriseAction, icon: Wallet }] : []),
      ...(inviteCode ? [{ label: '复制邀请码', icon: Gift, run: () => {
        void writeText(inviteCode).then(() => showToast('邀请码已复制'), () => showToast('邀请码复制失败'));
      } }] : []),
      { label: '外观', icon: Sun, run: () => openSettingsAt('appearance') },
      { label: '设置', icon: Settings, run: () => openSettingsAt('') },
      { label: '帮助与关于', icon: Info, separator: true, run: () => { setShowSettings(false); setShowAboutSoftware(true); } },
      ...(cloudAccount ? [{ label: '退出登录', icon: LogOut, disabled: isCloudAccountLoggingOut, run: confirmCloudAccountLogout }] : []),
    ],
  };
  const toolGroups = [
    { title: '采集与整理', items: [
      { title: '截屏', icon: Camera, run: () => void onSnip() },
      { title: '导入素材', icon: FolderPlus, run: () => { if (!openModule('drawer')) return; void onImportMaterials().catch(error => showToast(String(error))); } },
      { title: '写下灵感', icon: SquarePen, run: () => { if (openModule('drawer')) handleOpenTextInput(); } },
      { title: '灵感空间', icon: Archive, run: openInspirationSpace },
    ] },
    { title: '画布', items: [
      { title: '画布工作流', icon: Workflow, run: () => { if (openModule('canvas')) openCanvasWorkflowManager(); } },
      { title: '画布提示词预设', icon: ImagePlus, run: () => { if (openModule('canvas')) openCanvasPresetManager(); } },
    ] },
    { title: '设备与集成', items: [
      { title: '手机配对', icon: QrCode, run: () => setShowQR(true) },
      { title: 'Rhino 插件', icon: Cable, run: () => { setShowSettings(true); setActiveSettingCategory('rhino-plugin'); } },
      { title: '浏览器扩展', icon: Link2, run: () => { setShowSettings(true); setActiveSettingCategory('browser-extension'); } },
    ] },
  ];
  const renderPanel = (current: WorkbenchPanel) => {
    if (current === 'plugins') return <WorkbenchPluginList {...pluginCatalog} selected={selectedPlugin} pinned={pinnedPlugins}
      onTogglePin={id => setPinnedPlugins(pins => pins.includes(id) ? pins.filter(pin => pin !== id) : [...pins, id])}
      onSelect={id => { setReplacementModule(undefined); setSelectedPlugin(id); setPanel(null); minimizeBrowser(); }} />;
    if (current === 'browser') return <>
      <div className="workbench-panel__header">
        <h2>常用网页</h2>
        <button type="button" className="workbench-icon-button" aria-label="打开浏览器新标签页" title="打开浏览器新标签页" onClick={() => openBrowser()}><Plus /></button>
      </div>
      <div className="workbench-panel__list">
        {browserBookmarks.map(item => <button type="button" className="workbench-panel__item workbench-panel__bookmark"
          key={item.url} title={item.url} onClick={() => openBrowser(item.url)}>
          <Globe2 className="workbench-panel__item-icon" aria-hidden="true" /><span>{chatBrowserBookmarkLabel(item)}</span>
        </button>)}
        {!browserBookmarks.length && <p className="workbench-panel__detail">用地址栏的星标保存网页。</p>}
      </div>
    </>;
    if (current === 'chat') return <div className="workbench-panel__chat" ref={setChatHistoryTarget} />;
    if (current === 'drawer') return <DrawerSidebar scope={librarySidebarScope} overlay={!sidebarExpanded} />;
    if (current === 'canvas') return (
      <>
        <div className="workbench-panel__header"><h2>画布</h2><button type="button" className="workbench-icon-button" aria-label="新建画布" title="新建画布" onClick={() => { setPanel(null); void createNewCanvasPage(); }}><Plus /></button></div>
        <div className="workbench-panel__list workbench-canvas-list">
          {canvasListItems}
          <section className="workbench-canvas-trash">
            <button type="button" className="workbench-library-row" aria-expanded={isCanvasTrashOpen}
              onClick={() => { if (isCanvasTrashOpen) setIsCanvasTrashOpen(false); else void openCanvasTrash(); }}>
              <Trash2 /><span>画布回收站</span>{canvasTrashCount > 0 && <small>{canvasTrashCount}</small>}<ChevronRight className="workbench-canvas-trash__arrow" />
            </button>
            {isCanvasTrashOpen && (isLoadingCanvasTrash ? <p className="workbench-panel__detail">读取中…</p> : deletedCanvasItems.length ? deletedCanvasItems : <p className="workbench-panel__detail">回收站为空</p>)}
          </section>
        </div>
      </>
    );
    const panelContent = {
      notes: { title: '便签', actions: [
        { title: '新建桌面便签', icon: FilePlus2, run: () => void createBlankFloatingNote() },
        { title: '打开便签列表', icon: List, run: () => { openModule('notes'); } },
        ...openFloatingNoteEntries.map(({ label, snapshot }: { label: string; snapshot: { title?: string } | null }) => ({
          title: snapshot?.title || '桌面便签', icon: StickyNote, run: () => void focusFloatingNote(label),
        })),
      ] },
      calendar: { title: '日程', actions: [
        { title: '打开日历', icon: CalendarDays, run: () => { openModule('calendar'); } },
        { title: '查看今天', icon: LocateFixed, run: () => { if (openModule('calendar')) jumpCalendarToday(); } },
      ] },
      automation: { title: '自动化', actions: [{ title: '打开任务列表', icon: List, run: () => navigate('automation') }] },
      cmf: { title: 'CMF', actions: [{ title: '打开 CMF 工作台', icon: Layers3, run: () => navigate('cmf') }] },
      tools: { title: '工具', actions: toolGroups.flatMap(group => group.items) },
    }[current];
    return (
      <>
        <div className="workbench-panel__header"><h2>{panelContent.title}</h2></div>
        <div className="workbench-panel__list">
          {panelContent.actions.map(({ title, icon: Icon, run }, index) => (
            <button key={`${title}-${index}`} type="button" className="workbench-panel__item"
              onClick={() => { setPanel(null); run(); }}>
              <Icon className="workbench-panel__item-icon" aria-hidden="true" />
              {title}
            </button>
          ))}
        </div>
      </>
    );
  };
  return (
<>
{/* 🌟 抽屉主体窗口：主窗口里不再包含小条，关闭时直接隐藏整个 main 窗口 */}
      <div
        data-drawer-shell="true"
        data-workbench-panel-open={panel && !sidebarExpanded ? 'true' : undefined}
        data-workbench-chrome={showWindowChrome ? 'true' : undefined}
        className={drawerShellClassName}
        style={{
          // The login dialog dims the workbench with its own backdrop. Fading
          // the shell would also reveal other windows through the WebView.
          opacity: snipMode.active && !isLicenseGateActive ? 0 : 1,
          transform: drawerShellTransform,
          transition: transitionStyle,
          filter: isLicenseGateActive ? 'grayscale(1) saturate(0)' : undefined,
          contain: 'paint',
          pointerEvents: !isLicenseGateActive && isDrawerActive && (isStartupOverlayActive || (drawerState !== 'closed' && drawerState !== 'closing')) ? 'auto' : 'none',
        }}
        onPointerEnter={() => {
          startupAutoCloseSuppressedRef.current = false;
          isPointerInsideDrawerRef.current = true;
          clearIdleAutoClose();
          if (closeTimerRef.current) {
            clearTimeout(closeTimerRef.current);
            closeTimerRef.current = null;
          }
          invoke('set_topmost', { topmost: true }).catch(() => {});
        }}
        onPointerDownCapture={() => {
          startupAutoCloseSuppressedRef.current = false;
          isPointerInsideDrawerRef.current = true;
          lastDrawerPointerDownAtRef.current = Date.now();
          clearIdleAutoClose();
          if (closeTimerRef.current) {
            clearTimeout(closeTimerRef.current);
            closeTimerRef.current = null;
          }
        }}
        onPointerMove={() => {
          isPointerInsideDrawerRef.current = true;
          clearIdleAutoClose();
          if (closeTimerRef.current) {
            clearTimeout(closeTimerRef.current);
            closeTimerRef.current = null;
          }
        }}
        onPointerLeave={(e) => {
          isPointerInsideDrawerRef.current = false;
          // 动画阶段的 pointerleave 很容易是元素移动造成的，不代表鼠标真的离开了抽屉。
          if (isStartupOverlayActive || drawerState !== 'open') return;
          if (isMainWorkbenchActiveRef.current) return;
          if (shouldBlockAutoClose()) {
            scheduleAutoClose(3000);
            return;
          }

          const isLeftEdge = e.clientX <= 30;
          const isBottomEdge = e.clientY >= drawerHeight - 30;
          scheduleAutoClose(isLeftEdge || isBottomEdge ? 500 : 180);
        }}
      >
            {isMainWorkbenchActive && !workbenchMaximized && !isLicenseGateActive && !snipMode.active && <WorkbenchWindowResizeHandles />}
            {!isMainWorkbenchActive && (isOpen || isPinned || !!canvasBrushEditor || !!selectedImage || !!selectedVideo || showHelp || showQR || showStoragePath || showAboutSoftware || showContact) && <>
              <div className="absolute left-0 top-0 bottom-0 w-2 cursor-col-resize hover:bg-emerald-400/50 z-[100001] transition-colors rounded-l-[var(--ui-radius-dialog)]" onPointerDown={startResizingWidth} />
              <div className="absolute bottom-0 left-0 right-0 h-2 cursor-row-resize hover:bg-emerald-400/50 z-[100001] transition-colors rounded-b-[var(--ui-radius-dialog)]" onPointerDown={startResizingHeight} />
              <div className="absolute bottom-0 left-0 w-6 h-6 cursor-sw-resize hover:bg-emerald-400/50 z-[100002] transition-colors rounded-bl-[var(--ui-radius-dialog)]" onPointerDown={startResizingCorner} />
              <div className="absolute bottom-0 right-0 w-8 h-8 cursor-nwse-resize hover:bg-emerald-400/50 z-[100002] transition-colors rounded-br-[var(--ui-radius-dialog)]" onPointerDown={startResizingRightCorner} />
            </>}

            <AnimatePresence>
              {false && localVisionModelDownload.visible && (
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ type: 'tween', duration: 0.18, ease: "easeOut" }}
                  className="pointer-events-none absolute inset-x-8 bottom-[5px] z-[100020] h-[3px] overflow-hidden rounded-full bg-stone-200/70 shadow-[0_0_10px_rgba(14,165,233,0.18)] dark:bg-stone-700/70"
                  title={localVisionModelDownload.message || '正在静默准备本地大模型'}
                >
                  <motion.div
                    className={`h-full rounded-full ${localVisionModelDownload.phase === 'error' ? 'bg-red-400' : 'bg-sky-500'}`}
                    initial={false}
                    animate={{ width: `${clamp(localVisionModelDownload.progress, 0, 100)}%` }}
                    transition={{ type: 'tween', duration: 0.25, ease: 'easeOut' }}
                  />
                </motion.div>
              )}
            </AnimatePresence>

            {showWindowChrome && <header className="workbench-titlebar"
              onPointerDown={startDrawerTitleDrag}
              onDoubleClick={event => {
                if (!(event.target as Element).closest('button, input, select, a, [data-no-drag]')) runDrawerWorkbenchWindowAction('maximize');
              }}>
              <button type="button" className="workbench-titlebar__toggle" onClick={toggleSidebar} disabled={showSettings || page === 'cmf'}
                title={sidebarExpanded ? '折叠侧栏' : '展开侧栏'} aria-label={sidebarExpanded ? '折叠侧栏' : '展开侧栏'}
                aria-controls={panel ? 'workbench-panel' : undefined} aria-expanded={sidebarExpanded}>
                <PanelLeft aria-hidden="true" />
              </button>
              <div className="workbench-titlebar__brand">
                <img src={APP_ICON_URL} alt="" draggable={false} />
                {APP_DISPLAY_NAME}
              </div>
              <WorkbenchWindowControls action={runDrawerWorkbenchWindowAction} maximized={workbenchMaximized} />
            </header>}
            {browserWindow?.minimized && !isLicenseGateActive && !snipMode.active &&
              <button type="button" className="workbench-browser-restore" aria-label="恢复浏览器" title="恢复浏览器"
                onClick={() => openBrowser()}>
                <Globe2 size={15} aria-hidden="true" /><span>浏览器</span>
              </button>}
{floatingDrawer && modulePolicy('drawer') === 'builtin' && <DrawerAssetWindow initialFolder={activeFolderId} onClose={() => setFloatingDrawer(false)}
              onExpand={id => { if (openModule('drawer')) scope.setActiveFolderId(id); }}/>}
<ThemeViewProvider extensions={isLicenseGateActive || snipMode.active ? [] : nativeExtensions}>
{enterpriseUser && enterpriseUser === enterprise?.userId && !isLicenseGateActive && isOpen &&
  <EnterpriseDialog key={enterpriseUser} enterprise={enterprise} personal={cloudAccount.wallet.availableCredits}
    refresh={refreshCloudAccount} close={() => setEnterpriseUser(undefined)} />}
<ThemeView slot="intro" />
{page === 'chat' && !showSettings && <ThemeView slot="logo" />}
<WorkbenchRail
              modules={sidebarModules} activeModule={activeModule}
              page={page} panel={panel} docked={sidebarExpanded} onPanelChange={setPanel} onNavigate={next => {
                if (next === 'chat') {
                  navigate('chat');
                  setNewConversationRequested(true);
                } else openModule(next, next === 'drawer');
              }} renderPanel={renderPanel} settingsOpen={showSettings}
               onBrowser={() => openBrowser()}
               onSettings={() => { setPanel(null); toggleSettings(); }}
              onUpdate={onUpdate}
              pinnedPlugins={pinnedPlugins.flatMap(id => {
                const entry = pluginCatalog.catalog?.entries.find(plugin => plugin.id === id);
                return entry ? [entry] : [];
              })}
              activePlugin={selectedPlugin}
              registeredEntries={registeredRailEntries}
              onOpenPlugin={id => { setSelectedPlugin(id); navigate('plugins'); }}
              checkingUpdate={isCheckingAppUpdate}
              updateAction={updateAction}
              account={account}
              quotaAccount={cloudAccount} onQuotaUsage={openCloudCreditUsage}
              onEnterprise={openEnterprise}
            />

            {/* ====== 右侧主内容区开始 ====== */}
<WorkbenchPluginAdaptation.Provider value={openPluginAdaptation}>
<WorkbenchDshSettings.Provider value={{ entries: pluginCatalog.catalog?.entries ?? [], error: pluginCatalog.error,
  retry: pluginCatalog.retry, open: id => { setSelectedPlugin(id); navigate('plugins'); } }}>
<WorkbenchModuleConfiguration.Provider value={{ workspace, layout, providers: moduleProviders, update: updateLayout, reset: resetLayout }}>
<OpenNetworkSettings.Provider value={openNetworkSettings}>
<DrawerMain
  getActiveCanvasId={getActiveCanvasId}
  appearance={appearance}
  canvasItemsRef={canvasItemsRef}
  page={page}
  cmfPage={cmfVisited && <CmfWorkbench selectedImage={cmfSelectedImage} model={canvasAgent.settings.apiModel}
    modelOptions={agentModels} modelOptionsLoading={agentModelsLoading} onRefreshModelOptions={refreshAgentModels}
    onProjectChange={storeCmfProject} onOpenMcpSettings={() => openSettingsAt('harness-mcp')} />}
  onOpenPlugins={() => navigate('plugins')}
  enterpriseAction={enterpriseAction}
  onBrowserTarget={setBrowserTarget}
  onImportMaterials={onImportMaterials}
  pluginPage={page === 'plugins' && <WorkbenchPluginWorkspace entry={pluginEntry} activeId={pluginCatalog.catalog?.selected}
    onCloseSettings={closeDshSettings}
    obscured={isLicenseGateActive || showSettings || Boolean(browserWindow && !browserWindow.minimized) || !!snipMode.active || (!sidebarExpanded && hoverPanel !== null)} />}
  openAutomation={preset => { setAutomationPreset(preset); navigate('automation'); }}
  automationPage={page === 'automation' && <WorkbenchAutomation preset={automationPreset}
    openConversation={id => { requestAutomationConversation(id); navigate('chat'); }}
    openCalendar={instant => {
      if (!openModule('calendar')) return;
      const date = new Date(instant);
      setCalendarSelectedDate(startOfLocalDay(date.getTime()));
      setCalendarMonth(new Date(date.getFullYear(), date.getMonth(), 1).getTime());
    }} />}
  toolPage={<div className="workbench-tools-page" aria-label="工具工作区">
    {toolGroups.map(group => <section key={group.title}>
      <h3>{group.title}</h3>
      {group.items.map(({ title, icon: Icon, run }) => <button className="workbench-library-row" key={title} type="button" onClick={run}><Icon />{title}</button>)}
    </section>)}
  </div>}
  workbenchChat={{
    active: home.active,
    newConversationRequested,
    onNewConversationHandled: clearNewConversationRequest,
    pluginDraft,
    onPluginDraftApplied: id => setPluginDraft(current => current?.id === id ? undefined : current),
    historyTarget: chatHistoryTarget,
    onHistorySelect: openChatFromHistory,
    onWorkspaceScope: updateWorkspace,
    homeModuleOrder: sidebarModules.filter(module => module.id !== 'chat').map(module => module.id),
    onOpenModule: module => { if (module === 'browser') openBrowser(); else openModule(module, module === 'drawer'); },
    onNavigateModule: module => {
      if (module === 'browser') openBrowser();
      else if (module === 'settings') {
        setPanel(null);
        setShowSettings(true);
      } else openModule(module);
    },
    homePlugins: {
      entries: pluginCatalog.catalog?.entries,
      error: pluginCatalog.error,
      onRetry: pluginCatalog.retry,
      onPickerChange: setHomePluginPickerOpen,
      onOpen: id => { setSelectedPlugin(id); navigate('plugins'); },
    },
    onOpenBrowser: openBrowser,
    floatingBrowser: browserWindow && browserTarget && !isLicenseGateActive ? {
      ...browserWindow, target: browserTarget, preview: browserPreview, minimized: browserWindow.minimized || snipMode.active,
      onMinimize: minimizeBrowser, onClose: () => {
        dispatchBrowser({ type: 'close' });
        browserTarget.parentElement?.querySelector<HTMLButtonElement>('[data-workbench-browser-trigger]')?.focus({ preventScroll: true });
      },
    } : undefined,
  }}
  scope={{ canvasLayersUi: scope.canvasLayersUi, openDesignMemorySource: scope.openDesignMemorySource, activeCanvasId: scope.activeCanvasId, canvasSnapshotViewport: scope.canvasSnapshotViewport, addCanvasMusicGeneratorNode: scope.addCanvasMusicGeneratorNode, activateSearch, activeChatImageAspectRatio, activeChatImageModel, activeChatImageModelChoice, activeChatImageResolution, chatImageModelRuntimeOptions, chatAutoImageAspectRatioValues, chatAutoImageResolutionValues, activeDrawerAiClassificationLabel, activeFolderId, activeSettingCategory, activeTab, activeThreeSceneId, activeThreeSceneIdRef, addCalendarScheduleItem, addCanvasAiGeneratorNode, addCanvasAiGeneratorNodeAtWorld, addCanvasAiGeneratorNodeForSources, addCanvasAiVideoGeneratorNode, addCanvasAiVideoGeneratorNodeAtWorld, addCanvasAiVideoGeneratorNodeForSources, addCanvasEnhancementNode, addCanvasEnhancementNodeAtWorld, addCanvasEnhancementNodeForSources, addCanvasFrameInterpolationNode, addCanvasFrameInterpolationNodeAtWorld, addCanvasFrameInterpolationNodeForSources, addCanvasImageFusionNode, addCanvasImageFusionNodeAtWorld, addCanvasSearchMediaCandidate, addCanvasTextInputForGenerator, addCanvasTextItem, addCanvasTextItemAtWorld, addCanvasThreeSceneGeneratorNode, addCanvasWorkflowTemplate, addChatMediaToCanvas, agentModels, agentModelsLoading, aiGeneratedImageFolderIds, analyzeCanvasThreeSceneNode, applyCanvasScaleStyles, appVersion, assetWindowOffset, assignDrawerImageToCanvasWorkflowSlot, assignSelectedImagesToCanvasWorkflowSlot, autoAiAnalysisProgress, autoScrollCanvasNearEdge, beginDrawerTextEditUndo, beginThreeSceneInteraction, blockInternalCanvasNativeDrag, broadcastFloatingNoteTextUpdate, broadcastFloatingNoteTitleUpdate, buildCanvasAgentSelectedItems, calendarDraftPriority, calendarDraftText, calendarEvents, calendarEventsByDay, calendarMonth, calendarMonthDays, calendarNotificationsEnabled, calendarOpenCount, calendarPageStyle, calendarScheduleNoteOptions, calendarSelectedDate, calendarTagFilter, calendarTagFilterLabel, calendarTagOptions, calendarTargetNoteLabel, cancelCanvasEnhancementEstimate, CANVAS_CONNECTION_HANDLE_OUTSET, CANVAS_GENERATED_LIST_RENDER_LIMIT, CANVAS_TEXT_CONTEXT_ROUTING_OPTIONS, canvasAgent, canvasAgentSelectedItems, canvasAgentSidebarWidth, canvasAiCloudImageModels, canvasAiCredentialSource, canvasAiExpandedOutputNodeIds, canvasAiPromptEditingId, canvasAiPromptEditorSessions, startCanvasAiPromptResize, canvasAiPromptPresets, canvasAiPromptPresetSelectOptions, canvasAiPromptTextAreaRefs, canvasAiProvider, canvasAiUnifiedImageModelOptions, canvasClipboardRef, canvasConnectedSourceIds, canvasConnectedTargetIds, canvasConnectionDraft, canvasConnectionDraftPath, canvasConnectionsForRender, canvasContentRef, canvasContextMenu, canvasDrawerSourceItemIds, canvasGeneratedDownloadableItems, canvasGeneratedItemsForList, canvasGeneratedItemsForRender, canvasGeneratedSelectedDownloadItems, canvasGeneratedSelectedIdSet, canvasGroupOutlinesForRender, canvasHoveredItemIdRef, canvasInputActionDraft, canvasInputActionDraftPath, canvasInputMenuForId, canvasInputPickTargetId, canvasInputPickTargetIdRef, canvasInteractionSurfaceRectRef, canvasItems, canvasItemsById, canvasNavigatorPanelRef, canvasNavItems, canvasPanRef, canvasPresetEditingId, canvasPresetEditorMode, canvasPresetEditorTitle, canvasPresetNameDraft, canvasPresetPromptDraft, canvasPromptOptimizingId, canvasReferenceDragState, canvasReferenceReplaceTarget, canvasReferenceSuppressClickRef, canvasRenderableItems, canvasRenderScale, canvasScale, canvasScaledNodeRadius, canvasScaledSelectionRadius, canvasScaleRef, canvasSearchCandidateLimit, canvasSearchMediaResults, canvasSelectedBounds, canvasSelectedIds, canvasSelectedIdsRef, canvasSelectedIdsSet, canvasSelectionOverlayRef, canvasShortcut, canvasSingleSelectedBoxForRender, canvasSingleSelectedItemForRender, canvasSize, canvasSizeRef, canvasSizerRef, canvasSurfaceRef, canvasTextAgentRunningIds, canvasTextAreaRefs, canvasTextOutputAreaRefs, canvasToolbarRef, canvasToolbarTop, canvasUploadInputRef, canvasWorkflowEditingAiCount, canvasWorkflowEditingId, canvasWorkflowEditingNodeCount, canvasWorkflowFileInputRef, canvasWorkflowHintDraft, canvasWorkflowNameDraft, canvasWorkflowSelectOptions, canvasWorkflowSingleEditGroupIds, canvasWorkflowSlotPickTarget, canvasWorkflowTemplates, canvasWorkingTimerTick, captureThreeSceneView, cardMediaHeight, cardWidth, centerCanvasItemInView, chatImageAspectRatioOptions, chatImageModelOptions, chatImageResolutionOptions, chooseLocalAudiosForCanvasGenerator, chooseLocalFilesForCanvasWorkflow, chooseLocalImagesForCanvasGenerator, chooseLocalImagesForCanvasWorkflowSlot, chooseLocalVideosForCanvasGenerator, closeAllFloatingNotes, closeCanvasPresetEditor, closeCanvasWorkflowManager, closeFloatingNoteByLabel, closeFolderModal, cloudAccount, cloudAccountSyncError, collapseCanvasWorkflowGroup, commitCanvasAiPromptDraft, commitCanvasScaleSoon, commitCanvasTextDraft, commitCanvasTextOutputDraft, commitQuickText, completeChatBatchCanvasGroup, confirmCloudAccountLogout, connectCanvasItemsToGenerator, connectSelectedCanvasItemsToGenerator, copyCanvasAiOutputToCanvas, copyCanvasImageToSystemClipboard, copyCanvasItemsToAvailableClipboards, copyCanvasTextOutput, createBlankFloatingNote, createCanvasGroup, createChatBatchCanvasGroup, createFloatingNote, createFolderAndMoveSelected, creditRedemptionCode, creditRedemptionError, customCanvasAiPromptPresets, customCanvasWorkflows, deferredSearchQuery, deleteSelectedCanvasPromptPresets, deleteSelectedCanvasWorkflows, DESIGN_AGENT_ARTIFACT_OPTIONS, DESIGN_AGENT_ROLE_OPTIONS, DESIGN_AGENT_THINKING_MODE_OPTIONS, disconnectCanvasInput, displayItems, downloadBufferItems, downloadCanvasItemsByIds, draggingItemId, DRAWER_TOOL_BUTTON_BASE_CLASS, DRAWER_VIRTUALIZATION_THRESHOLD, drawerAgentSelectedItems, drawerAiAnalysisSummary, drawerAiClassificationDimension, drawerAiClassificationGroups, drawerAssetQueryKey, drawerCardActionContext, drawerClassificationView, drawerScopedItems, drawerScrollNode, eagleImportMode, eagleImportStatus, ENABLE_THREE_SCENE_CREATION, enableCanvasWorkflowSingleEditForItem, endDrawerTextEditUndo, endThreeSceneInteraction, ensureMediaThumbnail, enterCanvasMode, executeChatTool, exitThreeSceneInteraction, expandCanvasWorkflowModuleForEdit, exportAllCanvasPresets, exportAllCanvasWorkflows, exportCanvasWorkflowModuleInstance, exportCurrentCanvasPreset, exportCurrentCanvasWorkflow, fillChatBatchCanvasSlot, filteredCalendarEvents, fitCanvasViewToItems, focusFloatingNote, folderMoveSelectionIds, folderMoveTargetEntries, folderMoveTargetId, folders, generateCanvasAiGeneratorNode, generateCanvasWorkflowModuleNode, generatedImageCachePendingIdsRef, getCachedCanvasNavThumbnailSource, getCanvasActionIds, getCanvasAiErrorSummary, getCanvasAiNodeDesignSizeForItem, getCanvasAiResolvedModel, getCanvasAiUnifiedImageModelValue, getCanvasImageInputBufferItemsForNode, getCanvasItemNavPreview, getCanvasItemRenderedBox, getCanvasPrimaryImageItem, getStableCanvasImageSource, handleAddFolder, handleAppUpdatePromptClick, handleCanvasAiRunClick, handleCanvasAiRunPointerDown, handleCanvasDrop, handleCanvasGeneratorUpload, handleCanvasWorkflowFileUpload, handleCanvasWorkflowSlotDrop, handleCloseTextInput, handleDrawerCardWheel, handleDrawerItemSelect, handleDrawerPanelKeyDown, handleDrawerPanelMouseDown, handleDrawerPanelPointerDown, handleExportSelectedItems, handleOpenTextInput, handleRecordShortcut, handleTogglePin, hasMoreAssets, importCanvasTemplateFile, importFromEagle, importFromEagleLibrary, installOllamaSilently, isAssetPageLoading, isAutoStart, isAutoStartChanging, isCanvasChromeHidden, isCanvasGeneratedListVisible, isCanvasGeneratedMultiSelect, isCanvasMode, isCanvasNavigatorVisible, isCanvasPointerInsideRef, isCanvasPresetEditorOpen, isCanvasSpacePressedRef, isCanvasWorkbenchActive, isCanvasWorkbenchMode, isCanvasWorkflowManagerOpen, isCheckingAppUpdate, isCloudAccountLoading, isCloudAccountLoggingOut, isCreatingBlankNote, isDark, isDataLoaded, isDrawerAgentOpen, isDrawerAiClassificationMode, isDrawerWorkbenchActive, isDrawerWorkbenchMode, isFolderSidebarLayout, isInstallingOllama, isInvalidFolderMoveTarget, isLicenseLoading, isMainWorkbenchActive, isMobileConnected, isMovingFolders, isPinned, isRecording, isRecordingCanvas, isRecordingNote, isRecordingSearch, isRecordingSnip, isRecordingText, isRedeemingCredits, isResizingCards, isSearchActive, isSelectMode, isShortcutReveal, isUtilityActiveTab, items, jumpCalendarToday, lastCanvasDragClientRef, lastSelectedDrawerItemIdRef, LICENSE_EDITION_LABELS, LICENSE_STATE_LABELS, licenseStatus, loadNextDrawerAssetPage, loadPreviousDrawerAssetPage, localVisionModelLastError, localVisionModelReadyRef, moveCalendarMonth, moveDrawerFoldersToParent, moveFolderName, moveFolderParent, moveSelectedItemsToFolder, newFolderName, newFolderParent, normalizedDeferredSearchQuery, noteShortcut, openCanvasBrushEditor, openCanvasBrushEditorFromSource, openCanvasContextMenu, openCanvasCreateMenu, openCanvasPresetEditor, openCanvasPresetManager, openCanvasReferenceAddMenu, openCanvasReferenceReplaceMenu, openCanvasWorkflowManager, openCloudCreditUsage, openFloatingNoteCount, openFloatingNoteEntries, openInspirationSpace, openSelectedImagePreview, openSelectedVideoPreview, optimizeCanvasPrompt, orderedFolderEntries, organizeCanvasItems, pasteCanvasItems, pendingCanvasFusionRoleRef, preventCanvasNativeDrag, pushDrawerUndoSnapshot, quickText, redeemCloudCredits, refreshAgentModels, refreshCloudAccount, removeCanvasConnection, removeCanvasItemsByIds, removeDrawerItemsFromDrawer, renameCanvasGroup, renderCalendarEvent, replaceCanvasWorkflowManagerWithSelection, replaceCanvasWorkflowSlotAssets, requestDeleteDrawerItems, requestExitCanvasMode, resizeCanvasAiPromptEditor, retryCanvasWorkflowOutput, retryLocalVisionModelDownload, rotateCanvasImageClockwise, runCanvasTextAgentNode, runCanvasWorkbenchWindowAction, runDrawerWorkbenchWindowAction, runSelectedCanvasWorkflowModules, saveCanvasAiCustomPromptPreset, saveCanvasWorkflowManagerChanges, saveSelectedCanvasWorkflow, scheduleCanvasAiPromptDraftCommit, scheduleCanvasTextDraftCommit, scheduleCanvasTextOutputDraftCommit, screenshotAutoPinNote, searchInputRef, searchQuery, searchShortcut, selectCanvasPresetForEdit, selectCanvasWorkflowForEdit, selectedCalendarEvents, selectedCalendarOpenCount, selectedCanvasAiGenerator, selectedCanvasConnectableCount, selectedCanvasPresetDeleteIds, selectedCanvasWorkflowDeleteIds, selectedIds, setActiveDrawerAiClassificationLabel, setActiveSettingCategory, setActiveTab, setCalendarDraftPriority, setCalendarDraftText, setCalendarMonth, setCalendarSelectedDate, setCalendarTagFilter, setCalendarTargetNoteLabel, setCanvasAgentSidebarWidth, setCanvasAiPromptEditingId, setCanvasContextMenu, setCanvasDesignAgentConfig, setCanvasGeneratedSelectedIds, setCanvasInputMenuForId, setCanvasInputPickTargetId, setCanvasPresetNameDraft, setCanvasPresetPromptDraft, setCanvasReferenceReplacement, setCanvasSearchCandidateLimit, setCanvasShortcut, setCanvasSpacePressed, setCanvasTextContextRouting, setCanvasTextNodeMode, setCanvasWorkflowHintDraft, setCanvasWorkflowNameDraft, setCanvasWorkflowOutputMode, setCanvasWorkflowSlotPickTarget, setCardMediaHeight, setCardWidth, setChatImageAspectRatio, setChatImageModel, setChatImageResolution, setCreditRedemptionCode, setCreditRedemptionError, setDrawerAiClassificationDimension, setDrawerClassificationView, setDrawerItemQuickAccess, setDrawerScrollElement, setEagleImportMode, setFolderMoveTargetId, setIsCanvasChromeHidden, setIsCanvasGeneratedListVisible, setIsCanvasGeneratedMultiSelect, setIsCanvasNavigatorVisible, setIsDark, setIsDrawerAgentOpen, setIsRecording, setIsRecordingCanvas, setIsRecordingNote, setIsRecordingSearch, setIsRecordingSnip, setIsRecordingText, setIsResizingCards, setIsSearchActive, setIsSelectMode, setItems, setMoveFolderName, setNewFolderName, setNoteShortcut, setQuickText, setSearchQuery, setSearchShortcut, setSelectedCanvasPresetDeleteIds, setSelectedCanvasWorkflowDeleteIds, setSelectedIds, setShortcut, setShowAboutSoftware, setShowFolderModal, setShowMoveExistingFolderModal, setShowMoveFolderModal, setShowQR, setShowSettings, setShowStoragePath, setSnipShortcut, setTextShortcut, shortcut, showAppUpdatePromptArrow, showFolderModal, showMoveExistingFolderModal, showMoveFolderModal, showSettings, showTextInput, showToast, snipShortcut, startCanvasConnectionDrag, startCanvasGroupResize, startCanvasInputActionDrag, startCanvasItemDrag, startCanvasItemResize, startCanvasPan, startCanvasReferenceLongPress, startCanvasSelection, startDrawerItemPointerDrag, startDrawerTitleDrag, startPickCanvasImageForGenerator, startPreviewWindowDrag, TABS, textShortcut, threeSceneAnalyzingIds, toggleAutoStartSetting, toggleCalendarNotificationsSetting, toggleCanvasAiOutputsExpanded, toggleCanvasImageRule, toggleCanvasImageRulePanel, toggleCanvasWorkbenchMode, toggleDrawerSidebarLayout, toggleDrawerWorkbenchMode, toggleScreenshotAutoPinNoteSetting, toggleSettings, totalAssetCount, ungroupCanvasItems, unscheduledCalendarEvents, updateCanvasAiGeneratorData, updateCanvasSelection, updateCollapsedCanvasWorkflowSlot, updateThreeScenePreview, updateThreeSceneReferenceOverlay, updateThreeSceneSpec, webImageCacheDir, WORKFLOW_SLOT_ASSET_DRAG_MIME, zoomCanvasAt }}
/>
</OpenNetworkSettings.Provider>
</WorkbenchModuleConfiguration.Provider>
</WorkbenchDshSettings.Provider>
</WorkbenchPluginAdaptation.Provider>
</ThemeViewProvider>
        </div>
</>
  );
}
