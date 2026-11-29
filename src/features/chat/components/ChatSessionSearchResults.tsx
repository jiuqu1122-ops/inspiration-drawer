import { useEffect, useState, type ReactNode } from 'react';
import type { ChatConversation } from '../model/chatTypes';
import { searchChatSessionHistory } from '../storage/chatSessionHistory';

type SearchResult = { source: ChatConversation[]; query: string; attempt: number } & (
  | { ids: Set<string> } | { error: string }
);

export function ChatSessionSearchResults({ query, conversations, renderRows }: {
  query: string;
  conversations: ChatConversation[];
  renderRows: (items: ChatConversation[]) => ReactNode;
}) {
  const [result, setResult] = useState<SearchResult>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const source = { source: conversations, query, attempt };
    const timer = window.setTimeout(() => {
      void searchChatSessionHistory(query, conversations.map(item => item.id), controller.signal).then(ids => {
        if (!controller.signal.aborted) setResult({ ...source, ids });
      }, error => {
        if (!controller.signal.aborted) setResult({ ...source, error: error instanceof Error ? error.message : String(error) });
      });
    }, 240);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [conversations, query, attempt]);

  const current = result?.source === conversations && result.query === query && result.attempt === attempt ? result : undefined;
  return <section className="workbench-history__section" aria-label="搜索结果" aria-busy={!current}>
    <div className="workbench-history__heading"><h3>搜索结果</h3></div>
    {!current ? <span className="workbench-panel__detail" role="status">正在搜索列表中的会话正文…</span>
      : 'error' in current ? <><p role="alert" className="workbench-panel__detail">无法搜索本地历史：{current.error}</p>
        <button type="button" className="workbench-control" onClick={() => setAttempt(value => value + 1)}>重试搜索</button></>
      : current.ids.size ? renderRows(conversations.filter(item => current.ids.has(item.id)))
      : <span className="workbench-panel__detail" role="status">没有匹配的会话</span>}
  </section>;
}
