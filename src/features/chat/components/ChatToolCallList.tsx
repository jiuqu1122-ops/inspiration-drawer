import { Check, FileText, ListChecks, LoaderCircle, SquareTerminal } from 'lucide-react';
import { useContext } from 'react';
import { parseChatToolResult, type ChatMessage, type ChatThinkingStep, type ChatToolCall } from '../model/chatTypes';
import { CHAT_TASK_PLAN_TOOL } from '../tools/chatTaskPlan';
import { isInternalPluginRepair, latestRejectedPluginDraft } from '../tools/chatPluginDraft';
import { isPluginAdaptationPreflight } from '../tools/chatDrawerAdaptation';
import { isProjectPluginReview } from '../tools/chatProjectPluginEvents';
import { ChatToolCallCard } from './ChatToolCallCard';
import { RhinoPreviewsInMessageBody, rhinoStepPreviewCount } from './ChatRhinoStepPreview';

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

export function ChatToolCallList({ message, previewsOnly = false }: { message: ChatMessage; previewsOnly?: boolean }) {
  const previewsInBody = useContext(RhinoPreviewsInMessageBody);
  if (previewsOnly && previewsInBody) return null;
  const hiddenSteps = new Set(message.toolCalls.filter(internalTraceCall)
    .map(call => `${message.id}:thinking:tool-${call.id}`));
  const steps = previewsOnly ? [] : (message.thinkingSteps ?? []).filter(step => step.type !== 'progress' && !hiddenSteps.has(step.id));
  const visibleCalls = visibleTraceCalls(message.toolCalls, message.status !== 'streaming');
  const calls = previewsOnly ? visibleCalls.filter(call => rhinoStepPreviewCount(call) > 0) : visibleCalls;
  const hasSummaries = steps.some(step => step.id.startsWith(`${message.id}:thinking:model-summary-`));
  const events = [
    ...steps.filter(step => calls.length ? step.id.endsWith(':public-page-read') || step.id.endsWith(':project-plugin-review') || step.type === 'attachment'
      : !hasSummaries || step.id !== `${message.id}:thinking:reasoning`)
      .map(step => ({ key: `step:${step.id}`, time: step.startedAt ?? 0, element: <Step step={step} /> })),
    ...calls.map(call => ({ key: `call:${call.id}`, time: call.createdAt, element: <ChatToolCallCard call={call} /> })),
  ].sort((a, b) => a.time - b.time);
  if (!events.length) return null;
  return <ol className="chat-trace__steps" aria-label={previewsOnly ? "Rhino 视口预览" : "执行步骤"}>
    {events.map(event => <li className="chat-trace__item" key={event.key}>{event.element}</li>)}
  </ol>;
}
