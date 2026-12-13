import { uiPreferences } from '../../utils/uiPreferences';
import { useLayoutEffect, useMemo, useSyncExternalStore, type CSSProperties } from 'react';
import { ToolInputIssue } from '../toolInputIssue';

export const themeTargets = { workspace: '整个工作台', chat: '聊天', sidebar: '侧栏', notes: '原生便签' } as const;
const paletteKeys = ['background', 'surface', 'text', 'muted', 'border', 'accent', 'onAccent'] as const;
export type ThemeTarget = keyof typeof themeTargets;
type ThemePalette = Record<typeof paletteKeys[number], string>;
const layoutBounds = { chatWidth: [520, 1040], sidebarWidth: [218, 360] } as const;
type ThemeLayout = Partial<Record<keyof typeof layoutBounds, number>>;
const textures = ['plain', 'paper', 'grid'] as const;
export type DrawerTheme = { name: string; targets: ThemeTarget[]; light: ThemePalette; dark: ThemePalette;
  layout?: ThemeLayout; texture?: typeof textures[number] };
type SavedTheme = DrawerTheme & { id: string; pluginId?: string; colorScheme?: 'light' | 'dark' };
type ThemeLibrary = { activeId: string; themes: SavedTheme[]; pluginThemes: SavedTheme[]; previousNativeId: string };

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

export const themeLayoutSchema = {
  type: 'object', additionalProperties: false, minProperties: 1,
  properties: Object.fromEntries(Object.entries(layoutBounds).map(([key, [minimum, maximum]]) =>
    [key, { type: 'integer', minimum, maximum }])),
};
export const themeTextureSchema = { type: 'string', enum: textures };
export const themeTextureLabels = { plain: '纯色', paper: '纸面细纹', grid: '网格' };

