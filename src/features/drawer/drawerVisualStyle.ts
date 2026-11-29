import { useLayoutEffect, useMemo, useSyncExternalStore, type CSSProperties } from 'react';
import { ToolInputIssue } from '../toolInputIssue';

export const themeTargets = { workspace: '整个工作台', chat: '聊天', sidebar: '侧栏', notes: '原生便签' } as const;
const paletteKeys = ['background', 'surface', 'text', 'muted', 'border', 'accent', 'onAccent'] as const;
export type ThemeTarget = keyof typeof themeTargets;
type ThemePalette = Record<typeof paletteKeys[number], string>;
export type DrawerTheme = { name: string; targets: ThemeTarget[]; light: ThemePalette; dark: ThemePalette };
type SavedTheme = DrawerTheme & { id: string };
type ThemeLibrary = { activeId: string; themes: SavedTheme[] };

const storageKey = 'drawer_native_themes_v1';
const changeEvent = 'drawer-native-theme-changed';
const maxThemes = 24;
const hexColor = /^#[0-9a-f]{6}$/i;
const asRecord = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;

export const themePaletteSchema = {
  type: 'object', additionalProperties: false, required: [...paletteKeys],
  properties: Object.fromEntries(paletteKeys.map(key => [key, { type: 'string', pattern: hexColor.source.replace('a-f', 'a-fA-F') }])),
};

function luminance(hex: string) {
  const channels = [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16) / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function parsePalette(input: unknown, label: string): ThemePalette {
  const value = asRecord(input);
  if (!value || Object.keys(value).length !== paletteKeys.length
    || !paletteKeys.every(key => typeof value[key] === 'string' && hexColor.test(value[key]))) {
    throw new ToolInputIssue(`${label}配色需要七个六位十六进制颜色。`);
  }
  const palette = Object.fromEntries(paletteKeys.map(key => [key, String(value[key]).toLowerCase()])) as ThemePalette;
  const readable = (colour: string, background: string, minimum: number) => {
    const a = luminance(colour), b = luminance(background);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= minimum;
  };
  if (![palette.background, palette.surface].every(background => readable(palette.text, background, 4.5)
    && readable(palette.muted, background, 4.5) && readable(palette.accent, background, 3))
    || !readable(palette.onAccent, palette.accent, 4.5)) {
    throw new ToolInputIssue(`${label}配色的文字或强调色对比度不足，请提高前景和底色之间的对比度。`);
  }
  return palette;
}

export function parseDrawerTheme(input: unknown): DrawerTheme {
  const draft = asRecord(input);
  if (!draft || Object.keys(draft).some(key => !['name', 'targets', 'light', 'dark'].includes(key))) {
    throw new ToolInputIssue('原生主题方案只能包含名称、界面和浅色、深色配色。');
  }
  const { name, targets, light, dark } = draft;
  if (typeof name !== 'string' || !name.trim() || name.length > 44 || /[\x00-\x1f\x7f]/.test(name)
    || !Array.isArray(targets) || !targets.length || new Set(targets).size !== targets.length
    || !targets.every(target => typeof target === 'string' && Object.prototype.hasOwnProperty.call(themeTargets, target))) {
    throw new ToolInputIssue('请提供主题名称，并选择整个工作台或要单独调整的界面。');
  }
  return { name: name.trim(), targets: targets as ThemeTarget[], light: parsePalette(light, '浅色'), dark: parsePalette(dark, '深色') };
}

function readLibrary(raw: string): ThemeLibrary {
  try {
    const saved = asRecord(JSON.parse(raw));
    const themes = Array.isArray(saved?.themes) ? saved.themes.slice(0, maxThemes).flatMap(entry => {
      try {
        const { id, ...theme } = asRecord(entry) ?? {};
        if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) return [];
        const parsed = parseDrawerTheme(theme);
        // All three legacy targets meant the widest available coverage.
        if (saved?.version === undefined && ['chat', 'sidebar', 'notes'].every(target => parsed.targets.includes(target as ThemeTarget))) {
          parsed.targets = ['workspace'];
        }
        return [{ id, ...parsed }];
      } catch { return []; }
    }) : [];
    return { themes, activeId: themes.some(theme => theme.id === saved?.activeId) ? saved!.activeId as string : '' };
  } catch { return { activeId: '', themes: [] }; }
}

const read = () => localStorage.getItem(storageKey) ?? '';

function write(library: ThemeLibrary) {
  localStorage.setItem(storageKey, JSON.stringify({ version: 2, ...library }));
  window.dispatchEvent(new Event(changeEvent));
}

function subscribe(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === storageKey || event.key === null) listener();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(changeEvent, listener);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(changeEvent, listener);
  };
}

export function useDrawerVisualStyle() {
  const raw = useSyncExternalStore(subscribe, read, () => '');
  return useMemo(() => {
    const library = readLibrary(raw);
    return { ...library, activeTheme: library.themes.find(theme => theme.id === library.activeId) };
  }, [raw]);
}

export function setDrawerVisualStyle(id: string) {
  const library = readLibrary(read());
  if (id && !library.themes.some(theme => theme.id === id)) return;
  write({ ...library, activeId: id });
}

export function applyDrawerTheme(input: DrawerTheme) {
  const theme = parseDrawerTheme(input);
  const library = readLibrary(read());
  const existing = library.themes.find(({ id: _id, ...saved }) => JSON.stringify(saved) === JSON.stringify(theme));
  if (existing) { write({ ...library, activeId: existing.id }); return existing; }
  if (library.themes.length >= maxThemes) throw new Error(`已保存 ${maxThemes} 个主题。请在外观设置中删除一个主题再试。`);
  const saved = { ...theme, id: crypto.randomUUID() };
  write({ activeId: saved.id, themes: [...library.themes, saved] });
  return saved;
}

export function removeDrawerTheme(id: string) {
  const library = readLibrary(read());
  write({ activeId: library.activeId === id ? '' : library.activeId, themes: library.themes.filter(theme => theme.id !== id) });
}

export function drawerThemeVariables(theme: DrawerTheme | undefined, dark: boolean): CSSProperties {
  if (!theme) return {};
  const palette = dark ? theme.dark : theme.light;
  return Object.fromEntries(Object.entries(palette).map(([key, value]) => [`--drawer-theme-${key}`, value])) as CSSProperties;
}

export function drawerThemeCovers(theme: DrawerTheme | undefined, target: ThemeTarget) {
  return Boolean(theme?.targets.includes('workspace') || theme?.targets.includes(target));
}

export function useDrawerPortalTheme(theme: DrawerTheme | undefined, dark: boolean) {
  useLayoutEffect(() => {
    if (!theme) return;
    const root = document.documentElement;
    const variables = Object.entries(drawerThemeVariables(theme, dark));
    root.toggleAttribute('data-drawer-portal-workspace', drawerThemeCovers(theme, 'workspace'));
    root.toggleAttribute('data-drawer-portal-chat', drawerThemeCovers(theme, 'chat'));
    for (const [name, value] of variables) root.style.setProperty(name, String(value));
    return () => {
      root.removeAttribute('data-drawer-portal-workspace');
      root.removeAttribute('data-drawer-portal-chat');
      for (const [name] of variables) root.style.removeProperty(name);
    };
  }, [theme, dark]);
}
