import { afterEach, describe, expect, it, vi } from 'vitest';
import { setCanvasChatVisibility } from '../../chat/runtime/canvasChatVisibility';
import { executeDrawerAgentTool } from './drawerAgentToolActions';

const setup = (withResult = true) => {
  const thumbnail = 'https://fixture.test/common-thumb.png';
  const source = { id: 'source', type: 'image', url: 'https://fixture.test/base.png', thumbnail };
  const result = { id: 'render', type: 'image', url: 'https://fixture.test/render.png', thumbnail };
  const canvasNode = {
    id: 'node', item: { ...source, id: 'node-item', sourceItemId: source.id },
    ai: { type: 'image-generator', outputs: [{ ...result, mediaType: 'image', status: 'success' }] },
  };
  const add = vi.fn(async () => true);
  const select = vi.fn();
  const ctx = {
    selectedIds: [], itemsRef: { current: withResult ? [source, result] : [source] },
    canvasItemsRef: { current: [canvasNode] }, isCanvasModeRef: { current: true },
    addDrawerMediaItemToCanvas: add, updateCanvasSelection: select, scheduleCanvasFocusItemById: vi.fn(),
    assetStorageMode: 'memory',
  } as unknown as Parameters<typeof executeDrawerAgentTool>[0];
  const invoke = (...targetIds: string[]) => executeDrawerAgentTool(
    ctx, 'drawer_manage', { action: 'add_items_to_canvas', targetIds }, undefined,
  );
  return { add, select, invoke };
};

describe('add_items_to_canvas output references', () => {
  afterEach(() => setCanvasChatVisibility(false));

  it.each(['render', 'node:render', 'node:render:video-preview'])('honors a valid media ID %s', async id => {
    const { add, select, invoke } = setup();
    await expect(invoke(id)).resolves.toMatchObject({ added: 1, existing: 0 });
    expect(add).toHaveBeenCalledWith('render');
    expect(select).not.toHaveBeenCalled();
  });

  it.each(['missing-id', 'node:missing', 'node:render:missing', 'missing:render'])('rejects a stale output %s before touching the canvas', async id => {
    const { add, select, invoke } = setup();
    await expect(invoke('render', id)).rejects.toThrow(/输出/);
    expect(add).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  it.each(['node:render', 'render'])('does not substitute the generator source for an unsaved output %s', async id => {
    const { add, select, invoke } = setup(false);
    await expect(invoke(id)).rejects.toThrow(/输出/);
    expect(add).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });
});
