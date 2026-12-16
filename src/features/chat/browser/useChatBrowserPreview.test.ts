import { expect, it, vi } from 'vitest';
import { useChatBrowserPreview } from './useChatBrowserPreview';

// Simulate a session switch in the same mounted host, with no rerender after layout.
const hooks = vi.hoisted(() => ({ refs: [] as { current: unknown }[], cursor: 0, commit: () => {} }));
vi.mock('react', () => ({
  useRef(initial: unknown) { return hooks.refs[hooks.cursor++] ??= { current: initial }; },
  useLayoutEffect(callback: () => void) { hooks.commit = callback; },
  useCallback(callback: unknown) { return callback; },
  useState() { return [undefined, vi.fn()]; },
}));

it('opens the newly committed session once and discards pending and stale requests from the previous one', () => {
  const render = (id: string) => {
    hooks.cursor = 0;
    return useChatBrowserPreview(id, true, { current: null });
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
