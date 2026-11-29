// The active id and the tab list must change together: two opens can be queued before React renders.
type Tab = { id: string; url: string };
export type BrowserTabs = { tabs: Tab[]; active: string };
export const emptyBrowserTabs: BrowserTabs = { tabs: [], active: '' };
export type TabAction = { type: 'open' | 'navigate'; id: string; url: string } | { type: 'select' | 'close'; id: string };

export function reduceBrowserTabs(state: BrowserTabs, action: TabAction): BrowserTabs {
  switch (action.type) {
    case 'open': {
      const url = new URL(action.url).href;
      const existing = state.tabs.find(t => t.id === state.active && t.url === url) ?? state.tabs.find(t => t.url === url);
      if (existing) return existing.id === state.active ? state : { ...state, active: existing.id };
      return { tabs: [...state.tabs, { id: action.id, url }], active: action.id };
    }
    case 'navigate':
      return state.tabs.some(t => t.id === action.id && t.url !== action.url)
        ? { ...state, tabs: state.tabs.map(t => t.id === action.id ? { ...t, url: action.url } : t) } : state;
    case 'select':
      return state.tabs.some(t => t.id === action.id) ? { ...state, active: action.id } : state;
    case 'close': {
      const tabs = state.tabs.filter(t => t.id !== action.id);
      return { tabs, active: state.active !== action.id ? state.active : tabs[tabs.length - 1]?.id ?? '' };
    }
  }
}
