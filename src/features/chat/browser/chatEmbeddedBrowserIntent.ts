import { resolveChatPublicPageSourceTurn } from '../runtime/chatPublicPageSource';
import { replaceBareWebAddresses } from '../runtime/bareWebAddress';
import type { ChatMessage } from '../model/chatTypes';

type HistoryMessage = Pick<ChatMessage, 'role' | 'conversationId' | 'content' | 'status'>;
export type EmbeddedBrowserIntent =
  | { kind: 'none' }
  | { kind: 'clarify'; message: string }
  | { kind: 'open'; url: string; source: 'input' | 'history' | 'visible' };

const targetLine = '内置浏览器目标（仅读取公开网页源码）：';
const recentUserTurns = 6;

export type UiReferenceReader = (url: string, conversationId: string, signal: AbortSignal) => Promise<Record<string, unknown> | undefined>;
const browserName = /(?:内嵌式?|内置|内建|嵌入式|自带|应用内|软件内|工作台)(?:的)?\s*(?:网页)?(?:浏览器|webview)|\b(?:in[- ]app|built[- ]in|embedded|workbench)\s+(?:browser|webview)\b/i;
const readAction = /看|研究|分析|浏览|阅读|读取|检查|总结|\b(?:view|look at|inspect|research|study|read|browse|summari[sz]e|analy[sz]e)\b/i;
const openAction = /打开|访问|\b(?:open|visit)\b/i;
const currentPage = /当前(?:可见|活动|前台|打开|显示|选中|正在看|浏览器|的|这个|\s)*(?:网页|页面?|标签(?:页)?)|(?:正在(?:看|浏览)|眼前|前台|现在打开|正打开)(?:着|的|这个|\s)*(?:网页|页面?|标签)|这个标签页|\b(?:current|active|visible)\s+(?:(?:browser|foreground)\s+)?(?:page|tab)\b/i;
const urlTokens = /(?:[a-z][a-z\d+.-]*:\/\/|\b(?:javascript|data|file|about|blob|mailto):)[^\s<>"'`，。；！？、：（）【】《》「」“”‘’]*/gi;
const needUrl = '请在本条消息中提供一个公开域名或完整网页地址。';
const ambiguous = '有多个候选网址，请在本条消息中只指定要查看的那一个。';
const notPublic = '这个地址不能交给匿名网页读取。请提供不含登录信息、令牌或私网地址的公开网页链接。';

// Only use text authored for the request, not the workspace’s imported conversation excerpts or code examples.
const userText = (text: string) => text.split(/(?:^|\n)参考会话「[^\n]*」最近的对话，仅作背景资料(?:\n|$)/, 1)[0]
  .split(`\n\n${targetLine}`, 1)[0].replace(/```[^]*?(?:```|$)|^\s*>[^\n]*/gm, ' ');

