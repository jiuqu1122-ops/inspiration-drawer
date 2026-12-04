import { getMessageHtmlArtifacts } from '../html/chatHtmlArtifacts';
import { invoke } from '@tauri-apps/api/core';
import { readChatInterruption } from './chatInterruption';
import { readRhinoReviewInterruption } from './chatRhinoReviewInterruption';
import { ChatRhinoStepPreview, RhinoPreviewsInMessageBody } from './ChatRhinoStepPreview';
import { inspectGeminiPseudoToolText } from '../runtime/geminiPseudoToolText';
import { collectReadRecovery, formatReadRecovery, recoverHistoricalReadError } from '../runtime/chatReadRecovery';
import { normalizeVisibleChatText } from '../runtime/chatVisibleText';
import { Check, Copy, RotateCcw, PanelsTopLeft } from 'lucide-react';
import { useChatLinkNavigation } from './chatLinkNavigation';
import { memo, useEffect, useMemo, useState } from 'react';
import { ChatTurnChanges } from './ChatTurnChanges';
import { ChatAttachmentList } from './ChatAttachmentList';
import { ChatGeneratedImageCard } from './ChatGeneratedImageCard';
import { ChatGeneratedFileCard } from './ChatGeneratedFileCard';
import type { ChatDocumentSource } from './ChatDocumentPreview';
import { ChatMarkdown } from './ChatMarkdown';
import { ChatThinkingPanel } from './ChatThinkingPanel';
import { ChatTaskPlan } from './ChatTaskPlan';
import { getGeneratedFilesFromToolCall, getGeneratedMediaFromToolCall, parseChatToolResult, type ChatGeneratedMedia, type ChatMessage as ChatMessageType } from '../model/chatTypes';

const LINK_PATTERN = /\[([^\]]+)]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s]+)/g;
const messageTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

function useBlenderPreviews(message: ChatMessageType) {
  const { conversationId, id: messageId, role, toolCalls } = message;
  const receiptKey = role === 'assistant' ? toolCalls.filter(call => {
    if (call.toolName !== 'local_project' || call.status !== 'completed' || !call.resultJson?.includes('Saved: ')) return false;
    const result = parseChatToolResult(call.resultJson) as { exitCode?: number } | undefined;
    return result?.exitCode === 0;
  }).map(call => call.id).join('|') : '';
  const [previews, setPreviews] = useState<{ messageId: string; media: ChatGeneratedMedia[] }>();
  useEffect(() => {
    if (!receiptKey) return;
    let current = true;
    void invoke<ChatGeneratedMedia[]>('desktop_harness_blender_previews', { conversationId, messageId })
      .then(media => { if (current) setPreviews({ messageId, media }); })
      .catch(() => {});
    return () => { current = false; };
  }, [conversationId, messageId, receiptKey]);
  return receiptKey && previews?.messageId === messageId ? previews.media : [];
}

function ChatMessageText({ content }: { content: string }) {
  const openLink = useChatLinkNavigation();
  const parts: Array<string | { label: string; url: string }> = [];
  let cursor = 0;
  for (const match of content.matchAll(LINK_PATTERN)) {
    const index = match.index ?? 0;
    if (index > cursor) parts.push(content.slice(cursor, index));
    const url = match[2] || match[3];
    parts.push({ label: match[1] || url, url });
    cursor = index + match[0].length;
  }
  if (cursor < content.length) parts.push(content.slice(cursor));
  return (
    <div className="chat-message__text">
      {parts.map((part, index) => typeof part === 'string' ? part : (
        <a
          href={part.url}
          key={`${part.url}-${index}`}
          onClick={event => {
            event.preventDefault();
            openLink(part.url);
          }}
          title={part.url}
        >
          {part.label}
        </a>
      ))}
    </div>
  );
}

