import { describe, expect, it, vi } from 'vitest';
import { resolveChatPublicPageSourceTurn as sourceTurn } from '../runtime/chatPublicPageSource';
import { formatEmbeddedBrowserTurn, matchesVisibleUiReference, prepareEmbeddedBrowserHandoff, resolveEmbeddedBrowserIntent as resolve, resolveUiReferenceUrl, standaloneBrowserDraft } from './chatEmbeddedBrowserIntent';
import { emptyBrowserTabs, reduceBrowserTabs } from './chatBrowserTabs';

type Message = Parameters<typeof resolve>[0]['messages'][number];
const user = (content: string, conversationId = 'A', role: Message['role'] = 'user'): Message => ({ conversationId, role, content, status: 'completed' });
const page = 'https://example.org/story', other = 'https://example.net/other';
const request = '请用内嵌浏览器研究这个网页';
const run = (text: string, messages: Message[] = [], getVisibleUrl?: () => string | undefined) => resolve({ text, messages, conversationId: 'A', getVisibleUrl });

it('binds a rendered design reference to a URL provided by the user in this chat', () => {
  const address = 'https://cmfpin.com/';
  expect(resolveUiReferenceUrl(address, '照 cmfpin.com 的界面做个抽屉插件', 'A', [])).toBe(address);
  expect(resolveUiReferenceUrl(address, '参考这个站点的操作方式', 'A', [user('cmfpin.com')])).toBe(address);
  expect(resolveUiReferenceUrl(address, `改为参考 ${other}`, 'A', [user('cmfpin.com')])).toBeUndefined();
  expect(resolveUiReferenceUrl(address, '参考这个站点', 'A', [user(address, 'B'), user(address, 'A', 'assistant')])).toBeUndefined();
  expect(matchesVisibleUiReference(address, 'https://www.cmfpin.com/')).toBe(true);
  expect(matchesVisibleUiReference(address, 'https://www.cmfpin.com/?session=private')).toBe(false);
  expect(matchesVisibleUiReference(address, 'https://www.cmfpin.com/not-the-same-page')).toBe(false);
});

describe('explicit, conversation-local WebView requests', () => {
  it.each(['用内嵌浏览器打开', '请用内置浏览器查看', '用内嵌的浏览器看', '用工作台浏览器研究', '在应用内 WebView 里查看', 'Study this page in the built-in browser'])('%s', text => {
    expect(run(`${text}：${page}`)).toEqual({ kind: 'open', url: page, source: 'input' });
  });
  it('opens bare domains typed in the request or earlier in the conversation', () => {
    const url = 'https://cmfpin.com/';
    expect(run('用内置浏览器打开 cmfpin.com')).toEqual({ kind: 'open', url, source: 'input' });
    expect(run(request, [user('cmfpin.com')])).toEqual({ kind: 'open', url, source: 'history' });
  });
  it.each(['查源码', '看看这个网页', '用 Edge 打开', '不要用内置浏览器打开', '请实现用内置浏览器打开网页', '“用内嵌浏览器查看网页”是什么意思', '内置浏览器的设置', '如何用内置浏览器研究网页'])('does not commandeer %s', text => {
    const visible = vi.fn(() => page);
    expect(run(`${text} ${other}`, [user(page)], visible)).toEqual({ kind: 'none' });
    expect(visible).not.toHaveBeenCalled();
  });
  it('deduplicates canonical addresses, tight Markdown punctuation and balanced parentheses; explicit beats historical/visible', () => {
    const visible = vi.fn(() => other);
    const a = 'https://EXAMPLE.org:443/a(b)?lang=en';
    expect(run(`${request}：[链接](${a})，或者 <${a.toLowerCase()}>。`, [user(other)], visible)).toEqual({ kind: 'open', url: a.replace('EXAMPLE.org:443', 'example.org'), source: 'input' });
    expect(visible).not.toHaveBeenCalled();
  });
  it('never chooses among ambiguous addresses or revives one from a different chat, a tool, an assistant, an imported transcript, or stale turns', () => {
    const repeat = [user(page), user(page)];
    expect(run(request, repeat)).toEqual({ kind: 'open', url: page, source: 'history' });
    expect(run(`${request} ${page} ${other}`, repeat).kind).toBe('clarify');
    expect(run(request, [...repeat, user(other)]).kind).toBe('clarify');
    expect(run(request, [user(page, 'B'), user(page, 'A', 'assistant'), user(page, 'A', 'tool'),
      user(`参考会话「B」最近的对话，仅作背景资料\n助手：${page}`), user(formatEmbeddedBrowserTurn('研究当前页', page))]).kind).toBe('clarify');
    expect(run(request, [user(page), ...Array.from({ length: 6 }, () => user('无链接的近况'))]).kind).toBe('clarify');
  });
  it('only consults a visible tab when the user actually says current page; no fallback to a hidden tab or old link', () => {
    const visible = vi.fn(() => page);
    expect(run(request, [], visible).kind).toBe('clarify');
    expect(visible).not.toHaveBeenCalled();
    expect(run('用内置浏览器查看当前页面', [user(other)], visible)).toEqual({ kind: 'open', url: page, source: 'visible' });
    expect(visible).toHaveBeenCalledOnce();
    expect(run('用内置浏览器查看当前页面', [user(other)], () => undefined).kind).toBe('clarify');
    expect(run('用内置浏览器查看当前页面', [], () => `${page}?q=private`).kind).toBe('clarify');
  });
  it.each(['http://localhost/', 'http://127.1/', 'http://[::1]/', 'https://example.org:8443/', 'http://notes.internal/',
    'file:///private', 'javascript:alert(1)', 'ftp://example.org/pub', 'https:/broken', 'localhost:3000', 'other.example.local',
    'https://example.org/?token=private', 'https://example.org/#access_token=private', 'https://user:private@example.org',
    'https://example.org/oauth/callback', 'https://accounts.example.org/sign-in'])('refuses %s without borrowing a previous public target', raw => {
    const decision = run(`${request} ${raw}`, [user(page)]);
    expect(decision.kind).toBe('clarify');
    expect(JSON.stringify(decision)).not.toContain('private');
  });
});

