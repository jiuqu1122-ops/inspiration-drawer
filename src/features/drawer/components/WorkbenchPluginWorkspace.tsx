import { invoke, isTauri } from '@tauri-apps/api/core';
import { ArrowLeft, Image, Pin, PinOff, Puzzle, Settings2, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { syncWorkbenchPluginThemes, useDrawerVisualStyle } from '../drawerVisualStyle';
import { requestWorkbenchBundleRemoval, WorkbenchHarnessSettings, type Bundle } from './WorkbenchHarnessSettings';
import { isDshSettingsPanel } from './WorkbenchDshSettings';

export type WorkbenchPluginEntry = { id: string; title: string; module?: string };
export const workbenchPluginIcon = (id: string) => id === 'images' ? Image : isDshSettingsPanel(id) ? Settings2 : Puzzle;
export type WorkbenchPluginDraft = { id: string; prompt: string; autoSend?: boolean };
type Catalog = { entries: WorkbenchPluginEntry[]; selected: string | null; draft?: WorkbenchPluginDraft; themes?: unknown };
type Bounds = { x: number; y: number; width: number; height: number };
type SurfaceRequest = { operation: 'select'; id: string } | { operation: 'bounds'; bounds: Bounds }
  | { operation: 'theme'; dark: boolean; themeId?: string } | { operation: 'hide' | 'close' };
const surface = (request: SurfaceRequest) => invoke<void>('workbench_plugin_surface', { request });
const capability = <T,>(operation: string) => invoke<T>('desktop_harness_capability', { request: { operation } });

// Native window creation and teardown must stay ordered across retries and remounts.
let surfaceLifetime = Promise.resolve();

export function useWorkbenchPluginCatalog(active: boolean, dark: boolean) {
  const { activeTheme } = useDrawerVisualStyle();
  const themeId = activeTheme?.pluginId;
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [openedRevision, setOpenedRevision] = useState<number>();

  // The hidden native surface belongs to the workbench, so it survives navigation.
  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    // A timeout is only a UI deadline. The real native open still owns the
    // lifecycle barrier until it settles, so a late reply cannot orphan a window.
    const deadline = window.setTimeout(() => {
      if (!live) return;
      setError('插件界面启动超时，请重试。');
    }, 30_000);
    const start = () => {
      surfaceLifetime = surfaceLifetime.then(async () => {
        if (!live) return;
        await capability('plugin_ui_open');
        window.clearTimeout(deadline);
        if (live) { setError(''); setOpenedRevision(revision); }
      }).catch(reason => { window.clearTimeout(deadline); if (live) setError(String(reason)); });
    };
    const idle = window.requestIdleCallback(start, { timeout: 1000 });
    return () => {
      live = false;
      window.clearTimeout(deadline);
      window.cancelIdleCallback(idle);
      surfaceLifetime = surfaceLifetime.then(() => surface({ operation: 'close' })).catch(() => {});
    };
  }, [revision]);

  useEffect(() => {
    if (openedRevision !== revision) return;
    let live = true;
    let timer: number | undefined;
    let readTimer: number | undefined;
    let reported: string | undefined;
    const deadline = Date.now() + 30_000;
    let found = false;
    let expired = false;
    const deadlineTimer = window.setTimeout(() => {
      if (!live || found) return;
      expired = true;
      window.clearTimeout(timer);
      setError('插件列表加载超时，请重试。');
    }, 30_000);
    const poll = async () => {
      if (!live) return;
      readTimer = window.setTimeout(() => { if (live) setError('插件列表读取超时，请重试。'); }, 10_000);
      try {
        const next = await capability<Catalog | null>('plugin_ui_catalog');
        if (!live) return;
        if (next) { found = true; window.clearTimeout(deadlineTimer); }
        const signature = JSON.stringify(next);
        if (reported !== signature) {
          reported = signature;
          setCatalog(previous => JSON.stringify(previous) === signature ? previous : next);
          if (next) syncWorkbenchPluginThemes(next.themes);
        }
        if (!next && (expired || Date.now() >= deadline)) {
          setError('插件列表加载超时。');
          return;
        }
        setError('');
        timer = window.setTimeout(() => void poll(), next ? (active ? 450 : 2000) : 220);
      } catch (reason) { if (live) setError(String(reason)); }
      finally { window.clearTimeout(readTimer); }
    };
    void poll();
    return () => {
      live = false;
      window.clearTimeout(timer);
      window.clearTimeout(readTimer);
      window.clearTimeout(deadlineTimer);
    };
  }, [active, openedRevision, revision]);

  const hasCatalog = catalog !== null;
  useEffect(() => {
    // A catalog report means the plugin client has registered its theme listener.
    if (hasCatalog && openedRevision === revision) {
      void surface({ operation: 'theme', dark, themeId }).catch(error => console.warn('Plugin theme sync failed', error));
    }
  }, [hasCatalog, openedRevision, revision, dark, themeId]);

  const retry = () => {
    setCatalog(null);
    setError('');
    setRevision(value => value + 1);
  };
  return { catalog, error, retry };
}

