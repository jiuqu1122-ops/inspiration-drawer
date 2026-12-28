import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { clamp } from '../../common';
import type { WorkbenchBrowserWindow } from '../browser/useChatBrowserPreview';
import { ChatWorkbenchPreview, type WorkspaceTab } from './ChatWorkbenchPreview';
import { ChatBrowserStartPage } from './ChatWorkspaceHome';

const handles = ['n', 'e', 's', 'w', 'ne', 'se', 'sw', 'nw'] as const;
type Direction = typeof handles[number];
type WindowRect = { left: number; top: number; width: number; height: number };
type Gesture = { pointerId: number; x: number; y: number; rect: WindowRect; direction?: Direction };

const minWidth = 340;
const minHeight = 240;

function fit(rect: WindowRect, width: number, height: number): WindowRect {
  const fittedWidth = clamp(rect.width, Math.min(minWidth, width), width);
  const fittedHeight = clamp(rect.height, Math.min(minHeight, height), height);
  return {
    left: clamp(rect.left, 0, width - fittedWidth),
    top: clamp(rect.top, 0, height - fittedHeight),
    width: fittedWidth,
    height: fittedHeight,
  };
}

export function ChatFloatingBrowserWindow({ browser }: { browser: WorkbenchBrowserWindow }) {
  const { target: host, minimized, preview } = browser;
  const [mode, setMode] = useState<WorkspaceTab>('workspace');
  const [bounds, setBounds] = useState<WindowRect>();
  const [expanded, setExpanded] = useState(false);
  const gesture = useRef<Gesture | undefined>(undefined);

  useLayoutEffect(() => {
    const resize = new ResizeObserver(() => {
      const { clientWidth, clientHeight } = host;
      if (!clientWidth || !clientHeight) return;
      setBounds(current => current && fit(current, clientWidth, clientHeight));
    });
    resize.observe(host);
    return () => resize.disconnect();
  }, [host]);

  const begin = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || gesture.current) return;
    const target = event.target as Element;
    const direction = target.closest<HTMLElement>('[data-browser-resize]')?.dataset.browserResize as Direction | undefined;
    if (!direction && (!target.closest('[data-browser-titlebar]') || target.closest('button'))) return;
    const frame = event.currentTarget.getBoundingClientRect();
    const workArea = host.getBoundingClientRect();
    const rect = {
      left: frame.left - workArea.left - host.clientLeft,
      top: frame.top - workArea.top - host.clientTop,
      width: frame.width,
      height: frame.height,
    };
    gesture.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, rect, direction };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  };

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const active = gesture.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const dx = event.clientX - active.x;
    const dy = event.clientY - active.y;
    const { clientWidth: width, clientHeight: height } = host;
    const rect = fit(active.rect, width, height);
    const { direction } = active;
    setExpanded(false);
    if (!direction) {
      setBounds(fit({ ...rect, left: rect.left + dx, top: rect.top + dy }, width, height));
      return;
    }

    const right = rect.left + rect.width;
    const bottom = rect.top + rect.height;
    const minimumWidth = Math.min(minWidth, rect.width);
    const minimumHeight = Math.min(minHeight, rect.height);
    const left = direction.includes('w') ? clamp(rect.left + dx, 0, right - minimumWidth) : rect.left;
    const top = direction.includes('n') ? clamp(rect.top + dy, 0, bottom - minimumHeight) : rect.top;
    const nextRight = direction.includes('e') ? clamp(right + dx, left + minimumWidth, width) : right;
    const nextBottom = direction.includes('s') ? clamp(bottom + dy, top + minimumHeight, height) : bottom;
    setBounds({ left, top, width: nextRight - left, height: nextBottom - top });
  };

  const end = (event: PointerEvent<HTMLDivElement>) => {
    if (gesture.current?.pointerId === event.pointerId) gesture.current = undefined;
  };

  return createPortal(<div className="chat-workbench-floating" data-expanded={expanded} hidden={minimized}
    style={!expanded && bounds ? { ...bounds, right: 'auto', bottom: 'auto' } : undefined}
    onPointerDown={begin} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}>
    <ChatWorkbenchPreview ref={preview} mode={mode} onModeChange={setMode} browserRequest={browser.request} expanded={expanded}
      browserObscured={minimized} onMinimize={browser.onMinimize}
      onClose={browser.onClose} onExpand={() => setExpanded(previous => !previous)}
      workspace={(onOpenUrl, _onOpenCode, bookmarks) => <ChatBrowserStartPage onOpenUrl={onOpenUrl} bookmarks={bookmarks} />} />
    {handles.map(direction => <div className="chat-workbench-floating__resize" data-browser-resize={direction} aria-hidden="true" key={direction} />)}
  </div>, host);
}
