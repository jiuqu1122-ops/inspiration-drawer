import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CanvasWorkbench } from './CanvasWorkbench';
import { getCanvasConnectionHandleOutset } from '../canvasImagePresentation';
import { startCanvasConnectionDragImpl, startCanvasInputActionDragImpl } from '../controllers/canvasGenerationActions';
import type { CanvasImageItem } from '../../canvasModel';

vi.mock('./CanvasNodeLayer', () => ({ CanvasNodeLayer: () => null }));

const node = (id: string, x: number): CanvasImageItem => ({
  id, x, y: 100, width: 300, height: 250,
  item: { id, type: 'text', content: '', createdAt: 1 },
});
const source = node('a', 100);
const target = node('b', 600);
const items = [source, target];

describe('canvas selection and ports', () => {
  it('distinguishes the selected source from a coincident input and marks the drop target only while wiring', () => {
    const gap = getCanvasConnectionHandleOutset(1);
    const adjacent = node('b', source.x + source.width + 2 * gap);
    const pair = [source, adjacent];
    const scope = {
      isCanvasMode: true, canvasItems: pair, canvasRenderableItems: pair, canvasSize: { width: 1200, height: 600 },
      canvasRenderScale: 1, CANVAS_CONNECTION_HANDLE_OUTSET: gap, canvasSelectedIdsSet: new Set([source.id]),
      canvasSingleSelectedItemForRender: source, canvasSingleSelectedBoxForRender: source, canvasScaledNodeRadius: '16px',
      canvasConnectionsForRender: [], canvasGroupOutlinesForRender: [],
      canvasConnectedSourceIds: new Set([source.id]), canvasConnectedTargetIds: new Set([adjacent.id]),
      getCanvasItemRenderedBox: (item: CanvasImageItem) => item,
    };
    const render = (connecting: boolean) => renderToStaticMarkup(<CanvasWorkbench canvasItemsRef={{ current: pair }}
      scope={{ ...scope, canvasConnectionDraft: connecting ? {
        fromX: 412, fromY: 225, toX: 412, toY: 225, sourceIds: [source.id],
      } : null }} />);
    const idle = render(false);
    expect(idle.match(/left:394px;top:207px/g)).toHaveLength(2);
    expect(idle).toMatch(/data-canvas-connection-handle-id="a"[^>]*data-canvas-connection-handle-side="source"[^>]*data-port-selected="true"/);
    expect(idle).not.toMatch(/data-canvas-connection-handle-id="b"[^>]*data-port-selected/);
    expect(idle).not.toContain('data-drop-ready');
    expect(render(true)).toMatch(/data-canvas-connection-handle-id="b"[^>]*data-canvas-ai-input-id="b"[^>]*data-drop-ready="true"/);
  });

  it.each([0.25, 0.5, 1, 2, 4])('uses the same frame gap for both ports, the permanent link and either drag direction at %sx', scale => {
    const gap = getCanvasConnectionHandleOutset(scale);
    const left = target.x - gap;
    const right = source.x + source.width + gap;
    expect(gap * scale).toBeCloseTo(Math.min(20 * scale, 12));
    const scope = {
      isCanvasMode: true, canvasItems: items, canvasItemsRef: { current: items },
      canvasRenderableItems: items, canvasSize: { width: 1200, height: 600 }, canvasRenderScale: scale,
      canvasSingleSelectedItemForRender: target, canvasSingleSelectedBoxForRender: target,
      canvasSelectedIdsSet: new Set([target.id]), canvasSelectedIdsRef: { current: [target.id] },
      canvasConnectionsForRender: [{ source, target }], canvasGroupOutlinesForRender: [],
      canvasConnectedSourceIds: new Set([source.id]), canvasConnectedTargetIds: new Set([target.id]),
      getCanvasItemRenderedBox: (item: CanvasImageItem) => item,
      CANVAS_CONNECTION_HANDLE_OUTSET: gap, canvasScaledNodeRadius: '16px',
      setCanvasInputMenuForId: vi.fn(), setCanvasContextMenu: vi.fn(), setCanvasInteractionActive: vi.fn(),
      canvasConnectionDragRef: { current: null }, canvasInputActionDragRef: { current: null },
      setCanvasConnectionDraft: vi.fn(), setCanvasInputActionDraft: vi.fn(),
    };
    const html = renderToStaticMarkup(<CanvasWorkbench scope={scope} canvasItemsRef={scope.canvasItemsRef} />);
    expect(html).toContain(`--frame-gap:${gap}px`);
    expect(html).toContain(`--selection-unit:${1 / scale}px`);
    expect(html).toContain('<svg class="canvas-selection-stroke" aria-hidden="true" focusable="false"><rect width="100%" height="100%" fill="none">');
    expect(html.match(/data-resize-corner=/g)).toHaveLength(4);
    for (const x of [left, right]) {
      expect(html).toContain(`left:${x - 18}px;top:207px`);
      expect(html).toContain(`cx="${x}" cy="225"`);
    }
    const down = { button: 0, pointerId: 1, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as React.PointerEvent;
    vi.stubGlobal('document', { addEventListener: vi.fn() });
    try {
      startCanvasConnectionDragImpl(scope as unknown as Parameters<typeof startCanvasConnectionDragImpl>[0],
        down, source.id);
      startCanvasInputActionDragImpl(scope as unknown as Parameters<typeof startCanvasInputActionDragImpl>[0],
        down, target.id);
      expect(scope.setCanvasConnectionDraft).toHaveBeenCalledWith(expect.objectContaining({ fromX: right, fromY: 225 }));
      expect(scope.setCanvasInputActionDraft).toHaveBeenCalledWith(expect.objectContaining({ fromX: left, fromY: 225 }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
