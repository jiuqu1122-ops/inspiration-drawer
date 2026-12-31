import { ChevronDown, ListChecks, LoaderCircle, SquareTerminal } from 'lucide-react';
import { createContext, memo, type ReactNode, useContext, useEffect, useId, useState } from 'react';
import type { ChatMessage, ChatToolCall } from '../model/chatTypes';
import { isPausedChatTask } from '../runtime/chatPausedTask';
import { publicStageProgress, stageImageReceipt } from '../runtime/chatStageProgress';
import { ChatImageCheckGroup, checkedImages } from './ChatImageCheckGroup';
import { formatChatDuration } from '../runtime/chatThinkingRuntime';
import { readChatTaskPlan } from '../tools/chatTaskPlan';
import { getChatToolLabel } from '../tools/chatToolLabels';
import { ChatMarkdown } from './ChatMarkdown';
import { readToolAction, shortText } from './chatToolActivity';
import { ChatToolCallList, visibleTraceCalls, type TraceSupplement } from './ChatToolCallList';
import './chatTrace.css';

export const DrawerChatStatusPhrases = createContext<readonly string[]>([]);

function toolStatus(call: ChatToolCall) {
  let label = getChatToolLabel(call.toolName);
  if (['local_project', 'local_project.run', 'local_computer'].includes(call.toolName)) {
    const action = readToolAction(call);
    label = action.command !== undefined ? '运行命令' : action.label.split(' ')[0];
  } else if (call.toolName === 'mcp__blender__get_scene_info') label = '读取 Blender 场景';
  else if (call.toolName.startsWith('mcp__blender__')) label = '执行 Blender 操作';
  else if (call.toolName.startsWith('mcp__rhino__')) label = '执行 Rhino 操作';
  if (call.status === 'awaiting-approval') return `等待确认 · ${label}`;
  return `${call.status === 'pending' ? '准备' : '正在'}${label}`;
}

