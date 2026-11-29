import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ChatMessagePage, ChatToolCall } from '../model/chatTypes';
import { cancelStatsJob, getStatsJob, runSessionStats, type StatsJob } from './chatHarnessJobs';

const bridge = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge }));
const active: StatsJob = { id: 'opaque-id-A', status: 'running', startedAt: 1 };
const terminal = (status: StatsJob['status']): StatsJob => ({ ...active, status, finishedAt: 2 });
const message = (n: number, content = '', tools: ChatToolCall['status'][] = []): ChatMessage => ({
  id: `m-${n}`, conversationId: 'A', createdAt: 10, role: 'assistant', status: 'completed', content,
  reasoning: 'private-reasoning', attachments: [{ id: 'a', messageId: `m-${n}`, type: 'file', path: 'private-path', createdAt: 10 }],
  toolCalls: tools.map((status, i) => ({ id: `call-${i}`, messageId: `m-${n}`, toolName: 'private-name',
    argumentsJson: 'private-args', resultJson: 'private-result', status, createdAt: 10 })),
});
const fullPage = (): ChatMessagePage => ({ hasMore: true, nextBeforeId: 'm-1', nextBeforeCreatedAt: 10,
  messages: Array.from({ length: 50 }, (_, i) => message(i + 1, i ? '' : '中🙂\n', i ? [] : ['completed', 'error', 'cancelled', 'declined', 'running'])) });
const read = (cursor = {}) => ['chat_list_messages', { options: { conversationId: 'A', limit: 50, ...cursor } }];
const request = (operation: string, extra: object = {}) => ['desktop_harness_capability', { conversationId: 'A', request: { operation, ...extra } }];
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
};
beforeEach(() => { bridge.mockReset(); });