function browserAction(text: string): 'open' | 'read' | undefined {
  const command = text.replace(urlTokens, ' URL ').replace(/`[^`\n]*`|“[^”\n]*”|「[^」\n]*」|"[^"\n]*"/g, ' ');
  const named = browserName.exec(command);
  if (!named) return;
  const before = command.slice(0, named.index), after = command.slice(named.index + named[0].length);
  // A feature mention, implementation question or opt-out is not a request to navigate.
  if (/(?:不要|别|不用|无需|不必|不想|不需要|禁止|不允许|无法|不能|而不是|而非|instead of|do not|don['’]t|without)[^，,。；;！？\n]{0,20}$/i.test(before)
    || /^\s*(?:中|里|内)?\s*(?:不要|不[能要]|禁止|别|怎么|如何|是否支持|能不能)/.test(after)
    || /(?:如何|怎样|怎么|为什么|实现|开发|修复|翻译|支持|已经|how (?:do|can|to)|implement)\s*[^。！？\n]{0,40}$/i.test(before)) return;
  if (readAction.test(before + ' ' + after)) return 'read';
  if (openAction.test(before + ' ' + after)) return 'open';
}

// This is a UI selection/privacy check, NOT the fetcher's network boundary. The anonymous reader
// must independently check DNS, every redirect, credentials, response type and size.
function publicUrl(raw: string, foreground = false): string | undefined {
  if (raw.length > 2048 || /[\s\\]/.test(raw) || Array.from(raw).some(c => c < ' ' || c === '\x7f') || !/^https?:\/\/[^/]/i.test(raw)) return;
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (url.port || /^https?:\/\/[^/?#]*@/i.test(raw) || !host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':')
      || /(?:^|\.)(?:localhost|localdomain|local|lan|internal|intranet|home|corp|test|example|invalid|onion|arpa|alt)$/.test(host)) return;
    // Don't copy an unshared query/fragment out of a visible tab (e.g. an OAuth callback).
    if (foreground && (url.search || url.hash)) return;
    const path = decodeURIComponent(url.pathname);
    if (/(?:^|[./_-])(?:log[-_]?in|sign[-_]?in|oauth2?|sso|password|reset[-_]?password|auth|logout)(?:[./_-]|$)/i.test(path)
      || /^(?:accounts|login|signin|sso|auth)\./i.test(host)) return;
    const sensitiveKey = /token|password|passwd|secret|session|credential|signature|^(?:code|state|sig|key|jwt|auth|ticket|pwd|api[-_]?key|x-amz-.+|x-goog-.+)$/i;
    if ([...url.searchParams.keys(), ...new URLSearchParams(url.hash.slice(1)).keys()].some(k => sensitiveKey.test(k))) return;
    url.hostname = host;
    return url.href;
  } catch { return; }
}

// Keep unsafe/unsupported mentions as candidates: never silently replace one with an older safe URL.
function linksIn(text: string): (string | undefined)[] {
  const links: (string | undefined)[] = [];
  const maskLink = (mention: string) => {
    let raw = mention.replace(/[.,;:!?\]}]+$/, '');
    // Keep balanced parentheses in real paths; drop unmatched Markdown/prose wrappers.
    const unmatched = (raw.match(/\)/g)?.length ?? 0) - (raw.match(/\(/g)?.length ?? 0);
    if (unmatched > 0) raw = raw.replace(/\)+$/, end => end.slice(Math.min(end.length, unmatched)));
    links.push(/https?:\/\//i.test(raw.slice(raw.indexOf('://') + 3)) ? undefined : publicUrl(raw));
    return ' URL ';
  };
  const rest = replaceBareWebAddresses(text.replace(urlTokens, maskLink), maskLink);
  if (/\b(?:https?|file|javascript|data):|\blocalhost\b|(?:[\w-]+\.)+[a-z]{2,}\b|\b\d+(?:\.\d+){3}\b/i.test(rest)) links.push(undefined);
  return links;
}

export function resolveUiReferenceUrl(value: unknown, text: string, conversationId: string, history: readonly HistoryMessage[]) {
  const url = typeof value === 'string' ? publicUrl(value) : undefined;
  if (!url) return;
  const matches = (input: string) => linksIn(userText(input)).includes(url);
  if (matches(text)) return url;
  if (linksIn(userText(text)).length) return;
  return history.filter(message => message.conversationId === conversationId && message.role === 'user' && message.status === 'completed')
    .slice(-recentUserTurns).some(message => matches(message.content)) ? url : undefined;
}

export function matchesVisibleUiReference(requested: string, visible: string | undefined) {
  if (!visible || !publicUrl(visible)) return false;
  const from = new URL(requested);
  const to = new URL(visible);
  const domain = (address: URL) => address.hostname.replace(/^www\./i, '');
  return (from.protocol === to.protocol || to.protocol === 'https:')
    && domain(from) === domain(to) && from.pathname === to.pathname
    && from.search === to.search && from.hash === to.hash;
}

function uniqueTarget(links: (string | undefined)[], source: 'input' | 'history'): EmbeddedBrowserIntent {
  const choices = new Set(links);
  if (choices.has(undefined)) return { kind: 'clarify', message: notPublic };
  if (choices.size !== 1) return { kind: 'clarify', message: choices.size ? ambiguous : needUrl };
  return { kind: 'open', url: links[0]!, source };
}

export function resolveEmbeddedBrowserIntent({ text, conversationId, messages, getVisibleUrl }: {
  text: string; conversationId: string; messages: readonly HistoryMessage[]; getVisibleUrl?: () => string | undefined;
}): EmbeddedBrowserIntent {
  const request = userText(text);
  if (!browserAction(request)) return { kind: 'none' };
  const direct = linksIn(request);
  if (direct.length) return uniqueTarget(direct, 'input');
  const historyTargets = () => messages.filter(m => conversationId && m.conversationId === conversationId && m.role === 'user' && m.status === 'completed')
    .slice(-recentUserTurns).flatMap(m => linksIn(userText(m.content)));
  if (currentPage.test(request)) {
    const raw = getVisibleUrl?.();
    if (!raw) return { kind: 'clarify', message: `当前没有可确认的前台网页。${needUrl}` };
    const url = publicUrl(raw);
    if (!url) return { kind: 'clarify', message: notPublic };
    if (!publicUrl(raw, true) && !historyTargets().includes(url)) return { kind: 'clarify', message: `不会自动把当前标签的查询参数或片段发给模型。${needUrl}` };
    return { kind: 'open', url, source: 'visible' };
  }
  return uniqueTarget(historyTargets(), 'history');
}

/** User-visible, turn-scoped transport. A URL is a target, never evidence of HTML or a rendered DOM. */
export function formatEmbeddedBrowserTurn(text: string, url: string): string {
  return `${text.trimEnd()}\n\n${targetLine}${url}`;
}

/** Fail closed if the current runtime would dispatch the text to its general tool loop.
 * The same resolver is used by sendMessage. Only attachment-free drawer turns enter its anonymous reader. */
export function prepareEmbeddedBrowserHandoff(text: string, url: string, conversationId: string, canvas: boolean, hasAttachments: boolean):
  { content: string } | { notice: string } {
  if (browserAction(userText(text)) === 'open' || /(?:不要|不必|不用|无需|别)(?:再)?(?:读|获取|抓取|分析)|只(?:需|要)?打开|\b(?:without|don['’]t|do not) (?:read|fetch)/i.test(text)) {
    return { notice: '已请求在内置浏览器中打开。仅导航，未向模型发送网页内容。' };
  }
  if (canvas) return { notice: '画布对话不接入匿名网页读取。可在工作台聊天中研究此页；本条未发送。' };
  if (hasAttachments) return { notice: '匿名网页读取不携带附件。请移除本条附件后再发送；草稿已保留。' };
  // Some requests express the action in a second clause ("用内置浏览器打开，然后分析…").
  // If necessary, make that already requested read explicit; never turn navigation alone into a read.
  for (const body of [text, `${text.trimEnd()}\n请查看该网页的公开源码。`]) {
    const content = formatEmbeddedBrowserTurn(body, url);
    const turn = resolveChatPublicPageSourceTurn({ role: 'user', content, conversationId });
    if (turn?.kind === 'read' && new URL(turn.url).href === url) return { content };
  }
  return { notice: '此请求未匹配匿名网页读取，请单独指定一个公开网页链接。未转交桌面工具。' };
}

/** Decide both the composer's append affordance and send's busy branch from this exact draft.
 * No foreground lookup or I/O while typing. Resolve source-only turns with the runtime's own grammar. */
export function standaloneBrowserDraft(text: string, conversationId: string, history: readonly HistoryMessage[]) {
  if (!text.trim()) return null;
  if (browserAction(userText(text))) return { kind: 'embedded' } as const;
  const user = { role: 'user' as const, content: text, conversationId };
  const turn = resolveChatPublicPageSourceTurn(user, history);
  if (!turn || turn.kind === 'clarify') return turn;
  // A queue may drain after more user turns. Make an inherited URL (or a bare-link reply's
  // inherited source intent) explicit now, without asking for a WebView or changing a normal append.
  const standalone = resolveChatPublicPageSourceTurn(user);
  const content = standalone?.kind === 'read' && standalone.url === turn.url ? text : `${turn.requestText}\n\n本轮指定网页：${turn.url}`;
  return { kind: 'source', content } as const;
}
