import { ArrowDown, Globe2, MessageCircleMore } from 'lucide-react';
import { Fragment, useLayoutEffect, useRef } from 'react';
import type { WorkflowResultCardData } from '../../agentModel';
import { WorkflowResultCard } from '../../../components/WorkflowResultCard';
import type { ChatGeneratedMedia, ChatMessage as ChatMessageType } from '../model/chatTypes';
import { chatDisplayRows, isChatSupplement } from '../model/chatTurnOrder';
import { failedPublicPageAddress } from '../runtime/chatPublicPageSource';
import { ChatMessage } from './ChatMessage';
import { chatDateLabels, useChatToday } from './chatMessageTime';
import type { ChatDocumentSource } from './ChatDocumentPreview';

export function ChatMessageList({
  messages,
  reconnectLabels,
  visible,
  loading,
  loadingOlder,
  hasMore,
  onLoadOlder,
  onRetry,
  retryDisabled,
  onAddToCanvas,
  onRegenerateMedia,
  onEditMedia,
  onPreviewMedia,
  onPreviewHtml,
  onPreviewDocument,
  onOpenBrowser,
  workflowResult,
}: {
  messages: ChatMessageType[];
  reconnectLabels?: ReadonlyMap<string, string>;
  visible: boolean;
  loading: boolean;
  loadingOlder: boolean;
  hasMore: boolean;
  onLoadOlder: () => void;
  onRetry: (messageId: string) => void;
  retryDisabled?: boolean;
  onAddToCanvas?: (media: ChatGeneratedMedia) => void;
  onRegenerateMedia?: (media: ChatGeneratedMedia, messageId: string) => void;
  onEditMedia?: (media: ChatGeneratedMedia) => void;
  onPreviewMedia?: (media: ChatGeneratedMedia, related?: ChatGeneratedMedia[]) => void;
  onPreviewHtml?: (id: string) => void;
  onPreviewDocument?: (source: ChatDocumentSource, conversationId: string) => void;
  onOpenBrowser?: (url: string) => void;
  workflowResult?: WorkflowResultCardData;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const previousRenderSignature = useRef('');
  const wasVisibleRef = useRef(false);
  const stickToBottomRef = useRef(true);
  const lastMessage = messages[messages.length - 1];
  const rows = chatDisplayRows(messages);
  const dateLabels = chatDateLabels(useChatToday(visible));
  const workflowProgressId = workflowResult
    ? `${workflowResult.workflowNodeId}:${workflowResult.status}:${workflowResult.completedSteps}:${workflowResult.completedAt}`
    : '';
  const messageRenderSignature = lastMessage
    ? [
      lastMessage.id,
      rows[rows.length - 1]?.supplements?.map(item => item.id).join(',') || '',
      lastMessage.status,
      lastMessage.content.length,
      lastMessage.reasoning?.length || 0,
      lastMessage.htmlDrafts?.map(draft => `${draft.id}:${draft.source.length}`).join(',') || '',
      lastMessage.thinkingSteps?.map(step => `${step.id}:${step.status}`).join(',') || '',
      ...lastMessage.toolCalls.flatMap(call => [call.id, call.status, call.resultJson || '']),
    ].join(':')
    : '';
  const renderSignature = [workflowProgressId, messageRenderSignature].filter(Boolean).join('|');
  const showsMessageList = Boolean(workflowResult) || (!loading && messages.length > 0);
  useLayoutEffect(() => {
    if (!visible) {
      wasVisibleRef.current = false;
      return;
    }
    const firstVisibleFrame = !wasVisibleRef.current;
    wasVisibleRef.current = true;
    if (!renderSignature || (!firstVisibleFrame && renderSignature === previousRenderSignature.current)) return;
    previousRenderSignature.current = renderSignature;
    const list = listRef.current;
    if (!list) return;
    if (firstVisibleFrame || stickToBottomRef.current) {
      list.scrollTop = list.scrollHeight;
      stickToBottomRef.current = true;
    }
  }, [renderSignature, visible]);
  useLayoutEffect(() => {
    const list = listRef.current;
    const content = contentRef.current;
    if (!visible || !list || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) list.scrollTop = list.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [showsMessageList, visible]);
  if (loading && !workflowResult) return <div className="chat-empty"><div className="chat-skeleton" /><div className="chat-skeleton chat-skeleton--short" /></div>;
  if (messages.length === 0 && !workflowResult) {
    return (
      <div className="chat-empty">
        <span className="chat-empty__mark"><MessageCircleMore size={22} /></span>
        <h2>今天想聊点什么？</h2>
        <p>可以自由提问、写作和讨论创意，也可以在需要时调用画布与素材工具。</p>
      </div>
    );
  }
  let userConversationId: string | undefined;
  let userText = '';
  return (
    <div
      className="chat-message-list"
      ref={listRef}
      onScroll={event => {
        const list = event.currentTarget;
        stickToBottomRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 96;
      }}
    >
      <div className="chat-message-list__content" ref={contentRef}>
        {hasMore && (
          <button type="button" className="chat-load-older" onClick={onLoadOlder} disabled={loadingOlder}>
            <ArrowDown size={12} className="rotate-180" />{loadingOlder ? '正在加载' : '加载更早消息'}
          </button>
        )}
        {rows.map(({ message, supplements }) => {
          if (message.role === 'user') {
            userText = isChatSupplement(message) && userConversationId === message.conversationId
              ? userText + '\n\n' + message.content : message.content;
            userConversationId = message.conversationId;
          }
          if (supplements) {
            const priorText = userConversationId === message.conversationId ? userText : '';
            userText = [priorText, ...supplements.map(item => item.content)].filter(Boolean).join('\n\n');
            userConversationId = message.conversationId;
          }
          const failedPage = onOpenBrowser ? failedPublicPageAddress(message) : undefined;
          const notes = supplements?.map(item => ({
            id: item.id, time: item.createdAt,
            element: <ChatMessage message={item} {...dateLabels(item)} onPreviewMedia={onPreviewMedia} />,
          }));
          const lastNote = supplements?.[supplements.length - 1];
          return (
            <Fragment key={message.id}>
            <ChatMessage
              message={message}
              {...dateLabels(message, lastNote?.createdAt)}
              supplements={notes}
              reconnectLabel={reconnectLabels?.get(message.id)}
              userText={message.role === 'assistant' && userConversationId === message.conversationId ? userText : undefined}
              onRetry={onRetry}
              retryDisabled={retryDisabled || message.status === 'streaming'}
              onPreviewHtml={onPreviewHtml}
              onPreviewDocument={onPreviewDocument}
              onAddToCanvas={onAddToCanvas}
              onRegenerateMedia={onRegenerateMedia}
              onEditMedia={onEditMedia}
              onPreviewMedia={onPreviewMedia}
            />
            {failedPage && <button type="button" className="chat-load-older chat-page-source-fallback" onClick={() => onOpenBrowser?.(failedPage)}>
              <Globe2 size={13} />在内嵌浏览器打开
            </button>}
            </Fragment>
          );
        })}
        {workflowResult && (
          <section className="chat-workflow-message" aria-live="polite">
            <WorkflowResultCard result={workflowResult} compact />
          </section>
        )}
      </div>
    </div>
  );
}
