import { Check, ChevronDown, Clock3, FileText, ListChecks, LoaderCircle, SquareTerminal } from 'lucide-react';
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

const routineTools = new Set(['run_command', 'read_chat_attachment', 'import_attachment', 'read', 'write', 'edit',
  'load_workspace_dependencies', 'search_tools', 'job_list', 'job_output']);

type Routine = { label: string; jobId?: string; pending?: boolean };

// Classify by operation, not by display text. Unknown tools, questions,
// previews and actions needing attention keep their own rows.
function routineReceipt(call: ChatToolCall): Routine | undefined {
  if (call.status !== 'completed') return;
  let label: string | undefined;
  if (routineTools.has(call.toolName)) label = getChatToolLabel(call.toolName);
  else if (call.toolName === 'local_project' || call.toolName === 'local_computer') {
    const op = readFields(call.argumentsJson).operation;
    if (op === 'read' || op === 'read_text') label = '读取文件';
    if (op === 'list') label = '列出目录';
    if (op === 'run' || op === 'run_command') label = '运行命令';
  }
  if (!label || (call.resultJson?.length ?? 0) > 512 * 1024) return;
  const result = readFields(call.resultJson);
  if (receiptFailed(call, result) || result.error || result.ok === false || result.timedOut || result.aborted
    || result.commandFailed || result.requiresConfirmation
    || result.cancelled || result.outcomeUnknown || result.imageCount || result.requiresApproval
    || (typeof result.exitCode === 'number' && result.exitCode !== 0)) return;
  // A poll can be complete while the actual job is still running.
  if (call.toolName === 'job_output') {
    const job = asFields(result.job);
    if (!['running', 'stopping', 'completed'].includes(String(job.status))
      || job.error || (typeof job.exitCode === 'number' && job.exitCode !== 0)) return;
    const pending = result.pending === true || job.status === 'running' || job.status === 'stopping';
    return { label, pending, jobId: typeof job.id === 'string' ? job.id : call.id };
  }
  if (result.pending) {
    if (call.toolName !== 'run_command' || typeof result.jobId !== 'string' || !result.jobId) return;
    return { label, jobId: result.jobId, pending: true };
  }
  return { label };
}

type TraceItem = { key: string; element: React.ReactNode };
type RoutineItem = TraceItem & { routine: Routine };

function RoutineGroup({ items }: { items: RoutineItem[] }) {
  const counts = new Map<string, number>();
  const pending = new Set<string>();
  for (const { routine: { label, jobId, pending: active } } of items) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
    if (jobId) {
      if (active) pending.add(jobId);
      else pending.delete(jobId);
    }
  }
  const mixed = counts.size > 1;
  const title = [...counts].map(([label, count]) => mixed && count > 1 ? `${label} ${count} 次` : label).join(' · ');
  const Icon = pending.size ? Clock3 : Check;
  return <li className="chat-trace__group">
    <details>
      <summary className="chat-trace__toggle">
        <Icon size={14} aria-hidden="true" />
        <span className="chat-trace__title" title={title}>{title}</span>
        <span className="chat-trace__time">{items.length} {mixed ? '步' : '次'}{pending.size > 0 && ' · 当时仍在运行'}</span>
        <ChevronDown className="chat-trace__chevron" size={13} aria-hidden="true" />
      </summary>
      <ol className="chat-trace__steps">{items.map(item =>
        <li className="chat-trace__item" key={item.key}>{item.element}</li>)}</ol>
    </details>
  </li>;
}

export function ChatToolCallList({ message }: { message: ChatMessage }) {
  const hiddenSteps = new Set(message.toolCalls.filter(internalTraceCall)
    .map(call => `${message.id}:thinking:tool-${call.id}`));
  const steps = (message.thinkingSteps ?? []).filter(step => !hiddenSteps.has(step.id));
  const calls = visibleTraceCalls(message.toolCalls, message.status !== 'streaming');
  const hasSummaries = steps.some(step => step.id.startsWith(`${message.id}:thinking:model-summary-`));
  const events: (TraceItem & { time: number; phase: boolean; images?: CheckedImages; routine?: Routine })[] = [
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
      return { key: `call:${call.id}`, time: call.createdAt, phase: false, images, routine: images ? undefined : routineReceipt(call), element: <>
        <ChatToolCallCard call={call} />
        {legacyPages.length > 0 && <details><summary>查看渲染页（{legacyPages.length}）</summary>
          {legacyPages.map(file => <ChatGeneratedFileCard key={file.id} file={file} conversationId={message.conversationId} />)}
        </details>}
      </> };
    }),
  ].sort((a, b) => a.time - b.time || Number(b.phase) - Number(a.phase));
  if (!events.length) return null;
  // Group adjacent events only, preserving the full timeline and all receipts.
  const rows: (TraceItem & { images?: CheckedImages[]; items?: RoutineItem[] })[] = [];
  for (const event of events) {
    const { images, routine, key, element } = event;
    const previous = rows[rows.length - 1];
    if (images && previous?.images) previous.images.push(images);
    else if (routine && previous?.items) previous.items.push({ key, element, routine });
    else rows.push({ key, element, images: images ? [images] : undefined, items: routine ? [{ key, element, routine }] : undefined });
  }
  return <ol className="chat-trace__steps" aria-label="执行步骤">
    {rows.map(row => row.items && row.items.length > 1
      ? <RoutineGroup key={row.key} items={row.items} />
      : <li className="chat-trace__item" key={row.key}>{row.images
        ? <ChatImageCheckGroup items={row.images} conversationId={message.conversationId} /> : row.element}</li>)}
  </ol>;
}
