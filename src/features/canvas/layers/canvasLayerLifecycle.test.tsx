import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { runAppLifecycleEffect06 } from '../../../app/controllers/appLifecycleEffects';
import type { CanvasUndoSnapshot } from '../../../types/canvasRuntime';
import type { CanvasImageItem } from '../../canvasModel';
import { CanvasLayerNode } from './CanvasLayerNode';
import { canvasLayerOriginalSource, canvasLayerReplacement, observeCanvasLayerRun, settleCanvasLayerHistory, type CanvasLayerContext } from './canvasLayerActions';
import * as alignment from './canvasLayerAlignment';
import { cacheLayerComposite } from './canvasLayerAssets';
import { followLayerJob } from './canvasLayerJobs';
import type { LayerMode, LayerReceipt } from './canvasLayerTypes';

vi.mock('./canvasLayerJobs', () => ({ followLayerJob: vi.fn() }));
vi.mock('./canvasLayerAssets', async importOriginal => ({
  ...await importOriginal<typeof import('./canvasLayerAssets')>(),
  cacheLayerComposite: vi.fn(async () => ({ path: 'composite.png', url: 'https://example.test/composite.png' })),
}));

const start = 10_000;
function pending(mode: LayerMode): CanvasImageItem {
  return { id: 'result', x: 10, y: 20, width: 300, height: 260,
    item: { id: 'result', type: 'image', name: '结果', content: '', createdAt: start },
    layerResult: { mode, requestId: 'original', status: 'processing' } };
}
const snapshot = (items: CanvasImageItem[]): CanvasUndoSnapshot => ({
  items, selectedIds: [], size: { width: 900, height: 800 }, scroll: { left: 0, top: 0 }, label: '移动', createdAt: start,
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('recovers a legacy failed split in place by looking up only its original request', async () => {
  let node = pending('split');
  node.layerResult = { ...node.layerResult!, status: 'failed', message: '服务端未登记此请求，请重新运行' };
  const ctx: CanvasLayerContext = { append: vi.fn(), undo: vi.fn(), toast: vi.fn(), read: vi.fn(), cacheImage: vi.fn(),
    getItems: () => [node], canvasId: () => 'canvas',
    update: (_, __, apply) => { node = apply(node); } };
  observeCanvasLayerRun(ctx, 'canvas', node);
  expect(node.layerResult).toMatchObject({ status: 'processing', requestId: 'original', message: undefined });
  expect(followLayerJob).toHaveBeenCalledExactlyOnceWith('original', undefined, expect.any(Function), expect.any(Function));
  const pixels = { width: 300, height: 200, alpha: true, transparent: true };
  await vi.mocked(followLayerJob).mock.calls[0][2]({ status: 'success', chargedCredits: '24',
    imageBilling: { creditsPerOutputImage: '12', imageCount: 2 }, result: {
      operation: 'split', ...pixels, base: { ...pixels, asset: 0 },
      layers: [{ ...pixels, id: 'top', name: 'top', order: 0, opacity: 1, x: 0, y: 0, asset: 1 }],
      assets: ['https://example.test/base.png', 'https://example.test/top.png'],
    } });
  expect(node).toMatchObject({ id: 'result', x: 10, y: 20, width: 300, height: 200,
    layerResult: { status: 'success', requestId: 'original', chargedCredits: '24', imageBilling: { imageCount: 2 },
      group: { layers: [{ id: 'top', path: 'https://example.test/top.png' }] } } });
  expect(ctx.append).not.toHaveBeenCalled();
  expect(ctx.read).not.toHaveBeenCalled();
});

it.each(['apply', 'failed', 'replaced'] as const)('settles the existing receipt after local split alignment (%s)', async mode => {
  const src = 'http://asset.localhost/cat.png';
  const node = pending('split');
  node.layerResult!.splitInput = { id: 'source', key: src };
  const source = { ...node, id: 'source', layerResult: undefined, item: { ...node.item, url: mode === 'replaced' ? src + '.new' : src } };
  const pixels = { width: 300, height: 200, alpha: true, transparent: true };
  const receipt: LayerReceipt = { status: 'success', chargedCredits: '24',
    imageBilling: { creditsPerOutputImage: '12', imageCount: 2 }, result: {
      operation: 'split', ...pixels, base: { ...pixels, asset: 0 },
      layers: [{ ...pixels, id: 'cat', name: '猫', order: 0, opacity: 1, x: 0, y: 0, asset: 1 }],
      assets: ['https://example.test/base.png', 'https://example.test/cat.png'],
    } };
  const align = vi.spyOn(alignment, 'alignCanvasLayers').mockImplementation(async group => {
    if (mode === 'failed') throw new Error('worker unavailable');
    return { ...group, layers: group.layers.map(layer => ({ ...layer, x: 30 })) };
  });
  let result = node;
  const ctx: CanvasLayerContext = { append: vi.fn(), undo: vi.fn(), toast: vi.fn(), read: vi.fn(), cacheImage: vi.fn(),
    getItems: () => [node, source], canvasId: () => 'canvas',
    update: (_, __, apply) => { result = apply(result); } };
  observeCanvasLayerRun(ctx, 'canvas', node);
  await vi.mocked(followLayerJob).mock.calls[0][2](receipt);
  expect(align).toHaveBeenCalledTimes(mode === 'replaced' ? 0 : 1);
  expect(cacheLayerComposite).toHaveBeenCalledOnce();
  expect(result.layerResult).toMatchObject({ status: 'success', chargedCredits: '24', imageBilling: receipt.imageBilling,
    group: { layers: [{ x: mode === 'apply' ? 30 : 0 }] } });
  expect(followLayerJob).toHaveBeenCalledOnce();
});

it('can compare a legacy connected group but does not fetch remote source URLs', () => {
  const result = { ...pending('split'), inputs: ['op'] };
  const operation = { ...result, id: 'op', inputs: ['source'] };
  const source = { ...result, id: 'source', layerResult: undefined, item: { ...result.item, url: 'asset://localhost/cat.png' } };
  expect(canvasLayerOriginalSource(result, [operation, source])).toBe(source.item.url);
  source.item.url = 'https://example.test/cat.png';
  expect(canvasLayerOriginalSource(result, [operation, source])).toBe('');
});

it('validates a replacement against native pixels while preserving the placed size', async () => {
  const node = pending('split');
  const asset = { path: 'before.png', width: 300, height: 200, alpha: true, transparent: true };
  const original = { x: 0, y: 0, width: 300, height: 200, order: 0 };
  const placed = { ...asset, id: 'cat', name: '猫', order: 0, x: 45, y: 22, opacity: 1, width: 150, height: 100, original };
  node.layerResult!.group = { width: 300, height: 200, base: asset, layers: [placed] };
  const output = pending('edit');
  output.layerResult!.asset = { ...asset, path: 'after.png' };
  output.layerResult!.sourceLayer = { layerId: 'cat', groupId: node.id, path: asset.path };
  let result = node;
  const ctx: CanvasLayerContext = { append: vi.fn(), undo: vi.fn(), toast: vi.fn(), read: vi.fn(), cacheImage: vi.fn(),
    getItems: () => [node], canvasId: () => 'canvas',
    update: (_, __, apply) => { result = apply(result); } };
  expect(await canvasLayerReplacement(ctx, output)).toBe(true);
  expect(result.layerResult?.group?.layers[0]).toEqual({ ...placed, path: 'after.png' });
});

it.each(['split', 'edit'] as const)('ticks both %s cards from the persisted start time and stops when settled', mode => {
  vi.useFakeTimers();
  vi.setSystemTime(start + 7_000);
  vi.stubGlobal('window', { setInterval, clearInterval });
  const node = pending(mode);
  const operation: CanvasImageItem = { ...node, id: 'op', layerResult: undefined, layerOperation: { mode, outputs: { [mode]: node.id } } };
  const scope = { canvasItemsById: new Map([[node.id, node]]), canvasWorkingTimerTick: Date.now() };
  const setTick = vi.fn((tick: number | ((previous: number) => number)) => {
    scope.canvasWorkingTimerTick = typeof tick === 'number' ? tick : tick(scope.canvasWorkingTimerTick);
  });
  const stop = runAppLifecycleEffect06({ canvasItems: [operation, node], setCanvasWorkingTimerTick: setTick });
  vi.advanceTimersByTime(2000);
  for (const card of [operation, node]) expect(renderToStaticMarkup(<CanvasLayerNode scope={scope} item={card} />)).toContain('9秒');
  const processing = renderToStaticMarkup(<CanvasLayerNode scope={scope} item={operation} />);
  expect(processing).toContain('aria-busy="true"');
  expect(processing).toContain('disabled:cursor-wait');
  stop?.();
  const failed = { ...node, layerResult: { ...node.layerResult!, status: 'failed' as const } };
  scope.canvasItemsById.set(node.id, failed);
  expect(runAppLifecycleEffect06({ canvasItems: [operation, failed], setCanvasWorkingTimerTick: setTick })).toBeUndefined();
  vi.advanceTimersByTime(1000);
  expect(setTick).toHaveBeenCalledTimes(3);
  for (const card of [operation, failed]) expect(renderToStaticMarkup(<CanvasLayerNode scope={scope} item={card} />)).not.toContain('9秒');
  expect(renderToStaticMarkup(<CanvasLayerNode scope={scope} item={failed} />)).toContain('查询原请求');
  const idle = renderToStaticMarkup(<CanvasLayerNode scope={scope} item={operation} />);
  expect(idle).toContain('disabled:cursor-not-allowed');
  expect(idle).not.toContain('disabled:cursor-wait');
  expect(idle).not.toContain('aria-busy="true"');
  expect(idle.includes('修改要求（必填）')).toBe(mode === 'edit');
});

it.each(['split', 'edit'] as const)('keeps a settled %s receipt when undo restores a pending snapshot', async mode => {
  const node = pending(mode);
  const formerPosition = { ...node, x: 42, width: 150 };
  const differentRequest = { ...node, layerResult: { ...node.layerResult!, requestId: 'other' } };
  const alreadySettled = { ...node, layerResult: { ...node.layerResult!, status: 'success' as const } };
  let history = [snapshot([]), snapshot([formerPosition]), snapshot([differentRequest]), snapshot([alreadySettled])];
  const pixels = { width: 300, height: 100, alpha: true, transparent: true, asset: 0 };
  const assets = ['https://example.test/base.png'];
  const receipt: LayerReceipt = { status: 'success', chargedCredits: '20', result: mode === 'split'
    ? { operation: mode, width: 300, height: 100, base: pixels, layers: [], assets }
    : { operation: mode, image: pixels, assets } };
  const settleHistory: CanvasLayerContext['settleHistory'] = (_, id, change) => { history = settleCanvasLayerHistory(history, id, change); };
  const ctx = { settleHistory, update: vi.fn(), cacheImage: vi.fn() } as unknown as CanvasLayerContext;
  observeCanvasLayerRun(ctx, 'canvas', node);
  await vi.mocked(followLayerJob).mock.calls[0][2](receipt);
  const restored = history[1].items[0];
  expect(restored).toMatchObject({ x: 42, width: 150, height: 50, layerResult: { status: 'success', chargedCredits: '20' } });
  expect(restored.item.path).toBe(mode === 'split' ? 'composite.png' : assets[0]);
  expect(history[0].items).toHaveLength(0);
  expect(history[2].items[0]).toBe(differentRequest);
  expect(history[3].items[0]).toBe(alreadySettled);
  observeCanvasLayerRun(ctx, 'canvas', restored);
  expect(followLayerJob).toHaveBeenCalledTimes(1);
});
