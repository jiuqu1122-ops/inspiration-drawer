import { WorkbenchNotes } from './WorkbenchNotes';
import { convertFileSrc } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import { Archive, ChevronLeft, ChevronRight, Clock, Plus, Search, StickyNote } from 'lucide-react';
import BufferItemCard from '../../../components/BufferItemCard';
import { DrawerAssetGrid } from '../../../components/drawer/DrawerAssetGrid';
import { RoundedSelect } from '../../../components/RoundedSelect';
import { SCHEDULE_PRIORITY_OPTIONS,formatCalendarPreviewTitle,formatScheduleDateLabel,getCalendarDayMeta,getLocalDateKey,normalizeSchedulePriority,startOfLocalDay } from '../../calendarModel';
import { isProbablyUrl } from '../../dragData';
import { getImagePreviewGallery } from '../../mediaSources';
import type { BufferItem, FloatingNoteSnapshot } from '../../../types';
import type { CalendarScheduleEvent } from '../../calendarModel';
import { listAutomation, subscribeAutomation, type AutomationEditorPreset, type AutomationTask } from '../drawerAutomation';

export type DrawerAssetContentScope = Record<string, any> & {
  openFloatingNoteEntries: Array<{ label: string; snapshot: FloatingNoteSnapshot | null }>;
  items: BufferItem[];
  displayItems: BufferItem[];
  calendarMonthDays: number[];
  calendarEventsByDay: Map<string, CalendarScheduleEvent[]>;
  setItems: React.Dispatch<React.SetStateAction<BufferItem[]>>;
};

