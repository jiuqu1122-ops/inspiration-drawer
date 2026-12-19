import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePluginSurfaceSelection, useWorkbenchPluginCatalog } from './WorkbenchPluginWorkspace';

const h = vi.hoisted(() => ({ invoke: vi.fn(), open: () => Promise.resolve<unknown>({ opened: true }), catalog: () => Promise.resolve<unknown>(null) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: h.invoke, isTauri: () => true }));
vi.mock('../drawerVisualStyle', () => ({ useDrawerVisualStyle: () => ({}), syncWorkbenchPluginThemes: vi.fn() }));
vi.mock('./WorkbenchHarnessSettings', () => ({ WorkbenchHarnessSettings: () => null, requestWorkbenchBundleRemoval: vi.fn() }));

let root: Root | undefined;
let latest: ReturnType<typeof useWorkbenchPluginCatalog>;
function Probe() { latest = useWorkbenchPluginCatalog(true, false); return null; }
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

beforeEach(() => {
  vi.useFakeTimers();
  h.open = () => Promise.resolve({ opened: true }); h.catalog = () => Promise.resolve(null);
  h.invoke.mockReset();
  h.invoke.mockImplementation((command: string, args?: { request?: { operation?: string } }) => {
    if (command === 'workbench_plugin_surface') return Promise.resolve();
    if (args?.request?.operation === 'plugin_ui_open') return h.open();
    if (args?.request?.operation === 'plugin_ui_catalog') return h.catalog();
    throw new Error(`Unexpected IPC ${command}`);
  });
  const win = Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, setTimeout, clearTimeout,
    requestIdleCallback: (callback: () => void) => setTimeout(callback, 0), cancelIdleCallback: clearTimeout });
  const doc = Object.assign(new EventTarget(), { nodeType: 9, defaultView: win, activeElement: null });
  Object.assign(win, { document: doc });
  vi.stubGlobal('window', win); vi.stubGlobal('document', doc); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', nodeName: 'DIV', ownerDocument: doc, namespaceURI: 'http://www.w3.org/1999/xhtml' });
  root = createRoot(container as unknown as HTMLElement);
});
afterEach(async () => {
  await act(async () => { root?.unmount(); }); root = undefined;
  await advance(31_000); // Let the serialized native surface lifetime drain after unmount.
  vi.useRealTimers(); vi.unstubAllGlobals();
});
const mount = async () => { await act(async () => { root!.render(createElement(Probe)); }); await advance(0); };

describe('native settings selection', () => {
  const id = 'dsh-settings:figma-mcp';
  const closed = vi.fn();
  function Selection({ wanted, selected }: { wanted: string; selected: string | null }) {
    usePluginSurfaceSelection(wanted, selected, closed);
    return null;
  }
  const update = async (wanted: string, selected: string | null) => {
    await act(async () => { root!.render(createElement(Selection, { wanted, selected })); });
  };
  beforeEach(() => { closed.mockReset(); });

  it('selects the exact settings id once, then honors the confirmed guest close', async () => {
    await update(id, null);
    expect(closed).not.toHaveBeenCalled();
    expect(h.invoke).toHaveBeenCalledWith('workbench_plugin_surface', { request: { operation: 'select', id } });
    await update(id, id);
    await update(id, null);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(h.invoke).toHaveBeenCalledTimes(1);
  });

  it('does not treat a normal panel change or another section opening as a close', async () => {
    await update(id, id);
    await update('dsh-settings:second', null);
    await update('images', 'images');
    await update('images', null);
    expect(closed).not.toHaveBeenCalled();
    expect(h.invoke.mock.calls.map(([, args]) => args.request.id)).toEqual(['dsh-settings:second', 'images']);
  });
});

