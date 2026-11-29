import { describe, expect, it, vi } from 'vitest';
import { visibleBrowserBounds } from './ChatBrowserPage';

function surface(left: number, right: number) {
  const floating = {};
  const resizeHandle = { parentElement: floating, hasAttribute: (name: string) => name === 'data-browser-resize' };
  const overlay = { parentElement: null };
  const hitTest = vi.fn();
  const element = {
    ownerDocument: { documentElement: { clientWidth: 800, clientHeight: 600 }, elementsFromPoint: hitTest },
    closest: () => floating,
    getBoundingClientRect: () => ({ left, top: 40, right, bottom: 440 }),
    contains: (other: unknown) => other === element,
  };
  return { element: element as unknown as HTMLElement, resizeHandle, overlay, hitTest };
}

describe('floating browser guest bounds', () => {
  it.each([[-0.4, 350, 0, 350], [450, 800.4, 450, 350]])('places the guest inside the viewport at either edge', (left, right, x, width) => {
    const { element, hitTest, resizeHandle } = surface(left, right);
    // The floating window's own drag handles can cover a corner of the guest.
    hitTest.mockReturnValue([resizeHandle, element]);
    expect(visibleBrowserBounds(element)).toEqual({ x, y: 40, width, height: 400 });
    expect(hitTest.mock.calls.every(([point]) => point >= 0 && point < 800)).toBe(true);
  });

  it('keeps the native guest hidden when a separate overlay covers it', () => {
    const { element, hitTest, resizeHandle, overlay } = surface(0, 350);
    hitTest.mockReturnValue([resizeHandle, overlay, element]);
    expect(visibleBrowserBounds(element)).toBeNull();
  });
});