export function DrawerAssetContent({ scope, openAutomation }: { scope: DrawerAssetContentScope; openAutomation?: (preset: AutomationEditorPreset) => void }) {
  const { activeDrawerAiClassificationLabel, activeFolderId, activeTab, addCalendarScheduleItem, aiGeneratedImageFolderIds, assetWindowOffset, beginDrawerTextEditUndo, broadcastFloatingNoteTextUpdate, broadcastFloatingNoteTitleUpdate, calendarDraftPriority, calendarDraftText, calendarEventsByDay, calendarMonth, calendarMonthDays, calendarPageStyle, calendarScheduleNoteOptions, calendarSelectedDate, calendarTargetNoteLabel, cardMediaHeight, cardWidth, closeFloatingNoteByLabel, createFloatingNote, deferredSearchQuery, displayItems, draggingItemId, DRAWER_VIRTUALIZATION_THRESHOLD, drawerAiClassificationDimension, drawerAssetQueryKey, drawerCardActionContext, drawerClassificationView, drawerScrollNode, endDrawerTextEditUndo, ensureMediaThumbnail, focusFloatingNote, generatedImageCachePendingIdsRef, handleDrawerCardWheel, handleDrawerItemSelect, hasMoreAssets, isAssetPageLoading, isDataLoaded, isDrawerAiClassificationMode, isResizingCards, isSelectMode, isUtilityActiveTab, loadNextDrawerAssetPage, loadPreviousDrawerAssetPage, moveCalendarMonth, openFloatingNoteEntries, openSelectedImagePreview, openSelectedVideoPreview, pushDrawerUndoSnapshot, removeDrawerItemsFromDrawer, renderCalendarEvent, requestDeleteDrawerItems, selectedCalendarEvents, selectedCalendarOpenCount, selectedIds, setCalendarDraftPriority, setCalendarDraftText, setCalendarMonth, setCalendarSelectedDate, setCalendarTargetNoteLabel, setCardMediaHeight, setCardWidth, setDrawerItemQuickAccess, setIsResizingCards, setIsSelectMode, setItems, showToast, startDrawerItemPointerDrag, totalAssetCount, unscheduledCalendarEvents } = scope;
  const [automationTasks, setAutomationTasks] = useState<AutomationTask[]>([]);
  useEffect(() => {
    if (!openAutomation || activeTab !== 'calendar') return;
    let done = false;
    let latest = 0;
    const refresh = () => {
      const request = ++latest;
      void listAutomation().then(value => {
        if (!done && request === latest) setAutomationTasks(value.tasks);
      }).catch(() => {
        if (!done && request === latest) setAutomationTasks([]);
      });
    };
    const unsubscribe = subscribeAutomation(refresh);
    refresh();
    return () => { done = true; unsubscribe(); };
  }, [activeTab, Boolean(openAutomation)]);
  const automationByDay = new Map<string, AutomationTask[]>();
  for (const task of automationTasks) {
    if (!task.nextAt) continue;
    const key = getLocalDateKey(new Date(task.nextAt).getTime());
    const day = automationByDay.get(key) ?? [];
    day.push(task);
    automationByDay.set(key, day);
  }
  const selectedAutomations = automationByDay.get(getLocalDateKey(calendarSelectedDate)) ?? [];
  return (
<>
                  {activeTab === 'notes' && <WorkbenchNotes notes={openFloatingNoteEntries}
                    onShow={focusFloatingNote} onClose={closeFloatingNoteByLabel} />}
                  {activeTab === 'calendar' && (
                    <div data-calendar-page="true" className="workbench-calendar" style={calendarPageStyle}>
                      <section className="workbench-calendar-month">
                        <div className="mb-2.5 flex items-center justify-between px-1">
                          <button
                            type="button"
                            onClick={() => moveCalendarMonth(-1)}
                            className="rounded-[var(--ui-radius-control)] border border-transparent p-1.5 text-stone-400 transition-colors hover:border-stone-200 hover:bg-stone-100 hover:text-stone-700 dark:hover:border-stone-700 dark:hover:bg-stone-800 dark:hover:text-stone-200"
                            title="上个月"
                          >
                            <ChevronLeft className="h-4 w-4" />
                          </button>
                          <h3>
                            {new Date(calendarMonth).getFullYear()}年 {new Date(calendarMonth).getMonth() + 1}月
                          </h3>
                          <button
                            type="button"
                            onClick={() => moveCalendarMonth(1)}
                            className="rounded-[var(--ui-radius-control)] border border-transparent p-1.5 text-stone-400 transition-colors hover:border-stone-200 hover:bg-stone-100 hover:text-stone-700 dark:hover:border-stone-700 dark:hover:bg-stone-800 dark:hover:text-stone-200"
                            title="下个月"
                          >
                            <ChevronRight className="h-4 w-4" />
                          </button>
                        </div>

                        <div data-calendar-weekdays className="grid grid-cols-7 gap-1 text-center text-[10px] font-black text-stone-400/80 dark:text-stone-500">
                          {['日', '一', '二', '三', '四', '五', '六'].map(day => (
                            <div key={day} className="py-1">{day}</div>
                          ))}
                        </div>
                        <div className="grid grid-cols-7 gap-1">
                          {calendarMonthDays.map(day => {
                            const date = new Date(day);
                            const key = getLocalDateKey(day);
                            const dayEvents = calendarEventsByDay.get(key) || [];
                            const dayAutomations = automationByDay.get(key) ?? [];
                            const isCurrentMonth = date.getMonth() === new Date(calendarMonth).getMonth();
                            const isSelected = startOfLocalDay(day) === startOfLocalDay(calendarSelectedDate);
                            const isToday = startOfLocalDay(day) === startOfLocalDay(Date.now());
                            const visibleDayEvents = dayEvents.slice(0, dayAutomations.length ? 3 : 4);
                            const displayDay = !isCurrentMonth && date.getDate() === 1
                              ? `${date.getMonth() + 1}/${date.getDate()}`
                              : `${date.getDate()}`;
                            const dayMeta = getCalendarDayMeta(day);

                            return (
                              <button
                                key={key}
                                type="button"
                                onClick={() => {
                                  setCalendarSelectedDate(startOfLocalDay(day));
                                  setCalendarMonth(new Date(date.getFullYear(), date.getMonth(), 1).getTime());
                                }}
                                data-calendar-day="true"
                                data-selected={isSelected ? 'true' : 'false'}
                                className={`group/day flex min-h-[92px] flex-col rounded-[var(--ui-radius-card)] border px-1 py-1.5 text-left transition-[background-color,border-color,color] ${
                                  isSelected
                                    ? 'border-blue-300 bg-blue-50/70 text-stone-900 dark:border-blue-500/55 dark:bg-blue-500/10 dark:text-stone-100'
                                    : 'border-transparent text-stone-700 hover:border-stone-200 hover:bg-stone-50 dark:text-stone-300 dark:hover:border-stone-700 dark:hover:bg-stone-800/65'
                                } ${isCurrentMonth ? '' : 'opacity-38'}`}
                              >
                                <div className="w-full rounded-[var(--ui-radius-control)] px-1 py-0.5">
                                  <div className="flex min-w-0 items-center gap-0.5 overflow-hidden">
                                    <span data-calendar-day-number data-calendar-today={isToday || undefined} className={`shrink-0 text-[16px] font-black leading-[18px] ${isToday ? 'text-blue-600 dark:text-blue-300' : ''}`}>
                                      {displayDay}
                                    </span>
                                    <span className="flex shrink-0 items-center gap-0.5">
                                      {dayMeta.isPublicRestDay && (
                                        <span className="rounded-full bg-rose-50 px-[3px] text-[8px] font-black leading-[13px] text-rose-500 dark:bg-rose-900/26 dark:text-rose-200">
                                          休
                                        </span>
                                      )}
                                      {isToday && (
                                        <span className="rounded-full bg-rose-50/70 px-[3px] text-[8px] font-black leading-[13px] text-rose-500/80 dark:bg-rose-900/22 dark:text-rose-200/80">
                                          今
                                        </span>
                                      )}
                                    </span>
                                  </div>
                                  <div data-calendar-day-meta={dayMeta.isNamedDay ? 'named' : 'regular'} className={`mt-px h-3 overflow-hidden whitespace-nowrap text-[9px] font-semibold leading-3 ${
                                    dayMeta.isNamedDay
                                      ? 'text-stone-600 dark:text-stone-300'
                                      : 'text-stone-400 dark:text-stone-500'
                                  }`}>
                                    {dayMeta.label}
                                  </div>
                                </div>
                                <div className="mt-0.5 flex h-[54px] w-full min-w-0 flex-col gap-0.5 overflow-hidden">
                                  {dayAutomations.length > 0 && <span className="workbench-calendar__automation-badge" title={dayAutomations.map(task => task.spec.title).join('、')}>
                                    {dayAutomations.length === 1 ? `自动化 · ${dayAutomations[0].spec.title}` : `${dayAutomations.length} 项自动化`}
                                  </span>}
                                  {visibleDayEvents.map(event => {
                                    const priority = normalizeSchedulePriority(event.schedule.priority);
                                    return (
                                      <span
                                        key={event.id}
                                        data-calendar-mini-event="true"
                                        data-calendar-priority={priority}
                                        data-done={event.schedule.done ? 'true' : 'false'}
                                        className="block h-[13px] w-full overflow-hidden whitespace-nowrap rounded-[var(--ui-radius-small)] px-1 text-[8px] font-black leading-[13px]"
                                        title={`${priority} ${event.title}`}
                                      >
                                        {formatCalendarPreviewTitle(event.title)}
                                      </span>
                                    );
                                  })}
                                  {visibleDayEvents.length === 0 && (
                                    <span
                                      className="block h-[13px]"
                                      aria-hidden="true"
                                    />
                                  )}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </section>

                      <div className="workbench-calendar-details">
                        <div className="mb-2 flex items-center justify-between">
                          <div className="flex items-center gap-2 text-xs font-black text-stone-700 dark:text-stone-100">
                            <Clock className="h-4 w-4 text-stone-400" />
                            {formatScheduleDateLabel(calendarSelectedDate)}
                          </div>
                          <span data-calendar-count className="rounded-[var(--ui-radius-control)] bg-stone-100 px-2 py-0.5 text-[10px] font-bold tabular-nums text-stone-500 dark:bg-stone-800 dark:text-stone-400">
                            {selectedCalendarEvents.length === 0 ? '0 项' : `${selectedCalendarOpenCount}/${selectedCalendarEvents.length}`}
                          </span>
                        </div>
                        {openAutomation && <div className="workbench-calendar__automation">
                          {selectedAutomations.map(task => <button type="button" key={task.id} className="workbench-control workbench-control--outlined"
                            onClick={() => openAutomation({ taskId: task.id })}><Clock />{new Date(task.nextAt!).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · {task.spec.title}</button>)}
                          {calendarSelectedDate >= startOfLocalDay(Date.now()) && <button type="button" className="workbench-control"
                            onClick={() => openAutomation({ date: getLocalDateKey(calendarSelectedDate) })}><Plus />为这天创建自动化</button>}
                        </div>}
                        <div data-calendar-composer="true" className="mb-3 flex items-center gap-2 rounded-[var(--ui-radius-card)] border border-stone-200 bg-stone-50 p-2 transition-colors focus-within:border-blue-300 focus-within:bg-white dark:border-stone-700 dark:bg-stone-800/70 dark:focus-within:border-blue-500/60 dark:focus-within:bg-stone-800">
                          <input
                            value={calendarDraftText}
                            onChange={(e) => setCalendarDraftText(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                addCalendarScheduleItem();
                              }
                            }}
                            onMouseDown={(e) => e.stopPropagation()}
                            placeholder="添加日程..."
                            className="h-7 min-w-0 flex-1 bg-transparent px-1 text-xs font-semibold text-stone-800 outline-none placeholder:font-medium placeholder:text-stone-500 dark:text-stone-100 dark:placeholder:text-stone-400"
                          />
                          <RoundedSelect
                            value={calendarTargetNoteLabel}
                            options={calendarScheduleNoteOptions}
                            onChange={setCalendarTargetNoteLabel}
                            icon={<StickyNote className="h-3 w-3 shrink-0 text-stone-400" />}
                            data-calendar-note-select
                            className="max-w-[112px] shrink-0 rounded-[var(--ui-radius-control)] border border-stone-200 bg-white px-2 py-1 text-[10px] font-bold text-stone-600 hover:border-stone-300 hover:bg-stone-100 dark:border-stone-600 dark:bg-stone-900 dark:text-stone-300 dark:hover:bg-stone-800"
                            menuMinWidth={150}
                            title="选择写入的日程便签"
                          />
                          <RoundedSelect
                            value={calendarDraftPriority}
                            options={SCHEDULE_PRIORITY_OPTIONS.map(priority => ({ value: priority, label: priority }))}
                            onChange={(next) => setCalendarDraftPriority(normalizeSchedulePriority(next))}
                            data-calendar-priority={calendarDraftPriority}
                            className="shrink-0 rounded-[var(--ui-radius-control)] px-2 py-1 text-[10px] font-black"
                            menuMinWidth={58}
                            title="优先级"
                          />
                          <button
                            type="button"
                            onClick={addCalendarScheduleItem}
                            disabled={!calendarDraftText.trim()}
                            data-calendar-add
                            className="shrink-0 rounded-[var(--ui-radius-control)] bg-stone-900 p-1.5 text-white transition-colors hover:bg-stone-800 active:translate-y-px disabled:translate-y-0 disabled:bg-stone-200 disabled:text-stone-400 dark:bg-stone-100 dark:text-stone-900 dark:hover:bg-white dark:disabled:bg-stone-700 dark:disabled:text-stone-500"
                            title="添加日程"
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </button>
                        </div>
                        {selectedCalendarEvents.length === 0 ? (
                          <div className="workbench-calendar-empty">
                            这天还没有安排
                          </div>
                        ) : (
                          <div className="space-y-2">
                            {selectedCalendarEvents.map(renderCalendarEvent)}
                          </div>
                        )}
                      </div>

                      {unscheduledCalendarEvents.length > 0 && (
                        <div className="workbench-calendar-details">
                          <div className="mb-2 flex items-center gap-2 text-xs font-black text-stone-600 dark:text-stone-300">
                            <StickyNote className="h-4 w-4 text-stone-400" />
                            未安排日期
                          </div>
                          <div className="space-y-2">
                            {unscheduledCalendarEvents.map(renderCalendarEvent)}
                          </div>
                        </div>
                      )}

                    </div>
                  )}
                  {!isUtilityActiveTab && !displayItems.length && (
                    <div className="workbench-library-empty">
                      {!isDataLoaded || isAssetPageLoading ? <p role="status">正在读取素材…</p>
                        : totalAssetCount > 0 || deferredSearchQuery.trim() || activeTab !== 'all'
                          || isDrawerAiClassificationMode && activeDrawerAiClassificationLabel !== 'all' ? <>
                            <Search />
                            <h3>没有匹配的素材</h3>
                            <p>试试其他关键词或分类。</p>
                          </> : <>
                            <Archive />
                            <h3>还没有素材</h3>
                            <p>拖入文件、图片或网页素材。</p>
                          </>}
                    </div>
                  )}
                  {!isUtilityActiveTab && displayItems.length > 0 && (
                    <DrawerAssetGrid
                      items={displayItems}
                      windowOffset={assetWindowOffset}
                      hasMore={hasMoreAssets}
                      isLoading={isAssetPageLoading}
                      cardWidth={cardWidth}
                      mediaHeight={cardMediaHeight}
                      resetKey={drawerAssetQueryKey}
                      scrollContainer={drawerScrollNode}
                      onLoadMore={loadNextDrawerAssetPage}
                      onLoadPrevious={loadPreviousDrawerAssetPage}
                      onWheel={handleDrawerCardWheel}
                      onVisibleItemsChange={visibleItems => visibleItems.forEach(ensureMediaThumbnail)}
                      renderItem={(item, optimizeLargeDrawerList, onMediaDimensionsResolved) => (
                          <div
                            key={item.id}
                            className={`${draggingItemId === item.id ? 'opacity-50 scale-[0.99]' : ''} transition-opacity`}
                            draggable={false}
                            onDragStart={(e) => e.preventDefault()}
                            onPointerDown={(e) => {
                              if (e.shiftKey && !isSelectMode) {
                                e.preventDefault();
                                e.stopPropagation();
                                setIsSelectMode(true);
                                handleDrawerItemSelect(item.id, e as unknown as React.MouseEvent);
                                return;
                              }
                              startDrawerItemPointerDrag(e, item.id);
                            }}
                          >
                            <BufferItemCard
                                  item={item} cardWidth={cardWidth} mediaHeight={cardMediaHeight} isResizing={isResizingCards}
                                  onResizeStart={() => setIsResizingCards(true)} onResizeEnd={() => setIsResizingCards(false)}
                                  onResize={(w: number, h: number) => { setCardWidth(w); setCardMediaHeight(h); }}
                                  onRemove={() => {
                                    if (item.isQuickAccess) { showToast('⚠️ 已开启星标保护，请先取消星标再删除'); return; }

                                    if (item.type === 'image') {

                                      requestDeleteDrawerItems([item], { label: '删除图片' });

                                      return;

                                    }

                                    removeDrawerItemsFromDrawer([item], '删除卡片');
                                  }}
                                  onRemoveFromFolder={() => {
                                    pushDrawerUndoSnapshot('移出文件夹');
                                    setItems(prev => prev.map(i => i.id === item.id ? { ...i, folderId: undefined } : i));
                                    showToast('已移出至主抽屉');
                                  }}
                                  onTogglePin={() => {
                                    pushDrawerUndoSnapshot(item.isQuickAccess ? '取消快速访问' : '固定快速访问');
                                    setDrawerItemQuickAccess(item, !item.isQuickAccess);
                                  }}
                                  onImageClick={() => {
                                    const gallery = getImagePreviewGallery(displayItems, item.id);
                                    openSelectedImagePreview(item, gallery || undefined);
                                  }}
                                  onVideoClick={() => {
                                    if (item.path) openSelectedVideoPreview({ url: convertFileSrc(item.path), path: item.path });
                                  }}
                                  isSelectMode={isSelectMode} isSelected={selectedIds.includes(item.id)}
                                  onToggleSelect={(event?: React.MouseEvent) => handleDrawerItemSelect(item.id, event)}
                                  onTextEditStart={beginDrawerTextEditUndo}
                                  onTextEditEnd={endDrawerTextEditUndo}
                                  optimizeLargeList={optimizeLargeDrawerList}
                                  onMediaDimensionsResolved={onMediaDimensionsResolved}
                                  preferFullImageSource={
                                    !generatedImageCachePendingIdsRef.current.has(item.id) && (
                                      displayItems.length < DRAWER_VIRTUALIZATION_THRESHOLD
                                      || item.type !== 'image'
                                      || !!item.thumbnail
                                      || aiGeneratedImageFolderIds.has(item.folderId || '')
                                      || String(item.sourceUrl || item.originalUrl || '').startsWith('data:image/')
                                    )
                                  }
                                  onUpdateRemark={(id: string, newRemark: string, nextRemarks?: string[]) => {
                                    const cleanRemarks = Array.isArray(nextRemarks) ? nextRemarks.filter(Boolean) : undefined;
                                    pushDrawerUndoSnapshot('修改标签备注');
                                    setItems(prev => prev.map(i => i.id === id ? { ...i, remark: newRemark, remarks: cleanRemarks && cleanRemarks.length > 0 ? cleanRemarks : undefined } : i));
                                    if (item.type === 'text') broadcastFloatingNoteTitleUpdate(id, cleanRemarks?.[0] || newRemark.split(/\r?\n/)[0] || '');
                                  }}
                                  onUpdateText={(id: string, nextText: string) => {
                                    const text = nextText.trim();
                                    if (!text) { showToast('文本不能为空'); return; }
                                    setItems(prev => prev.map(i => {
                                      if (i.id !== id) return i;
                                      const urlLike = isProbablyUrl(text);
                                      if (urlLike) {
                                        return { ...i, type: 'text', content: text, name: '网址链接', url: text, path: text, isUrl: true } as BufferItem;
                                      }
                                      return {
                                        ...i,
                                        type: 'text',
                                        content: text,
                                        name: i.isUrl || i.name === '网址链接' ? '文本片段' : i.name,
                                        url: undefined,
                                        path: undefined,
                                        sourceUrl: undefined,
                                        pageUrl: undefined,
                                        originalUrl: undefined,
                                        isUrl: false,
                                      } as BufferItem;
                                    }));
                                    broadcastFloatingNoteTextUpdate(id, text);
                                  }}
                                  showToast={showToast}
                                  onEnsureThumbnail={ensureMediaThumbnail}
                                  onCreateFloatingNote={createFloatingNote}
                                  selectionScopeKey={`${activeTab}|${activeFolderId}|${deferredSearchQuery}|${drawerClassificationView}|${drawerAiClassificationDimension}|${activeDrawerAiClassificationLabel}`}
                                  actionContext={drawerCardActionContext}
                            />
                          </div>
                      )}
                    />
                  )}
</>
  );
}
