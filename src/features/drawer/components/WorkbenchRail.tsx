import { uiPreferences } from '../../../utils/uiPreferences';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Archive, CalendarDays, CircleArrowDown, Clock, Globe2, LayoutGrid, MessageSquare, Minus, Palette, Puzzle, Settings, Square, SquareStack, StickyNote, Wrench, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { WorkbenchAccountMenu, WorkbenchQuotaMenu, type WorkbenchAccountMenuOptions } from './WorkbenchAccountMenu';
import type { CloudAccountSummary } from '../../../types/license';
import './workbench.css';

import { workbenchPluginIcon, type WorkbenchPluginEntry } from './WorkbenchPluginWorkspace';

import { ThemeView } from './WorkbenchThemeViews';

export const workbenchModules = [
  { id: 'chat', label: '新建会话', icon: MessageSquare },
  { id: 'canvas', label: '画布', icon: LayoutGrid },
  { id: 'drawer', label: '抽屉', icon: Archive },
  { id: 'cmf', label: 'CMF', icon: Palette },
  { id: 'plugins', label: '插件', icon: Puzzle },
  { id: 'browser', label: '浏览器', icon: Globe2 },
  { id: 'notes', label: '便签', icon: StickyNote },
  { id: 'calendar', label: '日程', icon: CalendarDays },
  { id: 'automation', label: '自动化', icon: Clock },
  { id: 'tools', label: '工具', icon: Wrench },
] as const;

export type WorkbenchPanel = typeof workbenchModules[number]['id'];
export type WorkbenchPage = Exclude<WorkbenchPanel, 'browser'>;
export type WorkbenchWindowAction = 'close' | 'minimize' | 'maximize';

export function useWorkbenchWindowMaximized() {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!('__TAURI_INTERNALS__' in window)) return;
    const appWindow = getCurrentWindow();
    let active = true;
    let revision = 0;
    const update = () => {
      const request = ++revision;
      void appWindow.isMaximized().then(value => {
        if (active && request === revision) setMaximized(value);
      }).catch(() => {});
    };
    const unlisten = appWindow.onResized(update);
    update();
    return () => {
      active = false;
      void unlisten.then(dispose => dispose()).catch(() => {});
    };
  }, []);
  return maximized;
}

const resizeDirections = ['North', 'East', 'South', 'West', 'NorthWest', 'NorthEast', 'SouthWest', 'SouthEast'] as const;

export function WorkbenchWindowResizeHandles() {
  if (!('__TAURI_INTERNALS__' in window) || !/Windows/i.test(navigator.userAgent)) return null;
  return resizeDirections.map(direction => (
    <div key={direction} className="workbench-window-resize" data-direction={direction} aria-hidden="true"
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        event.stopPropagation();
        void getCurrentWindow().startResizeDragging(direction).catch(error => {
          console.warn('Unable to start workbench resize:', error);
        });
      }} />
  ));
}

export function WorkbenchWindowControls({ action, maximized }: { action: (action: WorkbenchWindowAction) => void; maximized: boolean }) {
  const MaximizeIcon = maximized ? SquareStack : Square;
  return (
    <div className="workbench-window-controls" role="group" aria-label="窗口控制">
      <button type="button" data-action="minimize" onClick={() => action('minimize')} aria-label="最小化窗口" title="最小化窗口"><Minus /></button>
      <button type="button" data-action="maximize" onClick={() => action('maximize')} aria-label={maximized ? '还原窗口' : '最大化窗口'} title={maximized ? '还原窗口' : '最大化窗口'}><MaximizeIcon /></button>
      <button type="button" data-action="close" onClick={() => action('close')} aria-label="关闭窗口" title="关闭窗口"><X /></button>
    </div>
  );
}

