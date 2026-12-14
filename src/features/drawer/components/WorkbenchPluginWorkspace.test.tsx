import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppFontSizeProvider } from '../../preferences/AppFontSizeContext';
import { collectModuleProviders, moduleStorageKey, resolveModuleSelection, readModuleLayout } from '../workbenchModulePreferences';
import { DrawerShell } from './DrawerShell';
import { railPopoverPosition } from './WorkbenchAccountMenu';
import { pluginUsageExcerpt } from './WorkbenchPluginDiscover';
import { removableBundleForPanel, visiblePluginBounds, WorkbenchPluginList } from './WorkbenchPluginWorkspace';

vi.mock('./DrawerInteractionOverlays', () => ({ DrawerInteractionOverlays: () => null }));

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => 'true' });
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  vi.stubGlobal('navigator', { userAgent: 'Windows' });
});
afterEach(() => vi.unstubAllGlobals());

it('shows the README usage section without rendering remote content or adjacent sections', () => {
  expect(pluginUsageExcerpt('# Plugin\n## 安装\n安装命令\n## 使用方法\n1. 打开 **右栏**。\n2. 点击 [调试面板](https://example.com)。\n![remote](https://example.com/track.png)\n## 更新记录\n修复布局。'))
    .toBe('1. 打开 右栏。\n2. 点击 调试面板。');
  expect(pluginUsageExcerpt('# Plugin\n```markdown\n## Usage\nnot a real heading\n```\n## Install\ninstall instructions')).toBe('');
});

function renderDrawer(pluginsOpen: boolean, isMainWorkbenchActive = true) {
  return renderToStaticMarkup(
    <AppFontSizeProvider>
      <DrawerShell
        assetStorageMode="json"
        openCanvasById={async () => false}
        scope={{ drawerAiAnalysisSummary: { total: 0 }, creditRedemptionCode: '', snipMode: { active: false }, isOpen: true, isMainWorkbenchActive }}
        canvasItemsRef={{ current: [] }}
        home={{ active: !pluginsOpen, setActive: vi.fn() }}
        pluginsOpen={pluginsOpen}
        onPluginsOpenChange={vi.fn()}
        appearance={{ theme: 'system', onThemeChange: vi.fn() }}
        onSnip={vi.fn()}
        onUpdate={vi.fn()}
        onDismissQuickTools={vi.fn()}
        onImportMaterials={vi.fn()}
      />
    </AppFontSizeProvider>,
  );
}

describe('rail menus over the native plugin window', () => {
  const trigger = { right: 49.5, top: 682, bottom: 718 };
  const menu = { offsetWidth: 210, offsetHeight: 170 };

  it('fits the full quota menu above the button in the default docked sidebar', () => {
    const { left, top } = railPopoverPosition(trigger, menu, 1024, 232);
    expect(left).toBeGreaterThanOrEqual(8);
    expect(left + menu.offsetWidth).toBeLessThan(232);
    expect(top + menu.offsetHeight).toBeLessThan(trigger.top);
  });

  it('keeps the regular placement in wide sidebars and outside plugin pages', () => {
    const regular = { left: 56.5, top: 548 };
    expect(railPopoverPosition(trigger, menu, 1024)).toEqual(regular);
    expect(railPopoverPosition(trigger, menu, 1024, 344)).toEqual(regular);
  });

  it('keeps a collapsed-rail guest visible beside a corner popover and restores its width on close', () => {
    const { left, top } = railPopoverPosition(trigger, menu, 1024, 64);
    const popup = { left, top, right: left + menu.offsetWidth, bottom: top + menu.offsetHeight };
    let open = true;
    const surface = {
      ownerDocument: { elementFromPoint: () => surface },
      contains: (target: unknown) => target === surface,
      closest: () => ({ querySelector: () => open ? { getBoundingClientRect: () => popup } : null }),
      getBoundingClientRect: () => ({ left: 64, right: 1024, y: 36, top: 36, bottom: 768, height: 732 }),
    };
    const bounds = () => visiblePluginBounds(surface as unknown as HTMLDivElement);
    const beside = bounds()!;
    expect(beside.x).toBeGreaterThan(popup.right);
    expect(beside.x + beside.width).toBe(1024);
    open = false;
    expect(bounds()).toEqual({ x: 64, y: 36, width: 960, height: 732 });
  });
});

