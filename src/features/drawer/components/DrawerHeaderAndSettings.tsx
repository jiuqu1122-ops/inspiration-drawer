import { DrawerLibraryToolbar } from './DrawerLibraryToolbar';
import { WorkbenchSearchDisclosure } from './WorkbenchSearchField';
import { RoundedSelect } from '../../../components/RoundedSelect';
import type { WorkbenchPage } from './WorkbenchRail';
import { resolveWorkbenchSettingsSection, WorkbenchSettings, WorkbenchThemePicker, WorkbenchChatStatusPicker, type WorkbenchAppearance, type EnterpriseSettingsAction } from './WorkbenchSettings';
import { ResultDirectorySetting } from './ResultDirectorySetting';
import { WorkbenchDesktopPetSettings } from './WorkbenchDesktopPetSettings';
import { WorkbenchModuleSettings } from './WorkbenchModuleSettings';
import { WorkbenchNetworkSettings } from './WorkbenchNetworkSettings';
import { RhinoPluginSetup } from '../../rhino/RhinoPluginSetup';
import { CloudConnectionCheck } from './CloudConnectionCheck';
import { DesignMemorySettingsPanel } from '../../designMemory';
import { indexExistingDesignMemory } from '../indexExistingDesignMemory';
import { invoke } from '@tauri-apps/api/core';
import { AnimatePresence,motion } from 'framer-motion';
import { CalendarDays, Check, ChevronDown, ChevronRight, Copy, FolderOpen, Gift, History, Info, Keyboard, LogOut, Monitor, Palette, Plus, Power, RefreshCw, Settings, Smartphone, StickyNote, Ticket, Wallet } from 'lucide-react';
import { useId, useState, type ComponentProps } from 'react';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { DrawerAiClassificationBar } from '../../../components/DrawerAiClassificationBar';
import { DrawerOrganizationPanel } from '../../../components/DrawerOrganizationPanel';
import { BrowserExtensionSetup } from '../../browserExtension/BrowserExtensionSetup';
import { formatCreditAmount } from '../../cloudCreditUsage';
import type { CloudAccountSummary } from '../../../types/license';
import { enterpriseValidity, useEnterpriseClock } from './enterpriseValidity';
import { EagleImportSettings } from '../../eagle/EagleImportSettings';
import { getDrawerFolderPathName } from '../../folderModel';
import { CanvasSearchResults } from '../CanvasSearchResults';
import { CANVAS_SEARCH_CANDIDATE_LIMIT } from '../useDrawerSearch';
import type { BufferItem } from '../../../types';
import type { DrawerTabType } from '../../../types/drawer';
import { APP_FONT_SIZE_OPTIONS } from '../../../utils/appFontScale';
import { useAppFontSize } from '../../preferences/AppFontSizeContext';
import { requestOpenCreditRecharge } from '../../recharge/CreditRechargeOverlay';

export type DrawerHeaderAndSettingsScope = Record<string, any> & {
  displayItems: BufferItem[];
  items: BufferItem[];
  TABS: Array<{ id: DrawerTabType; label: string; icon: React.ComponentType<{ className?: string }> }>;
  setCanvasSearchCandidateLimit: React.Dispatch<React.SetStateAction<number>>;
  setActiveSettingCategory: React.Dispatch<React.SetStateAction<string>>;
};

type Enterprise = NonNullable<CloudAccountSummary['enterprise']>;

function EnterpriseBalances({ memberships, selectedMemberId, action }: Pick<Enterprise, 'memberships' | 'selectedMemberId'> & {
  action?: EnterpriseSettingsAction;
}) {
  const now = useEnterpriseClock(memberships);
  return (
    <section className="workbench-account__wallet" aria-label="企业额度">
      <div className="grid min-w-0 gap-3">
        {memberships.map(member => {
          const term = enterpriseValidity(member, now);
          return (
            <div key={member.id} className="workbench-account__balance">
              <div className="workbench-account__balance-heading">
                <h4>{term.expired ? '企业剩余积分' : '企业可用积分'}{member.id === selectedMemberId && (term.expired ? ' · 暂停使用' : ' · 使用中')}</h4>
              </div>
              <p className="workbench-account__amount">{formatCreditAmount(member.availableCredits)}</p>
              <p className="workbench-account__detail break-all">{member.name}{term.label && ' · ' + term.label}</p>
            </div>
          );
        })}
      </div>
      {action && (
        <button type="button" className="workbench-account__button" aria-haspopup="dialog" onClick={action.run}>
          <Wallet /> 切换额度与查看明细
        </button>
      )}
    </section>
  );
}

