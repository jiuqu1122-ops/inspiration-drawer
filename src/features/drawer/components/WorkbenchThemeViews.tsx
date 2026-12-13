import { uiPreferences } from '../../../utils/uiPreferences';
import { invoke } from '@tauri-apps/api/core';
import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { RoundedSelect } from '../../../components/RoundedSelect';
import type { NativePluginExtension, ThemeSlot } from '../drawerNativeExtensions';
import './workbenchThemeViews.css';

const labels: Record<ThemeSlot, string> = { intro: '开场动画', sidebar: '侧栏装饰', composer: '输入区角色', logo: '浮动字标', profile: '角色档案', avatar: '插件头像', idle: '待机画面' };
const preference = 'drawer_theme_components_v1';
const selectionOf = ({ name, version }: NativePluginExtension) => name + '@' + version;
const subscribe = (listener: () => void) => {
  window.addEventListener(preference, listener);
  window.addEventListener('storage', listener);
  return () => { window.removeEventListener(preference, listener); window.removeEventListener('storage', listener); };
};
const useSelection = () => useSyncExternalStore(subscribe, () => uiPreferences.getItem(preference) ?? '', () => '');
const Views = createContext<{ owner: NativePluginExtension; load(slot: ThemeSlot): Promise<string> } | null>(null);

export function ThemeViewPicker({ extensions }: { extensions: NativePluginExtension[] }) {
  const selection = useSelection();
  const options = extensions.filter(row => row.themeSlots?.length).map(row => ({ value: selectionOf(row), label: row.name }));
  if (!options.length) return null;
  return <div className="workbench-settings__row"><div><h4>主题组件</h4><p>在主窗口使用插件的动画、侧栏和角色外观。</p></div>
    <RoundedSelect aria-label="主题组件" className="workbench-control workbench-control--outlined" menuClassName="workbench-picker-menu"
      options={[{ value: '', label: '关闭' }, ...options]} value={options.some(row => row.value === selection) ? selection : ''}
      onChange={value => { uiPreferences.setItem(preference, value); window.dispatchEvent(new Event(preference)); }} /></div>;
}

export function ThemeViewProvider({ extensions, children }: { extensions: NativePluginExtension[]; children: ReactNode }) {
  const selection = useSelection();
  const owner = extensions.find(row => row.themeSlots?.length && selectionOf(row) === selection);
  const service = useMemo(() => {
    if (!owner) return null;
    const cache = new Map<ThemeSlot, Promise<string>>();
    return { owner, load(slot: ThemeSlot) {
      let result = cache.get(slot);
      if (!result) {
        result = invoke<string>('desktop_harness_capability', { request: { operation: 'plugin_theme_document', name: owner.name, version: owner.version, slot } })
          .catch(error => { cache.delete(slot); throw error; });
        cache.set(slot, result);
      }
      return result;
    } };
  }, [owner]);
  return <Views.Provider value={service}>{children}</Views.Provider>;
}

// Only the visible slot receives the activity flag. Conversation text and account data stay in the host.
const prelude = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:; base-uri 'none'; form-action 'none'">
<style>html,body{width:100%;height:100%;margin:0;overflow:hidden;background:transparent}</style>
<script>addEventListener('message',e=>{if(e.source===parent && e.data?.type==='drawer-theme-state'){document.documentElement.dataset.chat=e.data.busy?'busy':'idle';dispatchEvent(new CustomEvent('drawer-theme-state',{detail:{busy:e.data.busy===true}}))}})</script></head><body>`;

export function ThemeView({ slot, busy = false }: { slot: ThemeSlot; busy?: boolean }) {
  const service = useContext(Views);
  if (!service?.owner.themeSlots?.includes(slot)) return null;
  return <ThemeFrame key={selectionOf(service.owner) + slot} slot={slot} busy={busy} load={service.load}/>;
}

function ThemeFrame({ slot, busy, load }: { slot: ThemeSlot; busy: boolean; load(slot: ThemeSlot): Promise<string> }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [documentText, setDocumentText] = useState('');
  const [finished, finish] = useState(false);
  useEffect(() => {
    let active = true;
    if ((slot === 'idle' || slot === 'intro') && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    void load(slot).then(html => { if (active) setDocumentText(prelude + html + '</body></html>'); })
      .catch(error => { if (active) console.warn('主题组件加载失败', slot, error); });
    return () => { active = false; };
  }, [load, slot]);
  const send = () => frame.current?.contentWindow?.postMessage({ type: 'drawer-theme-state', busy }, '*');
  useEffect(send, [busy]);
  useEffect(() => {
    if (slot !== 'intro' || !documentText || finished) return;
    const close = () => finish(true);
    const message = (e: MessageEvent) => {
      if (e.source === frame.current?.contentWindow && e.data?.type === 'drawer-theme-finished') close();
    };
    const timer = window.setTimeout(close, 16_000);
    window.addEventListener('message', message);
    window.addEventListener('keydown', close);
    return () => { clearTimeout(timer); window.removeEventListener('message', message); window.removeEventListener('keydown', close); };
  }, [slot, documentText, finished]);
  if (!documentText || finished) return null;
  return <span className={'workbench-theme-view theme-view-' + slot}>
    <iframe ref={frame} title={labels[slot]} tabIndex={slot === 'composer' ? 0 : -1} sandbox="allow-scripts"
      referrerPolicy="no-referrer" srcDoc={documentText} onLoad={send} />
    {slot === 'intro' && <button type="button" onClick={() => finish(true)}>跳过动画</button>}
  </span>;
}
