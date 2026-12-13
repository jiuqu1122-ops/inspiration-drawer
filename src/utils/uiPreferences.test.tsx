import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { AppFontSizeProvider, useAppFontSize } from '../features/preferences/AppFontSizeContext';
import { setPreferenceWarningHandler, uiPreferences } from './uiPreferences';

afterEach(() => vi.unstubAllGlobals());

it('keeps the app mounted and accepts UI changes after a quota failure', async () => {
  const warn = vi.fn();
  setPreferenceWarningHandler(warn);
  const setItem = vi.fn(() => { throw new DOMException('full', 'QuotaExceededError'); });
  vi.stubGlobal('localStorage', { getItem: () => 'small', setItem });
  const win = Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, setTimeout, clearTimeout });
  const doc = Object.assign(new EventTarget(), { nodeType: 9, defaultView: win, activeElement: null });
  Object.assign(win, { document: doc });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', nodeName: 'DIV',
    ownerDocument: doc, namespaceURI: 'http://www.w3.org/1999/xhtml' });
  const root = createRoot(container as unknown as HTMLElement);
  let font!: ReturnType<typeof useAppFontSize>;
  function Probe() { font = useAppFontSize(); return null; }
  try {
    await act(async () => root.render(<AppFontSizeProvider><Probe /></AppFontSizeProvider>));
    expect(font.appFontSize).toBe('small');
    await act(async () => font.setAppFontSize('large'));
    expect(font.appFontSize).toBe('large');
    expect(setItem).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally { await act(async () => root.unmount()); }
});

it('skips migration on an unavailable store and preserves past snapshots on serialization failure', () => {
  const setItem = vi.fn();
  const blocked = () => { throw new DOMException('blocked', 'SecurityError'); };
  vi.stubGlobal('localStorage', { getItem: blocked, setItem, removeItem: blocked });
  expect(uiPreferences.getItem('theme')).toBeNull();
  expect(uiPreferences.getItem('migration', '1')).toBe('1');
  expect(uiPreferences.removeItem('old')).toBe(false);
  const cycle: unknown[] = [];
  cycle.push(cycle);
  expect(uiPreferences.setJSON('workflows', cycle)).toBe(false);
  expect(setItem).not.toHaveBeenCalled();
  expect(uiPreferences.setJSON('workflows', ['next'])).toBe(true);
  expect(setItem).toHaveBeenCalledWith('workflows', '["next"]');
});
