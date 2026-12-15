import { expect, it, vi } from 'vitest';
import type { CanvasImageItem } from '../../canvasModel';
import { executeCanvasCreationTool } from './canvasCreationToolActions';

function harness() {
  const original = ['source', 'protected', 'module'].map(id => ({
    id, item: { type: 'text', name: id }, inputs: id === 'module' ? ['source', 'protected'] : [],
  })) as CanvasImageItem[];
  const canvasItemsRef = { current: original };
  const ctx = {
    canvasItemsRef, canvasSelectedIdsRef: { current: ['protected'] }, isCanvasModeRef: { current: true },
    pushCanvasUndoSnapshot: vi.fn(),
    updateCanvasItemsImmediate: (update: (nodes: CanvasImageItem[]) => CanvasImageItem[]) =>
      (canvasItemsRef.current = update(canvasItemsRef.current)),
    removeCanvasItemsByIds: (ids: string[]) => {
      const removed = ids.filter(id => id !== 'protected');
      canvasItemsRef.current = canvasItemsRef.current.filter(node => !removed.includes(node.id))
        .map(node => ({ ...node, inputs: node.inputs?.filter(input => !removed.includes(input)) }));
      return removed.length;
    },
    duplicateCanvasItems: () => {
      canvasItemsRef.current = [...canvasItemsRef.current, { ...original[2], id: 'copy' }];
      return 1;
    },
    undoLastCanvasChange: () => {
      canvasItemsRef.current = structuredClone(original);
      return true;
    },
  } as unknown as Parameters<typeof executeCanvasCreationTool>[0];
  return (action: string, args: Record<string, unknown> = {}) =>
    executeCanvasCreationTool(ctx, 'canvas_manage', { action, ...args }, undefined);
}

it('reports only nodes actually changed by an explicit update', async () => {
  const manage = harness();
  const args = { targetId: 'module', name: '新工作流' };
  expect(await manage('update_node', args)).toMatchObject({ updatedNodeIds: ['module'] });
  expect(await manage('update_node', args)).toMatchObject({ updatedNodeIds: [] });
  await expect(manage('update_node', { ...args, targetId: 'missing' })).rejects.toThrow(/没有找到/);
});

it('returns actual removals, downstream changes and restored nodes even when a slot is protected', async () => {
  const manage = harness();
  expect(await manage('delete_nodes', { targetIds: ['source', 'protected', 'missing'] }))
    .toMatchObject({ removed: 1, removedIds: ['source'], updatedNodeIds: ['module'] });
  expect(await manage('undo')).toMatchObject({ createdNodeIds: ['source'], updatedNodeIds: ['module'], removedIds: [] });
  expect(await manage('clear_canvas')).toMatchObject({ removed: 2, removedIds: ['source', 'module'] });
});

it('identifies a duplicate removed on undo without re-reporting every cloned item as an edit', async () => {
  const manage = harness();
  expect(await manage('duplicate_nodes', { targetIds: ['module'] })).toMatchObject({ createdNodeIds: ['copy'] });
  expect(await manage('undo')).toMatchObject({ removedIds: ['copy'], updatedNodeIds: [], createdNodeIds: [] });
});