describe('UI → actual isolated source resolver', () => {
  it.each([request, '先用内置浏览器打开，然后分析一下内容', 'Study the current page in the embedded browser'])('hands the exact, frozen address to the source turn: %s', text => {
    const route = prepareEmbeddedBrowserHandoff(text, page, 'A', false, false);
    expect(route).toHaveProperty('content');
    if (!('content' in route)) throw Error(route.notice);
    expect(route.content).toContain(text);
    expect(sourceTurn(user(route.content), [user(other)])).toMatchObject({ kind: 'read', url: page });
  });
  it('does not send navigation alone, an opt-out, a canvas turn or attachments down the general model path', () => {
    expect(prepareEmbeddedBrowserHandoff(`用内置浏览器打开 ${page}`, page, 'A', false, false)).not.toHaveProperty('content');
    expect(prepareEmbeddedBrowserHandoff('用内置浏览器打开看看，但不要读取内容', page, 'A', false, false)).not.toHaveProperty('content');
    for (const [canvas, attachments] of [[true, false], [false, true]]) expect(prepareEmbeddedBrowserHandoff(request, page, 'A', canvas, attachments)).not.toHaveProperty('content');
  });
  it('reuses the active tab atomically, also after a redirect, tab switch or close', () => {
    const open = (id: string, url: string) => ({ type: 'open' as const, id, url });
    const one = reduceBrowserTabs(emptyBrowserTabs, open('one', 'https://EXAMPLE.org'));
    expect(reduceBrowserTabs(one, open('two', 'https://example.org/'))).toBe(one);
    const redirected = reduceBrowserTabs(one, { type: 'navigate', id: 'one', url: page });
    const two = reduceBrowserTabs(redirected, open('two', other));
    const reused = reduceBrowserTabs(two, open('unused', page));
    expect(reused).toEqual({ tabs: [{ id: 'one', url: page }, { id: 'two', url: other }], active: 'one' });
    expect(reduceBrowserTabs(reused, { type: 'close', id: 'one' }).active).toBe('two');
  });
});

describe('busy source requests are independent turns, never desktop steering', () => {
  it.each([[`查源码 ${page}`, []], ['查源码', [user(page)]], [page, [user('查源码')]]] as const)('binds %s when queued, not when drained', (text, history) => {
    const route = standaloneBrowserDraft(text, 'A', history);
    expect(route?.kind).toBe('source');
    if (route?.kind !== 'source') throw Error('not a standalone turn');
    expect(sourceTurn(user(route.content), [user(other)])).toMatchObject({ kind: 'read', url: page });
  });
  it('foreign history cannot supply a source URL; ordinary steering still works', () => {
    expect(standaloneBrowserDraft('查源码', 'A', [user(page, 'B')])?.kind).toBe('clarify');
    expect(standaloneBrowserDraft('请把配色改深一点', 'A', [user(page)])).toBeNull();
    expect(standaloneBrowserDraft('  ', 'A', [user(page)])).toBeNull();
  });
});