export function removableBundleForPanel(entry: WorkbenchPluginEntry, bundles: Bundle[]) {
  const owners = bundles.filter(bundle => bundle.installed && (
    entry.module
      ? bundle.name === entry.module || bundle.rows?.some(row => row.moduleName === entry.module)
      : bundle.rows?.some(row => row.rowId === entry.id)
  ));
  return owners.length === 1 && owners[0].removable ? owners[0] : undefined;
}

export function WorkbenchPluginList({ catalog, error, retry, selected, onSelect, pinned, onTogglePin }: ReturnType<typeof useWorkbenchPluginCatalog> & {
  selected: string | null;
  onSelect: (id: string | null) => void;
  pinned?: string[];
  onTogglePin?: (id: string) => void;
}) {
  const popover = useRef<HTMLDivElement>(null);
  const menuRequest = useRef(0);
  const [menu, setMenu] = useState<{ entry: WorkbenchPluginEntry; name?: string; x: number; y: number }>();
  const [removing, setRemoving] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; failed: boolean }>();

  useEffect(() => () => { menuRequest.current += 1; }, []);
  useEffect(() => {
    if (!menu) return;
    const popup = popover.current;
    if (!popup || popup.matches(':popover-open')) return;
    popup.showPopover();
    popup.querySelector('button')?.focus();
  }, [menu]);

  const openMenu = async (event: MouseEvent<HTMLButtonElement>, entry: WorkbenchPluginEntry) => {
    event.preventDefault();
    if (removing) return;
    const request = ++menuRequest.current;
    popover.current?.hidePopover();
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = event.clientX || bounds.left;
    const y = event.clientY || bounds.bottom;
    const position = { entry, x: Math.max(4, Math.min(x, bounds.right - 154)),
      y: Math.max(4, Math.min(y, window.innerHeight - 90)) };
    if (onTogglePin) setMenu(position);
    try {
      const inventory = await capability<{ bundles: Bundle[] }>('plugin_list');
      if (request !== menuRequest.current) return;
      const bundle = removableBundleForPanel(entry, inventory.bundles);
      if (bundle) {
        if (onTogglePin) setMenu(current => current === position ? { ...current, name: bundle.name } : current);
        else setMenu({ ...position, name: bundle.name });
      }
    } catch (reason) {
      if (request === menuRequest.current) console.warn('读取可移除的插件失败', reason);
    }
  };
  const remove = async () => {
    if (!menu?.name || removing) return;
    const { entry, name } = menu;
    popover.current?.hidePopover();
    setRemoving(true);
    setFeedback(undefined);
    try {
      const result = await requestWorkbenchBundleRemoval(name, entry.title);
      if (result === undefined || result?.application === 'cancelled') return;
      if (result?.application === 'failed') {
        setFeedback({ text: result.error?.diagnostic || result.error?.message || '移除插件失败。', failed: true });
      } else if (result?.application === 'overridden' || result?.restartReason || result?.application === 'restart-required') {
        setFeedback({ text: result.application === 'overridden' ? '插件仍由优先级更高的配置启用。' : '重启应用后生效。', failed: false });
      } else if (entry.id === selected) {
        onSelect(null);
      }
    } catch (reason) {
      setFeedback({ text: String(reason), failed: true });
    } finally {
      setRemoving(false);
    }
  };

  const settings = catalog?.entries.filter(entry => isDshSettingsPanel(entry.id));
  const renderEntry = (entry: WorkbenchPluginEntry) => {
    const { id, title } = entry;
    const Icon = workbenchPluginIcon(id);
    return <button type="button" key={id} title={title} className="workbench-panel__item workbench-plugin-list__item"
      aria-current={id === selected ? 'page' : undefined} onClick={() => onSelect(id)}
      onContextMenu={event => void openMenu(event, entry)}>
      <Icon className="workbench-panel__item-icon" aria-hidden="true" /><span>{title}</span>
    </button>;
  };
  return <>
    <div className="workbench-panel__header">
      <h2>插件</h2>
      <button type="button" className="workbench-icon-button" aria-label="插件管理" title="插件管理"
        onClick={() => onSelect(null)}><Settings2 aria-hidden="true" /></button>
    </div>
    <div className="workbench-panel__list workbench-plugin-list">
      {catalog?.entries.filter(entry => !isDshSettingsPanel(entry.id)).map(renderEntry)}
      {!!settings?.length && <section className="workbench-plugin-list__settings" aria-label="DSH 设置">
        <h3>DSH 设置</h3>
        {settings.map(renderEntry)}
      </section>}
      {error ? <div className="workbench-panel__detail">
        <p role="alert">{error}</p>
        <button type="button" className="workbench-control" onClick={retry}>重试</button>
      </div> : !catalog ? <p className="workbench-panel__detail" role="status">正在加载插件…</p>
        : !catalog.entries.length && <p className="workbench-panel__detail">暂无带界面的插件</p>}
      {feedback && <p className="workbench-panel__detail" role={feedback.failed ? 'alert' : 'status'}>{feedback.text}</p>}
    </div>
    <div ref={popover} popover="auto" className="workbench-account-menu workbench-plugin-menu" role="menu" aria-label="插件操作"
      style={menu ? { left: menu.x, top: menu.y } : undefined}>
      {menu && onTogglePin && <div className="workbench-account-menu__action">
        <button type="button" role="menuitem" onClick={() => {
          onTogglePin(menu.entry.id);
          popover.current?.hidePopover();
          setMenu(undefined);
        }}>
          {pinned?.includes(menu.entry.id) ? <><PinOff aria-hidden="true" />取消固定</> : <><Pin aria-hidden="true" />固定到侧栏</>}
        </button>
      </div>}
      {menu?.name && <div className="workbench-account-menu__action">
        <button type="button" role="menuitem" disabled={removing} onClick={() => void remove()}>
          <Trash2 aria-hidden="true" />移除插件
        </button>
      </div>}
    </div>
  </>;
}

