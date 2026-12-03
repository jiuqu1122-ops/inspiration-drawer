import { invoke } from '@tauri-apps/api/core';

export const MAX_WEB_SEARCH_QUERIES_PER_BATCH = 4;
export const MAX_WEB_SEARCH_QUERIES_PER_TURN = 256;

/** Only the user's own turn text may narrow search. Attachment text and discovery
 * receipts do not participate in this decision. */
export function userDisallowsWebSearch(text: string): boolean {
  const prohibit = /(?:不要|禁止|请勿|不许|不得|不允许|不用|不必|无需|别)(?:再|进行|使用)?\s*(?:联网|上网|网络(?:搜索|访问)|访问网络|使用网络|搜索网页|web_search|搜索$)/iu;
  const offline = /^(?:(?:本轮|本次|这次|全程|请|务必|但|并)\s*)*(?:禁网|不联网|(?:仅|只)?离线(?:处理|回答|完成|分析|$)|(?:只|仅)(?:基于|依据|根据|使用)附件(?:内容)?(?:回答|作答|$))/u;
  const english = /\b(?:no (?:web[ _]search|internet|network access)|(?:do not|don['’]t|never) (?:browse|search(?: the web| online|$)|use (?:the internet|web[ _]search))|(?:work|stay|answer) offline|offline only|without (?:browsing|searching(?: online| the web|$)|internet access))\b/iu;
  return text.split(/[\n,，。.!！?？:：;；]/u).some(part => {
    const clause = part.trim();
    return prohibit.test(clause) || offline.test(clause) || english.test(clause);
  });
}

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function readWebSearchSourceDomain(args: Record<string, unknown>): string | undefined {
  if (Object.keys(args).some(key => !['query', 'limit', 'sourceDomain'].includes(key))) {
    throw new Error('联网搜索只接受 query、limit 和 sourceDomain。');
  }
  const value = args.sourceDomain;
  if (value === undefined || value === null) return undefined;
  const domain = typeof value === 'string' ? value.trim().replace(/\.$/, '') : '';
  const labels = domain.split('.');
  if (domain.length > 253 || labels.length < 2 || !labels.every(label => dnsLabel.test(label))
    || !/^[a-z]/i.test(labels[labels.length - 1])) {
    throw new Error('限定来源请在 sourceDomain 中填写一个域名，例如 example.org。');
  }
  return domain.toLowerCase();
}

export function searchChatWeb(query: string, limit: number, sourceDomain?: string): Promise<unknown> {
  return invoke('chat_web_search', sourceDomain === undefined ? { query, limit } : { query, limit, sourceDomain });
}

type WebSearchQuery = { query: string; sourceDomain?: string; limit: number };

function readWebSearchQuery(value: unknown): WebSearchQuery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('每组请提供一个搜索词。');
  const args = value as Record<string, unknown>;
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) throw new Error('联网搜索词不能为空。');
  return { query, sourceDomain: readWebSearchSourceDomain(args), limit: Math.min(8, Math.max(1, Number(args.limit) || 6)) };
}

export function readWebSearchBatch(args: Record<string, unknown>): WebSearchQuery[] {
  if (!Object.prototype.hasOwnProperty.call(args, 'queries')) return [readWebSearchQuery(args)];
  if (Object.keys(args).length !== 1 || !Array.isArray(args.queries)
    || args.queries.length < 1 || args.queries.length > MAX_WEB_SEARCH_QUERIES_PER_BATCH) {
    throw new Error(`每次请在 queries 中提交 1 至 ${MAX_WEB_SEARCH_QUERIES_PER_BATCH} 组搜索。`);
  }
  return args.queries.map(readWebSearchQuery);
}

export function webSearchQueryKey({ query, sourceDomain }: Pick<WebSearchQuery, 'query' | 'sourceDomain'>) {
  const normalized = query.replace(/\s+/g, ' ').toLowerCase();
  return sourceDomain ? `site:${sourceDomain} ${normalized}` : normalized;
}

export async function executeWebSearchBatch(args: Record<string, unknown>, search: typeof searchChatWeb) {
  const queries = readWebSearchBatch(args);
  const run = ({ query, limit, sourceDomain }: WebSearchQuery) =>
    sourceDomain === undefined ? search(query, limit) : search(query, limit, sourceDomain);
  if (!Object.prototype.hasOwnProperty.call(args, 'queries')) return run(queries[0]);

  const outcomes = await Promise.allSettled(queries.map(async query => run(query)));
  const results: unknown[] = [];
  const groups = outcomes.map((outcome, index) => {
    const { query, sourceDomain } = queries[index];
    if (outcome.status === 'rejected') return { query, sourceDomain, error: String(outcome.reason) };
    const value = outcome.value as { results?: unknown; searchedAt?: string } | null;
    const rows = Array.isArray(value?.results) ? value.results : [];
    const resultOffset = results.length;
    results.push(...rows);
    return { query, sourceDomain, searchedAt: value?.searchedAt, resultOffset, resultCount: rows.length };
  });
  return { groups, results };
}
