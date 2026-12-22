import { getMessageHtmlArtifacts } from '../html/chatHtmlArtifacts';
import { invoke } from '@tauri-apps/api/core';
import { readChatInterruption } from './chatInterruption';
import { ChatNetworkRepair } from './ChatNetworkRepair';
import { ErrorLogExport } from '../../diagnostics/ErrorLogExport';
import { readRhinoReviewInterruption } from './chatRhinoReviewInterruption';
import { ChatRhinoStepPreview, RhinoPreviewsInMessageBody } from './ChatRhinoStepPreview';
import { inspectGeminiPseudoToolText } from '../runtime/geminiPseudoToolText';
import { collectReadRecovery, formatReadRecovery, recoverHistoricalReadError } from '../runtime/chatReadRecovery';
import { normalizeVisibleChatText } from '../runtime/chatVisibleText';
import { RotateCcw, PanelsTopLeft } from 'lucide-react';
import { ChatCopyButton } from './ChatCopyButton';
import { useChatLinkNavigation } from './chatLinkNavigation';
import { memo, useEffect, useMemo, useState } from 'react';
import { ChatWorkspaceLocation, recordedWorkspaceLocations } from './ChatWorkspaceLocation';
import { ChatTurnChanges } from './ChatTurnChanges';
import { ChatAttachmentList } from './ChatAttachmentList';
import { ChatGeneratedImageCard } from './ChatGeneratedImageCard';
import { ChatBlenderPreviews, splitBlenderPreviews, type BlenderPreview } from './ChatBlenderPreviews';
import { ChatGeneratedFileCard } from './ChatGeneratedFileCard';
import type { ChatDocumentSource } from './ChatDocumentPreview';
import { ChatMarkdown } from './ChatMarkdown';
import { ChatThinkingPanel } from './ChatThinkingPanel';
import type { TraceSupplement } from './ChatToolCallList';
import { ChatTaskPlan } from './ChatTaskPlan';
import { deliveredFiles } from '../runtime/chatDeliveryLedger';
import { historicalDeliveryAnswer, partialDeliveryText } from '../runtime/chatPartialDelivery';
import { fileCardKey, getGeneratedMediaFromToolCall, getPublishedVideoFiles, parseChatToolResult, type ChatGeneratedFile, type ChatGeneratedMedia, type ChatMessage as ChatMessageType } from '../model/chatTypes';

const LINK_PATTERN = /\[([^\]]+)]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s]+)/g;
const messageTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

const recordingKey = (path: string) => /^[a-z]:[\\/]/i.test(path) ? path.replace(/\\/g, '/').toLowerCase() : path;

function messageDeliveries(message: ChatMessageType, reviewing: boolean) {
  const recordings = new Map<string, ChatGeneratedFile>();
  const media = message.toolCalls.flatMap(call => {
    if (reviewing && call.toolName.startsWith('rhino_')) return [];
    if (call.toolName === 'local_video' && (parseChatToolResult(call.resultJson) as { nativeRhino?: unknown })?.nativeRhino === true) {
      // Never offer paid media regeneration for a local viewport capture.
      const [file] = getPublishedVideoFiles(call);
      if (file && message.role === 'assistant' && call.messageId === message.id) {
        recordings.set(recordingKey(file.path), { ...file, id: call.id, mimeType: 'video/mp4' });
      }
      return [];
    }
    return getGeneratedMediaFromToolCall(call);
  });
  const files = deliveredFiles(message.toolCalls);
  return {
    recordings,
    generated: recordings.size ? media.filter(item => !item.path || !recordings.has(recordingKey(item.path))) : media,
    generatedFiles: recordings.size ? files.filter(file => !recordings.has(recordingKey(file.path))) : files,
  };
}