export const ChatMessage = memo(function ChatMessage({
  message: storedMessage,
  reconnectLabel,
  userText,
  onRetry,
  retryDisabled,
  onAddToCanvas,
  onRegenerateMedia,
  onEditMedia,
  onPreviewMedia,
  onPreviewHtml,
  onPreviewDocument,
}: {
  message: ChatMessageType;
  reconnectLabel?: string;
  userText?: string;
  onRetry?: (messageId: string) => void;
  retryDisabled?: boolean;
  onAddToCanvas?: (media: ChatGeneratedMedia) => void;
  onRegenerateMedia?: (media: ChatGeneratedMedia, messageId: string) => void;
  onEditMedia?: (media: ChatGeneratedMedia) => void;
  onPreviewMedia?: (media: ChatGeneratedMedia, related?: ChatGeneratedMedia[]) => void;
  onPreviewHtml?: (id: string) => void;
  onPreviewDocument?: (source: ChatDocumentSource, conversationId: string) => void;
}) {
  // Historical records may predate runtime filtering. Use a display copy for
  // Markdown, per-message copy, progress and reasoning excerpts alike.
  const { message, interruption, rhinoReview } = useMemo(() => {
    if (storedMessage.role !== 'assistant') return { message: storedMessage };
    const phase = storedMessage.status === 'streaming' ? 'stream' : 'final';
    const inspect = (text: string) => inspectGeminiPseudoToolText(text, { phase, userText });
    const reply = inspect(storedMessage.content);
    const interrupted = storedMessage.status === 'error';
    const rhinoReview = readRhinoReviewInterruption(storedMessage);
    const modelInterruption = interrupted && !rhinoReview ? readChatInterruption(reply.visibleText) : undefined;
    let content = rhinoReview?.summary ?? recoverHistoricalReadError(storedMessage) ?? modelInterruption?.body ?? reply.visibleText;
    if (!rhinoReview && phase === 'final' && (reply.detected || (interrupted && !modelInterruption?.rejectedBatch))
      && !normalizeVisibleChatText(content)) {
      const evidence = collectReadRecovery(storedMessage.toolCalls);
      if (evidence) content = formatReadRecovery(evidence);
      else if (reply.detected) content = '这条回复的正文只有工具调用文本。';
    }
    const interruption = rhinoReview?.diagnostic
      ? { summary: '参考图评审诊断', detail: rhinoReview.diagnostic }
      : modelInterruption;
    const message = {
      ...storedMessage,
      content,
      toolCalls: rhinoReview?.committed ? storedMessage.toolCalls.filter(c => c.messageId === storedMessage.id) : storedMessage.toolCalls,
      reasoning: storedMessage.reasoning && inspect(storedMessage.reasoning).visibleText,
      thinkingSteps: storedMessage.thinkingSteps?.map(step => {
        const modelText = step.type === 'progress' || step.type === 'reasoning' || step.id.includes(':thinking:dsh-round-');
        return modelText && step.detail ? { ...step, detail: inspect(step.detail).visibleText } : step;
      }),
    };
    return { message, interruption, rhinoReview };
  }, [storedMessage, userText]);
  const [copied, setCopied] = useState(false);
  const progress = message.role === 'assistant' ? message.thinkingSteps?.filter(step =>
    step.type === 'progress' && step.detail?.trim() && step.detail.trim() !== message.content.trim(),
  ) : undefined;
  const generated = message.toolCalls.flatMap(call => rhinoReview && call.toolName.startsWith('rhino_')
    ? [] : getGeneratedMediaFromToolCall(call));
  const blenderPreviews = useBlenderPreviews(message);
  const htmlArtifacts = getMessageHtmlArtifacts(message);
  const generatedFiles = message.toolCalls.flatMap(getGeneratedFilesFromToolCall);
  const sentTime = message.createdAt > 0 && Number.isFinite(new Date(message.createdAt).getTime()) ? messageTime.format(message.createdAt) : '';
  const interrupted = message.role === 'assistant' && message.status === 'error';
  const progressText = !!progress?.length && <div className="chat-message__progress">
    {progress.map(step => <ChatMarkdown key={step.id} content={step.detail || ''} />)}
  </div>;
  const copy = async () => {
    if (!message.content.trim()) return;
    await navigator.clipboard.writeText(message.content).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1000);
  };
  return (
    <article className={`chat-message chat-message--${message.role}`}>
      <div className={`chat-message__body ${message.attachments.length > 0 ? 'has-attachments' : ''}`}>
        <ChatAttachmentList attachments={message.attachments} onPreview={onPreviewMedia} compact />
        {!interrupted && progressText}
        {message.content && (
          message.role === 'assistant' && rhinoReview?.committed
            ? <div className="chat-message__text">{message.content}</div>
          : message.role === 'assistant'
            ? <ChatMarkdown content={message.content} messageId={message.id} onPreviewHtml={onPreviewHtml}
                conversationId={message.status === 'completed' ? message.conversationId : undefined}
                filePaths={generatedFiles.map(file => file.path)} onPreviewMedia={onPreviewMedia} />
            : <ChatMessageText content={message.content} />
        )}
        {blenderPreviews.length > 0 && <div className={blenderPreviews.length > 1 ? 'chat-blender-previews' : undefined} aria-label="Blender 渲染预览">
          {blenderPreviews.map(media => <ChatGeneratedImageCard key={media.id} media={media}
            onPreview={onPreviewMedia && (image => onPreviewMedia(image, blenderPreviews))} />)}
        </div>}
        {onPreviewHtml && htmlArtifacts.filter(artifact => (artifact.id.endsWith(':document') || artifact.id.includes(':draft:'))).map(artifact => (
          <button type="button" key={artifact.id} className="chat-html-artifact-trigger" onClick={() => onPreviewHtml(artifact.id)}><PanelsTopLeft size={14} />{artifact.name}<span>预览</span></button>
        ))}
        {message.role === 'assistant' && !interrupted && <ChatThinkingPanel message={message} reconnectLabel={reconnectLabel} />}
        {!rhinoReview && message.status !== 'streaming' && <ChatTaskPlan message={message} inline />}
        {message.role === 'assistant' && message.dshTurnId && message.status !== 'streaming' && !message.thinkingSteps?.some(s => s.id.endsWith(':thinking:dsh-session') && s.status === 'running') && <ChatTurnChanges key={message.dshTurnId} conversationId={message.conversationId} requestId={message.dshTurnId} onOpen={onPreviewDocument} />}
        {generated.map(media => (
          <ChatGeneratedImageCard
            key={media.id}
            media={media}
            onAddToCanvas={onAddToCanvas}
            onRegenerate={onRegenerateMedia ? media => onRegenerateMedia(media, message.id) : undefined}
            onEdit={onEditMedia}
            onPreview={onPreviewMedia}
          />
        ))}
        {generatedFiles.map(file => {
          const artifact = htmlArtifacts.find(item => item.file?.id === file.id);
          return <ChatGeneratedFileCard key={JSON.stringify([file.id, file.path, file.revision])} file={file} conversationId={message.conversationId} onPreviewMedia={onPreviewMedia}
            onPreview={onPreviewHtml && artifact ? () => onPreviewHtml(artifact.id) : undefined}
            onPreviewDocument={onPreviewDocument && (source => onPreviewDocument(source, message.conversationId))} />;
        })}
        {interrupted && progressText && (rhinoReview
          ? <details className="chat-message__status"><summary>中途记录</summary>{progressText}</details>
          : progressText)}
        {rhinoReview?.preview && <ChatRhinoStepPreview call={rhinoReview.preview} />}
        {interruption ? (
          <details className="chat-message__status">
            <summary>{interruption.summary} · 查看详情</summary>
            <p>{interruption.detail}</p>
          </details>
        ) : interrupted && !normalizeVisibleChatText(message.content) && (
          <p className="chat-message__status">本轮没有返回最终答复。</p>
        )}
        {interrupted && <RhinoPreviewsInMessageBody.Provider value={!!rhinoReview}>
          <ChatThinkingPanel message={message} />
        </RhinoPreviewsInMessageBody.Provider>}
        {message.role === 'assistant' && (message.content || onRetry || message.status === 'error') && (
          <div className="chat-message__actions">
            {message.content.trim() && <button type="button" onClick={() => void copy()}>{copied ? <Check size={12} /> : <Copy size={12} />}{copied ? '已复制' : '复制'}</button>}
            {onRetry && !rhinoReview?.committed && <button type="button" disabled={retryDisabled} onClick={() => onRetry(message.id)}><RotateCcw size={12} />重新生成</button>}
            {message.status !== 'streaming' && sentTime && <time>{sentTime}</time>}
          </div>
        )}
      </div>
      {message.role === 'user' && (sentTime || message.content.trim()) && <div className="chat-message__meta">
        {sentTime && <time>{sentTime}</time>}
        {message.content.trim() && <button type="button" onClick={() => void copy()} aria-label={copied ? '已复制' : '复制消息'} title={copied ? '已复制' : '复制消息'}>{copied ? <Check size={13} /> : <Copy size={13} />}</button>}
      </div>}
    </article>
  );
});
