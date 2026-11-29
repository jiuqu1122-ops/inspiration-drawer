export const CHAT_OPEN_LINK = 'drawer:open-chat-link';

export const openChatBrowserTool = {
  type: 'function' as const,
  function: {
    name: 'open_chat_browser',
    description: 'Open a requested HTTP or HTTPS page in the current chat’s right sidebar. Supports local dashboards reached through localhost. The result confirms navigation was requested, not that the page loaded. Prefer this tool over system-browser shell commands when the user asks to open a page.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['url'],
      properties: { url: { type: 'string', minLength: 1, maxLength: 8192 } },
    },
  },
};

export type ChatOpenLink = { conversationId: string; url: string };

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
  if (!requested) throw new Error('当前会话的右栏浏览器不可用。可用链接交付给用户。');
  return { navigationRequested: true, location: 'chat_sidebar', url: url.href };
}
