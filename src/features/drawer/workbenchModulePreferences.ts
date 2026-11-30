import type { NativePluginExtension } from './drawerNativeExtensions';
import type { WorkbenchPluginEntry } from './components/WorkbenchPluginWorkspace';

export const workbenchModuleLabels = { canvas: '画布', drawer: '抽屉', notes: '便签', calendar: '日程' } as const;
export type ModuleSlot = keyof typeof workbenchModuleLabels;
export const moduleSlots = Object.keys(workbenchModuleLabels) as ModuleSlot[];

export type ModuleSelection = 'builtin' | 'off' | { bundle: string; panel: string };
export type ModuleLayout = { order: ModuleSlot[]; selections: Partial<Record<ModuleSlot, ModuleSelection>> };
export type ModuleProvider = { bundle: string; entry: WorkbenchPluginEntry };
export type ModuleProviders = Record<ModuleSlot, ModuleProvider[]>;

export function isModuleSlot(id: string): id is ModuleSlot {
  return Object.prototype.hasOwnProperty.call(workbenchModuleLabels, id);
}

export function defaultModuleLayout(): ModuleLayout {
  return { order: [...moduleSlots], selections: {} };
}

export function moduleStorageKey(path: string) {
  const normalized = /^(?:[a-z]:[\\/]|\\\\)/i.test(path)
    ? path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    : path.replace(/\/+$/, '') || path;
  return 'drawer_workbench_modules_v1:' + normalized;
}

export function readModuleLayout(path: string): ModuleLayout {
  try {
    const saved = JSON.parse(localStorage.getItem(moduleStorageKey(path)) ?? 'null');
    if (!saved || !Array.isArray(saved.order)) return defaultModuleLayout();
    const order = [...new Set<ModuleSlot>(saved.order.filter((id: unknown) => typeof id === 'string' && isModuleSlot(id)))];
    const selections: ModuleLayout['selections'] = {};
    for (const id of moduleSlots) {
      const value = saved.selections?.[id];
      if (value === 'builtin' || value === 'off') selections[id] = value;
      else if (value && typeof value.bundle === 'string' && typeof value.panel === 'string') {
        selections[id] = { bundle: value.bundle, panel: value.panel };
      }
    }
    return { order: [...order, ...moduleSlots.filter(id => !order.includes(id))], selections };
  } catch { return defaultModuleLayout(); }
}

export function collectModuleProviders(extensions: readonly NativePluginExtension[], panels: readonly WorkbenchPluginEntry[]): ModuleProviders {
  const providers: ModuleProviders = { canvas: [], drawer: [], notes: [], calendar: [] };
  for (const extension of extensions) {
    for (const definition of extension.workbenchModules ?? []) {
      if (!isModuleSlot(definition.module)) continue;
      const panel = panels.find(item => item.id === definition.panel && (item.module
        ? item.module === extension.name || extension.modules?.includes(item.module)
        : item.id === 'drawer-authored-' + extension.name || extension.modules?.includes(item.id)));
      if (panel) providers[definition.module].push({ bundle: extension.name, entry: panel });
    }
  }
  for (const options of Object.values(providers)) {
    options.sort((a, b) => a.entry.title.localeCompare(b.entry.title, 'zh-CN') || a.bundle.localeCompare(b.bundle));
  }
  return providers;
}

export function resolveModuleSelection(selection: ModuleSelection | undefined, providers: ModuleProvider[]) {
  if (!selection || selection === 'builtin') return 'builtin';
  if (selection === 'off') return 'off';
  return providers.find(provider => provider.bundle === selection.bundle && provider.entry.id === selection.panel) ?? 'builtin';
}
