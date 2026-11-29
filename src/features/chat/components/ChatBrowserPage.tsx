import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { openUrl } from '@tauri-apps/plugin-opener';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { ArrowLeft, ArrowRight, ArrowUpRight, Code2, Globe2, RotateCw, Star } from 'lucide-react';
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { parseChatBrowserAddress } from '../runtime/chatBrowserAddress';

type Point = { x: number; y: number; width: number; height: number };
type BrowserRequest = { operation: 'open'; url: string; bounds: Point }
  | { operation: 'navigate'; url: string }
  | { operation: 'bounds'; bounds: Point }
  | { operation: 'back' | 'forward' | 'reload' | 'hide' | 'close' };

export type BrowserPageHandle = {
  getVisibleUrl: () => string | undefined;
  readVisibleStructure: (url: string) => Promise<string | undefined>;
};

export function visibleBrowserBounds(element: HTMLElement): Point | null {
  const doc = element.ownerDocument;
  const floating = element.closest('.chat-workbench-floating');
  const rect = element.getBoundingClientRect();
  const x = Math.max(0, rect.left);
  const y = Math.max(0, rect.top);
  const right = Math.min(doc.documentElement.clientWidth, rect.right);
  const bottom = Math.min(doc.documentElement.clientHeight, rect.bottom);
  const width = right - x;
  const height = bottom - y;
  if (width < 1 || height < 1) return null;
  const insetX = Math.min(8, width / 2);
  const insetY = Math.min(8, height / 2);
  const samples = [[x + width / 2, y + height / 2], [x + insetX, y + insetY],
    [right - insetX, y + insetY], [x + insetX, bottom - insetY], [right - insetX, bottom - insetY]];
  const unobscured = samples.every(([left, top]) => {
    const front = doc.elementsFromPoint(left, top).find(hit =>
      !(floating && hit.parentElement === floating && hit.hasAttribute('data-browser-resize')));
    return element.contains(front ?? null);
  });
  return unobscured ? { x, y, width, height } : null;
}

