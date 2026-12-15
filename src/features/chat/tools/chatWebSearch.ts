import { invoke } from '@tauri-apps/api/core';

export const MAX_WEB_SEARCH_QUERIES_PER_BATCH = 10;
export const MAX_WEB_SEARCH_RESULTS = 10;
export const MAX_WEB_SEARCH_QUERIES_PER_TURN = 256;

export const isPublicWebRead = (name: string) => name === 'web_fetch' || name === 'web_search';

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

export function fetchChatWeb(args: Record<string, unknown>) {
  if (Object.keys(args).length !== 1 || typeof args.url !== 'string' || !args.url.trim()) {
    throw new Error('web_fetch 需要一个公开网页的完整 URL。');
  }
  return invoke<Record<string, unknown>>('desktop_harness_capability', { request: { operation: 'web_fetch', url: args.url.trim() } });
}

type WebSearchQuery = { query: string; sourceDomain?: string; limit: number };

function readWebSearchQuery(value: unknown): WebSearchQuery {
  if (typeof value === 'string') return readWebSearchQuery({ query: value, limit: MAX_WEB_SEARCH_RESULTS });
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('每组请提供一个搜索词。');
  const args = value as Record<string, unknown>;
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) throw new Error('联网搜索词不能为空。');
  return { query, sourceDomain: readWebSearchSourceDomain(args), limit: Math.min(MAX_WEB_SEARCH_RESULTS, Math.max(1, Math.floor(Number(args.limit)) || 6)) };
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
