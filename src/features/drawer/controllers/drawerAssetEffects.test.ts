import { afterEach, expect, it, vi } from 'vitest';
import { listen, type Event } from '@tauri-apps/api/event';
import { CHAT_ATTACHMENT_DROP, CHAT_ATTACHMENT_TARGET } from '../../chat/attachments/chatLocalFileAttachments';
import { runDrawerAssetsEffect02 } from './drawerAssetEffects';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('routes the main OLE drawer ID once at the CMF release point and preserves file and canvas drops', async () => {
  const cmf = new EventTarget();
  const chat = new EventTarget();
  const receive = vi.fn((event: globalThis.Event) => event.preventDefault());
  const receiveChat = vi.fn();
  cmf.addEventListener(CHAT_ATTACHMENT_DROP, receive);
  chat.addEventListener(CHAT_ATTACHMENT_DROP, receiveChat);
  // Physical origin (120, 80), scale 2. Use the actual release position even
  // when the pointer has since moved or the floating drawer covers the editor.
  vi.stubGlobal('document', { elementFromPoint: (x: number, y: number) => ({
    closest: (selector: string) => y !== 10 ? null : x === 20 ? cmf
      : x === 30 && selector === CHAT_ATTACHMENT_TARGET ? chat : null,
  }) });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const addCanvasDroppedPaths = vi.fn();
  const addDroppedPaths = vi.fn();
  const isCanvasModeRef = { current: false };
  const cleanup = runDrawerAssetsEffect02({
    appWindow: { innerPosition: async () => ({ x: 120, y: 80 }), scaleFactor: async () => 2 },
    stateRef: { current: { isAntiTouchMode: false } }, lastCanvasDragClientRef: { current: null },
    lastCanvasDropAtRef: { current: 0 }, isCanvasModeRef, setExternalDragActive: vi.fn(),
    setIsOpen: vi.fn(), addCanvasDroppedPaths, addDroppedPaths,
  } as unknown as Parameters<typeof runDrawerAssetsEffect02>[0]);
  try {
    const drop = vi.mocked(listen).mock.calls.find(([name]) => name === 'native-drop')![1];
    const release = (x: number, data: object) => drop({ payload: {
      source: 'main', drop_position: [x, 100], paths: [], ...data,
    } } as Event<unknown>);
    await release(160, { drawer_item_id: 'fixture-image' });
    expect(receive).toHaveBeenCalledTimes(1);
    expect(receive.mock.calls[0][0]).toMatchObject({ detail: { drawerItemId: 'fixture-image' } });
    await release(180, { drawer_item_id: 'fixture-image' }); // chat
    await release(200, { drawer_item_id: 'fixture-image' }); // outside
    expect(receiveChat).not.toHaveBeenCalled();
    expect(receive).toHaveBeenCalledTimes(1);
    expect(addDroppedPaths).not.toHaveBeenCalled();
    await release(160, { paths: ['fixture.png'] });
    expect(receive).toHaveBeenCalledTimes(2);
    expect(receive.mock.calls[1][0]).toMatchObject({ detail: { paths: ['fixture.png'] } });
    isCanvasModeRef.current = true;
    await release(200, { paths: ['canvas.png'] });
    expect(addCanvasDroppedPaths).toHaveBeenCalledExactlyOnceWith(['canvas.png'], { x: 40, y: 10 });
  } finally {
    cleanup();
  }
});
