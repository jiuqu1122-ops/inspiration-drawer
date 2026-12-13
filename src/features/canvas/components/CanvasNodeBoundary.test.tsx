import { act, createRef, useEffect, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CanvasNodeBoundary } from './CanvasNodeBoundary';

it('isolates a broken node across updates and only remounts its content on manual retry', async () => {
  const win = Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, setTimeout, clearTimeout });
  const doc = Object.assign(new EventTarget(), { nodeType: 9, defaultView: win, activeElement: null });
  const element = (name: string) => Object.assign(new EventTarget(), {
    nodeType: 1, tagName: name.toUpperCase(), nodeName: name.toUpperCase(), ownerDocument: doc,
    namespaceURI: 'http://www.w3.org/1999/xhtml', style: {}, appendChild() {}, removeChild() {},
    setAttribute() {}, removeAttribute() {},
  });
  Object.assign(doc, { createElement: element });
  Object.assign(win, { document: doc });
  vi.stubGlobal('window', win); vi.stubGlobal('document', doc); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const caught = vi.fn();
  const root = createRoot(element('div') as unknown as HTMLElement, { onCaughtError: caught });
  const unmount = vi.fn();
  function Sibling() { useEffect(() => () => { unmount(); }, []); return null; }
  let broken = true;
  const child = vi.fn(() => { if (broken) throw new Error('fixture'); return null; });
  const Child = child;
  const ref = createRef<CanvasNodeBoundary>();
  const render = (x: number) => root.render(<><Sibling /><CanvasNodeBoundary ref={ref} item={{
    id: 'broken', x, y: 5, width: 350, height: 150,
    item: { id: 'asset', type: 'text', content: '', createdAt: 0 },
  }}><Child /></CanvasNodeBoundary></>);
  try {
    await act(async () => render(1));
    expect(caught).toHaveBeenCalledTimes(1);
    expect(ref.current?.state.failed).toBe(true);
    const attempts = child.mock.calls.length;
    broken = false;
    await act(async () => render(2));
    expect(child.mock.calls).toHaveLength(attempts);
    const fallback = ref.current!.render() as ReactElement<{ children: ReactElement<{ onClick: (e: unknown) => void }>[] }>;
    await act(async () => fallback.props.children[1].props.onClick({ stopPropagation() {} }));
    expect(ref.current?.state.failed).toBe(false);
    expect(child.mock.calls.length).toBeGreaterThan(attempts);
    expect(unmount).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
