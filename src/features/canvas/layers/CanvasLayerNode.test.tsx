import { Children, isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { CanvasImageItem } from '../../canvasModel';
import type { CanvasLayerGroup } from './canvasLayerTypes';
import * as alignment from './canvasLayerAlignment';
import { CanvasLayerNode } from './CanvasLayerNode';

// Replay the result card's handlers in Node, keeping hook state between renders.
type Runtime = { index: number; slots: any[] };
const hooks = vi.hoisted(() => ({ current: null as Runtime | null }));
vi.mock('react', async original => {
  const react = await original<typeof import('react')>();
  return {
    ...react,
    useRef: (value: unknown) => {
      const h = hooks.current;
      return h ? h.slots[h.index++] ??= { current: value } : react.useRef(value);
    },
    useState: (value: unknown) => {
      const h = hooks.current;
      if (!h) return react.useState(value);
      const slot = h.slots[h.index++] ??= { value };
      return [slot.value, (next: unknown) => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
    },
  };
});
afterEach(() => { vi.restoreAllMocks(); });

it('shows the settled split price using the original receipt even after the stack changes', () => {
  const base = { path: '/base.png', width: 320, height: 400, alpha: false, transparent: false };
  const item: CanvasImageItem = {
    id: 'result', x: 0, y: 0, width: 320, height: 400,
    item: { id: 'asset', type: 'image', content: '', name: '图层组', createdAt: 1 },
    layerResult: { mode: 'split', status: 'success', requestId: 'split-result', chargedCredits: '18.750000',
      imageBilling: { imageCount: 15, creditsPerOutputImage: '1.250000' }, group: { width: 320, height: 400, base, layers: [] } },
  };
  const html = renderToStaticMarkup(<CanvasLayerNode item={item} scope={{}} />);
  expect(html).toContain('图层组 · 1 层（含底图）');
  expect(html).toContain('15 层 × 1.25 积分');
  expect(html).toContain('实扣 18.75 积分');
});

it('registers the edit result image with the shared canvas source updater', () => {
  const original = 'https://example.test/result.png';
  const item: CanvasImageItem = {
    id: 'result', x: 0, y: 0, width: 900, height: 506,
    item: { id: 'asset', type: 'image', content: '', name: '交互编辑结果', createdAt: 1,
      url: original, thumbnail: 'https://example.test/thumb.png' },
    layerResult: { mode: 'edit', status: 'success', requestId: 'edit-result',
      asset: { path: original, width: 2816, height: 1584, alpha: false, transparent: false } },
  };
  const getStableCanvasImageSource = vi.fn(() => original);
  const html = renderToStaticMarkup(<CanvasLayerNode item={item} scope={{ getStableCanvasImageSource }} />);
  expect(getStableCanvasImageSource).toHaveBeenCalledExactlyOnceWith(item);
  expect(html).toContain('data-canvas-main-media="true"');
  expect(html).toContain(`src="${original}"`);
  expect(html).not.toContain('thumb.png');
});

const source = 'https://asset.localhost/source.png';
function layerEditor(hasSource = true) {
  const base = { path: 'https://example.test/base.png', width: 800, height: 600, alpha: false, transparent: false };
  const layer = { ...base, alpha: true, transparent: true, opacity: 1 };
  let group: CanvasLayerGroup = { width: 800, height: 600, base, layers: [
    { ...layer, id: 'cat', name: '猫', order: 0, x: 100, y: 110, width: 200, height: 100 },
    { ...layer, id: 'upper', name: '透明前景', order: 1, x: 5, y: -9 },
  ] };
  const runtime: Runtime = { index: 0, slots: [] };
  const scope = {
    canvasItemsById: new Map<string, Partial<CanvasImageItem>>([
      ['operation', { inputs: hasSource ? ['source'] : [] }],
      ['source', { item: { type: 'image', id: 'source', url: source, content: '', createdAt: 0 } }],
    ]),
    showToast: vi.fn(), undoLastCanvasChange: vi.fn(),
    updateCanvasLayerStack: vi.fn(async (_id: string, edit: (current: CanvasLayerGroup) => CanvasLayerGroup, _label: string) => {
      const next = edit(group);
      if (next === group) return false;
      group = next;
      return true;
    }),
  };
  const render = () => {
    const item: CanvasImageItem = { id: 'result', inputs: ['operation'], x: 0, y: 0, width: 400, height: 300,
      item: { id: 'asset', type: 'image', content: '', name: '图层组', createdAt: 1 },
      layerResult: { mode: 'split', status: 'success', requestId: 'split-result', group } };
    const card = CanvasLayerNode({ item, scope });
    if (typeof card.type !== 'function') throw new Error('Missing layer result card');
    runtime.index = 0;
    hooks.current = runtime;
    try { return (card.type as (props: unknown) => ReactElement<any>)(card.props); }
    finally { hooks.current = null; }
  };
  const find = (matches: (props: any) => boolean, node = render()): any => {
    if (matches(node.props)) return node.props;
    for (const child of Children.toArray(node.props.children)) {
      if (isValidElement(child)) {
        const result = find(matches, child);
        if (result) return result;
      }
    }
  };
  const button = (name: string) => find(p => p.children === name || p['aria-label'] === name || p.title === name);
  const image = (id: string) => find(p => p['data-layer-id'] === id);
  const viewport = () => find(p => p.onPointerMove && p.onLostPointerCapture);
  button('编辑图层').onClick();
  viewport().ref.current = { focus() {}, getBoundingClientRect: () => ({ width: 400, height: 300 }) };
  return { scope, button, image, find, viewport, group: () => group, replace: (next: CanvasLayerGroup) => { group = next; },
    pickCat: () => find(p => p.className === 'canvas-layer-panel__pick' && p.title.startsWith('猫')).onClick() };
}

it('drags a selected lower layer through a transparent foreground and comparison without changing the stack order', async () => {
  const ui = layerEditor();
  ui.pickCat();
  ui.button('原图对照').onClick();
  expect(ui.find(p => p.alt === '原图对照')).toMatchObject({ src: source, style: { pointerEvents: 'none', opacity: .5 } });
  expect(ui.image('upper').style.pointerEvents).toBe('none');
  expect(ui.image('cat').style.pointerEvents).toBe('auto');
  ui.image('cat').onPointerDown({ button: 0, pointerId: 4, clientX: 50, clientY: 65, stopPropagation() {}, currentTarget: { setPointerCapture() {} } });
  const end = { pointerId: 4, clientX: 80, clientY: 70 };
  ui.viewport().onPointerMove(end);
  expect(ui.image('cat').style).toMatchObject({ left: '20%', top: '20%' });
  expect(ui.scope.updateCanvasLayerStack).not.toHaveBeenCalled();
  ui.viewport().onPointerUp(end);
  await Promise.resolve();
  expect(ui.group().layers[0]).toMatchObject({ x: 160, y: 120, order: 0, original: { x: 100, y: 110, width: 200, height: 100, order: 0 } });
  expect(ui.group().layers[1].original).toBeUndefined();
  expect(ui.scope.updateCanvasLayerStack).toHaveBeenCalledTimes(1);
  ui.viewport().onKeyDown({ key: 'ArrowLeft', preventDefault() {}, stopPropagation() {} });
  expect(ui.group().layers[0].x).toBe(159);
});

it('supports precise centered scaling and geometry reset without the source, preserving reorder and undo', async () => {
  const ui = layerEditor(false);
  expect(ui.button('原图对照').disabled).toBe(true);
  expect(ui.button('自动对齐').disabled).toBe(true);
  ui.pickCat();
  const input = { currentTarget: { value: '151.5' } };
  ui.button('图层缩放百分比').onChange(input);
  expect(ui.group().layers[0].width).toBe(200);
  ui.button('图层缩放百分比').onBlur(input);
  await Promise.resolve();
  expect(ui.group().layers[0]).toMatchObject({ x: 49, y: 84, width: 303, height: 152 });
  ui.button('上移图层').onClick();
  await Promise.resolve();
  expect(ui.group().layers[0].order).toBe(1);
  ui.button('重置此层').onClick();
  await Promise.resolve();
  expect(ui.group().layers[0]).toMatchObject({ x: 100, y: 110, width: 200, height: 100, order: 1 });
  ui.button('下移图层').onClick();
  await Promise.resolve();
  expect(ui.group().layers[0].order).toBe(0);
  ui.button('撤销').onClick();
  expect(ui.scope.undoLastCanvasChange).toHaveBeenCalledOnce();
});

it('previews oversize layers without CSS clipping their width and restores old full-frame layers to the origin', async () => {
  const ui = layerEditor();
  const input = { currentTarget: { value: '150' } };
  ui.button('缩放所选图层').onChange(input);
  expect(ui.image('upper').style).toMatchObject({ width: '150%', height: '150%', maxWidth: 'none', maxHeight: 'none' });
  expect(ui.scope.updateCanvasLayerStack).not.toHaveBeenCalled();
  ui.button('缩放所选图层').onPointerUp(input);
  await Promise.resolve();
  expect(ui.group().layers[1]).toMatchObject({ x: -195, y: -159, width: 1200, height: 900, original: { x: 0, y: 0 } });
  ui.button('重置此层').onClick();
  expect(ui.group().layers[1]).toMatchObject({ x: 0, y: 0, width: 800, height: 600 });
});

it('discards a scale preview when the gesture is canceled or the group changes', () => {
  const ui = layerEditor();
  const input = { currentTarget: { value: '125' } };
  ui.button('缩放所选图层').onChange(input);
  ui.button('缩放所选图层').onPointerCancel();
  expect(ui.image('upper').style.width).toBe('100%');
  ui.button('缩放所选图层').onChange(input);
  ui.replace({ ...ui.group() });
  ui.button('缩放所选图层').onPointerUp(input);
  expect(ui.image('upper').style.width).toBe('100%');
  expect(ui.scope.updateCanvasLayerStack).not.toHaveBeenCalled();
});

it('reports unmatched results, records one alignment, and ignores an alignment superseded by another stack', async () => {
  const ui = layerEditor();
  const initial = ui.group();
  const aligned = { ...initial, layers: initial.layers.map(layer => ({ ...layer, x: 20 })) };
  const align = vi.spyOn(alignment, 'alignCanvasLayers').mockResolvedValueOnce(initial).mockResolvedValueOnce(aligned);
  ui.button('自动对齐').onClick();
  await vi.waitFor(() => expect(ui.scope.showToast).toHaveBeenCalledWith(expect.stringContaining('未匹配')));
  expect(align).toHaveBeenCalledWith(initial, source);
  expect(ui.button('自动对齐').disabled).toBe(false);
  expect(ui.scope.updateCanvasLayerStack).not.toHaveBeenCalled();
  ui.button('自动对齐').onClick();
  await vi.waitFor(() => expect(ui.group()).toBe(aligned));
  expect(ui.scope.updateCanvasLayerStack).toHaveBeenCalledWith('result', expect.any(Function), '自动对齐图层');
  let finish!: (group: CanvasLayerGroup) => void;
  align.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  ui.button('自动对齐').onClick();
  expect(ui.button('对齐中…').disabled).toBe(true);
  expect(ui.button('缩放所选图层').disabled).toBe(true);
  const current = { ...initial };
  ui.replace(current);
  finish(initial);
  await vi.waitFor(() => expect(ui.button('自动对齐').disabled).toBe(false));
  expect(ui.group()).toBe(current);
});
