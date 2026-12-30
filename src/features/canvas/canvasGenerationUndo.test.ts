import { describe, expect, it } from 'vitest';
import type { CanvasUndoSnapshot } from '../../types/canvasRuntime';
import { sanitizeCanvasPersistedState } from '../../utils/canvasSerialization';
import type { CanvasAiItemData, CanvasImageItem } from '../canvasModel';
import { prepareCanvasUndo } from './canvasGenerationUndo';

function generator(ai: Partial<CanvasAiItemData> = {}): CanvasImageItem {
  return {
    id: 'node', item: { id: 'asset', type: 'image', content: '正面', createdAt: 1 },
    x: 10, y: 15, width: 600, height: 400, inputs: ['ref'],
    ai: { type: 'image-generator', credentialSource: 'wallet', status: 'idle', ...ai },
  };
}
const snapshot = (...items: CanvasImageItem[]): CanvasUndoSnapshot => ({
  items, label: '移动', selectedIds: [], size: { width: 3200, height: 2200 },
  scroll: { left: 0, top: 0 }, createdAt: 100,
});
const running = () => generator({
  status: 'working', imageClientRequestId: 'req', generatedAt: 10,
  outputs: [{ id: '1', clientRequestId: 'req', status: 'working' }],
});
const done = () => generator({
  status: 'success', imageClientRequestId: 'req', generatedAt: 50,
  outputs: [{ id: '1', clientRequestId: 'req', status: 'success', path: 'image.jpg' }],
});

describe('canvas generation history', () => {
  it('keeps the settled result through successive layout, wiring and creation undos, then reload', () => {
    const moving = snapshot({ ...running(), x: 80 });
    const beforeConnection = snapshot({ ...generator(), inputs: [] });
    let live = [{ ...done(), x: 100 }];
    for (const edit of [moving, beforeConnection]) {
      live = prepareCanvasUndo(edit, live)!.items;
      expect(live[0].ai).toMatchObject(done().ai!);
      expect(live[0].x).toBe(edit.items[0].x);
      expect(live[0].inputs).toEqual(edit.items[0].inputs);
    }
    expect(prepareCanvasUndo(snapshot(), live)).toBeNull();
    expect(prepareCanvasUndo(snapshot(), live)).toBeNull();
    expect(moving.items[0].ai?.status).toBe('working');
    expect(sanitizeCanvasPersistedState({ items: live }).items[0].ai).toMatchObject(done().ai!);
  });

  it('binds the latest receipt and all partial slots to the existing node, even if its prompt changed', () => {
    const pending = generator({
      status: 'recovery', imageClientRequestId: 'next', imageExpectedOutputCount: 2,
      imageOutputMode: 'multiple_assets', error: '待确认', prompt: '新提示词',
      outputs: [
        { id: '2', clientRequestId: 'next', status: 'success', path: 'first.png' },
        { id: '3', clientRequestId: 'next', status: 'recovery' },
      ],
    });
    const before = generator({ ...running().ai, prompt: '旧提示词' });
    const restored = prepareCanvasUndo(snapshot(before), [pending])!.items[0];
    expect(restored.ai).toEqual({ ...pending.ai, prompt: '旧提示词' });
    expect(prepareCanvasUndo(snapshot(), [restored])).toBeNull();
    expect(prepareCanvasUndo(snapshot(), [generator({ ...done().ai, status: 'idle' })])).toBeNull();
  });

  it('never revives stopped slots or resurrects obsolete request IDs', () => {
    const stopped = generator({ status: 'error', error: '已停止', outputs: [
      { id: '1', status: 'error', imageRecoveryClosed: 'stopped' },
    ] });
    const restored = prepareCanvasUndo(snapshot(running()), [stopped])!.items[0];
    expect(restored.ai).toEqual(stopped.ai);
    expect(restored.ai?.imageClientRequestId).toBeUndefined();
    expect(prepareCanvasUndo(snapshot(), [restored])?.items).toEqual([]);
  });

  it('allows explicit delete undo, but gives an interrupted job a receipt instead of a stuck spinner', () => {
    expect(prepareCanvasUndo(snapshot(done()), [])?.items[0].ai).toEqual(done().ai);
    const removed = snapshot(running());
    expect(prepareCanvasUndo(removed, [])?.items[0].ai).toMatchObject({
      status: 'recovery', imageClientRequestId: 'req', outputs: [{ id: '1', status: 'recovery' }],
    });
    const active = new Set(['node']);
    expect(prepareCanvasUndo(removed, [], active)?.items[0].ai?.status).toBe('working');
    expect(prepareCanvasUndo(snapshot(), [generator()], active)).toBeNull();
  });

  it('allows undo of an unused generator, imported image or an extra copy of a result', () => {
    for (const node of [generator(), { ...generator(), ai: undefined },
      generator({ type: 'generated-image', status: 'success' })]) {
      expect(prepareCanvasUndo(snapshot(), [node])?.items).toEqual([]);
    }
  });

  it('restores layout without turning a filled Chat slot back into a placeholder', () => {
    const slot = { batchId: 'batch', sourceIndex: 1, outputIndex: 0, status: 'pending' as const };
    const placeholder = { ...generator({ type: 'generated-image', status: 'working' }), chatBatchSlot: slot };
    const filled = { ...placeholder, x: 100, item: { ...placeholder.item, path: 'saved.jpg' },
      chatBatchSlot: { ...slot, status: 'completed' as const }, ai: { ...placeholder.ai!, status: 'success' as const } };
    expect(prepareCanvasUndo(snapshot(placeholder), [filled])?.items[0]).toEqual({ ...filled, x: 10 });
    expect(prepareCanvasUndo(snapshot(), [filled])).toBeNull();
  });

  it('only undoes workflow expansion when the saved module has the same result', () => {
    const module = { ...generator({ type: 'workflow', workflowRuntime: [
      { templateId: 'tpl', ai: done().ai },
    ] }), id: 'module' };
    const expanded = { ...done(), workflowGroup: { module, templateId: 'tpl', groupId: 'g', workflowId: 'w' } };
    expect(prepareCanvasUndo(snapshot(module), [expanded])?.items).toEqual([module]);
    expect(prepareCanvasUndo(snapshot(module), [{ ...expanded, ai: running().ai }])).toBeNull();
    expect(prepareCanvasUndo(snapshot(module), [{ ...expanded, ai: {
      ...done().ai!, outputs: [{ id: '2', status: 'success', path: 'new.jpg' }],
    } }])).toBeNull();
  });
});
