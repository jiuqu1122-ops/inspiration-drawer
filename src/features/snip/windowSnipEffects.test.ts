import { afterEach, describe, expect, it, vi } from 'vitest';

describe('canvas and drawer undo shortcuts', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function setup(active = true) {
    const handlers = new Set<(event: KeyboardEvent) => void>();
    vi.stubGlobal('window', {
      screen: { availWidth: 1920, availHeight: 1080 },
      addEventListener: (type: string, handler: (event: KeyboardEvent) => void) => {
        if (type === 'keydown') handlers.add(handler);
      },
      removeEventListener: (_type: string, handler: (event: KeyboardEvent) => void) => handlers.delete(handler),
    });
    const documentKeydown = vi.fn();
    vi.stubGlobal('document', { addEventListener: documentKeydown, removeEventListener: vi.fn() });
    const { runWindowSnipEffect10 } = await import('./windowSnipEffects');
    const context = {
      isCanvasModeRef: { current: true },
      isDrawerActive: active,
      isTextEntryActive: vi.fn(() => false),
      shouldRouteShortcutToDoodle: vi.fn(() => false),
      undoLastCanvasChange: vi.fn(() => false),
      undoLastDrawerChange: vi.fn(),
    };
    const cleanup = runWindowSnipEffect10(context);
    const press = (options: Partial<KeyboardEvent> = {}) => {
      const event = { key: 'z', ctrlKey: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...options };
      handlers.forEach(handle => handle(event as KeyboardEvent));
      return event;
    };
    return { ...context, cleanup, press, documentKeydown };
  }

  it('keeps repeated undo in the canvas even after the last snapshot is consumed', async () => {
    const ctx = await setup();
    ctx.undoLastCanvasChange.mockReturnValueOnce(true);
    ctx.press();
    expect(ctx.undoLastCanvasChange).toHaveBeenCalledOnce();
    const empty = ctx.press();
    expect(empty.preventDefault).toHaveBeenCalledOnce();
    expect(empty.stopPropagation).toHaveBeenCalledOnce();
    expect(ctx.undoLastCanvasChange).toHaveBeenCalledTimes(2);
    expect(ctx.undoLastDrawerChange).not.toHaveBeenCalled();
    expect(ctx.documentKeydown).not.toHaveBeenCalled();

    ctx.isCanvasModeRef.current = false;
    ctx.press({ ctrlKey: false, metaKey: true });
    expect(ctx.undoLastDrawerChange).toHaveBeenCalledOnce();
    ctx.cleanup();
    ctx.press();
    expect(ctx.undoLastDrawerChange).toHaveBeenCalledOnce();
  });

  it('leaves native editing, doodle shortcuts, and already handled events alone', async () => {
    const ctx = await setup();
    ctx.isTextEntryActive.mockReturnValueOnce(true);
    expect(ctx.press().preventDefault).not.toHaveBeenCalled();
    ctx.shouldRouteShortcutToDoodle.mockReturnValueOnce(true);
    expect(ctx.press().preventDefault).not.toHaveBeenCalled();
    for (const options of [{ isComposing: true }, { defaultPrevented: true }, { repeat: true },
      { shiftKey: true }, { altKey: true }, { ctrlKey: false }, { key: 'y' }]) {
      expect(ctx.press(options).preventDefault).not.toHaveBeenCalled();
    }
    expect(ctx.undoLastCanvasChange).not.toHaveBeenCalled();
    expect(ctx.undoLastDrawerChange).not.toHaveBeenCalled();
    ctx.cleanup();
  });

  it('does not intercept undo while the drawer is inactive', async () => {
    const ctx = await setup(false);
    expect(ctx.press().preventDefault).not.toHaveBeenCalled();
    expect(ctx.undoLastCanvasChange).not.toHaveBeenCalled();
    expect(ctx.undoLastDrawerChange).not.toHaveBeenCalled();
    ctx.cleanup();
  });
});

describe('drawer image preview keyboard navigation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('steps through the open gallery with the left and right arrow keys', async () => {
    const keydown: { current?: (event: KeyboardEvent) => void } = {};
    vi.stubGlobal('window', {
      screen: { availWidth: 1920, availHeight: 1080 },
      addEventListener: (type: string, listener: (event: KeyboardEvent) => void) => {
        if (type === 'keydown') keydown.current = listener;
      },
      removeEventListener: vi.fn(),
    });
    const { runWindowSnipEffect05 } = await import('./windowSnipEffects');
    const stepSelectedImageGallery = vi.fn();
    const cleanup = runWindowSnipEffect05({
      closeSelectedImagePreview: vi.fn(),
      selectedImage: 'asset://selected.png',
      selectedImageGallery: { items: [{ id: 'one' }, { id: 'two' }], index: 0 },
      stepSelectedImageGallery,
    } as any);
    const left = { key: 'ArrowLeft', preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;
    const right = { key: 'ArrowRight', preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;

    keydown.current?.(left);
    keydown.current?.(right);

    expect(stepSelectedImageGallery).toHaveBeenNthCalledWith(1, -1);
    expect(stepSelectedImageGallery).toHaveBeenNthCalledWith(2, 1);
    expect(left.preventDefault).toHaveBeenCalledOnce();
    expect(right.preventDefault).toHaveBeenCalledOnce();
    cleanup?.();
  });

  it('does not consume arrow keys when no multi-image gallery is open', async () => {
    const keydown: { current?: (event: KeyboardEvent) => void } = {};
    vi.stubGlobal('window', {
      screen: { availWidth: 1920, availHeight: 1080 },
      addEventListener: (_type: string, listener: (event: KeyboardEvent) => void) => { keydown.current = listener; },
      removeEventListener: vi.fn(),
    });
    const { runWindowSnipEffect05 } = await import('./windowSnipEffects');
    const stepSelectedImageGallery = vi.fn();
    runWindowSnipEffect05({
      closeSelectedImagePreview: vi.fn(),
      selectedImage: 'asset://selected.png',
      selectedImageGallery: null,
      stepSelectedImageGallery,
    } as any);
    const event = { key: 'ArrowRight', preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;

    keydown.current?.(event);

    expect(stepSelectedImageGallery).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });
});
