import { Check, Grid2X2, Plus, X, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState, type PointerEvent } from 'react';
import { workbenchModules, type WorkbenchPanel } from '../../drawer/components/WorkbenchRail';
import { workbenchPluginIcon, type WorkbenchPluginEntry } from '../../drawer/components/WorkbenchPluginWorkspace';

import { useChatLinkNavigation } from './chatLinkNavigation';

const rhinoPatterns = { id: 'rhino-patterns', label: 'rhino纹样插件', url: 'https://rhino.samw39.space/' };
const defaultWebsites = [rhinoPatterns.id];

const modules = workbenchModules.filter(module => module.id !== 'chat');
export type ChatHomeModule = Exclude<WorkbenchPanel, 'chat'>;

export type ChatHomePlugins = {
  entries?: WorkbenchPluginEntry[];
  error: string;
  onRetry: () => void;
  onPickerChange: (open: boolean) => void;
  onOpen: (id: string) => void;
};

const defaultModules: ChatHomeModule[] = ['canvas', 'drawer', 'cmf', 'browser'];
const moduleStorageKey = 'drawer_chat_home_modules';
const pluginStorageKey = 'drawer_chat_home_plugins';
const defaultPlugins = ['images', 'ui-design'];

function readShortcuts(key: string, defaults: string[]): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return defaults;
    const saved: unknown = JSON.parse(raw);
    if (Array.isArray(saved)) {
      return [...new Set(saved.filter((id): id is string => typeof id === 'string'))];
    }
  } catch { /* Use defaults if storage is unavailable. */ }
  return defaults;
}

function useShortcuts(key: string, defaults: string[]) {
  const [shortcuts, setShortcuts] = useState(() => readShortcuts(key, defaults));

  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(shortcuts)); } catch { /* Keep the changes for this visit. */ }
  }, [key, shortcuts]);

  return {
    shortcuts,
    toggle: (id: string) => setShortcuts(current => current.includes(id)
      ? current.filter(item => item !== id)
      : [...current, id]),
  };
}

function ShortcutTile({ label, icon: Icon, onOpen, onRemove }: {
  label: string;
  icon: LucideIcon;
  onOpen: () => void;
  onRemove: () => void;
}) {
  const press = useRef<{ timer: number; x: number; y: number } | null>(null);
  const longPressed = useRef(false);
  const tile = useRef<HTMLDivElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState(false);

  const cancelPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };

  useEffect(() => cancelPress, []);
  useEffect(() => {
    if (!editing) return;
    const dismiss = (event: globalThis.PointerEvent) => {
      if (!tile.current?.contains(event.target as Node)) setEditing(false);
    };
    window.addEventListener('pointerdown', dismiss);
    return () => window.removeEventListener('pointerdown', dismiss);
  }, [editing]);

  const beginPress = (event: PointerEvent<HTMLButtonElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    cancelPress();
    longPressed.current = false;
    const timer = window.setTimeout(() => {
      press.current = null;
      longPressed.current = true;
      setEditing(true);
    }, 500);
    press.current = { timer, x: event.clientX, y: event.clientY };
  };

  return <div className="chat-home-shortcut" ref={tile} onKeyDown={event => {
    if (event.key === 'Escape' && editing) {
      setEditing(false);
      tile.current?.querySelector('button')?.focus();
    }
  }}>
    <button type="button" title={label + ' · 长按管理快捷入口'} aria-label={label}
      onPointerDown={beginPress}
      onPointerMove={event => {
        const start = press.current;
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8) cancelPress();
      }}
      onPointerUp={cancelPress} onPointerLeave={cancelPress} onPointerCancel={cancelPress}
      onContextMenu={event => {
        event.preventDefault();
        setEditing(true);
      }}
      onKeyDown={event => {
        if (event.key !== 'Delete') return;
        event.preventDefault();
        setEditing(true);
        requestAnimationFrame(() => removeButton.current?.focus());
      }}
      onClick={event => {
        if (event.detail && longPressed.current) {
          longPressed.current = false;
          return;
        }
        if (editing) setEditing(false);
        else onOpen();
      }}>
      <Icon size={18} aria-hidden="true" /><span>{label}</span>
    </button>
    {editing && <button ref={removeButton} type="button" className="chat-home-shortcut__remove"
      title={'移除' + label} aria-label={'移除' + label + '快捷入口'} onClick={onRemove}>
      <X size={14} aria-hidden="true" />
    </button>}
  </div>;
}

function ShortcutPickerOption({ label, icon: Icon, added, onToggle }: {
  label: string;
  icon: LucideIcon;
  added: boolean;
  onToggle: () => void;
}) {
  return <button type="button" aria-pressed={added} onClick={onToggle}>
    <Icon size={16} aria-hidden="true" /><span>{label}</span>
    {added ? <Check size={15} aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}
  </button>;
}

