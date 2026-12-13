import { parseChatToolResult, type ChatMessage, type ChatSummary } from '../model/chatTypes';
import { readChatSearchResultItem } from '../tools/chatToolResult';
import { estimateChatTokens } from './chatContextBudget';
import { hasInterruptedWork } from './chatWorkArchive';

type SearchSource = NonNullable<ChatSummary['interruptedSearchSources']>[number];

export const interruptedSearchSources = (message: ChatMessage): SearchSource[] => {
  if (message.role !== 'assistant' || (message.status !== 'cancelled' && message.status !== 'error')) return [];
  const sources: SearchSource[] = [];
  for (const call of [...message.toolCalls].reverse()) {
    if (call.toolName !== 'web_search' || call.status !== 'completed') continue;
    const result = parseChatToolResult(call.resultJson);
    if (!result || typeof result !== 'object' || ('error' in result && result.error)
      || !('results' in result) || !Array.isArray(result.results)) continue;
    for (const raw of result.results) {
      const item = readChatSearchResultItem(raw);
      if (item?.content) sources.push({ title: item.title, url: item.url, content: item.content.slice(0, 480) });
    }
  }
  return sources;
};

/** Keep excerpts paired with their original URLs, even if the summary model omits them. */
export const searchArchiveText = (sources: SearchSource[], tokenBudget: number) => {
  const kept: SearchSource[] = [];
  const seen = new Set<string>();
  let tokens = 0;
  for (const source of sources) {
    const item = readChatSearchResultItem(source);
    if (!item?.content) continue;
    const row = { title: item.title, url: item.url, content: item.content.slice(0, 480) };
    const key = JSON.stringify([row.url, row.content]);
    if (seen.has(key)) continue;
    seen.add(key);
    const cost = estimateChatTokens(JSON.stringify(row)) + 1;
    if (tokens + cost > tokenBudget) continue;
    kept.push(row);
    tokens += cost;
  }
  return kept.length ? '此前中断任务中已读取的网页摘录（历史资料）：\n' + JSON.stringify(kept) : '';
};

export const isChatSummaryTurn = (message: ChatMessage) => (
  message.status === 'completed' ? message.role === 'user' || message.role === 'assistant'
    : interruptedSearchSources(message).length > 0 || hasInterruptedWork(message)
);
