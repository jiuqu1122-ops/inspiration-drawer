import { beforeEach, expect, it, vi } from 'vitest';
import { useChatBrowserPreview, type WorkbenchBrowserWindow } from './useChatBrowserPreview';
import { reduceBrowserWindow } from './chatBrowserWindow';

// Simulate a session switch in the same mounted host, with no rerender after layout.
const hooks = vi.hoisted(() => ({ refs: [] as { current: unknown }[], cursor: 0, commit: () => {} }));
vi.mock('react', () => ({
  useRef(initial: unknown) { return hooks.refs[hooks.cursor++] ??= { current: initial }; },
  useLayoutEffect(callback: () => void) { hooks.commit = callback; },
  useCallback(callback: unknown) { return callback; },
  useState() { return [undefined, vi.fn()]; },
}));

beforeEach(() => { hooks.refs = []; });

it('opens the newly committed session once and discards pending and stale requests from the previous one', () => {
  const render = (id: string) => {
    hooks.cursor = 0;
    return useChatBrowserPreview(id, true, 'drawer');
  };
  const showDock = vi.fn();
  const previous = render('before');
  hooks.commit();
  previous.openDock('https://example.org/old', 'before', showDock);
  const current = render('after');
  const url = 'http://localhost:8080/preview';
  expect(current.openDock(url, 'after', showDock)).toBe(false);
  hooks.commit();
  expect(previous.openDock(url, 'before', showDock)).toBe(false);
  const panel = { openUrl: vi.fn(), getVisibleUrl: vi.fn(), readVisibleStructure: vi.fn() };
  current.attachDock(panel);
  expect(panel.openUrl).not.toHaveBeenCalled();
  expect(current.openDock(url, 'after', showDock)).toBe(true);
  expect(panel.openUrl).toHaveBeenCalledExactlyOnceWith(url);
});

it('restores without replaying the start page or original URL, but honors explicit bookmarks and close', () => {
  for (const url of [undefined, 'https://example.org/first']) {
    const opened = reduceBrowserWindow(undefined, { type: 'open', url });
    const hidden = reduceBrowserWindow(opened, { type: 'minimize' });
    expect(hidden?.minimized).toBe(true);
    expect(reduceBrowserWindow(hidden, { type: 'minimize' })).toBe(hidden);
    const restored = reduceBrowserWindow(hidden, { type: 'open' });
    expect(restored?.minimized).toBe(false);
    expect(restored?.request).toBe(opened?.request);
    const bookmark = reduceBrowserWindow(hidden, { type: 'open', url: 'https://example.org/next' });
    expect(bookmark?.request.url).toBe('https://example.org/next');
    expect(reduceBrowserWindow(bookmark, { type: 'close' })).toBeUndefined();
  }
});

it('keeps the rail guest mounted across pages and sessions without exposing a hidden or unrelated tab to chat', async () => {
  const url = 'https://example.org/edited';
  const panel = { openUrl: vi.fn(), getVisibleUrl: vi.fn(() => url), readVisibleStructure: vi.fn(async () => 'page') };
  const launcher: WorkbenchBrowserWindow = {
    request: { url }, target: {} as HTMLElement, minimized: false, origin: 'drawer',
    preview: { current: panel },
    onMinimize: vi.fn(), onClose: vi.fn(),
  };
  const render = (id: string, minimized: boolean, visible = true) => {
    hooks.cursor = 0;
    const preview = useChatBrowserPreview(id, visible, 'drawer', { window: { ...launcher, minimized } });
    hooks.commit();
    return preview;
  };
  const original = render('original', false);
  expect(original.getVisibleUrl()).toBe(url);
  original.openDock('https://example.org/dock', 'original', vi.fn());
  expect(launcher.onMinimize).toHaveBeenCalledTimes(1);
  expect(render('original', true).getVisibleUrl()).toBeUndefined();
  expect(await render('original', true, false).readVisibleStructure(url)).toBeUndefined();
  expect(render('original', false).getVisibleUrl()).toBe(url);
  render('other', false);
  expect(launcher.onMinimize).toHaveBeenCalledTimes(2);
  expect(await render('other', false).readVisibleStructure(url)).toBeUndefined();
  expect(panel.readVisibleStructure).not.toHaveBeenCalled();
  expect(launcher.onClose).not.toHaveBeenCalled();
});

it('routes canvas and drawer side-chat opens to the same persistent window', () => {
  const url = 'https://example.org/article';
  const openBrowser = vi.fn();
  for (const origin of ['canvas', 'drawer'] as const) {
    hooks.cursor = 0;
    const preview = useChatBrowserPreview('id', true, origin, { openBrowser });
    hooks.commit();
    preview.open(url, 'id');
    expect(openBrowser).toHaveBeenCalledWith(url, origin);
  }
});
