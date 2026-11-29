import { invoke } from '@tauri-apps/api/core';
import type { ChatMessagePage } from '../model/chatTypes';
import { listChatMessages } from '../storage/chatStorage';

type Counts = { messages: number; characters: number; calls: number; completed: number; failed: number; stopped: number };
export type StatsJob = {
  id: string;
  status: 'running' | 'stopping' | 'completed' | 'failed' | 'killed';
  startedAt: number;
  finishedAt?: number;
  progress?: string;
  detail?: string;
  result?: Counts & { limited: boolean };
};

type PageInput = { page: number; hasMore: boolean; counts: Counts } | { issue: 'history_unavailable' };
type JobRequest =
  | { operation: 'work_job_start'; task: 'session_stats' }
  | ({ operation: 'work_job_page'; jobId: string } & PageInput)
  | { operation: 'work_job_status'; jobId?: string }
  | { operation: 'work_job_cancel'; jobId: string };

const PAGE_SIZE = 50;
const MAX_PAGES = 200;
const capability = <T,>(conversationId: string, request: JobRequest) =>
  invoke<T>('desktop_harness_capability', { conversationId, request });
export const isActiveStatsJob = (job: StatsJob) => job.status === 'running' || job.status === 'stopping';
export const getStatsJob = (conversationId: string, jobId?: string) =>
  capability<StatsJob | null>(conversationId, { operation: 'work_job_status', ...(jobId ? { jobId } : {}) });
export const cancelStatsJob = (conversationId: string, jobId: string) =>
  capability<StatsJob>(conversationId, { operation: 'work_job_cancel', jobId });

// Only these numbers leave the local history reader. Never send text, reasoning, tool
// names/arguments/results, attachment paths, usage or cursors to the job service.
function countPage(id: string, page: ChatMessagePage): Counts {
  const counts: Counts = { messages: 0, characters: 0, calls: 0, completed: 0, failed: 0, stopped: 0 };
  if (!Array.isArray(page.messages) || typeof page.hasMore !== 'boolean' || page.messages.length > PAGE_SIZE
    || (page.hasMore && page.messages.length !== PAGE_SIZE)) throw new Error('无效的会话记录页');
  for (const message of page.messages) {
    if (message.conversationId !== id || typeof message.content !== 'string' || !Array.isArray(message.toolCalls)) {
      throw new Error('无效的本会话消息');
    }
    counts.messages++;
    // String iteration counts Unicode code points, not UTF-16 units, tokens or grapheme clusters.
    for (const _ of message.content) counts.characters++;
    for (const call of message.toolCalls) {
      if (call.messageId !== message.id) throw new Error('执行记录不属于当前消息');
      counts.calls++;
      if (call.status === 'completed') counts.completed++;
      if (call.status === 'error') counts.failed++;
      if (call.status === 'cancelled' || call.status === 'declined') counts.stopped++;
    }
  }
  return counts;
}

/** Manual producer only. Reads persisted history newest page first using the product's composite cursor. */
export async function runSessionStats(conversationId: string, signal: AbortSignal, onProgress: (job: StatsJob) => void) {
  signal.throwIfAborted();
  const job = await capability<StatsJob>(conversationId, { operation: 'work_job_start', task: 'session_stats' });
  const sendPage = (input: PageInput) => capability<StatsJob>(conversationId, { operation: 'work_job_page', jobId: job.id, ...input });
  const scan = async () => {
    let cursor: { beforeCreatedAt: number; beforeId: string } | undefined;
    const cursors = new Set<string>();
    for (let index = 1; !signal.aborted; index++) {
      let input: PageInput;
      try {
        const page = await listChatMessages(conversationId, { ...cursor, limit: PAGE_SIZE });
        if (signal.aborted) return;
        const counts = countPage(conversationId, page);
        if (page.hasMore) {
          const { nextBeforeCreatedAt: time, nextBeforeId: id } = page;
          if (time == null || !Number.isSafeInteger(time) || !id || id !== page.messages[0].id
            || time !== page.messages[0].createdAt || (cursor && time > cursor.beforeCreatedAt) || cursors.has(id)) {
            throw new Error('无效的会话记录游标');
          }
          cursors.add(id);
          cursor = { beforeCreatedAt: time, beforeId: id };
        }
        input = { page: index, hasMore: page.hasMore, counts };
      } catch {
        if (signal.aborted) return;
        input = { issue: 'history_unavailable' }; // Never send an arbitrary exception to the worker.
      }
      let snapshot: StatsJob;
      try { snapshot = await sendPage(input); } catch (error) {
        if (signal.aborted) return;
        // Maybe cancelled elsewhere, or the final receipt was lost. Read, never replay a batch.
        const observed = await getStatsJob(conversationId, job.id).catch(() => null);
        if (observed && !isActiveStatsJob(observed)) return observed;
        throw error;
      }
      if (signal.aborted) return;
      if (!isActiveStatsJob(snapshot)) return snapshot;
      if ('issue' in input || !input.hasMore || index >= MAX_PAGES) throw new Error('统计服务未确认结束，请查询任务状态');
      onProgress(snapshot);
    }
  };
  // A native page read cannot be interrupted, but a click/unmount stops the host job
  // immediately, even during that IPC. Discard the outstanding read; never send its page.
  let wake!: () => void;
  const interrupted = new Promise<undefined>(resolve => { wake = () => resolve(undefined); });
  signal.addEventListener('abort', wake, { once: true });
  try {
    if (!signal.aborted) {
      onProgress(job);
      const terminal = await Promise.race([scan(), interrupted]);
      if (terminal) return terminal;
    }
    // Includes cancellation before the start receipt; only cancel our own returned job id.
    return await cancelStatsJob(conversationId, job.id);
  } finally { signal.removeEventListener('abort', wake); }
}