export function visiblePluginBounds(el: HTMLDivElement): Bounds | null {
  const doc = el.ownerDocument;
  if (doc.hidden) return null;
  const rect = el.getBoundingClientRect();
  // A collapsed rail cannot contain the footer menu. Reserve only its overlap
  // with the native WebView, which can miss all five hit-test points below.
  const menu = el.closest('[data-drawer-shell]')?.querySelector('.workbench-rail__footer .workbench-account-menu:popover-open')
    ?.getBoundingClientRect();
  const x = menu && menu.bottom > rect.top && menu.top < rect.bottom && menu.right > rect.left
    ? menu.right + 8 : rect.left;
  const width = rect.right - x;
  const { y, height } = rect;
  if (width < 1 || height < 1) return null;
  const insetX = Math.min(8, width / 2);
  const insetY = Math.min(8, height / 2);
  const middleX = x + width / 2;
  const middleY = y + height / 2;
  // Use the panel interior and edge midpoints, away from window corner chrome.
  const samples = [[middleX, middleY], [middleX, y + insetY], [middleX, y + height - insetY],
    [x + insetX, middleY], [x + width - insetX, middleY]];
  return samples.every(([left, top]) => el.contains(doc.elementFromPoint(left, top)))
    ? { x, y, width, height } : null;
}

