import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { BrowserOpenRequest, WorkbenchBrowserHandle } from '../components/ChatWorkbenchPreview';

type BrowserWindow = { request: BrowserOpenRequest; target: HTMLElement; onClose: () => void };
type Target = { conversationId: string; url: string };

/** Instance-local only: a hidden ChatHost, a different conversation or a background tab is not a URL source. */
export function useChatBrowserPreview(conversationId: string, visible: boolean, shell: RefObject<HTMLElement | null>, launcher?: BrowserWindow) {
  const dock = useRef<WorkbenchBrowserHandle>(null);
  const floating = useRef<WorkbenchBrowserHandle>(null);
  const nextDock = useRef<Target | undefined>(undefined);
  const [local, setLocal] = useState<Target>();
  const lastSession = useRef(conversationId);
  const switched = lastSession.current !== conversationId;
  const window = !switched ? launcher ?? (visible && shell.current && local?.conversationId === conversationId
    ? { target: shell.current, request: local, onClose: () => setLocal(undefined) } : undefined) : undefined;

  useLayoutEffect(() => {
    if (lastSession.current !== conversationId) {
      lastSession.current = conversationId;
      // Do not replay the rail's last open request under the new conversation's key.
      launcher?.onClose();
      if (nextDock.current?.conversationId !== conversationId) nextDock.current = undefined;
    }
    if (local && (local.conversationId !== conversationId || !visible || launcher)) setLocal(undefined);
  }, [conversationId, launcher, local, visible]);

  const attachDock = useCallback((panel: WorkbenchBrowserHandle | null) => {
    dock.current = panel;
    const pending = nextDock.current;
    if (panel && pending?.conversationId === conversationId) {
      nextDock.current = undefined;
      panel.openUrl(pending.url);
    }
  }, [conversationId]);

  const front = () => window ? floating.current : dock.current; // no fallback through an obscuring float
  return {
    window, floatingRef: floating, attachDock,
    getVisibleUrl: () => visible && !switched ? front()?.getVisibleUrl() : undefined,
    readVisibleStructure: async (url: string) => visible && !switched ? front()?.readVisibleStructure(url) : undefined,
    openDock(url: string, id: string, showDock: () => void) {
      // A switch commits in the layout effect above and need not cause another render.
      if (id !== conversationId || !visible || lastSession.current !== conversationId) return false;
      window?.onClose();
      if (dock.current) dock.current.openUrl(url);
      else nextDock.current = { conversationId: id, url };
      showDock();
      return true;
    },
    open(url: string, id: string, showDock?: () => void) {
      const panel = id === conversationId && visible && !switched ? front() : null;
      if (panel) panel.openUrl(url);
      else if (showDock) { nextDock.current = { conversationId: id, url }; showDock(); }
      else setLocal({ conversationId: id, url });
    },
  };
}
