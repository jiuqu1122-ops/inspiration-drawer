import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppFontSizeProvider } from '../../preferences/AppFontSizeContext';
import { collectModuleProviders, moduleStorageKey, resolveModuleSelection, readModuleLayout } from '../workbenchModulePreferences';
import { DrawerShell } from './DrawerShell';
import { railPopoverPosition } from './WorkbenchAccountMenu';
import { pluginUsageExcerpt } from './WorkbenchPluginDiscover';
import { WorkbenchDshSettings } from './WorkbenchDshSettings';
import { resolveWorkbenchSettingsSection, WorkbenchSettings } from './WorkbenchSettings';
import { removableBundleForPanel, visiblePluginBounds, WorkbenchPluginList, WorkbenchPluginWorkspace } from './WorkbenchPluginWorkspace';

vi.mock('./DrawerInteractionOverlays', () => ({ DrawerInteractionOverlays: () => null }));

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => 'true' });
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {}, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('navigator', { userAgent: 'Windows' });
});
afterEach(() => vi.unstubAllGlobals());

it('shows the README usage section without rendering remote content or adjacent sections', () => {
  expect(pluginUsageExcerpt('# Plugin\n## 安装\n安装命令\n## 使用方法\n1. 打开 **右栏**。\n2. 点击 [调试面板](https://example.com)。\n![remote](https://example.com/track.png)\n## 更新记录\n修复布局。'))
    .toBe('1. 打开 右栏。\n2. 点击 调试面板。');
  expect(pluginUsageExcerpt('# Plugin\n```markdown\n## Usage\nnot a real heading\n```\n## Install\ninstall instructions')).toBe('');
});

function renderDrawer(pluginsOpen: boolean, isMainWorkbenchActive = true, overrides = {}) {
  return renderToStaticMarkup(
    <AppFontSizeProvider>
      <DrawerShell
        assetStorageMode="json"
        openCanvasById={async () => false}
        scope={{ drawerAiAnalysisSummary: { total: 0 }, creditRedemptionCode: '', snipMode: { active: false }, isOpen: true, isMainWorkbenchActive, ...overrides }}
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

describe('chat history sidebar', () => {
  it.each([null, 'false', 'true'])('starts docked independently of the saved sidebar preference (%s)', saved => {
    vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'drawer_workbench_sidebar_open' ? saved : null });
    const html = renderDrawer(false);
    expect(html).toMatch(/class="workbench-titlebar__toggle"[^>]*aria-label="折叠侧栏"[^>]*aria-expanded="true"/u);
    expect(html).toMatch(/id="workbench-panel"[^>]*data-docked="true" data-panel="chat"/u);
    expect(html).toContain('class="workbench-panel__chat"');
  });
});