export function WorkbenchRail({ modules = workbenchModules, activeModule, page, panel, docked, onPanelChange, onNavigate, onBrowser, renderPanel, settingsOpen, onSettings, onUpdate, checkingUpdate, updateAction, account, quotaAccount, onQuotaUsage, onEnterprise, pinnedPlugins = [], registeredEntries = [], activePlugin, onOpenPlugin }: {
  modules?: readonly (typeof workbenchModules[number])[];
  activeModule?: WorkbenchPanel;
  page: WorkbenchPage;
  panel: WorkbenchPanel | null;
  docked: boolean;
  onPanelChange: (panel: WorkbenchPanel | null) => void;
  onNavigate: (page: WorkbenchPage) => void;
  onBrowser: () => void;
  renderPanel: (panel: WorkbenchPanel) => ReactNode;
  settingsOpen: boolean;
  onSettings: () => void;
  onUpdate: () => void;
  checkingUpdate: boolean;
  updateAction?: string | null;
  account: WorkbenchAccountMenuOptions;
  quotaAccount: CloudAccountSummary | null;
  onQuotaUsage: () => void;
  onEnterprise?: () => void;
  pinnedPlugins?: WorkbenchPluginEntry[];
  registeredEntries?: { id: string; label: string; selected: boolean; run: () => void }[];
  activePlugin?: string | null;
  onOpenPlugin?: (id: string) => void;
}) {
  const railRef = useRef<HTMLDivElement>(null);
  const updateLabel = updateAction ?? (checkingUpdate ? '正在检查更新' : '检查更新');
  const panelRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const focusPanelRef = useRef(false);
  const keyboardPanelRef = useRef(false);
  const closeTimer = useRef<number | undefined>(undefined);
  const cancelClose = () => window.clearTimeout(closeTimer.current);
  const openFooterMenu = () => {
    cancelClose();
    if (!docked) onPanelChange(null);
  };
  const allowPreview = !docked && !settingsOpen;
  useEffect(() => {
    const rail = railRef.current;
    if (!rail || !allowPreview) return;
    const hasOverlay = () => !!rail.querySelector('dialog[open], :popover-open');
    const leave = () => {
      cancelClose();
      closeTimer.current = window.setTimeout(() => {
        if (!hasOverlay() && (!keyboardPanelRef.current || !panelRef.current?.contains(document.activeElement))) onPanelChange(null);
      }, 140);
    };
    const blur = (event: FocusEvent) => {
      if (!hasOverlay() && !rail.contains(event.relatedTarget as Node | null) && !rail.matches(':hover')) onPanelChange(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !panelRef.current || hasOverlay()) return;
      event.stopPropagation();
      cancelClose();
      triggerRef.current?.focus();
      onPanelChange(null);
    };
    rail.addEventListener('pointerenter', cancelClose);
    rail.addEventListener('pointerleave', leave);
    rail.addEventListener('focusout', blur);
    rail.addEventListener('keydown', escape);
    return () => {
      cancelClose();
      rail.removeEventListener('pointerenter', cancelClose);
      rail.removeEventListener('pointerleave', leave);
      rail.removeEventListener('focusout', blur);
      rail.removeEventListener('keydown', escape);
    };
  }, [allowPreview, onPanelChange]);
  useEffect(() => {
    if (!panel || !focusPanelRef.current) return;
    focusPanelRef.current = false;
    panelRef.current?.focus();
  }, [panel]);

  const panelTrigger = (id: WorkbenchPanel) => ({
    'aria-controls': panel === id ? 'workbench-panel' : undefined,
    'aria-expanded': panel === id,
    onPointerEnter: (event: React.PointerEvent<HTMLButtonElement>) => {
      if (!allowPreview || (event.pointerType !== 'mouse' && event.pointerType !== 'pen')) return;
      cancelClose();
      keyboardPanelRef.current = false;
      triggerRef.current = event.currentTarget;
      onPanelChange(id);
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (event.key !== 'ArrowRight' || (!allowPreview && panel !== id)) return;
      event.preventDefault();
      keyboardPanelRef.current = true;
      triggerRef.current = event.currentTarget;
      if (panel === id) panelRef.current?.focus();
      else {
        focusPanelRef.current = true;
        onPanelChange(id);
      }
    },
  });

  const [retainedPanel, setRetainedPanel] = useState<WorkbenchPanel | null>(null);
  useLayoutEffect(() => {
    if (docked) { setRetainedPanel(panel); return; }
    if (!retainedPanel) return;
    const id = window.setTimeout(() => setRetainedPanel(null), 320);
    return () => window.clearTimeout(id);
  }, [docked, panel, retainedPanel]);
  const shown = panel || retainedPanel;
  const closing = !docked && !panel && !!retainedPanel;
  const [width, setWidth] = useState(() => {
    const saved = Number(uiPreferences.getItem('drawer_workbench_sidebar_width'));
    return saved >= 168 && saved <= 420 ? saved : 168;
  });
  const resize = useRef<{ x: number; width: number } | null>(null);
  const limitWidth = (value: number) => Math.round(Math.max(168, Math.min(420, window.innerWidth * .42, value)));
  return (
    <div ref={railRef} className="workbench-sidebar" data-docked={docked} style={{ '--workbench-docked-width': width + 'px' } as CSSProperties}>
      <div className="workbench-rail" data-page={page}>
      <nav id="workbench-modules" className="workbench-rail__modules" aria-label="工作台导航">
        {modules.map(({ id, label, icon: Icon }) => (
          <button key={id} type="button" className="workbench-rail__button" aria-label={label} title={label}
            data-module={id} aria-current={!settingsOpen && (activeModule ?? page) === id ? 'page' : undefined}
            data-workbench-browser-trigger={id === 'browser' || undefined}
            {...(activeModule === id || (id === 'plugins' && page !== 'plugins') ? { onPointerEnter: () => { if (!docked) onPanelChange(null); } } : panelTrigger(id))}
            onClick={id === 'browser' ? onBrowser : () => onNavigate(id)}><Icon aria-hidden="true" /></button>
        ))}
        {pinnedPlugins.map(({ id, title }) => {
          const Icon = workbenchPluginIcon(id);
          return <button key={id} type="button" className="workbench-rail__button"
            aria-label={title} title={title} aria-current={!settingsOpen && page === 'plugins' && activePlugin === id ? 'page' : undefined}
            onPointerEnter={() => { if (!docked) onPanelChange(null); }}
            onClick={() => onOpenPlugin?.(id)}><Icon aria-hidden="true" /></button>;
        })}
        {registeredEntries.map(entry => <button key={entry.id} type="button" className="workbench-rail__button"
          aria-label={entry.label} title={entry.label} aria-current={!settingsOpen && entry.selected ? 'page' : undefined}
          onPointerEnter={() => { if (!docked) onPanelChange(null); }} onClick={entry.run}><Puzzle aria-hidden="true" /></button>)}
      </nav>
      <div className="workbench-rail__footer">
        <button type="button" className="workbench-rail__button" data-drawer-settings-toggle="true" aria-current={settingsOpen ? 'page' : undefined} onPointerEnter={() => onPanelChange(null)} onClick={onSettings} aria-label="设置" title="设置"><Settings /></button>
        <button type="button" className="workbench-rail__button" data-update-available={!!updateAction}
          onPointerEnter={() => onPanelChange(null)} onClick={onUpdate} disabled={checkingUpdate}
          aria-label={updateLabel} title={updateLabel}><CircleArrowDown aria-hidden="true" /></button>
        <WorkbenchQuotaMenu account={quotaAccount} onUsage={onQuotaUsage} onOpen={openFooterMenu} onEnterprise={onEnterprise} />
        <WorkbenchAccountMenu {...account} onOpen={openFooterMenu} />
      </div>
      </div>
      {shown && <aside key={shown} id="workbench-panel" ref={panelRef} tabIndex={-1} className="workbench-panel"
        data-docked={docked || closing} data-closing={closing || undefined} data-panel={shown} inert={closing} aria-hidden={closing || undefined}
        aria-label={shown === 'browser' ? '常用网页' : workbenchModules.find(item => item.id === shown)?.label}>
        {renderPanel(shown)}
        <ThemeView slot="sidebar" />
      </aside>}
      {docked && panel && <div className="workbench-sidebar__resize" role="separator" aria-orientation="vertical" tabIndex={0}
        aria-label="调整侧栏宽度" aria-valuemin={168} aria-valuemax={limitWidth(420)} aria-valuenow={width}
        onPointerDown={e => {
          if (e.button !== 0) return;
          e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId);
          resize.current = { x: e.clientX, width };
        }}
        onPointerMove={e => { if (resize.current) setWidth(limitWidth(resize.current.width + e.clientX - resize.current.x)); }}
        onLostPointerCapture={() => { if (resize.current) { resize.current = null; uiPreferences.setItem('drawer_workbench_sidebar_width', String(width)); } }}
        onKeyDown={e => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault();
          const next = limitWidth(width + (e.key === 'ArrowLeft' ? -12 : 12));
          setWidth(next); uiPreferences.setItem('drawer_workbench_sidebar_width', String(next));
        }}/>}

    </div>
  );
}

