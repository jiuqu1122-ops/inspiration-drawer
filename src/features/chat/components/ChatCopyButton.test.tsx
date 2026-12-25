import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { act, Children, isValidElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { ChatCopyButton } from './ChatCopyButton';
import { ChatMessage } from './ChatMessage';

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }));

const text = '  用户原文\n第二行 https://example.org/测试  ';
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

// Exercise the button's real state, click handler and timer without a native window.
async function mount(kind: ComponentProps<typeof ChatCopyButton>['kind'] = 'user') {
  const win = Object.assign(new EventTarget(), { HTMLIFrameElement: class {} });
  const doc = Object.assign(new EventTarget(), { nodeType: 9, defaultView: win, activeElement: null });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1, tagName: 'DIV', ownerDocument: doc, namespaceURI: 'http://www.w3.org/1999/xhtml',
  });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(container as unknown as HTMLElement);
  let tree!: ReturnType<typeof ChatCopyButton>;
  function Probe() {
    tree = ChatCopyButton({ text, kind });
    return null;
  }
  await act(async () => root!.render(<Probe />));
  return {
    click() {
      for (const child of Children.toArray(tree.props.children)) {
        if (isValidElement<{ onClick: () => Promise<void> }>(child) && child.type === 'button') return child.props.onClick();
      }
      throw new Error('Missing copy button');
    },
    html: () => renderToStaticMarkup(tree),
  };
}

it('puts the icon next to the user timestamp and omits it for an empty user message', () => {
  const message = { id: 'u', conversationId: 'c', createdAt: 1234, content: text, status: 'completed', role: 'user', attachments: [], toolCalls: [] } as const;
  const render = (content: string) => renderToStaticMarkup(<ChatMessage message={{ ...message, content, attachments: [], toolCalls: [] }} />);
  expect(render(text)).toMatch(/chat-message__meta.*<time [^>]*>\d{2}:\d{2}<\/time>.*aria-label="复制消息"/s);
  expect(render('  ')).not.toContain('复制消息');
});

it('waits for native success, preserves the original text, then clears visible feedback', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('isTauri', true);
  vi.stubGlobal('navigator', {});
  let complete!: () => void;
  vi.mocked(writeText).mockReturnValue(new Promise<void>(resolve => { complete = resolve; }));
  const button = await mount();
  let pending!: Promise<void>;
  await act(async () => { pending = button.click(); });
  expect(writeText).toHaveBeenCalledExactlyOnceWith(text);
  expect(button.html()).toContain('复制中');
  expect(button.html()).not.toContain('已复制');
  await act(async () => { complete(); await pending; });
  expect(button.html()).toContain('role="status">已复制');
  await act(async () => { vi.advanceTimersByTime(2000); });
  expect(button.html()).not.toContain('已复制');
});

it('falls back to the browser after a denied native request', async () => {
  vi.stubGlobal('isTauri', true);
  vi.mocked(writeText).mockRejectedValue(new Error('unavailable'));
  const web = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText: web } });
  const button = await mount('assistant');
  await act(async () => button.click());
  expect(writeText).toHaveBeenCalledExactlyOnceWith(text);
  expect(web).toHaveBeenCalledExactlyOnceWith(text);
  expect(button.html()).toContain('>已复制<');
});

it('reports failure if both paths fail and lets the user retry', async () => {
  vi.stubGlobal('isTauri', true);
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
  vi.mocked(writeText).mockRejectedValueOnce(new Error('locked')).mockResolvedValueOnce(undefined);
  const button = await mount();
  await act(async () => button.click());
  expect(button.html()).toContain('role="status">复制失败');
  expect(button.html()).not.toContain('已复制');
  await act(async () => button.click());
  expect(button.html()).toContain('role="status">已复制');
  expect(button.html()).not.toContain('复制失败');
});

it('does not call native code in a browser and handles a missing Web Clipboard API', async () => {
  vi.stubGlobal('isTauri', false);
  vi.stubGlobal('navigator', {});
  const button = await mount('code');
  await act(async () => button.click());
  expect(writeText).not.toHaveBeenCalled();
  expect(button.html()).toContain('>复制失败');
  expect(button.html()).not.toContain('已复制');
});