function useBlenderPreviews(message: ChatMessageType) {
  const { conversationId, id: messageId, role, toolCalls, dshTurnId } = message;
  const receipts = role === 'assistant' ? toolCalls.filter(call => {
    if ((call.toolName !== 'local_project' && call.toolName !== 'run_command')
      || call.status !== 'completed' || !call.resultJson?.includes('Saved: ')) return false;
    const result = parseChatToolResult(call.resultJson) as { exitCode?: number; source?: string; nativeTool?: string } | undefined;
    return result?.exitCode === 0 && (call.toolName === 'local_project'
      || (result.source === 'dsh-native' && result.nativeTool === 'run_command'));
  }) : [];
  const receiptKey = receipts.map(call => call.id).join('|');
  const includeNative = receipts.some(call => call.toolName === 'run_command');
  const turnKey = JSON.stringify([conversationId, messageId, dshTurnId, receiptKey]);
  const [previews, setPreviews] = useState<{ turnKey: string; media: BlenderPreview[] }>();
  useEffect(() => {
    if (!receiptKey) return;
    let current = true;
    void invoke<BlenderPreview[]>('desktop_harness_blender_previews', { conversationId, messageId, includeNative })
      .then(media => { if (current) setPreviews({ turnKey, media }); })
      .catch(() => {});
    return () => { current = false; };
  }, [conversationId, messageId, turnKey, receiptKey, includeNative]);
  return receiptKey && previews?.turnKey === turnKey ? previews.media : [];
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
  supplements,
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
  supplements?: TraceSupplement[];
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
  const { message, interruption, rhinoReview, historicalAnswer } = useMemo(() => {
    if (storedMessage.role !== 'assistant') return { message: storedMessage };
    const phase = storedMessage.status === 'streaming' ? 'stream' : 'final';
    const inspect = (text: string) => inspectGeminiPseudoToolText(text, { phase, userText });
    const reply = inspect(storedMessage.content);
    const interrupted = storedMessage.status === 'error';
    const rhinoReview = readRhinoReviewInterruption(storedMessage);
    const modelInterruption = interrupted && !rhinoReview ? readChatInterruption(reply.visibleText, storedMessage) : undefined;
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
      content: partialDeliveryText(storedMessage, content),
      toolCalls: rhinoReview?.committed ? storedMessage.toolCalls.filter(c => c.messageId === storedMessage.id) : storedMessage.toolCalls,
      reasoning: storedMessage.reasoning && inspect(storedMessage.reasoning).visibleText,
      thinkingSteps: storedMessage.thinkingSteps?.map(step => {
        if (modelInterruption?.roundIssue && step.id.includes(':thinking:dsh-round-') && step.detail === '收到最终回答') {
          return { ...step, status: 'error' as const, detail: modelInterruption.roundIssue };
        }
        const modelText = step.type === 'progress' || step.type === 'reasoning' || step.id.includes(':thinking:dsh-round-');
        return modelText && step.detail ? { ...step, detail: inspect(step.detail).visibleText } : step;
      }),
    };
    const historicalAnswer = !rhinoReview && !interruption && content === storedMessage.content
      ? historicalDeliveryAnswer(storedMessage) : undefined;
    return { message, interruption, rhinoReview, historicalAnswer };
  }, [storedMessage, userText]);
  const { generated, generatedFiles, recordings } = messageDeliveries(message, !!rhinoReview);
  const blenderPreviews = useBlenderPreviews(message);
  const htmlArtifacts = getMessageHtmlArtifacts(message);
  const workspace = !recordings.size && !generatedFiles.length && !generated.length && !rhinoReview
    ? recordedWorkspaceLocations(message) : undefined;
  const { model, checks } = splitBlenderPreviews(message, generatedFiles, blenderPreviews);
  const renderChecks = checks.length > 0 && <ChatBlenderPreviews inspection media={checks} message={message} onPreview={onPreviewMedia} />;
  const sentTime = message.createdAt > 0 && Number.isFinite(new Date(message.createdAt).getTime()) ? messageTime.format(message.createdAt) : '';
  const interrupted = message.role === 'assistant' && message.status === 'error';
  const trace = message.role === 'assistant' && <ChatThinkingPanel message={message} reconnectLabel={reconnectLabel}
    renderChecks={renderChecks} supplements={supplements} />;
  const panel = interrupted
    ? <RhinoPreviewsInMessageBody.Provider value={!!rhinoReview}>{trace}</RhinoPreviewsInMessageBody.Provider>
    : trace;
  return <>
    {supplements && <div className="chat-turn-dialogue">{panel}</div>}
    <article className={`chat-message chat-message--${message.role}`}>
      <div className={`chat-message__body ${message.attachments.length > 0 ? 'has-attachments' : ''}`}>
        <ChatAttachmentList attachments={message.attachments} onPreview={onPreviewMedia} compact />
        {historicalAnswer && (
          <div className="chat-message__text">
            <strong>此前模型答复，附件以实际文件卡为准</strong>{'\n'}{historicalAnswer}
          </div>
        )}
        {message.content && (
          message.role === 'assistant' && rhinoReview?.committed
            ? <div className="chat-message__text">{message.content}</div>
          : message.role === 'assistant'
            ? <ChatMarkdown content={message.content} messageId={message.id} onPreviewHtml={onPreviewHtml}
                conversationId={message.status === 'completed' ? message.conversationId : undefined}
                requestId={message.dshTurnId} files={workspace?.files ?? generatedFiles} htmlArtifacts={htmlArtifacts}
                filePaths={generatedFiles.map(file => file.path)} onPreviewMedia={onPreviewMedia} />
            : <ChatMessageText content={message.content} />
        )}
        {model.length > 0 && <ChatBlenderPreviews media={model} message={message} onPreview={onPreviewMedia} />}
        {onPreviewHtml && htmlArtifacts.filter(artifact => (artifact.id.endsWith(':document') || artifact.id.includes(':draft:'))).map(artifact => (
          <button type="button" key={artifact.id} className="chat-html-artifact-trigger" onClick={() => onPreviewHtml(artifact.id)}><PanelsTopLeft size={14} />{artifact.name}<span>预览</span></button>
        ))}
        {!supplements && !interrupted && panel}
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
        {Array.from(recordings, ([key, file]) => <ChatGeneratedFileCard key={key} file={file} rhinoRecording />)}
        {generatedFiles.map(file => {
          const artifact = htmlArtifacts.find(item => item.file?.id === file.id);
          return <ChatGeneratedFileCard key={fileCardKey(file)} file={file} conversationId={message.conversationId} onPreviewMedia={onPreviewMedia}
            onPreview={onPreviewHtml && artifact ? () => onPreviewHtml(artifact.id) : undefined}
            onPreviewDocument={onPreviewDocument && (source => onPreviewDocument(source, message.conversationId))} />;
        })}
        {workspace && <ChatWorkspaceLocation message={message} locations={workspace} />}
        {rhinoReview?.preview && <ChatRhinoStepPreview call={rhinoReview.preview} />}
        {interruption && 'networkRepair' in interruption && interruption.networkRepair ? (
          <ChatNetworkRepair summary={interruption.summary} />
        ) : interruption ? (
          <details className="chat-message__status">
            <summary>{interruption.summary} · 查看详情</summary>
            <p>{interruption.detail}</p>
          </details>
        ) : interrupted && !normalizeVisibleChatText(message.content) && (
          <p className="chat-message__status">本轮没有返回最终答复。</p>
        )}
        {!supplements && interrupted && panel}
        {message.role === 'assistant' && (message.content || onRetry || message.status === 'error') && (
          <div className={interrupted ? 'chat-message__actions chat-message__actions--error' : 'chat-message__actions'}>
            {message.content.trim() && <ChatCopyButton text={message.content} kind="assistant" />}
            {onRetry && !rhinoReview?.committed && <button type="button" disabled={retryDisabled} onClick={() => onRetry(message.id)}><RotateCcw size={12} />重新生成</button>}
            {interrupted && <ErrorLogExport compact />}
            {message.status !== 'streaming' && sentTime && <time>{sentTime}</time>}
          </div>
        )}
      </div>
      {message.role === 'user' && (sentTime || message.content.trim()) && <div className="chat-message__meta">
        {sentTime && <time>{sentTime}</time>}
        {message.content.trim() && <ChatCopyButton text={message.content} kind="user" />}
      </div>}
    </article>
  </>;
});
