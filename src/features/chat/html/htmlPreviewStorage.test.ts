import { describe, expect, it } from 'vitest';
import { buildChatHtmlPreviewDocument } from './chatHtmlPreviewDocument';
import { HTML_PREVIEW_STORAGE_SCRIPT } from './htmlPreviewStorage';

function preview() {
  const frame = {} as Pick<Window, 'localStorage' | 'sessionStorage'>;
  const blocked = () => { throw new DOMException('Opaque origin', 'SecurityError'); };
  for (const name of ['localStorage', 'sessionStorage']) {
    Object.defineProperty(frame, name, { configurable: true, get: blocked });
  }
  new Function('window', HTML_PREVIEW_STORAGE_SCRIPT)(frame);
  return frame;
}

describe('HTML preview storage', () => {
  it('installs the fallback before the first page script runs without rewriting the page', () => {
    const source = '<script>const saved = localStorage.getItem("state");</script>';
    const doc = buildChatHtmlPreviewDocument(source);
    expect(doc).toContain(source);
    expect(doc.slice(0, doc.indexOf(source))).toContain(HTML_PREVIEW_STORAGE_SCRIPT);
    const { localStorage, sessionStorage } = preview();
    expect(localStorage.getItem('state')).toBeNull();
    localStorage.state = 42;
    sessionStorage.setItem('state', 'other');
    expect(localStorage.getItem('state')).toBe('42');
    expect(sessionStorage.state).toBe('other');
    expect(preview().localStorage.getItem('state')).toBeNull();
    expect(preview().sessionStorage.getItem('state')).toBeNull();
  });

  it('supports enumeration, removal and clearing, including empty and reserved keys', () => {
    const store = preview().localStorage;
    store.setItem('', '');
    store.setItem('__proto__', 'safe');
    store.theme = 'light';
    expect(store.getItem('__proto__')).toBe('safe');
    expect(store.key(0)).toBe('');
    expect(store.key(3)).toBeNull();
    expect(Object.keys(store)).toEqual(['', '__proto__', 'theme']);
    store.removeItem('__proto__');
    delete store.theme;
    expect(store.length).toBe(1);
    expect(store.getItem('')).toBe('');
    store.clear();
    expect(store.length).toBe(0);
  });

  it('keeps the old value on quota errors and releases the space on removal', () => {
    const store = preview().sessionStorage;
    const large = 'x'.repeat(5 * 1024 * 1024 - 1);
    store.setItem('a', large);
    expect(() => store.setItem('a', large + 'x')).toThrowError(expect.objectContaining({ name: 'QuotaExceededError' }));
    expect(store.getItem('a')?.length).toBe(large.length);
    store.removeItem('a');
    store.setItem('b', large);
    expect(store.length).toBe(1);
  });
});