function WorkbenchPluginSurface({ visible }: { visible: boolean }) {
  const target = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const el = target.current;
    if (!visible || !el) return;
    let live = true;
    let frame = 0;
    let last = '';
    setError('');
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const bounds = visiblePluginBounds(el);
        const signature = JSON.stringify(bounds);
        if (signature === last) return;
        last = signature;
        void surface(bounds ? { operation: 'bounds', bounds } : { operation: 'hide' }).then(() => {
          if (live && last === signature) setError('');
        }).catch(reason => {
          if (live && last === signature) setError(String(reason));
        });
      });
    };
    const resize = new ResizeObserver(sync);
    resize.observe(el);
    const overlays = new MutationObserver(sync);
    overlays.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'hidden', 'data-browser-obscured'] });
    window.addEventListener('resize', sync);
    document.addEventListener('visibilitychange', sync);
    // Native popovers change :popover-open without updating an open attribute.
    document.addEventListener('toggle', sync, true);
    sync();
    return () => {
      live = false;
      cancelAnimationFrame(frame);
      resize.disconnect();
      overlays.disconnect();
      window.removeEventListener('resize', sync);
      document.removeEventListener('visibilitychange', sync);
      document.removeEventListener('toggle', sync, true);
      void surface({ operation: 'hide' }).catch(() => {});
    };
  }, [visible, revision]);
  return <div ref={target} className="workbench-plugin-workspace__surface">
    {visible && error && <div className="workbench-plugin-workspace__status">
      <p role="alert">插件界面显示失败。{error}</p>
      <button type="button" className="workbench-control" onClick={() => setRevision(value => value + 1)}>重试</button>
    </div>}
  </div>;
}

export function usePluginSurfaceSelection(id: string | undefined, activeId: string | null | undefined, onCloseSettings: () => void) {
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const confirmedSettings = useRef<string | undefined>(undefined);
  const ready = id !== undefined && id === activeId;
  useEffect(() => {
    // A settings.section can dismiss itself. A null selection before the
    // matching panel opened is only the guest's initial catalog.
    if (id && activeId === null && confirmedSettings.current === id) {
      onCloseSettings();
      return;
    }
    confirmedSettings.current = ready && isDshSettingsPanel(id) ? id : undefined;
    if (!id || ready) return;
    let live = true;
    setError('');
    const timer = window.setTimeout(() => { if (live) setError('插件界面未能打开。'); }, 12_000);
    void surface({ operation: 'select', id }).catch(reason => {
      if (live) setError(String(reason));
    });
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [id, activeId, ready, revision, onCloseSettings]);
  return { ready, error, retry: () => setRevision(value => value + 1) };
}

export function WorkbenchPluginWorkspace({ entry, activeId, obscured, onCloseSettings }: {
  entry: WorkbenchPluginEntry | undefined;
  activeId: string | null | undefined;
  obscured: boolean;
  onCloseSettings: () => void;
}) {
  const { ready, error, retry } = usePluginSurfaceSelection(entry?.id, activeId, onCloseSettings);
  return <section className="workbench-plugin-workspace" aria-label={entry?.title ?? '插件管理'} inert={obscured}>
    {entry ? <>
      {isDshSettingsPanel(entry.id) && <header className="workbench-page-header workbench-plugin-workspace__settings" data-drawer-header="true">
        <button type="button" className="workbench-control" onClick={onCloseSettings}><ArrowLeft aria-hidden="true" />插件管理</button>
        <h2 className="workbench-page-title" title={entry.title}>{entry.title}</h2>
      </header>}
      {!ready && (error
        ? <div className="workbench-plugin-workspace__status"><p role="alert">{error}</p>
          <button type="button" className="workbench-control" onClick={retry}>重试</button></div>
        : <p className="workbench-plugin-workspace__status" role="status">正在打开{entry.title}…</p>)}
      <WorkbenchPluginSurface visible={ready && !obscured} />
    </> : <>
      <header className="workbench-page-header" data-drawer-header="true"><h2 className="workbench-page-title">插件管理</h2></header>
      <div className="workbench-plugin-workspace__management"><WorkbenchHarnessSettings mode="plugins" /></div>
    </>}
  </section>;
}
