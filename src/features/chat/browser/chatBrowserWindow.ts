import type { BrowserOpenRequest } from '../components/ChatWorkbenchPreview';

export type BrowserOrigin = 'drawer' | 'canvas';
type BrowserState = { request: BrowserOpenRequest; minimized: boolean; origin: BrowserOrigin } | undefined;
type BrowserAction = { type: 'open'; url?: string; origin?: BrowserOrigin } | { type: 'minimize' | 'close' };

export function reduceBrowserWindow(state: BrowserState, action: BrowserAction): BrowserState {
  switch (action.type) {
    case 'open':
      // Reusing the exact request prevents the preview from replaying the initial
      // URL or returning to the start page when the user restores the window.
      if (state?.minimized && !action.url) return { ...state, minimized: false };
      return { request: { url: action.url }, minimized: false, origin: state?.origin ?? action.origin ?? 'drawer' };
    case 'minimize':
      return !state || state.minimized ? state : { ...state, minimized: true };
    case 'close':
      return undefined;
  }
}