function luminance(hex: string) {
  const channels = [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16) / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(color: string, background: string) {
  const a = luminance(color), b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function parsePalette(input: unknown, label: string): ThemePalette {
  const value = asRecord(input);
  if (!value || Object.keys(value).length !== paletteKeys.length
    || !paletteKeys.every(key => typeof value[key] === 'string' && hexColor.test(value[key]))) {
    throw new ToolInputIssue(`${label}配色需要七个六位十六进制颜色。`);
  }
  const palette = Object.fromEntries(paletteKeys.map(key => [key, String(value[key]).toLowerCase()])) as ThemePalette;
  const readable = (color: string, background: string, minimum: number) => contrast(color, background) >= minimum;
  if (![palette.background, palette.surface].every(background => readable(palette.text, background, 4.5)
    && readable(palette.muted, background, 4.5) && readable(palette.accent, background, 3))
    || !readable(palette.onAccent, palette.accent, 4.5)) {
    throw new ToolInputIssue(`${label}配色的文字或强调色对比度不足，请提高前景和底色之间的对比度。`);
  }
  return palette;
}

export function parseDrawerTheme(input: unknown): DrawerTheme {
  const draft = asRecord(input);
  if (!draft || Object.keys(draft).some(key => !['name', 'targets', 'light', 'dark', 'layout', 'texture'].includes(key))) {
    throw new ToolInputIssue('原生主题可设置名称、界面、浅色和深色配色、布局宽度及内置纹理。');
  }
  const { name, targets, light, dark } = draft;
  if (typeof name !== 'string' || !name.trim() || name.length > 44 || /[\x00-\x1f\x7f]/.test(name)
    || !Array.isArray(targets) || !targets.length || new Set(targets).size !== targets.length
    || !targets.every(target => typeof target === 'string' && Object.prototype.hasOwnProperty.call(themeTargets, target))) {
    throw new ToolInputIssue('请提供主题名称，并选择整个工作台或要单独调整的界面。');
  }
  const covers = (target: ThemeTarget) => targets.includes('workspace') || targets.includes(target);
  const layout = asRecord(draft.layout);
  if (draft.layout !== undefined && (!layout || !Object.keys(layout).length || Object.entries(layout).some(([key, value]) => {
    const limit = Object.prototype.hasOwnProperty.call(layoutBounds, key) ? layoutBounds[key as keyof ThemeLayout] : undefined;
    return !limit || typeof value !== 'number' || !Number.isInteger(value) || value < limit[0] || value > limit[1];
  }))) throw new ToolInputIssue('聊天宽度须在 520～1040，侧栏宽度须在 218～360。');
  if ((layout?.chatWidth !== undefined && !covers('chat')) || (layout?.sidebarWidth !== undefined && !covers('sidebar'))) {
    throw new ToolInputIssue('请选中聊天或侧栏，才能设置对应宽度。');
  }
  const texture = textures.find(option => option === draft.texture);
  if (draft.texture !== undefined && (!texture || !covers('chat'))) throw new ToolInputIssue('聊天背景可选纯色、纸面细纹或网格。');
  return { name: name.trim(), targets: targets as ThemeTarget[], light: parsePalette(light, '浅色'), dark: parsePalette(dark, '深色'),
    ...(layout && { layout: layout as ThemeLayout }), ...(texture && { texture }) };
}

const defaultPluginPalettes: Record<'light' | 'dark', ThemePalette> = {
  light: { background: '#f6f6f6', surface: '#ffffff', text: '#262626', muted: '#5a5a5a', border: '#d5d5d5', accent: '#424242', onAccent: '#ffffff' },
  dark: { background: '#161616', surface: '#202020', text: '#ededed', muted: '#b0b0b0', border: '#414141', accent: '#dedede', onAccent: '#161616' },
};

export function mapWorkbenchPluginTheme(input: unknown): SavedTheme | undefined {
  const { id, colorScheme, colors } = asRecord(input) ?? {};
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_.:-]{0,95}$/i.test(id)
    || (colorScheme !== 'light' && colorScheme !== 'dark')) return;
  const source = asRecord(colors);
  if (typeof source?.background !== 'string' || !hexColor.test(source.background)) return;
  const palette = { ...defaultPluginPalettes[colorScheme] };
  for (const key of paletteKeys) {
    const value = source[key];
    if (typeof value === 'string' && hexColor.test(value)) palette[key] = value.toLowerCase();
  }
  const backgrounds = [palette.background, palette.surface];
  const readable = (color: string, minimum: number) => backgrounds.every(background => contrast(color, background) >= minimum);
  const fallback = (background: string) => contrast('#000000', background) >= contrast('#ffffff', background) ? '#000000' : '#ffffff';
  if (!readable(palette.text, 4.5)) {
    palette.text = fallback(palette.background);
    if (!readable(palette.text, 4.5)) palette.surface = palette.background;
  }
  if (!readable(palette.muted, 4.5)) palette.muted = palette.text;
  if (!readable(palette.accent, 3)) palette.accent = palette.text;
  if (contrast(palette.onAccent, palette.accent) < 4.5) palette.onAccent = fallback(palette.accent);
  return {
    id: 'dsh:' + id, pluginId: id, colorScheme, name: id.slice(0, 44), targets: ['workspace'],
    ...defaultPluginPalettes, [colorScheme]: palette,
  };
}

const emptyLibrary: ThemeLibrary = { activeId: '', themes: [], pluginThemes: [], previousNativeId: '' };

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
    const pluginThemes = Array.isArray(saved?.pluginThemes) ? saved.pluginThemes.slice(0, 48).flatMap(entry => {
      const { pluginId, colorScheme } = asRecord(entry) ?? {};
      if (colorScheme !== 'dark' && colorScheme !== 'light') return [];
      const theme = mapWorkbenchPluginTheme({ id: pluginId, colorScheme, colors: entry[colorScheme] });
      return theme ? [theme] : [];
    }) : [];
    const previousNativeId = themes.find(theme => theme.id === saved?.previousNativeId)?.id ?? '';
    const activeId = [...themes, ...pluginThemes].find(theme => theme.id === saved?.activeId)?.id ?? '';
    return { themes, pluginThemes, activeId, previousNativeId };
  } catch { return emptyLibrary; }
}