export function ChatBrowserPage({ ref, id, url, active, obscured, onUrl, bookmarked, onToggleBookmark }: {
  ref?: Ref<BrowserPageHandle>;
  id: string; url: string; active: boolean; onUrl: (id: string, url: string) => void;
  obscured?: boolean;
  bookmarked: boolean; onToggleBookmark: () => void;
}) {
  const target = useRef<HTMLDivElement>(null);
  const guest = useRef<Promise<boolean> | null>(null);
  const committedUrl = useRef<string | undefined>(undefined);
  const placed = useRef(false);
  const syncGuest = useRef<() => void>(() => {});
  const activeRef = useRef(active);
  const urlRef = useRef(url);
  activeRef.current = active && !obscured;
  urlRef.current = url;
  const [address, setAddress] = useState(url);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [captureStatus, setCaptureStatus] = useState('');
  const [capturing, setCapturing] = useState(false);
  const run = (request: BrowserRequest) => invoke<void>('workbench_browser_tab', { tab: id, request });
  const openInSystemBrowser = () => void openUrl(url).catch(reason => setError(String(reason)));
  const bounds = () => {
    const el = target.current;
    return el && activeRef.current ? visibleBrowserBounds(el) : null;
  };

  // Consult only this guest's top-level navigation receipt. The editable toolbar and the
  // originally requested URL are not proof that a foreground page exists.
  const getVisibleUrl = () => placed.current && !document.hidden && bounds() ? committedUrl.current : undefined;
  const readVisibleStructure = async (url: string) => {
    if (getVisibleUrl() !== url) return;
    const structure = await invoke<string>('workbench_browser_page_structure', { tab: id, url });
    return getVisibleUrl() === url ? structure : undefined;
  };
  useImperativeHandle(ref, () => ({ getVisibleUrl, readVisibleStructure }));

  useEffect(() => {
    let live = true;
    let listeningReady = false;
    let frame = 0;
    let next: Point | null | undefined;
    let placement = Promise.resolve();
    const update = (point: Point | null) => {
      if (point === null && next === null || point && next
        && point.x === next.x && point.y === next.y && point.width === next.width && point.height === next.height) return;
      next = point;
      placed.current = false;
      if (point && !guest.current) {
        guest.current = run({ operation: 'open', url: urlRef.current, bounds: point }).then(() => true, reason => {
          if (live) { guest.current = null; setError(String(reason)); setLoading(false); }
          return false;
        });
      }
      const pending = guest.current;
      if (pending) {
        // A slow hide must finish before a later position shows the guest again.
        placement = placement.then(async () => {
          if (!await pending || !live || next !== point) return;
          await run(point ? { operation: 'bounds', bounds: point } : { operation: 'hide' });
          if (live && next === point) placed.current = Boolean(point);
        }).catch(reason => { if (live) setError(String(reason)); });
      }
    };
    const sync = () => {
      if (!listeningReady) return; // Register navigation receipts before creating a fast-loading guest.
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => update(bounds()));
    };
    syncGuest.current = () => {
      next = undefined;
      sync();
    };
    const element = target.current;
    const observer = new ResizeObserver(sync);
    if (element) observer.observe(element);
    const overlays = new MutationObserver(sync);
    overlays.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'open', 'data-browser-obscured'] });
    const floatingWindow = element?.closest('.chat-workbench-floating');
    if (floatingWindow) overlays.observe(floatingWindow, { attributes: true, attributeFilter: ['style', 'data-expanded'] });
    const drawerShell = element?.closest('[data-drawer-shell="true"]');
    if (drawerShell) overlays.observe(drawerShell, { attributes: true, attributeFilter: ['style'] });
    if (floatingWindow?.parentElement) observer.observe(floatingWindow.parentElement);
    window.addEventListener('resize', sync);
    const listening = listen<{ tab: string; url: string; loading: boolean; committed: boolean; error: string | null }>('workbench-browser-navigation', ({ payload }) => {
      if (!live || payload.tab !== id) return;
      committedUrl.current = payload.committed && !payload.loading && !payload.error ? payload.url : undefined;
      setAddress(payload.url);
      setLoading(payload.loading);
      setError(payload.error ?? '');
      setCaptureStatus('');
      onUrl(id, payload.url);
    });
    void listening.then(() => {
      if (live) { listeningReady = true; update(bounds()); }
    }).catch(reason => { if (live) { setError(String(reason)); setLoading(false); } });
    return () => {
      live = false;
      placed.current = false;
      committedUrl.current = undefined;
      cancelAnimationFrame(frame);
      observer.disconnect();
      overlays.disconnect();
      window.removeEventListener('resize', sync);
      void listening.then(stop => stop()).catch(() => {});
      const pending = guest.current;
      guest.current = null;
      void placement.then(async () => { if (await pending) await run({ operation: 'close' }); }).catch(() => {});
    };
  }, [id, onUrl]);

  const action = async (request: BrowserRequest) => {
    setError('');
    try {
      if (!await guest.current) {
        if (request.operation === 'navigate') {
          urlRef.current = request.url;
          onUrl(id, request.url);
        }
        setLoading(true);
        syncGuest.current();
        return;
      }
      await run(request);
    } catch (reason) { setError(String(reason)); setLoading(false); }
  };
  useEffect(() => {
    if (!active || obscured || !loading) return;
    const watch = window.setTimeout(() => {
      if (!committedUrl.current) {
        setLoading(false);
        setError('右栏网页还未加载。可以重新加载，或在系统浏览器打开此地址。');
      }
    }, 24_000);
    return () => window.clearTimeout(watch);
  }, [active, obscured, loading]);
  const copyStructure = async () => {
    const url = committedUrl.current;
    if (!url || !placed.current || document.hidden || !bounds()) return;
    setError('');
    setCaptureStatus('');
    setCapturing(true);
    try {
      const structure = await readVisibleStructure(url);
      if (!structure) return;
      await writeText(structure);
      setCaptureStatus('已复制可见页面的结构和布局，可以粘贴到会话。');
    } catch (reason) {
      if (committedUrl.current === url) setError(String(reason));
    } finally { setCapturing(false); }
  };
  return <div className="chat-browser-page" hidden={!active} data-browser-obscured={obscured || undefined}>
    <form className="chat-browser-toolbar" onSubmit={event => {
      event.preventDefault();
      try {
        const targetUrl = parseChatBrowserAddress(address);
        if (targetUrl) void action({ operation: 'navigate', url: targetUrl });
      } catch { setError('请输入有效的网址'); }
    }}>
      <div className="chat-browser-toolbar__nav">
        <button type="button" aria-label="后退" title="后退" onClick={() => void action({ operation: 'back' })}><ArrowLeft size={14} /></button>
        <button type="button" aria-label="前进" title="前进" onClick={() => void action({ operation: 'forward' })}><ArrowRight size={14} /></button>
        <button type="button" aria-label="重新加载网页" title="重新加载" onClick={() => void action({ operation: 'reload' })}><RotateCw size={13} className={loading ? 'chat-spin' : undefined} /></button>
      </div>
      <label className="chat-browser-address"><Globe2 size={13} /><input aria-label="网址" value={address} onChange={event => setAddress(event.target.value)} autoComplete="off" spellCheck={false} /></label>
      <button type="button" className="chat-browser-toolbar__bookmark" aria-pressed={bookmarked}
        aria-label={bookmarked ? '取消收藏网页' : '保存常用网页'} title={bookmarked ? '取消收藏网页' : '保存常用网页'}
        onClick={onToggleBookmark}><Star size={15} /></button>
      <button type="button" aria-label="在系统浏览器打开" title="在系统浏览器打开" onClick={openInSystemBrowser}><ArrowUpRight size={14} /></button>
      <button type="button" aria-label="复制页面结构" title="复制渲染后的页面结构"
        disabled={loading || capturing || !committedUrl.current} onClick={() => void copyStructure()}><Code2 size={15} /></button>
    </form>
    {error && <p className="chat-browser-error" role="status">{error}</p>}
    {captureStatus && <p className="chat-browser-status" role="status">{captureStatus}</p>}
    <div ref={target} className="chat-browser-page__surface">
      {loading && !obscured && <div className="chat-browser-page__loading" role="status">正在加载网页…</div>}
    </div>
  </div>;
}
