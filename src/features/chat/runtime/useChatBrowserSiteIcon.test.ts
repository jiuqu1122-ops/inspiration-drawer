import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { invoke, hooks } = vi.hoisted(() => ({
  invoke: vi.fn(),
  hooks: {
    state: undefined as unknown,
    set: vi.fn(),
    effect: undefined as (() => void | (() => void)) | undefined,
  },
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('react', () => ({
  useState: () => [hooks.state, hooks.set],
  useEffect: (effect: typeof hooks.effect) => { hooks.effect = effect; },
}));

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const website = 'https://www.example.org';
let useIcon: (url: string) => string | undefined;
let saved: string | null;

async function restart() {
  vi.resetModules();
  useIcon = (await import('./useChatBrowserSiteIcon')).useChatBrowserSiteIcon;
}

beforeEach(async () => {
  saved = null;
  vi.stubGlobal('localStorage', {
    getItem: vi.fn(() => saved),
    setItem: vi.fn((_key: string, value: string) => { saved = value; }),
  });
  invoke.mockReset().mockResolvedValue(png);
  await restart();
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

// Each mount has independent state, including when the same origin is
// displayed in both the start page and another conversation.
function mount(url: string) {
  const update = vi.fn();
  const render = (current = url) => {
    hooks.set = update;
    hooks.state = update.mock.lastCall?.[0];
    return useIcon(current);
  };
  const initial = render();
  const cleanup = hooks.effect?.();
  return { initial, render, update, unmount: () => cleanup?.() };
}

it('passes only the public origin and keeps a new bookmark free of the previous icon', async () => {
  const page = mount('https://WWW.example.org:443/u/abc?token=secret#route');
  const second = mount(website + '/cookies?private=1');
  await vi.waitFor(() => expect(page.render()).toBe(png));
  expect(second.render()).toBe(png);
  expect(invoke).toHaveBeenCalledExactlyOnceWith('chat_browser_site_icon', { origin: website });
  expect(page.render('https://other.example.org')).toBeUndefined();
  page.unmount(); second.unmount();
  expect(mount(website + '/next').initial).toBe(png);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(saved).not.toMatch(/example\.org|token=|private=|cookies/);
});

it('rejects private, reserved, non-default port, malformed and credential-bearing URLs before IPC', async () => {
  for (const url of [
    'not a URL', 'ftp://www.example.org', 'https://id:password@www.example.org', 'https://@www.example.org',
    'https://www.example.org:8443', 'https:///www.example.org', 'http://localhost', 'http://intranet',
    'https://api.local.', 'http://x.internal', 'https://bad_label.org', 'http://10.5.0.1', 'http://127.1',
    'http://0x7f000001', 'https://169.254.169.254', 'https://192.168.0.2', 'http://172.22.33.1',
    'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://[2001:db8::1]', 'https://[fe80::12]',
  ]) expect(mount(url).initial).toBeUndefined();
  const publicSites = ['http://1.1.1.1', 'https://[2606:4700:4700::1111]', 'https://例子.中国'];
  const pages = publicSites.map(mount);
  await vi.waitFor(() => expect(pages.every(page => page.render() === png)).toBe(true));
  expect(invoke).toHaveBeenCalledTimes(publicSites.length);
  for (const site of publicSites) expect(invoke).toHaveBeenCalledWith('chat_browser_site_icon', { origin: new URL(site).origin });
});

it('limits concurrent requests, unsubscribes stale consumers and skips abandoned queued sites', async () => {
  let release!: (icon: string) => void;
  const held = new Promise<string>(resolve => { release = resolve; });
  invoke.mockReturnValue(held);
  const pages = Array.from({ length: 8 }, (_, index) => mount('https://site' + index + '.example.org'));
  const duplicate = mount('https://site0.example.org/elsewhere');
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(4));
  pages[0].unmount(); pages[7].unmount();
  release(png);
  await vi.waitFor(() => expect(pages[6].render()).toBe(png));
  expect(duplicate.render()).toBe(png);
  expect(pages[0].update).not.toHaveBeenCalled();
  expect(pages[7].update).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledTimes(7);
  expect(JSON.stringify(invoke.mock.calls)).not.toContain('site7');
});

it('uses a short in-memory failure cache and never renders external, malformed, oversized or vector results', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const failed = [null, 'https://track.example.org/1.png', 'data:image/svg+xml;base64,PHN2Zy8+',
    'data:image/png;base64,' + 'a'.repeat(120), png + 'A'.repeat(65536)];
  for (const failure of failed) invoke.mockResolvedValueOnce(failure);
  invoke.mockRejectedValueOnce(new Error('offline'));
  const sites = Array.from({ length: failed.length + 1 }, (_, i) => 'https://error' + i + '.example.org');
  const pages = sites.map(mount);
  await vi.waitFor(() => expect(pages.every(page => page.update.mock.calls.length > 0)).toBe(true));
  for (const page of pages) expect(page.render()).toBeUndefined();
  expect(saved).toBeNull();
  expect(mount(sites[0]).update).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledTimes(sites.length);
  vi.setSystemTime(Date.now() + 6 * 60_000);
  const retry = mount(sites[0]);
  await vi.waitFor(() => expect(retry.render()).toBe(png));
  expect(invoke).toHaveBeenCalledTimes(sites.length + 1);
});

it('reuses valid icons after restart, expires them, and handles tampered or unavailable storage', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const first = mount(website);
  await vi.waitFor(() => expect(first.render()).toBe(png));
  expect(saved).toBeTruthy();
  await restart();
  const next = mount(website + '/different');
  await vi.waitFor(() => expect(next.render()).toBe(png));
  expect(invoke).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60_000);
  expect(next.render()).toBe(png);
  await restart();
  const expired = mount(website);
  await vi.waitFor(() => expect(expired.render()).toBe(png));
  expect(invoke).toHaveBeenCalledTimes(2);
  saved = saved!.replace(png, 'data:image/svg+xml;base64,PHN2Zy8+');
  await restart();
  vi.mocked(localStorage.setItem).mockImplementation(() => { throw new Error('quota'); });
  const corrupt = mount(website);
  await vi.waitFor(() => expect(corrupt.render()).toBe(png));
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(mount(website).initial).toBe(png);
});

it('bounds the persistent cache even for sites returning large PNG data URLs', async () => {
  const large = png.replace('AAAAASUV', 'A'.repeat(52_000) + 'AAAAASUV');
  invoke.mockResolvedValue(large);
  const pages = Array.from({ length: 10 }, (_, i) => mount('https://big' + i + '.example.org'));
  await vi.waitFor(() => expect(pages.every(page => page.render() === large)).toBe(true));
  expect(saved!.length).toBeLessThanOrEqual(192 * 1024);
  expect(JSON.parse(saved!).length).toBeLessThan(10);
});
