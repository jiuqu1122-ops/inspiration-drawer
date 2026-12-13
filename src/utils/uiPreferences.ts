// Only for non-critical UI preferences. Task receipts, authentication and
// persisted documents must keep their own explicit failure handling.
let onUnavailable: (() => void) | undefined;
let lastWarningAt = -Infinity;

export function setPreferenceWarningHandler(handler: () => void) {
  onUnavailable = handler;
}

function warn() {
  const now = Date.now();
  if (!onUnavailable || now - lastWarningAt < 30_000) return;
  lastWarningAt = now;
  // A preference may be read in the middle of a React render.
  queueMicrotask(onUnavailable);
}

export const uiPreferences = {
  getItem(key: string, unavailable: string | null = null): string | null {
    try { return localStorage.getItem(key); }
    catch { warn(); return unavailable; }
  },
  setItem(key: string, value: string): boolean {
    try { localStorage.setItem(key, value); return true; }
    catch { warn(); return false; }
  },
  setJSON(key: string, value: unknown): boolean {
    try { return uiPreferences.setItem(key, JSON.stringify(value)); }
    catch { warn(); return false; }
  },
  removeItem(key: string): boolean {
    try { localStorage.removeItem(key); return true; }
    catch { warn(); return false; }
  },
};
