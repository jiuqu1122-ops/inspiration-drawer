import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import type { BrowserOpenRequest, WorkbenchBrowserHandle } from '../components/ChatWorkbenchPreview';
import type { BrowserOrigin } from './chatBrowserWindow';

export type WorkbenchBrowserWindow = {
  request: BrowserOpenRequest;
  origin: BrowserOrigin;
  preview: RefObject<WorkbenchBrowserHandle | null>;
  target: HTMLElement;
  minimized: boolean;
  onMinimize: () => void;
  onClose: () => void;
};
export type BrowserBridge = {
  window?: WorkbenchBrowserWindow;
  openBrowser?: (url: string, origin: BrowserOrigin) => void;
};
type Target = { conversationId: string; url: string };

/** Instance-local only: a hidden ChatHost, a different conversation or a background tab is not a URL source. */
export function useChatBrowserPreview(conversationId: string, visible: boolean, variant: BrowserOrigin, browser?: BrowserBridge) {
  const dock = useRef<WorkbenchBrowserHandle>(null);
  const nextDock = useRef<Target | undefined>(undefined);
  const lastSession = useRef(conversationId);
  const launcherOwner = useRef<string | undefined>(undefined);
  const launcher = browser?.window;
  const ownsWindow = launcher?.origin === variant;

  useLayoutEffect(() => {
    if (!ownsWindow) launcherOwner.current = undefined;
    else launcherOwner.current ??= conversationId;
    if (lastSession.current !== conversationId) {
      lastSession.current = conversationId;
      if (ownsWindow && !launcher.minimized) launcher.onMinimize();
      if (nextDock.current?.conversationId !== conversationId) nextDock.current = undefined;
    }
  }, [conversationId, launcher, ownsWindow]);

  const attachDock = useCallback((panel: WorkbenchBrowserHandle | null) => {
    dock.current = panel;
    const pending = nextDock.current;
    if (panel && pending?.conversationId === conversationId) {
      nextDock.current = undefined;
      panel.openUrl(pending.url);
    }
  }, [conversationId]);

  const front = () => {
    if (lastSession.current !== conversationId) return null;
    if (!launcher || launcher.minimized) return dock.current;
    // Never fall back to an obscured dock or expose another session's browser.
    return ownsWindow && launcherOwner.current === conversationId ? launcher.preview.current : null;
  };
  const openInDock = (url: string, id: string, showDock: () => void) => {
    if (launcher && !launcher.minimized) launcher.onMinimize();
    if (id === conversationId && dock.current) dock.current.openUrl(url);
    else nextDock.current = { conversationId: id, url };
    showDock();
  };
  return {
    attachDock,
    getVisibleUrl: () => visible ? front()?.getVisibleUrl() : undefined,
    readVisibleStructure: async (url: string) => visible ? front()?.readVisibleStructure(url) : undefined,
    openDock(url: string, id: string, showDock: () => void) {
      // A switch commits in the layout effect above and need not cause another render.
      if (id !== conversationId || !visible || lastSession.current !== conversationId) return false;
      openInDock(url, id, showDock);
      return true;
    },
    open(url: string, id: string, showDock?: () => void) {
      const panel = id === conversationId && visible ? front() : null;
      if (panel) panel.openUrl(url);
      else if (showDock) openInDock(url, id, showDock);
      else browser?.openBrowser?.(url, variant);
    },
  };
}
