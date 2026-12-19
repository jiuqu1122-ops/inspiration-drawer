import { Check, ChevronDown, FileText, ListChecks, LoaderCircle, SquareTerminal } from 'lucide-react';
import { getGeneratedFilesFromToolCall, isDocumentPreview, parseChatToolResult, type ChatMessage, type ChatThinkingStep, type ChatToolCall } from '../model/chatTypes';
import { CHAT_TASK_PLAN_TOOL } from '../tools/chatTaskPlan';
import { isInternalPluginRepair, latestRejectedPluginDraft } from '../tools/chatPluginDraft';
import { isPluginAdaptationPreflight } from '../tools/chatDrawerAdaptation';
import { isProjectPluginReview } from '../tools/chatProjectPluginEvents';
import { ChatGeneratedFileCard } from './ChatGeneratedFileCard';
import { ChatToolCallCard } from './ChatToolCallCard';
import { asFields, readFields, receiptFailed } from './chatToolActivity';
import { getChatToolLabel } from '../tools/chatToolLabels';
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

const repeatable = new Set(['run_command', 'read_chat_attachment', 'import_attachment', 'read',
  'load_workspace_dependencies', 'search_tools', 'job_list', 'job_output']);

// Only routine successful receipts may be folded. Never infer a group from
// display text: extension tools, questions and approvals need their own rows.
function repeatLabel(call: ChatToolCall) {
  if (call.status !== 'completed') return;
  let label: string | undefined;
  if (repeatable.has(call.toolName)) label = getChatToolLabel(call.toolName);
  else if (call.toolName === 'local_project' || call.toolName === 'local_computer') {
    const op = readFields(call.argumentsJson).operation;
    if (op === 'read' || op === 'read_text') label = '读取文件';
    if (op === 'list') label = '列出目录';
    if (op === 'run' || op === 'run_command') label = '运行命令';
  }
  if (!label || (call.resultJson?.length ?? 0) > 512 * 1024) return;
  const result = readFields(call.resultJson);
  if (receiptFailed(call, result) || result.error || result.ok === false || result.timedOut || result.aborted
    || result.pending || result.commandFailed || (call.toolName === 'job_output' && asFields(result.job).status !== 'completed')
    || result.cancelled || result.outcomeUnknown || result.imageCount || result.requiresApproval
    || (typeof result.exitCode === 'number' && result.exitCode !== 0)) return;
  return label;
}

type TraceItem = { key: string; element: React.ReactNode };

export function ChatToolCallList({ message }: { message: ChatMessage }) {
  const hiddenSteps = new Set(message.toolCalls.filter(internalTraceCall)
    .map(call => `${message.id}:thinking:tool-${call.id}`));
  const steps = (message.thinkingSteps ?? []).filter(step => !hiddenSteps.has(step.id));
  const calls = visibleTraceCalls(message.toolCalls, message.status !== 'streaming');
  const hasSummaries = steps.some(step => step.id.startsWith(`${message.id}:thinking:model-summary-`));
  const events: (TraceItem & { time: number; phase: boolean; images?: CheckedImages; repeat?: string })[] = [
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
      return { key: `call:${call.id}`, time: call.createdAt, phase: false, images, repeat: images ? undefined : repeatLabel(call), element: <>
        <ChatToolCallCard call={call} />
        {legacyPages.length > 0 && <details><summary>查看渲染页（{legacyPages.length}）</summary>
          {legacyPages.map(file => <ChatGeneratedFileCard key={file.id} file={file} conversationId={message.conversationId} />)}
        </details>}
      </> };
    }),
  ].sort((a, b) => a.time - b.time || Number(b.phase) - Number(a.phase));
  if (!events.length) return null;
  // Group adjacent events only, preserving the full timeline and all receipts.
  const rows: (TraceItem & { images?: CheckedImages[]; repeat?: string; items?: TraceItem[] })[] = [];
  for (const event of events) {
    const { images, repeat } = event;
    const previous = rows[rows.length - 1];
    if (images && previous?.images) previous.images.push(images);
    else if (repeat && previous?.repeat === repeat) {
      previous.items ??= [{ key: previous.key, element: previous.element }];
      previous.items.push(event);
    } else rows.push({ key: event.key, element: event.element, repeat, images: images ? [images] : undefined });
  }
  return <ol className="chat-trace__steps" aria-label="执行步骤">
    {rows.map(row => row.items
      ? <li className="chat-trace__group" key={row.key}>
        <details>
          <summary className="chat-trace__toggle">
            <Check size={14} aria-hidden="true" /><span className="chat-trace__title">{row.repeat}</span>
            <span className="chat-trace__time">{row.items.length} 次</span>
            <ChevronDown className="chat-trace__chevron" size={13} aria-hidden="true" />
          </summary>
          <ol className="chat-trace__steps">{row.items.map(item =>
            <li className="chat-trace__item" key={item.key}>{item.element}</li>)}</ol>
        </details>
      </li>
      : <li className="chat-trace__item" key={row.key}>{row.images
        ? <ChatImageCheckGroup items={row.images} conversationId={message.conversationId} /> : row.element}</li>)}
  </ol>;
}
