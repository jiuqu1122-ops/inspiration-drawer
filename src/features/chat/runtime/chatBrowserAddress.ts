export function parseChatBrowserAddress(value: string): string | undefined {
  const text = value.trim();
  if (!text) return;

  const scheme = /^[a-z][a-z\d+.-]*:\/\//i.test(text);
  const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/#?]|$)/i.test(text);
  const address = new URL(scheme ? text : `${loopback ? 'http' : 'https'}://${text}`);
  if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password) {
    throw new Error('请输入有效的网址');
  }
  return address.href;
}
