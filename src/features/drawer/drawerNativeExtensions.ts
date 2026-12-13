import { uiPreferences } from '../../utils/uiPreferences';
export const themeSlots = ['intro', 'sidebar', 'composer', 'logo', 'profile', 'avatar', 'idle'] as const;
export type ThemeSlot = typeof themeSlots[number];
import type { ModuleSlot } from './workbenchModulePreferences';
import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState, useSyncExternalStore } from 'react';

export const builtinModuleApiScopes = ['canvas', 'drawer', 'notes', 'calendar', 'cmf'] as const;
export const chatModuleApiScopes = ['sessions', 'workspaces', 'workspaceFiles', 'terminal', 'models'] as const;
export const shellModuleApiScopes = ['ui', 'settings', 'jobs', 'tools'] as const;
export const moduleApiScopes = [...builtinModuleApiScopes, ...chatModuleApiScopes, ...shellModuleApiScopes] as const;
export type BuiltinModuleApiScope = typeof builtinModuleApiScopes[number];
export type ModuleApiScope = typeof moduleApiScopes[number];
export type NativePluginEntry = { id: string; label: string } & (
  { placement: 'sidebar' | 'composer' | 'menu' | 'rail'; prompt: string; panel?: never }
  | { placement: 'rail'; panel: string; prompt?: never }
);
export type NativePluginExtension = { name: string; version: string; hasCallbacks: boolean; callbackEnabled: boolean; entries: NativePluginEntry[]; chatStatus?: { label: string; phrases: string[] };
  themeSlots?: ThemeSlot[]; desktopPet?: { label: string }; desktopChat?: boolean; desktopChatEnabled?: boolean; desktopChatContextEnabled?: boolean;
  workbenchModules?: { module: ModuleSlot; panel: string }[]; modules?: string[]; moduleApi?: ModuleApiScope[]; moduleGrants?: ModuleApiScope[] };
export type NativePluginAction = { id: string; label: string; plugin: string; run: () => void };
const chatStatusKey = 'drawer_chat_status_plugin';
const chatStatusChanged = 'drawer-chat-status-plugin-changed';

function subscribeChatStatus(listener: () => void) {
  const storage = (event: StorageEvent) => { if (event.key === chatStatusKey || event.key === null) listener(); };
  window.addEventListener(chatStatusChanged, listener);
  window.addEventListener('storage', storage);
  return () => {
    window.removeEventListener(chatStatusChanged, listener);
    window.removeEventListener('storage', storage);
  };
}

export function useDrawerChatStatusPlugin() {
  return useSyncExternalStore(subscribeChatStatus, () => uiPreferences.getItem(chatStatusKey) ?? '', () => '');
}

export function setDrawerChatStatusPlugin(name: string) {
  uiPreferences.setItem(chatStatusKey, name);
  window.dispatchEvent(new Event(chatStatusChanged));
}

export const drawerBundlesChanged = 'drawer-workbench-bundles-changed';

export const readDrawerNativeExtensions = () => invoke<NativePluginExtension[]>('desktop_harness_capability', {
  request: { operation: 'plugin_native_extensions' },
});

export function useDrawerNativeExtensions(enabled: boolean) {
  const [extensions, setExtensions] = useState<NativePluginExtension[]>([]);
  useEffect(() => {
    if (!enabled) { setExtensions([]); return; }
    let live = true;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void readDrawerNativeExtensions().then(rows => {
        if (live && current === revision) setExtensions(Array.isArray(rows) ? rows : []);
      }).catch(() => { if (live && current === revision) setExtensions([]); });
    };
    refresh();
    window.addEventListener(drawerBundlesChanged, refresh);
    return () => { live = false; window.removeEventListener(drawerBundlesChanged, refresh); };
  }, [enabled]);
  return enabled ? extensions : [];
}
