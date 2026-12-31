import { Check, ChevronDown, Circle, ListTodo, LoaderCircle } from 'lucide-react';
import type { ChatMessage } from '../model/chatTypes';
import { isPausedChatTask } from '../runtime/chatPausedTask';
import { countChatTasks, readChatTaskPlan, type ChatTask } from '../tools/chatTaskPlan';

export function ChatTaskPlan({ message, inline = false }: { message?: ChatMessage; inline?: boolean }) {
  if (message?.role !== 'assistant') return null;
  let tasks: ChatTask[] | undefined;
  for (let index = message.toolCalls.length - 1; index >= 0; index--) {
    tasks = readChatTaskPlan(message.toolCalls[index]);
    if (tasks) break;
  }
  if (!tasks?.length) return null;
  const count = countChatTasks(tasks);
  const live = message.status === 'streaming';
  const runningLabel = isPausedChatTask(message) ? '已暂停' : message.status === 'cancelled' ? '已停止' : '未完成';
  // A completed checklist is a progress receipt, not a successful final result.
  const interruptedAfterChecklist = count.completed === tasks.length
    && (message.status === 'error' || message.status === 'cancelled');
  const heading = interruptedAfterChecklist ? `任务${runningLabel}` : '任务';
  const summary = interruptedAfterChecklist ? `清单已勾选 ${count.completed} 步` : [
    count.inProgress > 0 && `${count.inProgress} ${live ? '进行中' : runningLabel}`,
    count.pending > 0 && `${count.pending} 待处理`,
    count.completed > 0 && `${count.completed} 已完成`,
  ].filter(Boolean).join(' · ');
  return <details className={inline ? 'chat-task-plan chat-task-plan--inline' : 'chat-task-plan'} aria-label="任务清单">
    <summary aria-live="polite" aria-atomic="true"><ListTodo size={15} /><strong>{heading}</strong><span>{summary}</span><ChevronDown size={13} /></summary>
    <ol>
      {tasks.map(task => {
        const Icon = task.status === 'completed' ? Check : task.status === 'in_progress' && live ? LoaderCircle : Circle;
        const label = task.status === 'completed' ? '已完成' : task.status === 'pending' ? '待处理' : live ? '进行中' : runningLabel;
        return <li key={task.content} data-task-status={task.status} title={label}>
          <Icon size={13} aria-hidden="true" className={task.status === 'in_progress' && live ? 'chat-spin' : ''} />
          <span className="sr-only">{label} </span><span>{task.content}</span>
        </li>;
      })}
    </ol>
  </details>;
}