describe('workbench window opacity', () => {
  it.each([true, false])('keeps the shell opaque behind login (workbench=%s)', workbench => {
    const html = renderDrawer(false, workbench, { isLicenseGateActive: true });
    const shell = html.match(/<div data-drawer-shell="true"[^>]*>/)?.[0];
    expect(shell).toMatch(/opacity:1[;"]/);
    expect(shell).toContain('pointer-events:none');
  });

  it('hides the unlocked workbench while taking a screenshot', () => {
    const html = renderDrawer(false, true, { isLicenseGateActive: false, snipMode: { active: true } });
    expect(html).toMatch(/<div data-drawer-shell="true"[^>]*opacity:0[;"]/);
  });
});

describe('enterprise settings and wallet', () => {
  const wallet = { availableCredits: '100' };
  const settings = (enterprise?: object) => renderDrawer(false, true, {
    showSettings: true, activeSettingCategory: 'license', cloudAccount: { wallet, enterprise },
  });
  it('offers a management dialog in account settings only for owners', () => {
    const owner = settings({ userId: 'owner', owner: { name: '设计部' }, memberships: [] });
    expect(owner).toMatch(/<h3>账户<\/h3>.*?aria-haspopup="dialog".*?企业管理<\/button>/u);
    expect(owner).not.toContain('data-low-balance');
    expect(settings()).not.toMatch(/企业管理|企业额度与/u);
  });
  it('shows members the credit dialog and marks the active enterprise wallet', () => {
    const member = settings({ userId: 'user', username: 'studio.user', selectedMemberId: 'member',
      memberships: [{ id: 'member', joined: true, name: '设计部', availableCredits: '99' }] });
    expect(member).toMatch(/<h3>账户<\/h3>.*?aria-haspopup="dialog".*?企业额度与明细<\/button>/u);
    expect(member).not.toContain('企业管理');
    expect(member.match(/data-low-balance="true"/g)).toHaveLength(1);
  });
});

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
  it('opens GitHub account settings from integrations', () => {
    const html = renderToStaticMarkup(<WorkbenchSettings active={resolveWorkbenchSettingsSection('github')} onClose={vi.fn()} onChange={vi.fn()}>{null}</WorkbenchSettings>);
    expect(html).toMatch(/<h3>集成<\/h3>.*?aria-current="page".*?GitHub 连接<\/button>/u);
    expect(html).toContain('aria-label="GitHub 账号"');
  });
  const figma = { id: 'dsh-settings:figma-mcp', title: 'DSH Figma MCP · 设置', module: 'dsh-figma-mcp' };
  const images = { id: 'images', title: '图片面板' };

  it('groups settings separately while preserving normal panels, selection and bundle identity', () => {
    const html = renderToStaticMarkup(<WorkbenchPluginList
      catalog={{ entries: [figma, images], selected: figma.id }} error="" retry={vi.fn()} selected={figma.id}
      pinned={[figma.id]} onTogglePin={vi.fn()} onSelect={vi.fn()} />);
    expect(html).toMatch(/图片面板.*<section[^>]*aria-label="DSH 设置".*title="DSH Figma MCP · 设置"[^>]*aria-current="page"/u);
    expect(html.match(/<span>DSH Figma MCP · 设置<\/span>/gu)).toHaveLength(1);
    const bundle = { name: figma.module, installed: true, enabled: true, removable: true, official: false };
    expect(removableBundleForPanel(figma, [bundle])).toBe(bundle);
  });

  it('surfaces active settings before the marketplace in both settings and plugin management', () => {
    const panels = { entries: [images, figma], error: '', retry: vi.fn(), open: vi.fn() };
    for (const page of [
      <WorkbenchSettings key="app" active={resolveWorkbenchSettingsSection('harness-plugins')} onClose={vi.fn()} onChange={vi.fn()}>{null}</WorkbenchSettings>,
      <WorkbenchPluginWorkspace key="plugins" entry={undefined} activeId={null} obscured={false} onCloseSettings={vi.fn()} />,
    ]) {
      const html = renderToStaticMarkup(<WorkbenchDshSettings.Provider value={panels}>{page}</WorkbenchDshSettings.Provider>);
      expect(html).toMatch(/aria-label="DSH 设置".*DSH Figma MCP · 设置.*插件商城.*已安装/u);
      expect(html).not.toContain('图片面板');
    }
  });

  it('keeps plugin management available when the native settings catalog fails or has no sections', () => {
    for (const error of ['', '插件界面启动超时']) {
      const html = renderToStaticMarkup(<WorkbenchDshSettings.Provider value={{ entries: [images], error, open: vi.fn(), retry: vi.fn() }}>
        <WorkbenchPluginWorkspace entry={undefined} activeId={null} obscured={false} onCloseSettings={vi.fn()} />
      </WorkbenchDshSettings.Provider>);
      expect(html).toContain('插件商城');
      if (error) expect(html).toMatch(/插件界面启动超时.*重试/u);
      else expect(html).not.toContain('DSH 设置');
    }
  });

  it('offers a way back even with a collapsed sidebar while the settings view is opening', () => {
    const html = renderToStaticMarkup(<WorkbenchPluginWorkspace entry={figma} activeId={null} obscured={false} onCloseSettings={vi.fn()} />);
    expect(html).toMatch(/插件管理<\/button>.*正在打开DSH Figma MCP · 设置/u);
  });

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
