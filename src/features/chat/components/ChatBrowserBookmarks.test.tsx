import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseChatBrowserAddress } from '../runtime/chatBrowserAddress';
import { setChatBrowserBookmark, useChatBrowserBookmarks } from '../storage/chatBrowserBookmarks';
import { WorkspaceBookmarks } from './ChatBrowserBookmarks';

const key = 'workbench-browser-bookmarks';
let data: Map<string, string>;

beforeEach(() => {
  data = new Map();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, value: string) => data.set(k, value),
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

function Home({ start = true }: { start?: boolean }) {
  const items = useChatBrowserBookmarks();
  return <WorkspaceBookmarks allowEmpty={start} onOpenUrl={vi.fn()} bookmarks={{
    items, add: (url, name) => setChatBrowserBookmark(url, true, name), remove: vi.fn(),
  }} />;
}

it('keeps the add tile on an empty new tab without adding empty sections to project tools', () => {
  expect(renderToStaticMarkup(<Home />)).toContain('aria-label="添加网址"');
  expect(renderToStaticMarkup(<Home start={false} />)).toBe('');
});

it('preserves legacy stars and destinations and renders the add tile last', () => {
  const old = 'https://www.example.org/board#pinned';
  data.set(key, JSON.stringify([old, old, null, 'javascript:alert(1)', { url: 'file:///abc' }]));
  const next = parseChatBrowserAddress(' example.org/design?ref=1 ')!;
  expect(setChatBrowserBookmark(next, true, '  灵感  ')).toBe(true);
  expect(JSON.parse(data.get(key)!)).toEqual([{ url: 'https://example.org/design?ref=1', name: '灵感' }, old]);
  const html = renderToStaticMarkup(<Home />);
  expect(html).toContain('title="https://example.org/design?ref=1"');
  expect(html).toContain('aria-label="取消收藏 灵感"');
  expect(html).toContain('>example.org/board<');
  expect(html.indexOf('添加网址')).toBeGreaterThan(html.indexOf(old));
  expect(html).not.toContain('javascript:');
});

it('deduplicates a named shortcut and the address-bar star without losing other paths on the site', () => {
  const url = 'https://example.org/';
  setChatBrowserBookmark(url + 'other', true);
  setChatBrowserBookmark(url, true, '资料');
  setChatBrowserBookmark('https://EXAMPLE.org:443', true);
  expect(JSON.parse(data.get(key)!)).toEqual([{ url, name: '资料' }, url + 'other']);
  setChatBrowserBookmark(url, false);
  expect(JSON.parse(data.get(key)!)).toEqual([url + 'other']);
  expect(renderToStaticMarkup(<Home />)).not.toContain('资料');
});

it('does not save unsupported schemes or credentials', () => {
  for (const url of ['file:///C:/local', 'https://user:pw@example.org', 'javascript:alert(1)', 'not an address']) {
    expect(setChatBrowserBookmark(url, true)).toBe(false);
  }
  expect(data.has(key)).toBe(false);
});
