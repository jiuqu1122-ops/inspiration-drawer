import { invoke } from '@tauri-apps/api/core';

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