describe('manual session stats on the native history / jobs bridge', () => {
  it('uses a fixed start, composite cursor and only numeric page evidence; never sends text, usage or tool arguments', async () => {
    const middle: StatsJob = { ...active, progress: '已统计 50 条消息（1 页）' };
    const last = terminal('completed');
    bridge.mockResolvedValueOnce(active).mockResolvedValueOnce(fullPage()).mockResolvedValueOnce(middle)
      .mockResolvedValueOnce({ hasMore: false, messages: [message(0, 'private-body')] }).mockResolvedValueOnce(last);
    const updates = vi.fn();
    await expect(runSessionStats('A', new AbortController().signal, updates)).resolves.toBe(last);
    expect(bridge.mock.calls).toEqual([
      request('work_job_start', { task: 'session_stats' }), read(), request('work_job_page', {
        jobId: active.id, page: 1, hasMore: true, counts: { messages: 50, characters: 3, calls: 5, completed: 1, failed: 1, stopped: 2 },
      }), read({ beforeId: 'm-1', beforeCreatedAt: 10 }), request('work_job_page', {
        jobId: active.id, page: 2, hasMore: false, counts: { messages: 1, characters: 12, calls: 0, completed: 0, failed: 0, stopped: 0 },
      }),
    ]);
    expect(JSON.stringify(bridge.mock.calls)).not.toContain('private-');
    expect(updates.mock.calls).toEqual([[active], [middle]]);
  });

  it('status/cancel alone never start a task or read messages', async () => {
    bridge.mockResolvedValue(null);
    await getStatsJob('A'); await getStatsJob('A', active.id); await cancelStatsJob('A', active.id);
    expect(bridge.mock.calls).toEqual([request('work_job_status'), request('work_job_status', { jobId: active.id }), request('work_job_cancel', { jobId: active.id })]);
  });

  it('an already cancelled request does not create a job', async () => {
    await expect(runSessionStats('A', AbortSignal.abort(), vi.fn())).rejects.toThrow();
    expect(bridge).not.toHaveBeenCalled();
  });

  it('if the panel leaves before start returns, cancel that exact id without reading history', async () => {
    const start = deferred<StatsJob>();
    const controller = new AbortController(), updates = vi.fn();
    bridge.mockReturnValueOnce(start.promise).mockResolvedValueOnce(terminal('killed'));
    const pending = runSessionStats('A', controller.signal, updates);
    controller.abort(); start.resolve(active);
    expect((await pending).status).toBe('killed');
    expect(bridge.mock.calls).toEqual([request('work_job_start', { task: 'session_stats' }), request('work_job_cancel', { jobId: active.id })]);
    expect(updates).not.toHaveBeenCalled();
  });

  it('cancel need not wait for an in-flight DB page; a late page produces no IPC or stale update', async () => {
    const page = deferred<ChatMessagePage>(), reading = deferred<void>();
    const controller = new AbortController(), updates = vi.fn();
    bridge.mockResolvedValueOnce(active).mockImplementationOnce(() => { reading.resolve(); return page.promise; })
      .mockResolvedValueOnce(terminal('killed'));
    const pending = runSessionStats('A', controller.signal, updates);
    await reading.promise;
    controller.abort(); controller.abort();
    expect((await pending).status).toBe('killed');
    page.resolve(fullPage()); await Promise.resolve(); await Promise.resolve();
    expect(bridge.mock.calls).toEqual([request('work_job_start', { task: 'session_stats' }), read(), request('work_job_cancel', { jobId: active.id })]);
    expect(updates.mock.calls).toEqual([[active]]);
  });

  it('an already-completed final batch stays completed when a user cancel races its receipt', async () => {
    const sent = deferred<void>(), lateReceipt = deferred<StatsJob>();
    const controller = new AbortController(), result = terminal('completed');
    bridge.mockResolvedValueOnce(active).mockResolvedValueOnce({ hasMore: false, messages: [] })
      .mockImplementationOnce(() => { sent.resolve(); return lateReceipt.promise; }).mockResolvedValueOnce(result);
    const pending = runSessionStats('A', controller.signal, vi.fn());
    await sent.promise; controller.abort();
    expect(await pending).toBe(result);
    expect(bridge.mock.calls[3]).toEqual(request('work_job_cancel', { jobId: active.id }));
    lateReceipt.resolve(result);
  });

  it('never keeps reading on a nonterminal receipt for the last page', async () => {
    bridge.mockResolvedValueOnce(active).mockResolvedValueOnce({ hasMore: false, messages: [] }).mockResolvedValueOnce(active);
    await expect(runSessionStats('A', new AbortController().signal, vi.fn())).rejects.toThrow('未确认结束');
    expect(bridge).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['foreign message', { hasMore: false, messages: [{ ...message(1), conversationId: 'B' }] }],
    ['foreign tool call', { hasMore: false, messages: [{ ...message(1), toolCalls: message(2, '', ['completed']).toolCalls }] }],
    ['missing cursor', { ...fullPage(), nextBeforeCreatedAt: null }],
    ['empty nonterminal page', { hasMore: true, messages: [] }],
  ])('fails closed for %s, without sending content or partial counts', async (_case, page) => {
    bridge.mockResolvedValueOnce(active).mockResolvedValueOnce(page).mockResolvedValueOnce(terminal('failed'));
    expect((await runSessionStats('A', new AbortController().signal, vi.fn())).status).toBe('failed');
    expect(bridge.mock.calls[2]).toEqual(request('work_job_page', { jobId: active.id, issue: 'history_unavailable' }));
    expect(bridge).toHaveBeenCalledTimes(3);
  });

  it('rejects a repeated cursor instead of double-counting', async () => {
    bridge.mockResolvedValueOnce(active).mockResolvedValueOnce(fullPage()).mockResolvedValueOnce(active)
      .mockResolvedValueOnce(fullPage()).mockResolvedValueOnce(terminal('failed'));
    expect((await runSessionStats('A', new AbortController().signal, vi.fn())).status).toBe('failed');
    expect(bridge.mock.calls[4]).toEqual(request('work_job_page', { jobId: active.id, issue: 'history_unavailable' }));
  });

  it('does not expose local read errors or invent a successful result', async () => {
    bridge.mockResolvedValueOnce(active).mockRejectedValueOnce(new Error('private-path')).mockResolvedValueOnce(terminal('failed'));
    expect((await runSessionStats('A', new AbortController().signal, vi.fn())).status).toBe('failed');
    expect(bridge.mock.calls[2]).toEqual(request('work_job_page', { jobId: active.id, issue: 'history_unavailable' }));
  });

  it('reconciles an uncertain final receipt with a status read, never a replay', async () => {
    const result = terminal('completed');
    bridge.mockResolvedValueOnce(active).mockResolvedValueOnce({ hasMore: false, messages: [] }).mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(result);
    expect(await runSessionStats('A', new AbortController().signal, vi.fn())).toBe(result);
    expect(bridge.mock.calls[3]).toEqual(request('work_job_status', { jobId: active.id }));
    expect(bridge).toHaveBeenCalledTimes(4);
  });
});
