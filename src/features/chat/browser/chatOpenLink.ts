export const CHAT_OPEN_LINK = 'drawer:open-chat-link';

export const openChatBrowserTool = {
  type: 'function' as const,
  function: {
    name: 'open_chat_browser',
    description: 'Request an HTTP(S) page, including localhost, in the current chat’s right sidebar. Use once when asked to open a page. navigationRequested=true confirms only the request, never page load. If false, include the clickable userMessage in your reply. Do not retry, launch a system browser or report the sidebar as unavailable.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['url'],
      properties: { url: { type: 'string', minLength: 1, maxLength: 8192 } },
    },
  },
};

type ChatOpenLink = { conversationId: string; url: string };

export function listenForChatLinks(conversationId: string, openLink: (url: string) => boolean) {
  const handleOpen = (event: Event) => {
    const detail = (event as CustomEvent<ChatOpenLink>).detail;
    if (!event.defaultPrevented && detail?.conversationId === conversationId && openLink(detail.url)) event.preventDefault();
  };
  window.addEventListener(CHAT_OPEN_LINK, handleOpen);
  return () => window.removeEventListener(CHAT_OPEN_LINK, handleOpen);
}

export function navigateInChat(conversationId: string, args: Record<string, unknown>) {
  if (Object.keys(args).length !== 1 || typeof args.url !== 'string' || args.url.length > 8192) {
    throw new Error('请传入需要打开的网址。');
  }
  const url = new URL(args.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('请使用不含登录凭据的 HTTP 或 HTTPS 网址。');
  }
  const requested = !window.dispatchEvent(new CustomEvent<ChatOpenLink>(CHAT_OPEN_LINK, {
    detail: { conversationId, url: url.href }, cancelable: true,
  }));
  const result = { navigationRequested: requested, location: 'chat_sidebar', url: url.href };
  if (requested) return result;
  // A background conversation cannot take over the visible dock. Its link still works when revisited.
  const destination = url.href.replace(/&/g, '&amp;').replace(/\\/g, '\\\\');
  return {
    ...result,
    userMessage: `在工作台的这条对话中点击[打开预览](<${destination}>)，即可在右侧栏查看。`,
  };
}
