import { ChevronDown, ListChecks, LoaderCircle, SquareTerminal } from 'lucide-react';
import { createContext, memo, useContext, useEffect, useId, useState } from 'react';
import type { ChatMessage } from '../model/chatTypes';
import { formatChatDuration } from '../runtime/chatThinkingRuntime';
import { ChatMarkdown } from './ChatMarkdown';
import { readToolAction } from './chatToolActivity';
import { ChatToolCallList, visibleTraceCalls } from './ChatToolCallList';
import './chatTrace.css';

export const DrawerChatStatusPhrases = createContext<readonly string[]>([]);

function latestReasoningLine(message: ChatMessage) {
  const source = message.reasoning?.trimEnd() || [...(message.thinkingSteps || [])].reverse().find(step =>
    step.id.startsWith(`${message.id}:thinking:model-summary-`) && step.detail?.trim(),
  )?.detail?.trimEnd();
  if (!source) return '';
  const lineStart = Math.max(source.lastIndexOf('\n'), source.lastIndexOf('\r')) + 1;
  const start = Math.max(lineStart, source.length - 180);
  return (start > lineStart ? '…' : '') + source.slice(start).trim();
}

export const ChatThinkingPanel = memo(function ChatThinkingPanel({ message, reconnectLabel }: { message: ChatMessage; reconnectLabel?: string }) {
  const [choice, setChoice] = useState<boolean | null>(null);
  const [now, setNow] = useState(Date.now);
  const panelId = useId();
  const phrases = useContext(DrawerChatStatusPhrases);
  const calls = visibleTraceCalls(message.toolCalls, message.status !== 'streaming');
  const live = message.status === 'streaming';
  const active = live ? calls.find(c => c.status === 'awaiting-approval') ?? [...calls].reverse().find(c => c.status === 'running' || c.status === 'pending') : undefined;
  const reading = live ? message.thinkingSteps?.find(s => s.id.endsWith(':public-page-read') && s.status === 'running') : undefined;
  const waitingForFirstReply = live && message.dshTurnId && !message.content.trim() && !calls.length
    && !message.thinkingSteps?.some(step => step.type === 'progress');
  const providerStatus = message.thinkingSteps?.find(step => step.id.endsWith(':provider-status') && step.status === 'running');
  const expanded = choice ?? Boolean(active);
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [live]);
  if (message.role !== 'assistant' || (!live && !calls.length && !message.reasoning?.trim() && !message.thinkingSteps?.length)) return null;
  const duration = message.generationCompletedAt || live ? formatChatDuration(message.generationStartedAt || message.createdAt, message.generationCompletedAt, now) : '';
  const action = active && readToolAction(active);
  const reconnect = live ? reconnectLabel : undefined;
  const title = reconnect || (active && action ? `${active.status === 'awaiting-approval' ? '等待确认' : '正在运行'} ${action.command?.trim().replace(/\s+/g, ' ') || action.label}`
    : reading ? `${reading.title}${reading.detail ? ` · ${reading.detail}` : ''}`
    : message.status === 'cancelled' ? '已停止'
    : waitingForFirstReply ? providerStatus?.title || '已收到，正在准备处理'
    : live ? message.content && message.reasoningStatus !== 'streaming' ? '正在生成回答' : '正在思考'
    : calls.length ? `执行记录 · ${calls.length} 步` : message.status === 'error' ? '执行记录' : '已完成');
  const elapsed = Math.max(0, now - (message.generationStartedAt || message.createdAt));
  const genericWait = !providerStatus || (!providerStatus.detail
    && ['正在等待模型处理', '正在等待模型返回正文'].includes(providerStatus.title));
  const phrase = !reconnect && waitingForFirstReply && genericWait && !reading && phrases.length
    ? phrases[Math.floor(elapsed / 6000) % phrases.length] : undefined;
  const excerpt = live && !reconnect && !active && !expanded ? latestReasoningLine(message) : '';
  const Icon = active?.toolName === 'local_project' ? SquareTerminal : live ? LoaderCircle : ListChecks;
  return <section className="chat-trace" aria-label="执行记录">
    {live && <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{reconnect}</span>}
    <button type="button" className="chat-trace__toggle" aria-expanded={expanded} aria-controls={panelId} onClick={() => setChoice(!expanded)}>
      <Icon size={15} className={Icon === LoaderCircle ? 'chat-spin' : undefined} aria-hidden="true" />
      <span className="chat-trace__title" title={title} aria-label={phrase ? title : undefined}>{phrase || title}</span>
      {excerpt && <span className="chat-trace__excerpt">{excerpt}</span>}
      {duration && <span className="chat-trace__time">{duration}</span>}
      <ChevronDown size={13} className="chat-trace__chevron" aria-hidden="true" />
    </button>
    <div id={panelId} hidden={!expanded}>{expanded && <ChatThinkingDetails message={message} />}</div>
    {!expanded && <ChatToolCallList message={message} previewsOnly />}
  </section>;
});

export function ChatThinkingDetails({ message }: { message: ChatMessage }) {
  return <><ChatToolCallList message={message} />
    {message.reasoning?.trim() && <details className="chat-trace__summary-text"><summary>上游公开推理摘要</summary><ChatMarkdown content={message.reasoning} /></details>}
  </>;
}