describe('native plugin catalog loading boundaries', () => {
  it('shows a startup timeout but keeps retry behind the actual Native open and close', async () => {
    const hanging = deferred<unknown>(); h.open = () => hanging.promise;
    await mount(); expect(latest.catalog).toBeNull();
    await advance(30_000); expect(latest.error).toContain('插件界面启动超时');
    h.open = () => Promise.resolve({ opened: true });
    h.catalog = () => Promise.resolve({ entries: [{ id: 'local', title: '本地插件' }], selected: null });
    await act(async () => { latest.retry(); }); await advance(0);
    expect(h.invoke.mock.calls.filter(([, args]) => args?.request?.operation === 'plugin_ui_open')).toHaveLength(1);
    expect(h.invoke.mock.calls.some(([command]) => command === 'workbench_plugin_surface')).toBe(false);
    await act(async () => { hanging.resolve({ opened: true }); }); await advance(0);
    const operations = h.invoke.mock.calls.map(([command, args]) => command === 'workbench_plugin_surface' ? 'close' : args?.request?.operation);
    expect(operations.slice(0, 3)).toEqual(['plugin_ui_open', 'close', 'plugin_ui_open']);
    expect(latest.error).toBe(''); expect(latest.catalog?.entries[0].id).toBe('local');
  });

  it('bounds an unanswered catalog poll and ignores its stale reply after retry', async () => {
    const hanging = deferred<unknown>(); h.catalog = () => hanging.promise;
    await mount(); await advance(10_000); expect(latest.error).toContain('插件列表读取超时');
    h.catalog = () => Promise.resolve({ entries: [], selected: null });
    await act(async () => { latest.retry(); }); await advance(0);
    expect(latest.catalog?.entries).toEqual([]); expect(latest.error).toBe('');
    await act(async () => { hanging.resolve({ entries: [{ id: 'stale', title: '旧回复' }], selected: 'stale' }); });
    expect(latest.catalog?.entries).toEqual([]);
  });

  it.each([12_000, 31_000])('accepts a late valid catalog in the same generation after %i ms', async delay => {
    const hanging = deferred<unknown>(); h.catalog = () => hanging.promise;
    await mount(); await advance(delay); expect(latest.error).toContain('插件列表'); expect(latest.error).toContain('超时');
    expect(h.invoke.mock.calls.filter(([, args]) => args?.request?.operation === 'plugin_ui_catalog')).toHaveLength(1);
    await act(async () => { hanging.resolve({ entries: [{ id: 'late', title: '稍晚到达' }], selected: null }); });
    expect(latest.error).toBe(''); expect(latest.catalog?.entries[0].id).toBe('late');
  });

  it('accepts a late real open in the same generation without orphaning its surface', async () => {
    const hanging = deferred<unknown>(); h.open = () => hanging.promise;
    h.catalog = () => Promise.resolve({ entries: [], selected: null });
    await mount(); await advance(31_000); expect(latest.error).toContain('插件界面启动超时');
    await act(async () => { hanging.resolve({ opened: true }); });
    expect(latest.error).toBe(''); expect(latest.catalog?.entries).toEqual([]);
  });

  it('expires repeated null reports on an independent deadline and stops polling', async () => {
    await mount(); await advance(30_000);
    expect(latest.error).toContain('插件列表加载超时');
    const polls = h.invoke.mock.calls.filter(([, args]) => args?.request?.operation === 'plugin_ui_catalog').length;
    await advance(10_000);
    expect(h.invoke.mock.calls.filter(([, args]) => args?.request?.operation === 'plugin_ui_catalog')).toHaveLength(polls);
  });

  it('accepts a real empty local catalog without waiting for any marketplace request', async () => {
    h.catalog = () => Promise.resolve({ entries: [], selected: null });
    await mount(); expect(latest.catalog).toEqual({ entries: [], selected: null }); expect(latest.error).toBe('');
    expect(h.invoke.mock.calls.some(([, args]) => args?.request?.operation?.startsWith('plugin_market_'))).toBe(false);
    await advance(30_000); expect(latest.error).toBe('');
  });
});