export function DrawerHeaderAndSettings({ scope, workbenchChatActive, page, onImportMaterials, appearance, onOpenDrawerChat, onWriteIdea, notes, calendar, onOpenPlugins, enterpriseAction }: {
  scope: DrawerHeaderAndSettingsScope;
  appearance: WorkbenchAppearance;
  onOpenDrawerChat: () => void;
  onWriteIdea: () => void;
  workbenchChatActive: boolean;
  page: WorkbenchPage;
  onOpenPlugins?: () => void;
  enterpriseAction?: EnterpriseSettingsAction;
  onImportMaterials: () => Promise<void>;
  notes: { create: () => void; closeAll: () => void; creating: boolean; count: number; shortcut: string };
  calendar: { filter: string; filters: ComponentProps<typeof RoundedSelect>['options']; setFilter: (value: string) => void; today: () => void };
}) {
  const { appFontSize, setAppFontSize } = useAppFontSize();
  const [referralInviteCodeDraft, setReferralInviteCodeDraft] = useState('');
  const [isReferralBinding, setIsReferralBinding] = useState(false);
  const [isRedemptionExpanded, setIsRedemptionExpanded] = useState(false);
  const redemptionId = useId();
  const { activateSearch, activeDrawerAiClassificationLabel, activeFolderId, activeSettingCategory: requestedSettingCategory, activeTab, addCanvasSearchMediaCandidate, appVersion, assignDrawerImageToCanvasWorkflowSlot, autoAiAnalysisProgress, calendarNotificationsEnabled, canvasDrawerSourceItemIds, canvasSearchCandidateLimit, canvasSearchMediaResults, canvasShortcut, canvasWorkflowSlotPickTarget, cloudAccount, cloudAccountSyncError, confirmCloudAccountLogout, creditRedemptionCode, creditRedemptionError, displayItems, drawerAiAnalysisSummary, drawerAiClassificationDimension, drawerAiClassificationGroups, drawerClassificationView, drawerScopedItems, eagleImportMode, eagleImportStatus, folders, handleExportSelectedItems, handleRecordShortcut, handleTogglePin, importFromEagle, importFromEagleLibrary, isAutoStart, isAutoStartChanging, isCanvasChromeHidden, isCanvasMode, isCanvasWorkbenchMode, isCloudAccountLoading, isCloudAccountLoggingOut, isDrawerAiClassificationMode, isDrawerWorkbenchMode, isFolderSidebarLayout, isLicenseLoading, isMainWorkbenchActive, isPinned, isRecording, isRecordingCanvas, isRecordingNote, isRecordingSearch, isRecordingSnip, isRecordingText, isRedeemingCredits, isSearchActive, isSelectMode, items, lastSelectedDrawerItemIdRef, LICENSE_EDITION_LABELS, LICENSE_STATE_LABELS, licenseStatus, normalizedDeferredSearchQuery, noteShortcut, openCloudCreditUsage, redeemCloudCredits, refreshCloudAccount, requestDeleteDrawerItems, screenshotAutoPinNote, searchInputRef, searchQuery, searchShortcut, selectedIds, setActiveDrawerAiClassificationLabel, setActiveSettingCategory, setActiveTab, setCanvasSearchCandidateLimit, setCanvasShortcut, setCanvasWorkflowSlotPickTarget, setCreditRedemptionCode, setCreditRedemptionError, setDrawerAiClassificationDimension, setDrawerClassificationView, setEagleImportMode, setIsRecording, setIsRecordingCanvas, setIsRecordingNote, setIsRecordingSearch, setIsRecordingSnip, setIsRecordingText, setIsSearchActive, setIsSelectMode, setNoteShortcut, setSearchQuery, setSearchShortcut, setSelectedIds, setShortcut, setShowAboutSoftware, setShowMoveFolderModal, setShowQR, setShowSettings, setShowStoragePath, setSnipShortcut, setTextShortcut, shortcut, showSettings, showToast, snipShortcut, TABS, textShortcut, toggleAutoStartSetting, toggleCalendarNotificationsSetting, toggleCanvasWorkbenchMode, toggleDrawerSidebarLayout, toggleDrawerWorkbenchMode, toggleScreenshotAutoPinNoteSetting, webImageCacheDir } = scope;
  const settingsSection = resolveWorkbenchSettingsSection(requestedSettingCategory);
  const activeSettingCategory = settingsSection.id;
  // The account panel is server-membership based; retain these scope fields for legacy callers.
  void isLicenseLoading;
  void LICENSE_EDITION_LABELS;
  void LICENSE_STATE_LABELS;

  const enterprise: CloudAccountSummary['enterprise'] = cloudAccount?.enterprise;
  const enterpriseUsername = enterprise?.username;
  const joinedMemberships = enterprise?.memberships?.filter(member => member.joined) ?? [];
  const accountName = cloudAccount?.displayName || enterpriseUsername || licenseStatus?.customer;
  const membership = cloudAccount?.membership;
  const invite = cloudAccount?.referral;
  const redemptionCode = creditRedemptionCode.trim();
  const canRedeem = !isRedeemingCredits && redemptionCode.length >= 10;
  const canBindReferral = !isReferralBinding && referralInviteCodeDraft.trim().length >= 6;

  const copyReferralInviteCode = async () => {
    const code = cloudAccount?.referral?.inviteCode;
    if (!code) return;
    try {
      await writeText(code);
      showToast('邀请码已复制');
    } catch (error) {
      console.warn('复制邀请码失败:', error);
      showToast('邀请码复制失败');
    }
  };
  const bindReferralInviteCode = async () => {
    const code = referralInviteCodeDraft.trim().toUpperCase();
    if (code.length < 6) {
      showToast('请输入有效的邀请码');
      return;
    }
    try {
      setIsReferralBinding(true);
      await invoke('bind_cloud_referral', { inviteCode: code });
      setReferralInviteCodeDraft('');
      await refreshCloudAccount(true);
      showToast('邀请码绑定成功，双方奖励已到账');
    } catch (error) {
      const message = String(error || '邀请码绑定失败').replace(/^[a-z_]+:\s*/i, '').trim();
      showToast(message || '邀请码绑定失败');
    } finally {
      setIsReferralBinding(false);
    }
  };
  const closeSearch = () => {
    setSearchQuery('');
    setIsSearchActive(false);
    if (page === 'canvas') setCanvasWorkflowSlotPickTarget(null);
  };
  const assetSearch = {
    expanded: isSearchActive,
    value: searchQuery,
    inputRef: searchInputRef,
    onChange: setSearchQuery,
    onOpen: activateSearch,
    onClose: closeSearch,
  };
  const libraryFullyAnalyzed = drawerAiAnalysisSummary.total > 0
    && drawerAiAnalysisSummary.analyzed + drawerAiAnalysisSummary.skipped >= drawerAiAnalysisSummary.total;
  const analysisProgress = autoAiAnalysisProgress && autoAiAnalysisProgress.completed < autoAiAnalysisProgress.total
    && !libraryFullyAnalyzed ? autoAiAnalysisProgress : undefined;
  return (
<>
                {!workbenchChatActive && page !== 'drawer' && page !== 'chat' && page !== 'plugins' && page !== 'cmf' && !(page === 'canvas' && isCanvasChromeHidden) && (
                  <header className="workbench-page-header" data-drawer-header="true"
                    data-canvas-header={page === 'canvas' ? 'true' : undefined}>
                    <h2 className="workbench-page-title">
                      {page === 'canvas' ? '画布' : page === 'notes' ? '便签' : page === 'calendar' ? '日程' : page === 'automation' ? '自动化' : '工具'}
                    </h2>
                    <div className="workbench-page-header__actions">
                      {page === 'canvas' && <WorkbenchSearchDisclosure label="搜索图片" {...assetSearch} />}
                      {page === 'notes' && <>
                        <button type="button" className="workbench-control workbench-control--outlined"
                          onClick={notes.create} disabled={notes.creating} title={notes.shortcut}>
                          <Plus />新建便签
                        </button>
                        {notes.count > 0 && <button type="button" className="workbench-control" onClick={notes.closeAll}>全部删除</button>}
                      </>}
                      {page === 'calendar' && <>
                        <RoundedSelect value={calendar.filter} options={calendar.filters} onChange={calendar.setFilter}
                          className="workbench-control workbench-control--outlined" menuMinWidth={132} title="按标签筛选日程" />
                        <button type="button" className="workbench-control" onClick={calendar.today}>今天</button>
                      </>}
                    </div>
                  </header>
                )}
                {page === 'drawer' && <DrawerLibraryToolbar
                  title={activeFolderId === 'all' ? '主抽屉' : getDrawerFolderPathName(folders, activeFolderId) || '素材库'}
                  search={{ label: '搜索素材', ...assetSearch }}
                  tabs={TABS.filter(tab => tab.id !== 'calendar')}
                  activeTab={activeTab}
                  onTabChange={setActiveTab}
                  onImport={() => void onImportMaterials().catch(error => showToast(String(error)))}
                  onWriteIdea={onWriteIdea}
                  onOpenDrawerChat={onOpenDrawerChat}
                  onBeginSelection={() => {
                    setIsSelectMode(true);
                    setSelectedIds([]);
                    lastSelectedDrawerItemIdRef.current = null;
                  }}
                  pin={isMainWorkbenchActive ? undefined : { active: isPinned, toggle: handleTogglePin }}
                  classificationOn={isDrawerAiClassificationMode}
                  onToggleClassification={() => setDrawerClassificationView(isDrawerAiClassificationMode ? 'folders' : 'ai')}
                  progress={analysisProgress}
                  selection={isSelectMode ? {
                    count: selectedIds.length,
                    onSelectAll: () => setSelectedIds(displayItems.map(item => item.id)),
                    onExport: handleExportSelectedItems,
                    onMove: () => setShowMoveFolderModal(true),
                    onDelete: () => {
                      const deletable = items.filter(item => selectedIds.includes(item.id) && !item.isQuickAccess);
                      requestDeleteDrawerItems(deletable, { label: '批量删除', afterDelete: () => {
                        setSelectedIds([]);
                        setIsSelectMode(false);
                        setShowMoveFolderModal(false);
                      } });
                    },
                    onCancel: () => {
                      setIsSelectMode(false);
                      setSelectedIds([]);
                      lastSelectedDrawerItemIdRef.current = null;
                      setShowMoveFolderModal(false);
                    },
                  } : undefined}
                  classification={isDrawerAiClassificationMode && <DrawerAiClassificationBar
                    dimension={drawerAiClassificationDimension}
                    activeLabel={activeDrawerAiClassificationLabel}
                    total={drawerScopedItems.length}
                    groups={drawerAiClassificationGroups}
                    onDimensionChange={setDrawerAiClassificationDimension}
                    onLabelChange={setActiveDrawerAiClassificationLabel}
                  />}
                />}
                <AnimatePresence initial={false}>
                  {isCanvasMode && isSearchActive && searchQuery.trim() && normalizedDeferredSearchQuery && (
                    <CanvasSearchResults
                      candidateLimit={canvasSearchCandidateLimit}
                      candidates={canvasSearchMediaResults.candidates}
                      sourceItemIds={canvasDrawerSourceItemIds}
                      total={canvasSearchMediaResults.total}
                      workflowTargetLabel={canvasWorkflowSlotPickTarget?.label}
                      onCancelWorkflowTarget={() => setCanvasWorkflowSlotPickTarget(null)}
                      onLoadMore={() => setCanvasSearchCandidateLimit(current => (
                        current + CANVAS_SEARCH_CANDIDATE_LIMIT
                      ))}
                      onSelect={candidate => {
                        if (canvasWorkflowSlotPickTarget && candidate.type === 'image') {
                          assignDrawerImageToCanvasWorkflowSlot(canvasWorkflowSlotPickTarget, candidate);
                          return;
                        }
                        void addCanvasSearchMediaCandidate(candidate.id);
                      }}
                    />
                  )}
                </AnimatePresence>

                <AnimatePresence>
                  {showSettings && (
                    <motion.div
                      initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.12 }}
                      data-drawer-settings-panel="true"
                      className="workbench-settings-layer" onMouseDown={e => e.stopPropagation()}
                    >
                      <WorkbenchSettings active={settingsSection} enterpriseAction={enterpriseAction} onChange={section => {
                        if (section === 'harness-plugins' && onOpenPlugins) onOpenPlugins();
                        else setActiveSettingCategory(section);
                      }}
                        onClose={() => setShowSettings(false)}>
                        <div data-settings-section="true" data-settings-key="appearance" data-active={activeSettingCategory === 'appearance' ? 'true' : 'false'} className="bg-white/75 dark:bg-stone-800/75 rounded-[var(--ui-radius-dialog)] border border-white/60 dark:border-stone-700/60 overflow-hidden shadow-[0_8px_24px_rgba(0,0,0,0.04)] backdrop-blur-xl">
                          <button data-settings-section-trigger="true" onClick={() => setActiveSettingCategory(prev => prev === 'appearance' ? '' : 'appearance')} className="w-full flex items-center justify-between p-3 hover:bg-stone-50 dark:hover:bg-stone-700/50 transition-colors">
                            <span className="flex items-center gap-2 text-xs font-bold text-stone-700 dark:text-stone-200"><Palette className="w-4 h-4 text-emerald-500"/> 外观模式</span>
                            <ChevronDown className={`w-4 h-4 text-stone-400 transition-transform ${activeSettingCategory === 'appearance' ? 'rotate-180' : ''}`} />
                          </button>
                          <AnimatePresence>
                            {(!activeSettingCategory || activeSettingCategory === 'appearance') && (
                              <motion.div initial={{ height: 0 }} animate={{ height: 'auto' }} exit={{ height: 0 }} transition={{ duration: 0.15, ease: "easeOut" }} className="overflow-hidden will-change-transform">
                                <div data-settings-section-content="true" className="px-3 pb-3 pt-1 flex flex-col gap-3 border-t border-stone-100 dark:border-stone-700/50">
                                  <WorkbenchThemePicker {...appearance} />
                                  <WorkbenchChatStatusPicker />
                                  <div data-app-font-size-setting="true" className="workbench-settings__row">
                                    <div><h4>界面字号</h4><p>调整文字大小，图片和画布保持原有比例。</p></div>
                                    <div role="group" aria-label="界面字号" className="workbench-settings__choices">
                                      {APP_FONT_SIZE_OPTIONS.map(option => (
                                        <button
                                          key={option.value}
                                          type="button"
                                          data-app-font-size-option="true"
                                          data-active={appFontSize === option.value ? 'true' : 'false'}
                                          aria-pressed={appFontSize === option.value}
                                          onClick={() => setAppFontSize(option.value)}
                                        >
                                          {option.label}
                                        </button>
                                      ))}
                                    </div>
                                  </div>
                                  <div className="workbench-settings__row">
                                    <div><h4>文件夹显示</h4><p>选择抽屉内文件夹的排列方式。</p></div>
                                    <div className="workbench-settings__choices" role="group" aria-label="文件夹显示">
                                      <button type="button" aria-pressed={isFolderSidebarLayout} onClick={() => { if (!isFolderSidebarLayout) toggleDrawerSidebarLayout(); }}>列表</button>
                                      <button type="button" aria-pressed={!isFolderSidebarLayout} onClick={() => { if (isFolderSidebarLayout) toggleDrawerSidebarLayout(); }}>大图标</button>
                                    </div>
                                  </div>
                                  <DrawerOrganizationPanel
                                    classificationView={drawerClassificationView}
                                    onChange={setDrawerClassificationView}
                                    onResetLabel={() => setActiveDrawerAiClassificationLabel('all')}
                                    onToast={showToast}
                                  />
                                </div>
                              </motion.div>
                            )}
                          </AnimatePresence>
                        </div>

                        <div data-settings-section="true" data-settings-key="shortcuts" data-active={activeSettingCategory === 'shortcuts' ? 'true' : 'false'} className="bg-white/75 dark:bg-stone-800/75 rounded-[var(--ui-radius-dialog)] border border-white/60 dark:border-stone-700/60 overflow-hidden shadow-[0_8px_24px_rgba(0,0,0,0.04)] backdrop-blur-xl">
                          <button data-settings-section-trigger="true" onClick={() => setActiveSettingCategory(prev => prev === 'shortcuts' ? '' : 'shortcuts')} className="w-full flex items-center justify-between p-3 hover:bg-stone-50 dark:hover:bg-stone-700/50 transition-colors">
                            <span className="flex items-center gap-2 text-xs font-bold text-stone-700 dark:text-stone-200"><Keyboard className="w-4 h-4 text-blue-500"/> 快捷键配置</span>
                            <ChevronDown className={`w-4 h-4 text-stone-400 transition-transform ${activeSettingCategory === 'shortcuts' ? 'rotate-180' : ''}`} />
                          </button>
                          <AnimatePresence>
                            {activeSettingCategory === 'shortcuts' && (
                              <motion.div initial={{ height: 0 }} animate={{ height: 'auto' }} exit={{ height: 0 }} transition={{ duration: 0.15, ease: "easeOut" }} className="overflow-hidden will-change-transform">
                                <div data-settings-section-content="true" className="px-3 pb-3 pt-1 flex flex-col gap-2.5 border-t border-stone-100 dark:border-stone-700/50">
                                  <p className="text-[10px] text-stone-500 dark:text-stone-400" role="note">点击右侧快捷键后按新组合键；Esc 取消，保存失败会保留原设置。</p>
                                  <div className="flex items-center justify-between pt-1">
                                    <span className="text-[11px] font-medium text-stone-600 dark:text-stone-300">防误触模式</span>
                                    <button type="button" title="点击后按新组合键，Esc 取消" className={`px-2 py-1 rounded border text-[10px] font-mono tracking-wider transition-colors outline-none cursor-pointer ${isRecording ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400' : 'border-stone-200 dark:border-stone-600 bg-stone-50 dark:bg-stone-700 text-stone-600 dark:text-stone-300 hover:border-blue-400'}`} onClick={(e) => { e.currentTarget.focus(); setIsRecording(true); setIsRecordingSnip(false); setIsRecordingText(false); setIsRecordingSearch(false); setIsRecordingNote(false); setIsRecordingCanvas(false); }} data-shortcut-recording={isRecording ? 'true' : 'false'} onKeyDown={(e) => { if (isRecording) handleRecordShortcut(e, (s: string) => { setShortcut(s); setIsRecording(false); }, 'update-shortcut'); }} onBlur={() => setIsRecording(false)}>{isRecording ? '请按键...' : shortcut}</button>
                                  </div>
                                  <div className="flex items-center justify-between">
                                    <span className="text-[11px] font-medium text-stone-600 dark:text-stone-300">极速截图</span>
                                    <button type="button" title="点击后按新组合键，Esc 取消" className={`px-2 py-1 rounded border text-[10px] font-mono tracking-wider transition-colors outline-none cursor-pointer ${isRecordingSnip ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400' : 'border-stone-200 dark:border-stone-600 bg-stone-50 dark:bg-stone-700 text-stone-600 dark:text-stone-300 hover:border-blue-400'}`} onClick={(e) => { e.currentTarget.focus(); setIsRecordingSnip(true); setIsRecording(false); setIsRecordingText(false); setIsRecordingSearch(false); setIsRecordingNote(false); setIsRecordingCanvas(false); }} data-shortcut-recording={isRecordingSnip ? 'true' : 'false'} onKeyDown={(e) => { if (isRecordingSnip) handleRecordShortcut(e, (s: string) => { setSnipShortcut(s); setIsRecordingSnip(false); }, 'update-snip-shortcut'); }} onBlur={() => setIsRecordingSnip(false)}>{isRecordingSnip ? '请按键...' : snipShortcut}</button>
                                  </div>
                                  <div className="flex items-center justify-between">
                                    <span className="text-[11px] font-medium text-stone-600 dark:text-stone-300">快速记录灵感</span>
                                    <button type="button" title="点击后按新组合键，Esc 取消" className={`px-2 py-1 rounded border text-[10px] font-mono tracking-wider transition-colors outline-none cursor-pointer ${isRecordingText ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400' : 'border-stone-200 dark:border-stone-600 bg-stone-50 dark:bg-stone-700 text-stone-600 dark:text-stone-300 hover:border-blue-400'}`} onClick={(e) => { e.currentTarget.focus(); setIsRecordingText(true); setIsRecording(false); setIsRecordingSnip(false); setIsRecordingSearch(false); setIsRecordingNote(false); setIsRecordingCanvas(false); }} data-shortcut-recording={isRecordingText ? 'true' : 'false'} onKeyDown={(e) => { if (isRecordingText) handleRecordShortcut(e, (s: string) => { setTextShortcut(s); setIsRecordingText(false); }, 'update-text-shortcut'); }} onBlur={() => setIsRecordingText(false)}>{isRecordingText ? '请按键...' : textShortcut}</button>
                                  </div>
                                  <div className="flex items-center justify-between">
                                    <span className="text-[11px] font-medium text-stone-600 dark:text-stone-300">全局搜索唤出</span>
                                    <button type="button" title="点击后按新组合键，Esc 取消" className={`px-2 py-1 rounded border text-[10px] font-mono tracking-wider transition-colors outline-none cursor-pointer ${isRecordingSearch ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400' : 'border-stone-200 dark:border-stone-600 bg-stone-50 dark:bg-stone-700 text-stone-600 dark:text-stone-300 hover:border-blue-400'}`} onClick={(e) => { e.currentTarget.focus(); setIsRecordingSearch(true); setIsRecordingText(false); setIsRecording(false); setIsRecordingSnip(false); setIsRecordingNote(false); setIsRecordingCanvas(false); }} data-shortcut-recording={isRecordingSearch ? 'true' : 'false'} onKeyDown={(e) => { if (isRecordingSearch) handleRecordShortcut(e, (s: string) => { setSearchShortcut(s); setIsRecordingSearch(false); }, 'update-search-shortcut'); }} onBlur={() => setIsRecordingSearch(false)}>{isRecordingSearch ? '请按键...' : searchShortcut}</button>
                                  </div>
                                  <div className="flex items-center justify-between">
                                    <span className="text-[11px] font-medium text-stone-600 dark:text-stone-300">新增便签</span>
                                    <button type="button" title="点击后按新组合键，Esc 取消" className={`px-2 py-1 rounded border text-[10px] font-mono tracking-wider transition-colors outline-none cursor-pointer ${isRecordingNote ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400' : 'border-stone-200 dark:border-stone-600 bg-stone-50 dark:bg-stone-700 text-stone-600 dark:text-stone-300 hover:border-blue-400'}`} onClick={(e) => { e.currentTarget.focus(); setIsRecordingNote(true); setIsRecordingSearch(false); setIsRecordingText(false); setIsRecording(false); setIsRecordingSnip(false); setIsRecordingCanvas(false); }} data-shortcut-recording={isRecordingNote ? 'true' : 'false'} onKeyDown={(e) => { if (isRecordingNote) handleRecordShortcut(e, (s: string) => { setNoteShortcut(s); setIsRecordingNote(false); }, 'update-note-shortcut'); }} onBlur={() => setIsRecordingNote(false)}>{isRecordingNote ? '请按键...' : noteShortcut}</button>
                                  </div>
                                  <div className="flex items-center justify-between">
                                    <span className="text-[11px] font-medium text-stone-600 dark:text-stone-300">切换无限画布</span>
                                    <button type="button" title="点击后按新组合键，Esc 取消" className={`px-2 py-1 rounded border text-[10px] font-mono tracking-wider transition-colors outline-none cursor-pointer ${isRecordingCanvas ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400' : 'border-stone-200 dark:border-stone-600 bg-stone-50 dark:bg-stone-700 text-stone-600 dark:text-stone-300 hover:border-blue-400'}`} onClick={(e) => { e.currentTarget.focus(); setIsRecordingCanvas(true); setIsRecordingNote(false); setIsRecordingSearch(false); setIsRecordingText(false); setIsRecording(false); setIsRecordingSnip(false); }} data-shortcut-recording={isRecordingCanvas ? 'true' : 'false'} onKeyDown={(e) => { if (isRecordingCanvas) handleRecordShortcut(e, (s: string) => { setCanvasShortcut(s); setIsRecordingCanvas(false); }, 'update-canvas-shortcut'); }} onBlur={() => setIsRecordingCanvas(false)}>{isRecordingCanvas ? '请按键...' : canvasShortcut}</button>
                                  </div>
                                </div>
                              </motion.div>
                            )}
                          </AnimatePresence>
                        </div>

                        {settingsSection.id === 'workbench-modules' && <WorkbenchModuleSettings />}
                        {settingsSection.id === 'desktop-pet' && <WorkbenchDesktopPetSettings />}
                        <div data-settings-key="network"><WorkbenchNetworkSettings /></div>
                        <div data-settings-key="rhino-plugin">
                        <RhinoPluginSetup
                          expanded={activeSettingCategory === 'rhino-plugin'}
                          onToggle={() => setActiveSettingCategory(prev => prev === 'rhino-plugin' ? '' : 'rhino-plugin')}
                        />
                        </div>

                        <div data-settings-key="browser-extension">
                        <BrowserExtensionSetup
                          expanded={activeSettingCategory === 'browser-extension'}
                          onToggle={() => setActiveSettingCategory(prev => prev === 'browser-extension' ? '' : 'browser-extension')}
                        />
                        </div>

                        <div data-settings-section="true" data-settings-key="design-memory" data-active={activeSettingCategory === 'design-memory' ? 'true' : 'false'} className="overflow-hidden rounded-[var(--ui-radius-dialog)] border border-stone-200/80 bg-white dark:border-stone-700/70 dark:bg-stone-800">
                          <button type="button" data-settings-section-trigger="true" onClick={() => setActiveSettingCategory(prev => prev === 'design-memory' ? '' : 'design-memory')} className="flex w-full items-center justify-between px-4 py-3.5 text-left transition-colors hover:bg-stone-50 dark:hover:bg-stone-700/50">
                            <span className="flex items-center gap-2 text-xs font-bold text-stone-700 dark:text-stone-200"><History className="h-4 w-4 text-stone-500" /> 设计记忆</span>
                            <ChevronDown className={`h-4 w-4 text-stone-400 transition-transform ${activeSettingCategory === 'design-memory' ? 'rotate-180' : ''}`} />
                          </button>
                          {activeSettingCategory === 'design-memory' && (
                            <div data-settings-section-content="true" className="border-t border-stone-100 px-3 py-3 dark:border-stone-700/50">
                              <DesignMemorySettingsPanel onIndexExisting={indexExistingDesignMemory} onOpenSource={scope.openDesignMemorySource} />
                            </div>
                          )}
                        </div>

                        <div data-settings-section="true" data-settings-key="license" data-active={activeSettingCategory === 'license' ? 'true' : 'false'} className="overflow-hidden rounded-[var(--ui-radius-dialog)] border border-stone-200/80 bg-white dark:border-stone-700/70 dark:bg-stone-800">
                          <button data-settings-section-trigger="true" onClick={() => setActiveSettingCategory(prev => prev === 'license' ? '' : 'license')} className="flex w-full items-center justify-between px-4 py-3.5 transition-colors hover:bg-stone-50 dark:hover:bg-stone-700/50">
                            <span className="flex items-center gap-2 text-xs font-bold text-stone-700 dark:text-stone-200"><Wallet className="h-4 w-4 text-stone-500 dark:text-stone-400"/> 账户与额度</span>
                            <ChevronDown className={`h-4 w-4 text-stone-400 transition-transform ${activeSettingCategory === 'license' ? 'rotate-180' : ''}`} />
                          </button>
                          <AnimatePresence>
                            {activeSettingCategory === 'license' && (
                              <motion.div initial={{ height: 0 }} animate={{ height: 'auto' }} exit={{ height: 0 }} transition={{ duration: 0.15, ease: 'easeOut' }} className="overflow-hidden will-change-transform">
                                <div className="workbench-account">
                                  <section className="workbench-account__profile" aria-label="当前账号">
                                    <div className="workbench-account__identity">
                                      <span className="workbench-account__avatar" aria-hidden="true">
                                        {accountName ? Array.from(String(accountName).trim())[0]?.toUpperCase() : <Wallet size={16} />}
                                      </span>
                                      <div className="workbench-account__identity-text">
                                        <h4>{accountName || (isCloudAccountLoading ? '正在读取账号…' : '账号信息暂不可用')}</h4>
                                        {enterpriseUsername && enterpriseUsername !== accountName && <p>{enterpriseUsername}</p>}
                                        {cloudAccount?.email && <p>{cloudAccount.email}</p>}
                                      </div>
                                    </div>
                                    {cloudAccount && (
                                      <div className="workbench-account__membership">
                                        <span>{membership?.plan.name || (enterpriseUsername ? '企业子账号' : '普通用户')}</span>
                                        {membership?.expiresAt && (
                                          <p>有效期至 {new Date(membership.expiresAt).toLocaleDateString('zh-CN')}</p>
                                        )}
                                      </div>
                                    )}
                                  </section>

                                  {enterprise && joinedMemberships.length > 0 && (
                                    <EnterpriseBalances memberships={joinedMemberships} selectedMemberId={enterprise.selectedMemberId}
                                      action={enterprise.owner ? undefined : enterpriseAction} />
                                  )}
                                  <section className="workbench-account__wallet" aria-label="可用积分">
                                    <div className="workbench-account__balance" aria-busy={isCloudAccountLoading}>
                                      <div className="workbench-account__balance-heading">
                                        <h4>{enterprise ? '个人可用积分' : '可用积分'}{joinedMemberships.length > 0 && enterprise?.selectedMemberId === null && ' · 使用中'}</h4>
                                        <button type="button" className="workbench-account__button workbench-account__icon-button"
                                          onClick={() => void refreshCloudAccount()} disabled={isCloudAccountLoading} title="刷新账号额度" aria-label="刷新账号额度">
                                          <RefreshCw className={isCloudAccountLoading ? 'animate-spin' : undefined} />
                                        </button>
                                      </div>
                                      {cloudAccount ? (
                                        <p className="workbench-account__amount">{formatCreditAmount(cloudAccount.wallet.availableCredits)}</p>
                                      ) : <p className="workbench-account__detail">{isCloudAccountLoading ? '正在读取…' : '余额暂不可用'}</p>}
                                    </div>
                                    <div className="workbench-account__actions">
                                      <button type="button" className="workbench-account__button" onClick={openCloudCreditUsage} disabled={!cloudAccount || isCloudAccountLoading}>
                                        <History /> 使用明细
                                      </button>
                                      <button type="button" className="workbench-account__button workbench-account__button--primary" onClick={requestOpenCreditRecharge} disabled={!cloudAccount || isCloudAccountLoading}>
                                        <Plus /> 充值积分
                                      </button>
                                    </div>
                                    {cloudAccountSyncError && (
                                      <p className="workbench-account__notice" role="status" title={cloudAccountSyncError}>
                                        <Info /> {cloudAccount ? '同步失败，显示最近一次成功余额' : '暂时无法同步积分'}
                                      </p>
                                    )}
                                  </section>

                                  <div className="workbench-account__list">
                                    {invite?.inviteCode && (
                                      <section className="workbench-account__referral" aria-label="邀请码">
                                        <div className="workbench-account__row">
                                          <div className="workbench-account__row-label">
                                            <Gift aria-hidden="true" />
                                            <div>
                                              <h4>邀请码</h4>
                                              {invite.bound ? <p>已绑定邀请关系，无法更换。</p>
                                                : invite.canBind !== true && <p>已有生图或积分记录，无法绑定。</p>}
                                            </div>
                                          </div>
                                          <button type="button" className="workbench-account__button workbench-account__code"
                                            onClick={() => void copyReferralInviteCode()} title="复制邀请码" aria-label={`复制邀请码 ${invite.inviteCode}`}>
                                            <code>{invite.inviteCode}</code><Copy />
                                          </button>
                                        </div>
                                        {!invite.bound && invite.canBind === true && (
                                          <form className="workbench-account__form" onSubmit={event => {
                                            event.preventDefault();
                                            if (canBindReferral) void bindReferralInviteCode();
                                          }}>
                                            <input value={referralInviteCodeDraft} onChange={event => setReferralInviteCodeDraft(event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16))}
                                              maxLength={16} autoComplete="off" aria-label="好友邀请码" placeholder="输入好友邀请码" />
                                            <button type="submit" className="workbench-account__button workbench-account__button--primary" disabled={!canBindReferral}>
                                              {isReferralBinding ? '绑定中…' : '绑定'}
                                            </button>
                                          </form>
                                        )}
                                      </section>
                                    )}

                                    <section className="workbench-account__redeem">
                                      <button type="button" className="workbench-account__row workbench-account__disclosure" onClick={() => setIsRedemptionExpanded(value => !value)}
                                        aria-expanded={isRedemptionExpanded} aria-controls={redemptionId}>
                                        <span className="workbench-account__row-label"><Ticket />使用兑换码</span>
                                        <ChevronDown className="workbench-account__chevron" />
                                      </button>
                                      <div id={redemptionId} hidden={!isRedemptionExpanded}>
                                        <form className="workbench-account__form" onSubmit={event => {
                                          event.preventDefault();
                                          if (canRedeem) void redeemCloudCredits();
                                        }}>
                                          <input value={creditRedemptionCode} onChange={event => { setCreditRedemptionCode(event.target.value.toUpperCase()); setCreditRedemptionError(''); }}
                                            autoComplete="off" spellCheck={false} aria-label="额度兑换码" placeholder="输入额度兑换码"
                                            aria-invalid={Boolean(creditRedemptionError)} aria-describedby={creditRedemptionError ? `${redemptionId}-error` : undefined} />
                                          <button type="submit" className="workbench-account__button workbench-account__button--primary" disabled={!canRedeem}>
                                            {isRedeemingCredits ? '兑换中…' : '兑换'}
                                          </button>
                                        </form>
                                        {creditRedemptionError && <p id={`${redemptionId}-error`} className="workbench-account__error" role="alert">{creditRedemptionError}</p>}
                                      </div>
                                    </section>
                                  </div>

                                  <footer className="workbench-account__footer">
                                    <CloudConnectionCheck />
                                    {licenseStatus?.valid && licenseStatus.needs_email_registration === false && (
                                      <button type="button" className="workbench-account__button workbench-account__button--logout"
                                        onClick={confirmCloudAccountLogout} disabled={isCloudAccountLoggingOut}>
                                        <LogOut /> {isCloudAccountLoggingOut ? '正在退出…' : '退出登录'}
                                      </button>
                                    )}
                                  </footer>
                                </div>
                              </motion.div>
                            )}
                          </AnimatePresence>
                        </div>

                        <div data-settings-section="true" data-settings-key="system" data-active={activeSettingCategory === 'system' ? 'true' : 'false'} className="bg-white/75 dark:bg-stone-800/75 rounded-[var(--ui-radius-dialog)] border border-white/60 dark:border-stone-700/60 overflow-hidden shadow-[0_8px_24px_rgba(0,0,0,0.04)] backdrop-blur-xl">
                          <button data-settings-section-trigger="true" onClick={() => setActiveSettingCategory(prev => prev === 'system' ? '' : 'system')} className="w-full flex items-center justify-between p-3 hover:bg-stone-50 dark:hover:bg-stone-700/50 transition-colors">
                            <span className="flex items-center gap-2 text-xs font-bold text-stone-700 dark:text-stone-200"><Settings className="w-4 h-4 text-purple-500"/> 高级与系统</span>
                            <ChevronDown className={`w-4 h-4 text-stone-400 transition-transform ${activeSettingCategory === 'system' ? 'rotate-180' : ''}`} />
                          </button>
                          <AnimatePresence>
                            {activeSettingCategory === 'system' && (
                              <motion.div initial={{ height: 0 }} animate={{ height: 'auto' }} exit={{ height: 0 }} transition={{ duration: 0.15, ease: "easeOut" }} className="overflow-hidden will-change-transform">
                                <div data-settings-section-content="true" className="px-2.5 pb-3 pt-1.5 flex flex-col gap-1.5 border-t border-stone-100 dark:border-stone-700/50">
                                  <button
                                    type="button"
                                    disabled={isAutoStartChanging}
                                    onClick={() => void toggleAutoStartSetting()}
                                    className="group flex min-h-[42px] w-full items-center justify-between gap-3 rounded-[var(--ui-radius-panel)] border border-transparent px-2.5 py-2 text-left transition-all hover:border-stone-200/80 hover:bg-stone-50/85 active:scale-[0.995] disabled:cursor-wait disabled:opacity-70 dark:hover:border-stone-600/70 dark:hover:bg-stone-700/50"
                                    title="点击切换开机自动启动"
                                  >
                                    <span className="flex items-center gap-1.5 text-[11px] font-medium text-stone-600 dark:text-stone-300">
                                      <Power className="w-3.5 h-3.5 text-purple-500" /> 开机自动启动
                                    </span>
                                    <span className={`flex items-center gap-1 rounded-full border px-2.5 py-1 text-[10px] font-bold transition-colors ${
                                      isAutoStart
                                        ? 'bg-purple-50 text-purple-600 border-purple-200 dark:bg-purple-900/30 dark:text-purple-300 dark:border-purple-800/50'
                                        : 'bg-stone-50 text-stone-500 border-stone-200 dark:bg-stone-700 dark:text-stone-300 dark:border-stone-600'
                                    }`}>
                                      {isAutoStart ? <Check className="w-3 h-3" /> : <Power className="w-3 h-3" />}
                                      {isAutoStartChanging ? '处理中' : (isAutoStart ? '已开启' : '已关闭')}
                                      <ChevronRight className="w-3 h-3 opacity-45 transition-transform group-hover:translate-x-0.5" />
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={toggleCalendarNotificationsSetting}
                                    className="group flex min-h-[42px] w-full items-center justify-between gap-3 rounded-[var(--ui-radius-panel)] border border-transparent px-2.5 py-2 text-left transition-all hover:border-stone-200/80 hover:bg-stone-50/85 active:scale-[0.995] dark:hover:border-stone-600/70 dark:hover:bg-stone-700/50"
                                    title="每天 10:00 和 15:00 提醒今天未完成日程"
                                  >
                                    <span className="flex items-center gap-1.5 text-[11px] font-medium text-stone-600 dark:text-stone-300">
                                      <CalendarDays className="w-3.5 h-3.5 text-sky-500" /> 日程通知
                                    </span>
                                    <span className={`flex items-center gap-1 rounded-full border px-2.5 py-1 text-[10px] font-bold transition-colors ${
                                      calendarNotificationsEnabled
                                        ? 'bg-sky-50 text-sky-600 border-sky-200 dark:bg-sky-900/30 dark:text-sky-300 dark:border-sky-800/50'
                                        : 'bg-stone-50 text-stone-500 border-stone-200 dark:bg-stone-700 dark:text-stone-300 dark:border-stone-600'
                                    }`}>
                                      {calendarNotificationsEnabled ? <Check className="w-3 h-3" /> : <Power className="w-3 h-3" />}
                                      {calendarNotificationsEnabled ? '已开启' : '已关闭'}
                                      <ChevronRight className="w-3 h-3 opacity-45 transition-transform group-hover:translate-x-0.5" />
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={toggleScreenshotAutoPinNoteSetting}
                                    className="group flex min-h-[42px] w-full items-center justify-between gap-3 rounded-[var(--ui-radius-panel)] border border-transparent px-2.5 py-2 text-left transition-all hover:border-stone-200/80 hover:bg-stone-50/85 active:scale-[0.995] dark:hover:border-stone-600/70 dark:hover:bg-stone-700/50"
                                    title="截图完成后自动创建并置顶桌面便签"
                                  >
                                    <span className="flex items-center gap-1.5 text-[11px] font-medium text-stone-600 dark:text-stone-300">
                                      <StickyNote className="w-3.5 h-3.5 text-amber-500" /> 截图自动置顶便签
                                    </span>
                                    <span className={`flex items-center gap-1 rounded-full border px-2.5 py-1 text-[10px] font-bold transition-colors ${
                                      screenshotAutoPinNote
                                        ? 'bg-amber-50 text-amber-600 border-amber-200 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-800/50'
                                        : 'bg-stone-50 text-stone-500 border-stone-200 dark:bg-stone-700 dark:text-stone-300 dark:border-stone-600'
                                    }`}>
                                      {screenshotAutoPinNote ? <Check className="w-3 h-3" /> : <Power className="w-3 h-3" />}
                                      {screenshotAutoPinNote ? '已开启' : '已关闭'}
                                      <ChevronRight className="w-3 h-3 opacity-45 transition-transform group-hover:translate-x-0.5" />
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={toggleDrawerWorkbenchMode}
                                    className="group flex min-h-[42px] w-full items-center justify-between gap-3 rounded-[var(--ui-radius-panel)] border border-transparent px-2.5 py-2 text-left transition-all hover:border-stone-200/80 hover:bg-stone-50/85 active:scale-[0.995] dark:hover:border-stone-600/70 dark:hover:bg-stone-700/50"
                                    title="开启后，抽屉按普通工作台窗口运行：显示在任务栏，不再自动缩回，并提供最小化、最大化和关闭按钮"
                                  >
                                    <span className="flex items-center gap-1.5 text-[11px] font-medium text-stone-600 dark:text-stone-300">
                                      <Monitor className="w-3.5 h-3.5 text-sky-500" /> 抽屉工作台模式
                                    </span>
                                    <span className={'flex items-center gap-1 rounded-full border px-2.5 py-1 text-[10px] font-bold transition-colors ' + (
                                      isDrawerWorkbenchMode
                                        ? 'bg-sky-50 text-sky-600 border-sky-200 dark:bg-sky-900/30 dark:text-sky-300 dark:border-sky-800/50'
                                        : 'bg-stone-50 text-stone-500 border-stone-200 dark:bg-stone-700 dark:text-stone-300 dark:border-stone-600'
                                    )}>
                                      {isDrawerWorkbenchMode ? <Check className="w-3 h-3" /> : <Power className="w-3 h-3" />}
                                      {isDrawerWorkbenchMode ? '已开启' : '已关闭'}
                                      <ChevronRight className="w-3 h-3 opacity-45 transition-transform group-hover:translate-x-0.5" />
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={toggleCanvasWorkbenchMode}
                                    className="group flex min-h-[42px] w-full items-center justify-between gap-3 rounded-[var(--ui-radius-panel)] border border-transparent px-2.5 py-2 text-left transition-all hover:border-stone-200/80 hover:bg-stone-50/85 active:scale-[0.995] dark:hover:border-stone-600/70 dark:hover:bg-stone-700/50"
                                    title="开启后，进入画布时按普通工作台窗口运行：不再全局置顶，并显示最小化、最大化、关闭按钮"
                                  >
                                    <span className="flex items-center gap-1.5 text-[11px] font-medium text-stone-600 dark:text-stone-300">
                                      <Monitor className="w-3.5 h-3.5 text-indigo-500" /> 画布工作台模式
                                    </span>
                                    <span className={'flex items-center gap-1 rounded-full border px-2.5 py-1 text-[10px] font-bold transition-colors ' + (
                                      isCanvasWorkbenchMode
                                        ? 'bg-indigo-50 text-indigo-600 border-indigo-200 dark:bg-indigo-900/30 dark:text-indigo-300 dark:border-indigo-800/50'
                                        : 'bg-stone-50 text-stone-500 border-stone-200 dark:bg-stone-700 dark:text-stone-300 dark:border-stone-600'
                                    )}>
                                      {isCanvasWorkbenchMode ? <Check className="w-3 h-3" /> : <Power className="w-3 h-3" />}
                                      {isCanvasWorkbenchMode ? '已开启' : '已关闭'}
                                      <ChevronRight className="w-3 h-3 opacity-45 transition-transform group-hover:translate-x-0.5" />
                                    </span>
                                  </button>
                                  <ResultDirectorySetting />
                                  <EagleImportSettings
                                    mode={eagleImportMode}
                                    status={eagleImportStatus}
                                    onModeChange={setEagleImportMode}
                                    onOnlineImport={() => void importFromEagle()}
                                    onOfflineImport={() => void importFromEagleLibrary()}
                                  />
                                  <button
                                    type="button"
                                    onClick={() => { setShowStoragePath(true); setShowSettings(false); }}
                                    className="group flex min-h-[42px] w-full items-center justify-between gap-3 rounded-[var(--ui-radius-panel)] border border-transparent px-2.5 py-2 text-left transition-all hover:border-stone-200/80 hover:bg-stone-50/85 active:scale-[0.995] dark:hover:border-stone-600/70 dark:hover:bg-stone-700/50"
                                    title="点击查看和修改文件缓存路径"
                                  >
                                    <span className="flex items-center gap-1.5 text-[11px] font-medium text-stone-600 dark:text-stone-300">
                                      <FolderOpen className="w-3.5 h-3.5 text-amber-500" /> 文件缓存路径
                                    </span>
                                    <span className="flex min-w-0 items-center gap-1.5 rounded-full border border-stone-200 bg-white/75 px-2.5 py-1 text-[10px] font-bold text-stone-500 dark:border-stone-600 dark:bg-stone-700/70 dark:text-stone-300">
                                      <span className="min-w-0 max-w-[128px] truncate text-right">{webImageCacheDir || '默认路径'}</span>
                                      <ChevronRight className="w-3 h-3 shrink-0 opacity-45 transition-transform group-hover:translate-x-0.5" />
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => { setShowQR(true); setShowSettings(false); }}
                                    className="group flex min-h-[42px] w-full items-center justify-between gap-3 rounded-[var(--ui-radius-panel)] border border-transparent px-2.5 py-2 text-left transition-all hover:border-stone-200/80 hover:bg-stone-50/85 active:scale-[0.995] dark:hover:border-stone-600/70 dark:hover:bg-stone-700/50"
                                    title="点击显示手机配对二维码"
                                  >
                                    <span className="flex items-center gap-1.5 text-[11px] font-medium text-stone-600 dark:text-stone-300">
                                      <Smartphone className="w-3.5 h-3.5 text-blue-500" /> 手机配对通道
                                    </span>
                                    <span className="flex items-center gap-1 rounded-full border border-stone-200 bg-white/75 px-2.5 py-1 text-[10px] font-bold text-stone-600 dark:border-stone-600 dark:bg-stone-700/70 dark:text-stone-300">
                                      显示二维码
                                      <ChevronRight className="w-3 h-3 opacity-45 transition-transform group-hover:translate-x-0.5" />
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => { setShowAboutSoftware(true); setShowSettings(false); }}
                                    className="group flex min-h-[42px] w-full items-center justify-between gap-3 rounded-[var(--ui-radius-panel)] border border-transparent px-2.5 py-2 text-left transition-all hover:border-stone-200/80 hover:bg-stone-50/85 active:scale-[0.995] dark:hover:border-stone-600/70 dark:hover:bg-stone-700/50"
                                    title="点击查看使用说明、更新日志和版本信息"
                                  >
                                    <span className="flex items-center gap-1.5 text-[11px] font-medium text-stone-600 dark:text-stone-300">
                                      <Info className="w-3.5 h-3.5 text-violet-500" /> 关于软件
                                    </span>
                                    <span className="flex items-center gap-1 rounded-full border border-stone-200 bg-white/75 px-2.5 py-1 font-mono text-[10px] font-bold text-stone-500 dark:border-stone-600 dark:bg-stone-700/70 dark:text-stone-300">
                                      v{appVersion}
                                      <ChevronRight className="w-3 h-3 opacity-45 transition-transform group-hover:translate-x-0.5" />
                                    </span>
                                  </button>
                                </div>
                              </motion.div>
                            )}
                          </AnimatePresence>
                        </div>
                      </WorkbenchSettings>
                    </motion.div>
                  )}
                </AnimatePresence>
</>
  );
}
