import { afterEach, expect, it, vi } from 'vitest';
import { runSettingsEffect08 } from './settingsEffects';

afterEach(() => vi.unstubAllGlobals());

it('keeps settings open for its floating menu and dismisses settings for other surfaces', () => {
  const add = vi.fn();
  const remove = vi.fn();
  const setShowSettings = vi.fn();
  vi.stubGlobal('document', { addEventListener: add, removeEventListener: remove });
  const cleanup = runSettingsEffect08({ setShowSettings, showSettings: true });
  const [name, onPointerDown, capture] = add.mock.calls[0];
  expect([name, capture]).toEqual(['pointerdown', true]);
  const click = (attribute: string) => onPointerDown({ target: {
    closest: (selector: string) => selector.includes(`[${attribute}="true"]`) ? {} : null,
  } });
  click('data-drawer-settings-panel');
  click('data-drawer-settings-toggle');
  click('data-drawer-settings-portal');
  expect(setShowSettings).not.toHaveBeenCalled();
  click('data-rounded-select-menu');
  expect(setShowSettings).toHaveBeenCalledExactlyOnceWith(false);
  cleanup?.();
  expect(remove).toHaveBeenCalledExactlyOnceWith(name, onPointerDown, capture);
});
