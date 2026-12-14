import { Check, FileText, ListChecks, LoaderCircle, SquareTerminal } from 'lucide-react';
import { getGeneratedFilesFromToolCall, isDocumentPreview, parseChatToolResult, type ChatMessage, type ChatThinkingStep, type ChatToolCall } from '../model/chatTypes';
import { CHAT_TASK_PLAN_TOOL } from '../tools/chatTaskPlan';
import { isInternalPluginRepair, latestRejectedPluginDraft } from '../tools/chatPluginDraft';
import { isPluginAdaptationPreflight } from '../tools/chatDrawerAdaptation';
import { isProjectPluginReview } from '../tools/chatProjectPluginEvents';
import { ChatGeneratedFileCard } from './ChatGeneratedFileCard';
import { ChatToolCallCard } from './ChatToolCallCard';
import { ChatImageCheckGroup, checkedImages, type CheckedImages } from './ChatImageCheckGroup';
import { ChatMarkdown } from './ChatMarkdown';
import { publicStageProgress } from '../runtime/chatStageProgress';

function internalTraceCall(call: ChatToolCall) {
  if (isInternalPluginRepair(call) || isPluginAdaptationPreflight(call) || isProjectPluginReview(call)) return true;
  return call.status === 'error' && call.toolName.startsWith('dsh_plugin__')
    && typeof (parseChatToolResult(call.resultJson ?? '') as { reusedUnsupportedPageCallId?: unknown } | null)?.reusedUnsupportedPageCallId === 'string';
}

export function visibleTraceCalls(calls: ChatToolCall[], terminal = false) {
  const rejected = terminal && latestRejectedPluginDraft(calls);
  return calls.filter(call => call === rejected || call.toolName !== CHAT_TASK_PLAN_TOOL && !internalTraceCall(call) && !(call.toolName === 'batch_image_operation' && (call.status === 'awaiting-approval' || call.status === 'declined')));
}
const statusLabel = { completed: '已完成', cancelled: '已停止', pending: '准备中', running: '进行中', 'awaiting-approval': '等待确认' };

function Step({ step }: { step: ChatThinkingStep }) {
  const status = step.status === 'error' ? 'attempted' : step.status;
  const Icon = step.type === 'attachment' ? FileText : step.type === 'context' ? ListChecks
    : step.status === 'running' ? LoaderCircle : step.status === 'completed' ? Check : SquareTerminal;
  return <div className={`chat-trace__event chat-trace__event--${status}`}>
    <Icon size={14} aria-hidden="true" />
    <div><span>{step.title}</span>{status !== 'attempted' && step.detail && <span className="chat-trace__event-note">{step.detail}</span>}</div>
    {status !== 'completed' && status !== 'attempted' && <small>{statusLabel[status]}</small>}
  </div>;
}

export function ChatToolCallList({ message }: { message: ChatMessage }) {
  const hiddenSteps = new Set(message.toolCalls.filter(internalTraceCall)
    .map(call => `${message.id}:thinking:tool-${call.id}`));
  const steps = (message.thinkingSteps ?? []).filter(step => !hiddenSteps.has(step.id));
  const calls = visibleTraceCalls(message.toolCalls, message.status !== 'streaming');
  const hasSummaries = steps.some(step => step.id.startsWith(`${message.id}:thinking:model-summary-`));
  const events: { key: string; time: number; phase: boolean; element: React.ReactNode; images?: CheckedImages }[] = [
    ...steps.filter(step => calls.length ? step.type === 'progress' || step.id.endsWith(':public-page-read') || step.id.endsWith(':project-plugin-review') || step.type === 'attachment'
      : !hasSummaries || step.id !== `${message.id}:thinking:reasoning`)
      .flatMap(step => {
        if (step.type !== 'progress') return [{ key: `step:${step.id}`, time: step.startedAt ?? 0, phase: false, element: <Step step={step} /> }];
        const commentary = publicStageProgress(step.detail || '');
        return commentary ? [{ key: `step:${step.id}`, time: step.startedAt ?? message.createdAt, phase: true,
          element: <div className="chat-trace__phase" aria-label="模型进展说明"><ChatMarkdown content={commentary} /></div> }] : [];
      }),
    ...calls.map(call => {
      const images = checkedImages(call);
      // Older renders may have file receipts but no native preview metadata.
      const legacyPages = !images && isDocumentPreview(call.toolName) ? getGeneratedFilesFromToolCall(call) : [];
      return { key: `call:${call.id}`, time: call.createdAt, phase: false, images, element: <>
        <ChatToolCallCard call={call} />
        {legacyPages.length > 0 && <details><summary>查看渲染页（{legacyPages.length}）</summary>
          {legacyPages.map(file => <ChatGeneratedFileCard key={file.id} file={file} conversationId={message.conversationId} />)}
        </details>}
      </> };
    }),
  ].sort((a, b) => a.time - b.time || Number(b.phase) - Number(a.phase));
  if (!events.length) return null;
  // Group only adjacent observations. Keep every intervening command or progress note in place.
  const rows: { key: string; element: React.ReactNode; images?: CheckedImages[] }[] = [];
  for (const event of events) {
    const images = event.images;
    const previous = rows[rows.length - 1]?.images;
    if (images && previous) previous.push(images);
    else rows.push({ key: event.key, element: event.element, images: images ? [images] : undefined });
  }
  return <ol className="chat-trace__steps" aria-label="执行步骤">
    {rows.map(row => <li className="chat-trace__item" key={row.key}>{row.images
      ? <ChatImageCheckGroup items={row.images} conversationId={message.conversationId} /> : row.element}</li>)}
  </ol>;
}