const read = () => uiPreferences.getItem(storageKey) ?? '';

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
    const themes = [...library.themes, ...library.pluginThemes];
    return { ...library, themes, activeTheme: themes.find(theme => theme.id === library.activeId) };
  }, [raw]);
}

export function setDrawerVisualStyle(id: string) {
  const library = readLibrary(read());
  if (id && ![...library.themes, ...library.pluginThemes].some(theme => theme.id === id)) return;
  const previousNativeId = id.startsWith('dsh:')
    ? library.activeId.startsWith('dsh:') ? library.previousNativeId : library.activeId
    : '';
  write({ ...library, activeId: id, previousNativeId });
}

export function syncWorkbenchPluginThemes(reports: unknown) {
  const pluginThemes: SavedTheme[] = [];
  if (Array.isArray(reports)) {
    const ids = new Set();
    for (const report of reports.slice(0, 48)) {
      const theme = mapWorkbenchPluginTheme(report);
      if (!theme || ids.has(theme.id)) continue;
      ids.add(theme.id);
      pluginThemes.push(theme);
    }
  }
  const library = readLibrary(read());
  if (JSON.stringify(pluginThemes) === JSON.stringify(library.pluginThemes)) return;
  const isRemoved = library.activeId.startsWith('dsh:') && !pluginThemes.some(theme => theme.id === library.activeId);
  write({
    ...library, pluginThemes,
    activeId: isRemoved ? library.previousNativeId : library.activeId,
    previousNativeId: isRemoved ? '' : library.previousNativeId,
  });
}

export function applyDrawerTheme(input: DrawerTheme) {
  const theme = parseDrawerTheme(input);
  const library = readLibrary(read());
  const existing = library.themes.find(({ id: _id, ...saved }) => JSON.stringify(saved) === JSON.stringify(theme));
  if (existing) { write({ ...library, activeId: existing.id }); return existing; }
  if (library.themes.length >= maxThemes) throw new Error(`已保存 ${maxThemes} 个主题。请在外观设置中删除一个主题再试。`);
  const saved = { ...theme, id: crypto.randomUUID() };
  write({ ...library, activeId: saved.id, themes: [...library.themes, saved] });
  return saved;
}

export function removeDrawerTheme(id: string) {
  const library = readLibrary(read());
  write({ ...library, activeId: library.activeId === id ? '' : library.activeId, themes: library.themes.filter(theme => theme.id !== id) });
}

export function drawerThemeVariables(theme: DrawerTheme | undefined, dark: boolean): CSSProperties {
  if (!theme) return {};
  const palette = dark ? theme.dark : theme.light;
  const variables = Object.fromEntries(Object.entries(palette).map(([key, value]) => [`--drawer-theme-${key}`, value]));
  if (theme.layout?.chatWidth) variables['--drawer-theme-chat-width'] = `${theme.layout.chatWidth}px`;
  if (theme.layout?.sidebarWidth) variables['--drawer-theme-sidebar-width'] = `min(65vw, ${theme.layout.sidebarWidth}px)`;
  if (theme.texture === 'paper') {
    variables['--drawer-theme-chat-texture'] = 'repeating-linear-gradient(118deg, transparent 0 2px, color-mix(in srgb, currentColor 4%, transparent) 3px 4px)';
  } else if (theme.texture === 'grid') {
    const line = 'color-mix(in srgb, currentColor 6%, transparent)';
    variables['--drawer-theme-chat-texture'] = `repeating-linear-gradient(0deg, ${line} 0 1px, transparent 1px 24px), repeating-linear-gradient(90deg, ${line} 0 1px, transparent 1px 24px)`;
  }
  return variables as CSSProperties;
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