describe('plugin workspace navigation', () => {
  it('puts CMF directly after Drawer and keeps the other sidebar items in order', () => {
    const html = renderDrawer(false);
    const navigation = html.match(/<nav[^>]*aria-label="工作台导航"[^>]*>.*?<\/nav>/u)?.[0];
    expect(Array.from(navigation?.matchAll(/data-module="([^"]+)"/gu) ?? [], match => match[1]))
      .toEqual(['chat', 'canvas', 'drawer', 'cmf', 'plugins', 'browser', 'notes', 'calendar', 'automation', 'tools']);
    expect(navigation).not.toContain('<span>插件</span>');
    expect(html).not.toContain('data-workbench-page="plugins"');
  });

  it('orders enabled native modules per workspace and leaves another workspace at its defaults', () => {
    const preferences = { order: ['notes', 'canvas', 'calendar', 'drawer'], selections: { calendar: 'off' } };
    const layouts = new Map([
      [moduleStorageKey(''), JSON.stringify(preferences)],
      [moduleStorageKey('E:/Project-A'), JSON.stringify(preferences)],
    ]);
    vi.stubGlobal('localStorage', { getItem: (key: string) => layouts.get(key) ?? null });
    const navigation = renderDrawer(false).match(/<nav[^>]*aria-label="工作台导航"[^>]*>.*?<\/nav>/u)?.[0];
    const modules = Array.from(navigation?.matchAll(/data-module="([^"]+)"/gu) ?? [], match => match[1]);
    expect(modules).not.toContain('calendar');
    expect(modules.indexOf('notes')).toBeLessThan(modules.indexOf('canvas'));
    expect(readModuleLayout('e:\\PROJECT-A\\').selections.calendar).toBe('off');
    expect(readModuleLayout('E:/Project-B').selections.calendar).toBeUndefined();
  });

  it('uses an active replacement owned by its declaring bundle and falls back after removal', () => {
    const extension = { name: 'team-calendar', version: '1.0.0', entries: [], callbackEnabled: false, hasCallbacks: false,
      workbenchModules: [{ module: 'calendar' as const, panel: 'team-calendar-panel' }] };
    const selection = { bundle: extension.name, panel: 'team-calendar-panel' };
    const entry = { id: 'team-calendar-panel', module: extension.name, title: '团队日程' };
    const good = collectModuleProviders([extension], [entry]);
    expect(resolveModuleSelection(selection, good.calendar)).toEqual({ bundle: extension.name, entry });
    const mismatched = collectModuleProviders([extension], [{ ...entry, module: 'another-plugin' }]);
    expect(resolveModuleSelection(selection, mismatched.calendar)).toBe('builtin');
    expect(resolveModuleSelection(selection, collectModuleProviders([], [entry]).calendar)).toBe('builtin');
  });

  it('opens a docked plugin list with management in the main workspace', () => {
    const html = renderDrawer(true);
    expect(html).toContain('data-workbench-page="plugins"');
    expect(html).toMatch(/data-module="plugins" aria-current="page"/u);
    expect(html).toMatch(/id="workbench-panel"[^>]*data-docked="true" data-panel="plugins"/u);
    expect(html).toContain('aria-label="插件管理"');
    expect(html).not.toContain('打开插件窗口');
    expect(html).toContain('aria-pressed="true">插件商城</button>');
    expect(html).toContain('aria-pressed="false">已安装</button>');
  });

  it('keeps compact resize handles separate from Windows workbench resizing', () => {
    expect(renderDrawer(false, false)).toContain('cursor-nwse-resize');
    for (const pluginsOpen of [false, true]) {
      const html = renderDrawer(pluginsOpen);
      expect(html).not.toContain('cursor-nwse-resize');
      expect(Array.from(html.matchAll(/class="workbench-window-resize" data-direction="([^"]+)"/gu), match => match[1]))
        .toEqual(['North', 'East', 'South', 'West', 'NorthWest', 'NorthEast', 'SouthWest', 'SouthEast']);
    }
  });

  it('offers removal only for the uniquely owned, removable installed bundle', () => {
    const entry = { id: 'custom-panel', title: '工作台', module: 'actual-module' };
    const bundle = { name: 'plugin-package', installed: true, enabled: true, removable: true, official: false,
      rows: [{ rowId: 'different-loader-id', moduleName: 'actual-module' }] };
    expect(removableBundleForPanel(entry, [bundle])).toBe(bundle);
    expect(removableBundleForPanel(entry, [{ ...bundle, removable: false }])).toBeUndefined();
    expect(removableBundleForPanel(entry, [{ ...bundle, installed: false }])).toBeUndefined();
    expect(removableBundleForPanel(entry, [bundle, { ...bundle, name: 'other' }])).toBeUndefined();
  });

  it('renders only the native catalog rows with the current panel selected', () => {
    const html = renderToStaticMarkup(<WorkbenchPluginList
      catalog={{ entries: [{ id: 'images', title: '图片' }, { id: 'third-party', title: '第三方插件' }], selected: 'images' }}
      error="" retry={vi.fn()} selected="images" onSelect={vi.fn()} />);
    expect(html).toMatch(/title="图片"[^>]*aria-current="page"[^>]*>.*<span>图片<\/span>/u);
    expect(html).toContain('<span>第三方插件</span>');
  });
});
