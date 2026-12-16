import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatMarkdown } from '../components/ChatMarkdown';
import { listenForChatLinks, navigateInChat } from './chatOpenLink';

const url = 'http://127.0.0.1:41857/site/index.html';

describe('chat sidebar navigation', () => {
  beforeEach(() => { vi.stubGlobal('window', new EventTarget()); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('requests the visible dock once without claiming the page loaded', () => {
    const open = vi.fn(() => true);
    const stop = listenForChatLinks('active', open);
    expect(navigateInChat('active', { url })).toEqual({ navigationRequested: true, location: 'chat_sidebar', url });
    expect(open).toHaveBeenCalledExactlyOnceWith(url);
    stop();
    expect(navigateInChat('active', { url })).toMatchObject({ navigationRequested: false });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('supplies clickable guidance without navigating a different conversation or leaking Markdown', () => {
    const open = vi.fn(() => true);
    listenForChatLinks('active', open);
    const target = 'https://example.org/page)?a=1&copy;=2#preview';
    const result = navigateInChat('background', { url: target });
    expect(open).not.toHaveBeenCalled();
    expect(result).toMatchObject({ navigationRequested: false, url: target });
    if (!('userMessage' in result)) throw new Error('missing manual preview link');
    const html = renderToStaticMarkup(<ChatMarkdown content={String(result.userMessage)} messageId="reply" />);
    expect(html).toContain('点击');
    expect(html).toContain('右侧栏');
    expect(html).not.toContain('不可用');
    expect(html.match(/href="[^"]*"/g)).toEqual(['href="https://example.org/page)?a=1&amp;copy;=2#preview"']);
  });

  it('offers a localhost link if the dock declines the request', () => {
    const open = vi.fn(() => false);
    listenForChatLinks('active', open);
    expect(navigateInChat('active', { url })).toMatchObject({ navigationRequested: false, userMessage: expect.stringContaining(url) });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it.each([{ url: 'file:///secret' }, { url: 'javascript:alert(0)' }, { url: 'https://u:p@example.org/' },
    { url: 'bad url' }, { url, extra: true }, { url: url + 'a'.repeat(8192) }])('rejects invalid requests before opening or returning a link', args => {
    const open = vi.fn(() => true);
    listenForChatLinks('active', open);
    expect(() => navigateInChat('active', args)).toThrow();
    expect(open).not.toHaveBeenCalled();
  });
});
