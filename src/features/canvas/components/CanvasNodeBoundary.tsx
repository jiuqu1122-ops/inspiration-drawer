import { Component, type ReactNode } from 'react';
import { recordReactRenderError } from '../../../utils/rendererDiagnostics';
import type { CanvasImageItem } from '../../canvasModel';

// Inside the memoized node gate. Zoom, selection and progress updates must not
// repeatedly mount a broken child or unmount unaffected nodes and active jobs.
export class CanvasNodeBoundary extends Component<
  { item: CanvasImageItem; children: ReactNode }, { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown) { recordReactRenderError(error); }

  render() {
    if (!this.state.failed) return this.props.children;
    const { id, x, y, width } = this.props.item;
    return (
      <div data-canvas-item-id={id} role="alert" data-no-drag="true"
        className="absolute rounded-lg border border-stone-400 bg-white p-3 text-xs text-stone-700 dark:bg-stone-900 dark:text-stone-200"
        style={{ left: x, top: y, width: Math.max(160, Math.min(width, 340)) }}
        onPointerDown={event => event.stopPropagation()}>
        <p>此节点暂时无法显示，其他节点仍可使用。</p>
        <button type="button" className="mt-2 rounded border px-2 py-1" onClick={event => {
          event.stopPropagation();
          this.setState({ failed: false });
        }}>重新显示</button>
      </div>
    );
  }
}