export function ChatHomeShortcuts({ onOpenModule, plugins, moduleOrder }: {
  onOpenModule: (module: ChatHomeModule) => void;
  plugins?: ChatHomePlugins;
  moduleOrder?: readonly ChatHomeModule[];
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const picker = useRef<HTMLDivElement>(null);
  const sidebar = useShortcuts(moduleStorageKey, defaultModules);
  const plugin = useShortcuts(pluginStorageKey, defaultPlugins);
  const websites = useShortcuts('drawer_chat_home_websites', defaultWebsites);
  const openLink = useChatLinkNavigation();
  const showRhinoPatterns = websites.shortcuts.includes(rhinoPatterns.id);
  const [open, setOpen] = useState(false);
  const byModule = new Map<string, typeof modules[number]>(modules.map(module => [module.id, module]));
  const shownModules = moduleOrder ? moduleOrder.flatMap(id => {
    const item = byModule.get(id);
    return item ? [item] : [];
  }) : modules;
  const allowed = new Set(shownModules.map(item => item.id as string));
  const byPlugin = new Map(plugins?.entries?.map(entry => [entry.id, entry]));
  const onPickerChange = plugins?.onPickerChange;

  useEffect(() => () => onPickerChange?.(false), [onPickerChange]);

  const place = () => {
    const popup = picker.current;
    const button = trigger.current;
    if (!popup || !button) return;
    const edge = 8;
    const gap = 6;
    const { left, top, bottom } = button.getBoundingClientRect();
    const below = bottom + gap;
    const y = below + popup.offsetHeight <= window.innerHeight - edge
      ? below : Math.max(edge, top - popup.offsetHeight - gap);
    popup.style.left = Math.max(edge, Math.min(left, window.innerWidth - popup.offsetWidth - edge)) + 'px';
    popup.style.top = y + 'px';
  };

  useEffect(() => {
    const popup = picker.current;
    if (!open || !popup) return;
    const observer = new ResizeObserver(place);
    observer.observe(popup);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  return <>
    {sidebar.shortcuts.length > 0 && <nav className="chat-home-modules" aria-label="工作台快捷入口">
      {sidebar.shortcuts.filter(id => allowed.has(id)).map(moduleId => {
        const module = byModule.get(moduleId);
        return module && <ShortcutTile key={module.id} label={module.label} icon={module.icon}
          onOpen={() => onOpenModule(module.id)} onRemove={() => sidebar.toggle(module.id)} />;
      })}
    </nav>}
    <nav className="chat-home-modules chat-home-modules--plugins" aria-label="插件快捷入口及添加">
      {plugin.shortcuts.map(entryId => {
        const entry = byPlugin.get(entryId);
        return entry && <ShortcutTile key={entryId} label={entry.title} icon={workbenchPluginIcon(entryId)}
          onOpen={() => plugins?.onOpen(entryId)} onRemove={() => plugin.toggle(entryId)} />;
      })}
      {showRhinoPatterns && <ShortcutTile label={rhinoPatterns.label} icon={Grid2X2}
        onOpen={() => openLink(rhinoPatterns.url)} onRemove={() => websites.toggle(rhinoPatterns.id)} />}
      <button ref={trigger} type="button" className="chat-home-shortcut-add" popoverTarget={id} aria-haspopup="dialog"
        aria-expanded={open} aria-label="添加或管理快捷入口" title="添加或管理快捷入口">
        <Plus size={19} aria-hidden="true" />
      </button>
    </nav>
    <div ref={picker} id={id} className="chat-home-plugin-picker" popover="auto" role="dialog" aria-label="添加快捷入口"
      onToggle={event => {
        const visible = event.newState === 'open';
        setOpen(visible);
        onPickerChange?.(visible);
        if (visible) {
          place();
          event.currentTarget.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
        }
      }}>
      <header>侧边栏组件</header>
      {shownModules.map(module => <ShortcutPickerOption key={module.id} label={module.label} icon={module.icon}
        added={sidebar.shortcuts.includes(module.id)} onToggle={() => sidebar.toggle(module.id)} />)}
      {plugins && <>
        <header>插件</header>
        {plugins.error ? <div className="chat-home-plugin-picker__status">
          <span role="status">插件列表加载失败</span><button type="button" onClick={plugins.onRetry}>重试</button>
        </div> : !plugins.entries ? <p role="status">正在加载插件…</p> : !plugins.entries.length ? <p>暂无可添加的插件</p>
          : plugins.entries.map(entry => <ShortcutPickerOption key={entry.id} label={entry.title} icon={workbenchPluginIcon(entry.id)}
            added={plugin.shortcuts.includes(entry.id)} onToggle={() => plugin.toggle(entry.id)} />)}
      </>}
      <header>网站</header>
      <ShortcutPickerOption label={rhinoPatterns.label} icon={Grid2X2} added={showRhinoPatterns}
        onToggle={() => websites.toggle(rhinoPatterns.id)} />
    </div>
  </>;
}
