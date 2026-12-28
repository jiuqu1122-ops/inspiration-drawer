import { AnimatePresence,motion } from 'framer-motion';
import { Check,Edit3,FolderPlus,Move,RefreshCw,X } from 'lucide-react';
import { ChatHost, type ChatHostProps } from '../../chat/components/ChatHost';
import { useCloudAccount } from '../../cloudAccountContext';
import { Fragment, lazy, Suspense } from 'react';
import type { ChatWorkbenchProps } from '../../chat/components/ChatView';
import { CHAT_AUTO_IMAGE_SETTING } from '../../chat/runtime/chatImageGenerationSettings';
import { getCanvasChatOffsetRight, setCanvasChatVisibility } from '../../chat/runtime/canvasChatVisibility';
import { getDrawerFolderPathName } from '../../folderModel';
import type { DrawerFolderTreeEntry } from '../../folderModel';
import type { CanvasImageItem } from '../../canvasModel';
import type { CanvasWorkflowTemplate } from '../../canvasTemplates';
import { getCanvasWorkflowTemplateFromNode } from '../../../utils/canvasItemSelectors';
import { createWorkflowTemplateSnapshot } from '../../chat/attachments/chatWorkflowAttachments';

const ChatFloatingBrowserWindow = lazy(() => import('../../chat/components/ChatFloatingBrowserWindow')
  .then(module => ({ default: module.ChatFloatingBrowserWindow })));

export type DrawerInteractionOverlaysScope = Record<string, any> & {
  orderedFolderEntries: DrawerFolderTreeEntry[];
  folderMoveTargetEntries: DrawerFolderTreeEntry[];
};