// Public task receipts are independent of the model's optional summary stream.
function currentTaskStatus(message: ChatMessage) {
  for (let i = message.toolCalls.length - 1; i >= 0; i--) {
    const tasks = readChatTaskPlan(message.toolCalls[i]);
    if (!tasks) continue;
    const task = tasks.find(item => item.status === 'in_progress');
    if (!task) return;
    const label = shortText(publicStageProgress(task.content).replace(/[*~`]|__|^#+\s*/g, ''), 48);
    return /\p{Script=Han}/u.test(label) ? `当前任务 · ${label}` : undefined;
  }
}

function resultStatus(last?: ChatToolCall) {
  if (!last || last.status !== 'completed') return '正在思考';
  switch (last.toolName) {
    case 'blender_review_render': return '正在分析 Blender 渲染图';
    case 'rhino_review_viewport':
    case 'rhino_native_get_viewport_image': return '正在分析 Rhino 视口图';
    case 'view_image':
    case 'read_image': return '正在分析图片';
    default: return '正在处理上一步的结果';
  }
}

// A normal inspection stays in the trace. A public image reference promotes
// just that observation while the turn is live. Keep the original after finish.
function latestStageImages(message: ChatMessage) {
  const steps = message.thinkingSteps ?? [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.type !== 'progress' || step.status !== 'completed' || !Array.isArray(step.previewCallIds) || !step.previewCallIds.length) continue;
    return step.previewCallIds.slice(0, 4).flatMap(id => {
      const call = message.toolCalls.find(item => item.id === id);
      if (!call || !stageImageReceipt(call, message.id) || !call.completedAt || call.completedAt > (step.startedAt ?? 0)) return [];
      return checkedImages(call) ?? [];
    });
  }
  return [];
}

export const ChatThinkingPanel = memo(function ChatThinkingPanel({ message, reconnectLabel, renderChecks, hasPreview, supplements }: {
  message: ChatMessage;
  supplements?: TraceSupplement[];
  reconnectLabel?: string;
  renderChecks?: ReactNode;
  hasPreview?: boolean;
}) {
  const [choice, setChoice] = useState<{ scope: string; open: boolean }>();
  const [now, setNow] = useState(Date.now);
  const panelId = useId();
  const phrases = useContext(DrawerChatStatusPhrases);
  const calls = visibleTraceCalls(message.toolCalls, message.status !== 'streaming');
  const live = message.status === 'streaming';
  const stageImages = live && !hasPreview ? latestStageImages(message) : [];
  const active = live ? calls.find(c => c.status === 'awaiting-approval') ?? [...calls].reverse().find(c => c.status === 'running' || c.status === 'pending') : undefined;
  const reading = live ? message.thinkingSteps?.find(s => s.id.endsWith(':public-page-read') && s.status === 'running') : undefined;
  const search = live ? message.thinkingSteps?.find(s => s.type === 'search' && s.status === 'running') : undefined;
  const task = live && !active && !reading && !search ? currentTaskStatus(message) : undefined;
  const waitingForFirstReply = live && !task && !search && message.dshTurnId && !message.content.trim() && !calls.length
    && !message.thinkingSteps?.some(step => step.type === 'progress');
  const providerStatus = message.thinkingSteps?.find(step => step.id.endsWith(':provider-status') && step.status === 'running');
  // A live toggle must not pin the execution log open on the finished answer.
  const scope = JSON.stringify([message.id, message.generationStartedAt, live]);
  const expanded = choice?.scope === scope ? choice.open
    : live && (calls.length > 0 || !!supplements) && ((!renderChecks && !hasPreview && !stageImages.length) || active?.status === 'awaiting-approval');
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [live]);
  const hasTrace = !!(live || calls.length || message.reasoning?.trim() || message.thinkingSteps?.length);
  if (message.role !== 'assistant') return null;
  if (!hasTrace) return supplements ? <ChatToolCallList message={message} supplements={supplements} compact /> : null;
  const duration = message.generationCompletedAt || live ? formatChatDuration(message.generationStartedAt || message.createdAt, message.generationCompletedAt, now) : '';
  const reconnect = live ? reconnectLabel : undefined;
  const title = reconnect || (active ? toolStatus(active)
    : reading ? `${reading.title}${reading.detail ? ` · ${reading.detail}` : ''}`
    : isPausedChatTask(message) ? '暂停前的执行记录'
    : message.status === 'cancelled' ? '已停止'
    : search ? search.title
    : waitingForFirstReply ? providerStatus?.title || '已收到，正在准备处理'
    : live ? message.content && message.reasoningStatus !== 'streaming' ? '正在生成回答' : task || resultStatus(calls[calls.length - 1])
    : calls.length ? `执行记录 · ${calls.length} 步` : message.status === 'error' ? '执行记录' : '已完成');
  const elapsed = Math.max(0, now - (message.generationStartedAt || message.createdAt));
  const genericWait = !providerStatus || (!providerStatus.detail
    && ['正在等待模型处理', '正在等待模型返回正文'].includes(providerStatus.title));
  const phrase = !reconnect && waitingForFirstReply && genericWait && !reading && phrases.length
    ? phrases[Math.floor(elapsed / 6000) % phrases.length] : undefined;
  const Icon = active?.toolName === 'local_project' ? SquareTerminal : live ? LoaderCircle : ListChecks;
  return <section className="chat-trace" aria-label="执行记录">
    {live && <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{reconnect}</span>}
    <button type="button" className="chat-trace__toggle" aria-expanded={expanded} aria-controls={panelId} onClick={() => setChoice({ scope, open: !expanded })}>
      <Icon size={15} className={Icon === LoaderCircle ? 'chat-spin' : undefined} aria-hidden="true" />
      <span className="chat-trace__title" title={title} aria-label={phrase ? title : undefined}>{phrase || title}</span>
      {duration && <span className="chat-trace__time">{duration}</span>}
      <ChevronDown size={13} className="chat-trace__chevron" aria-hidden="true" />
    </button>
    <div id={panelId} hidden={!expanded}>{expanded && <><ChatThinkingDetails message={message} supplements={supplements} />{renderChecks}</>}</div>
    {!expanded && (supplements || (live && !hasPreview)) && <ChatToolCallList message={message} supplements={supplements} compact showLatest={live && !hasPreview} />}
    {!expanded && stageImages.length > 0 && <ChatImageCheckGroup stage items={stageImages} conversationId={message.conversationId} />}
  </section>;
});

export function ChatThinkingDetails({ message, supplements }: { message: ChatMessage; supplements?: TraceSupplement[] }) {
  // Some providers stream adjacent bold headings without a paragraph break.
  const summary = message.reasoning?.trim().replace(/(\*\*[^*\n]{1,180}\*\*)(?=\*\*[^*\s])/g, '$1\n\n');
  return <><ChatToolCallList message={message} supplements={supplements} />
    {summary && <details className="chat-trace__summary-text"><summary>上游公开推理摘要</summary><ChatMarkdown content={summary} /></details>}
  </>;
}
