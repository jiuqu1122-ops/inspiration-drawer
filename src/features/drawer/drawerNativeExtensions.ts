import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';

export type NativePluginEntry = { id: string; label: string; placement: 'sidebar' | 'composer' | 'menu'; prompt: string };
export type NativePluginExtension = { name: string; version: string; hasCallbacks: boolean; callbackEnabled: boolean; entries: NativePluginEntry[] };
export type NativePluginAction = { id: string; label: string; plugin: string; run: () => void };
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