export function DrawerInteractionOverlays({ scope, workbenchChat, getActiveCanvasId, canvasItemsRef }: {
  scope: DrawerInteractionOverlaysScope;
  workbenchChat: ChatWorkbenchProps;
  getActiveCanvasId?: ChatHostProps['getActiveCanvasId'];
  canvasItemsRef: { current: CanvasImageItem[] };
}) {
  const { activeChatImageAspectRatio, activeChatImageModel, activeChatImageModelChoice, activeChatImageResolution, chatImageModelRuntimeOptions, chatAutoImageAspectRatioValues, chatAutoImageResolutionValues, addChatMediaToCanvas, agentModels, agentModelsLoading, buildCanvasAgentSelectedItems, canvasAgent, canvasAgentSelectedItems, canvasAgentSidebarWidth, chatImageAspectRatioOptions, chatImageModelOptions, chatImageResolutionOptions, closeFolderModal, commitQuickText, completeChatBatchCanvasGroup, createChatBatchCanvasGroup, createFolderAndMoveSelected, drawerAgentSelectedItems, executeChatTool, fillChatBatchCanvasSlot, folderMoveSelectionIds, folderMoveTargetEntries, folderMoveTargetId, folders, handleAddFolder, handleCloseTextInput, handleDrawerPanelKeyDown, handleDrawerPanelMouseDown, handleDrawerPanelPointerDown, isCanvasChromeHidden, isCanvasMode, isDrawerAgentOpen, isInvalidFolderMoveTarget, isMovingFolders, isShortcutReveal, lastSelectedDrawerItemIdRef, moveDrawerFoldersToParent, moveFolderName, moveFolderParent, moveSelectedItemsToFolder, newFolderName, newFolderParent, orderedFolderEntries, quickText, refreshAgentModels, selectedIds, setCanvasAgentSidebarWidth, setChatImageAspectRatio, setChatImageModel, setChatImageResolution, setFolderMoveTargetId, setIsDrawerAgentOpen, setMoveFolderName, setNewFolderName, setQuickText, setSelectedIds, setShowMoveExistingFolderModal, setShowMoveFolderModal, showFolderModal, showMoveExistingFolderModal, showMoveFolderModal, showTextInput, showToast, updateCanvasSelection } = scope;
  const { chatAccountKey, loading, retryChatAccount } = useCloudAccount();
  const browser = workbenchChat.floatingBrowser;
  const sharedChatProps = {
    browserBridge: { window: browser, openBrowser: workbenchChat.onOpenBrowser },
    canvasId: scope.activeCanvasId,
    getActiveCanvasId,
    imageQualities: chatImageModelRuntimeOptions.find((option: { value: string; supportedQualities?: string[] }) => (
      option.value === activeChatImageModelChoice?.value
    ))?.supportedQualities,
    model: canvasAgent.settings.apiModel,
    runtimeImageModel: activeChatImageModelChoice?.value || CHAT_AUTO_IMAGE_SETTING,
    runtimeImageModelOptions: chatImageModelRuntimeOptions,
    runtimeImageAspectRatioOptions: chatAutoImageAspectRatioValues,
    runtimeImageResolutionOptions: chatAutoImageResolutionValues,
    approvalMode: canvasAgent.settings.approvalMode,
    executeTool: executeChatTool,
    onNotice: showToast,
    modelOptions: agentModels,
    modelOptionsLoading: agentModelsLoading,
    onRefreshModelOptions: refreshAgentModels,
    imageModel: activeChatImageModel,
    imageModelOptions: chatImageModelOptions,
    onImageModelChange: setChatImageModel,
    imageAspectRatio: activeChatImageAspectRatio,
    imageAspectRatioOptions: chatImageAspectRatioOptions,
    onImageAspectRatioChange: setChatImageAspectRatio,
    imageResolution: activeChatImageResolution,
    imageResolutionOptions: chatImageResolutionOptions,
    onImageResolutionChange: setChatImageResolution,
    onAddGeneratedToCanvas: media => void addChatMediaToCanvas(media),
  } satisfies Omit<ChatHostProps, 'variant' | 'visible' | 'onClose' | 'selectedItems'>;
  return (
    <>
      {chatAccountKey && <Fragment key={chatAccountKey}>
      <ChatHost
        {...sharedChatProps}
        productProfile="chat"
        variant="drawer"
        workbench={workbenchChat}
        resolveRhinoSelectedItems={buildCanvasAgentSelectedItems}
        visible={!isCanvasMode && !showTextInput && (workbenchChat.active || isDrawerAgentOpen)}
        onClose={() => setIsDrawerAgentOpen(false)}
        selectedItems={drawerAgentSelectedItems}
        onClearSelectedItems={() => {
          setSelectedIds([]);
          lastSelectedDrawerItemIdRef.current = null;
        }}
      />
      <ChatHost
        {...sharedChatProps}
        productProfile="canvas"
        variant="canvas"
        onGeneratedMediaReady={(media, origin) => addChatMediaToCanvas(media, { autoFocus: true, canvasId: origin.canvasId })}
        onBatchStarted={createChatBatchCanvasGroup}
        onBatchMediaReady={fillChatBatchCanvasSlot}
        onBatchCompleted={completeChatBatchCanvasGroup}
        visible={isCanvasMode}
        width={canvasAgentSidebarWidth}
        topOffset={isCanvasChromeHidden ? 0 : 64}
        onWidthChange={setCanvasAgentSidebarWidth}
        onClose={() => setCanvasChatVisibility(false)}
        selectedItems={canvasAgentSelectedItems}
        resolveSelectedItems={buildCanvasAgentSelectedItems}
        onClearSelectedItems={() => updateCanvasSelection([])}
        resolveSelectedWorkflowSnapshot={nodeId => {
          const module = canvasItemsRef.current.find(node => node.id === nodeId);
          const workflow = getCanvasWorkflowTemplateFromNode(module);
          return workflow ? createWorkflowTemplateSnapshot(workflow, 'canvas', module?.ai?.workflowOutputMode) : undefined;
        }}
        workflowAttachmentOptions={(scope.canvasWorkflowTemplates || []).map((workflow: CanvasWorkflowTemplate) => ({
          id: workflow.id,
          label: workflow.label,
          source: 'template' as const,
          snapshot: createWorkflowTemplateSnapshot(workflow, 'template'),
        }))}
      />
      </Fragment>}
      {/* One account-scoped portal survives host, page and conversation changes. */}
      {chatAccountKey && browser && <Suspense key={`browser-${chatAccountKey}`} fallback={null}>
        <ChatFloatingBrowserWindow browser={browser} />
      </Suspense>}
      {!chatAccountKey && retryChatAccount && !isCanvasMode && !showTextInput && (workbenchChat.active || isDrawerAgentOpen) && (
        <div role="status" className="absolute inset-0 flex items-center justify-center gap-3 text-sm text-stone-500 dark:text-stone-400">
          {loading ? '正在确认聊天账号…' : <>
            暂时无法确认聊天账号
            <button type="button" className="workbench-control" onClick={retryChatAccount}>
              <RefreshCw size={14} aria-hidden="true" /> 重试
            </button>
          </>}
        </div>
      )}

                <AnimatePresence>
                  {showTextInput && (
                    <motion.form className="workbench-quick-note" data-canvas-note={isCanvasMode || undefined} aria-labelledby="workbench-quick-note-title"
                      data-canvas-chat-offset-base={isCanvasMode ? 136 : undefined}
                      style={isCanvasMode ? { right: getCanvasChatOffsetRight(136) } : undefined}
                      initial={isShortcutReveal ? false : { opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: 6 }} transition={{ duration: isShortcutReveal ? 0 : 0.14 }}
                      onPointerDown={handleDrawerPanelPointerDown} onMouseDown={handleDrawerPanelMouseDown}
                      onKeyDown={event => {
                        handleDrawerPanelKeyDown();
                        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        event.stopPropagation();
                        handleCloseTextInput();
                      }}
                      onSubmit={event => { event.preventDefault(); commitQuickText(); }}>
                      <div className="workbench-dialog__header">
                        <Edit3 aria-hidden="true" />
                        <h3 id="workbench-quick-note-title">记录灵感</h3>
                        <button type="button" className="workbench-icon-button" aria-label="关闭记录灵感"
                          onClick={handleCloseTextInput}><X aria-hidden="true" /></button>
                      </div>
                      <div className="workbench-quick-note__field">
                        <textarea
                          aria-label="灵感内容" aria-describedby="workbench-quick-note-keys" autoFocus
                          value={quickText} onChange={event => setQuickText(event.currentTarget.value)}
                          onKeyDown={event => {
                            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
                            event.preventDefault();
                            commitQuickText();
                          }}
                          placeholder="随手记下一个想法…" />
                      </div>
                      <div className="workbench-quick-note__footer">
                        <span id="workbench-quick-note-keys"><kbd>Enter</kbd> 保存 <span aria-hidden="true">·</span> <kbd>Shift + Enter</kbd> 换行</span>
                        <button type="submit" className="workbench-control workbench-control--primary" disabled={!quickText.trim()}>保存</button>
                      </div>
                    </motion.form>
                  )}
                </AnimatePresence>



                <AnimatePresence>
                  {showMoveFolderModal && (
                    <motion.div data-drawer-dialog="true" initial={{ opacity: 0, y: 40, scale: 0.95 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 40, scale: 0.95 }} transition={{ type: 'tween', duration: 0.2, ease: "easeOut" }} className="absolute bottom-6 left-6 right-6 z-50 bg-white/90 dark:bg-stone-800/90 backdrop-blur-2xl rounded-[var(--ui-radius-dialog)] shadow-[0_24px_60px_rgba(0,0,0,0.16)] border border-stone-200/60 dark:border-stone-700/60 p-4 flex flex-col gap-3 will-change-transform" onPointerDown={handleDrawerPanelPointerDown} onMouseDown={handleDrawerPanelMouseDown} onKeyDown={handleDrawerPanelKeyDown}>
                      <div data-drawer-dialog-header="true" className="flex justify-between items-center px-1">
                        <span data-drawer-dialog-title="true" className="text-xs font-bold text-stone-700 dark:text-stone-200 flex items-center gap-1.5"><Move className="w-4 h-4 text-emerald-500" /> 移动 {selectedIds.length} 个卡片</span>
                        <button data-drawer-dialog-close="true" onClick={() => setShowMoveFolderModal(false)} className="text-stone-400 hover:text-stone-600 dark:hover:text-stone-300 transition-colors"><X className="w-4 h-4" /></button>
                      </div>
                      <div className="grid grid-cols-2 gap-2 max-h-44 overflow-y-auto pr-1">
                        <button
                          onClick={() => moveSelectedItemsToFolder(undefined)}
                          className="rounded-[var(--ui-radius-panel)] border border-stone-200/70 dark:border-stone-700/70 bg-stone-50/80 dark:bg-stone-900/40 px-3 py-2 text-left text-xs font-medium text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-700 transition-colors"
                        >主抽屉</button>
                        {orderedFolderEntries.map(({ folder, depth }) => (
                          <button
                            key={folder.id}
                            onClick={() => moveSelectedItemsToFolder(folder.id, getDrawerFolderPathName(folders, folder.id))}
                            className={`rounded-[var(--ui-radius-panel)] border px-3 py-2 text-left text-xs font-medium transition-colors truncate ${depth > 0 ? 'border-sky-100/80 bg-sky-50/70 text-sky-700 hover:bg-sky-100 dark:border-sky-800/45 dark:bg-sky-900/20 dark:text-sky-300 dark:hover:bg-sky-900/35' : 'border-emerald-100/80 bg-emerald-50/70 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800/45 dark:bg-emerald-900/20 dark:text-emerald-300 dark:hover:bg-emerald-900/35'}`}
                            style={{ marginLeft: Math.min(depth, 5) * 8 }}
                            title={getDrawerFolderPathName(folders, folder.id)}
                          >{depth > 0 ? `↳ ${folder.name}` : folder.name}</button>
                        ))}
                      </div>
                      <div className="rounded-[var(--ui-radius-dialog)] bg-stone-50/70 dark:bg-stone-900/35 border border-stone-200/60 dark:border-stone-700/60 p-2.5">
                        <div className="mb-2 text-[11px] font-bold text-stone-500 dark:text-stone-400">{moveFolderParent ? `在「${moveFolderParent.name}」中新建子目录并移动` : '新建项目文件夹并移动'}</div>
                        <div className="flex gap-2">
                          <input
                            data-drawer-dialog-field="true"
                            value={moveFolderName}
                            onChange={e => setMoveFolderName(e.target.value)}
                            onKeyDown={e => {
                              if (e.key === 'Enter') { e.preventDefault(); createFolderAndMoveSelected(); }
                              if (e.key === 'Escape') setShowMoveFolderModal(false);
                            }}
                            placeholder={moveFolderParent ? '子目录名称' : '项目文件夹名称'}
                            className="min-w-0 flex-1 bg-white/75 dark:bg-stone-800/75 rounded-[var(--ui-radius-panel)] px-3 py-2 border border-white/80 dark:border-stone-700/70 outline-none text-xs text-stone-700 dark:text-stone-200 placeholder:text-stone-400 focus:ring-2 focus:ring-emerald-500/20 transition-all"
                          />
                          <button
                            data-drawer-dialog-primary="true"
                            onClick={createFolderAndMoveSelected}
                            disabled={!moveFolderName.trim()}
                            className="shrink-0 flex items-center gap-1.5 px-3 py-2 bg-emerald-500 hover:bg-emerald-600 disabled:bg-stone-200 dark:disabled:bg-stone-700 disabled:text-stone-400 text-white text-xs font-medium rounded-[var(--ui-radius-panel)] transition-colors shadow-sm disabled:shadow-none"
                          ><FolderPlus className="w-3.5 h-3.5" /> {moveFolderParent ? '新建子目录' : '新建并移动'}</button>
                        </div>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>

                <AnimatePresence>
                  {showMoveExistingFolderModal && (
                    <motion.div data-drawer-dialog="true" initial={{ opacity: 0, y: 40, scale: 0.95 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 40, scale: 0.95 }} transition={{ type: 'tween', duration: 0.2, ease: "easeOut" }} className="absolute bottom-6 left-6 right-6 z-50 bg-white/92 dark:bg-stone-800/92 backdrop-blur-2xl rounded-[var(--ui-radius-dialog)] shadow-[0_24px_60px_rgba(0,0,0,0.16)] border border-stone-200/60 dark:border-stone-700/60 p-4 flex flex-col gap-3 will-change-transform" onPointerDown={handleDrawerPanelPointerDown} onMouseDown={handleDrawerPanelMouseDown} onKeyDown={handleDrawerPanelKeyDown}>
                      <div data-drawer-dialog-header="true" className="flex items-center justify-between gap-3 px-1">
                        <span data-drawer-dialog-title="true" className="min-w-0 truncate text-xs font-bold text-stone-700 dark:text-stone-200 flex items-center gap-1.5">
                          <Move className="w-4 h-4 text-emerald-500" />
                          移动 {folderMoveSelectionIds.length} 个文件夹到…
                        </span>
                        <button data-drawer-dialog-close="true" onClick={() => setShowMoveExistingFolderModal(false)} className="text-stone-400 hover:text-stone-600 dark:hover:text-stone-300 transition-colors"><X className="w-4 h-4" /></button>
                      </div>
                      <div className="grid max-h-56 grid-cols-1 gap-2 overflow-y-auto pr-1">
                        <button
                          type="button"
                          onClick={() => setFolderMoveTargetId(null)}
                          className={`rounded-[var(--ui-radius-panel)] border px-3 py-2 text-left text-xs font-bold transition-colors ${folderMoveTargetId === null ? 'border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-300/30 dark:bg-blue-400/16 dark:text-blue-100' : 'border-stone-200/70 bg-stone-50/80 text-stone-600 hover:bg-stone-100 dark:border-stone-700/70 dark:bg-stone-900/40 dark:text-stone-300 dark:hover:bg-stone-700'}`}
                        >
                          主抽屉 / 根目录
                        </button>
                        {folderMoveTargetEntries.map(({ folder, depth }) => {
                          const disabled = isInvalidFolderMoveTarget(folder.id, folderMoveSelectionIds);
                          return (
                            <button
                              key={folder.id}
                              type="button"
                              disabled={disabled}
                              onClick={() => setFolderMoveTargetId(folder.id)}
                              className={`rounded-[var(--ui-radius-panel)] border px-3 py-2 text-left text-xs font-medium transition-colors truncate disabled:cursor-not-allowed disabled:opacity-45 ${folderMoveTargetId === folder.id ? 'border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-300/30 dark:bg-blue-400/16 dark:text-blue-100' : 'border-emerald-100/80 bg-emerald-50/70 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800/45 dark:bg-emerald-900/20 dark:text-emerald-300 dark:hover:bg-emerald-900/35'}`}
                              style={{ marginLeft: Math.min(depth, 5) * 10 }}
                              title={disabled ? '不能移动到自身或子文件夹中' : getDrawerFolderPathName(folders, folder.id)}
                            >
                              {depth > 0 ? `↳ ${folder.name}` : folder.name}
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex justify-end gap-2 px-1">
                        <button
                          data-drawer-dialog-secondary="true"
                          type="button"
                          onClick={() => setShowMoveExistingFolderModal(false)}
                          className="rounded-[var(--ui-radius-panel)] bg-stone-100 px-3 py-2 text-xs font-bold text-stone-500 transition-colors hover:bg-stone-200 dark:bg-stone-900/60 dark:text-stone-300 dark:hover:bg-stone-700"
                        >
                          取消
                        </button>
                        <button
                          data-drawer-dialog-primary="true"
                          type="button"
                          onClick={() => void moveDrawerFoldersToParent(folderMoveSelectionIds, folderMoveTargetId)}
                          disabled={isMovingFolders || folderMoveSelectionIds.length === 0 || isInvalidFolderMoveTarget(folderMoveTargetId, folderMoveSelectionIds)}
                          className="flex items-center gap-1.5 rounded-[var(--ui-radius-panel)] bg-emerald-500 px-4 py-2 text-xs font-bold text-white shadow-sm transition-colors hover:bg-emerald-600 disabled:cursor-not-allowed disabled:bg-stone-200 disabled:text-stone-400 dark:disabled:bg-stone-700"
                        >
                          <Check className="w-3.5 h-3.5" />
                          {isMovingFolders ? '移动中' : '确认移动'}
                        </button>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>

                <AnimatePresence>
                  {showFolderModal && (
                    <motion.div data-drawer-dialog="true" initial={{ opacity: 0, y: 40, scale: 0.95 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 40, scale: 0.95 }} transition={{ type: 'tween', duration: 0.2, ease: "easeOut" }} className="absolute bottom-6 left-6 right-6 z-50 bg-white/90 dark:bg-stone-800/90 backdrop-blur-2xl rounded-[var(--ui-radius-dialog)] shadow-[0_24px_60px_rgba(0,0,0,0.16)] border border-stone-200/60 dark:border-stone-700/60 p-4 flex flex-col gap-3 will-change-transform" onPointerDown={handleDrawerPanelPointerDown} onMouseDown={handleDrawerPanelMouseDown} onKeyDown={handleDrawerPanelKeyDown}>
                      <div data-drawer-dialog-header="true" className="flex justify-between items-center px-1">
                        <span data-drawer-dialog-title="true" className="text-xs font-bold text-stone-700 dark:text-stone-200 flex items-center gap-1.5"><FolderPlus className="w-4 h-4 text-emerald-500" /> {newFolderParent ? `在「${newFolderParent.name}」中新建子目录` : '新建项目文件夹'}</span>
                        <button data-drawer-dialog-close="true" onClick={closeFolderModal} className="text-stone-400 hover:text-stone-600 dark:hover:text-stone-300 transition-colors"><X className="w-4 h-4" /></button>
                      </div>
                      <input
                        data-drawer-dialog-field="true"
                        autoFocus value={newFolderName} onChange={e => setNewFolderName(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter') { e.preventDefault(); handleAddFolder(); }
                          if (e.key === 'Escape') closeFolderModal();
                        }}
                        placeholder={newFolderParent ? '输入子目录名称（如：造型收集、渲染收集）' : '输入项目文件夹名称（如：设计军火库）'}
                        className="w-full bg-stone-50/50 dark:bg-stone-900/50 rounded-[var(--ui-radius-dialog)] p-3 border border-stone-200/50 dark:border-stone-700/50 outline-none text-sm text-stone-800 dark:text-stone-100 placeholder:text-stone-400 dark:placeholder:text-stone-500 focus:ring-2 focus:ring-emerald-500/20 transition-all"
                      />
                      <div className="flex justify-end px-1 mt-1">
                        <button
                          data-drawer-dialog-primary="true"
                          onClick={handleAddFolder}
                          disabled={!newFolderName.trim()}
                          className="flex items-center gap-1.5 px-4 py-1.5 bg-emerald-500 hover:bg-emerald-600 disabled:bg-stone-200 dark:disabled:bg-stone-700 disabled:text-stone-400 text-white text-xs font-medium rounded-[var(--ui-radius-panel)] transition-colors shadow-sm disabled:shadow-none"
                        ><Check className="w-3.5 h-3.5" /> {newFolderParent ? '创建子目录' : '创建项目'}</button>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
</>
  );
}
