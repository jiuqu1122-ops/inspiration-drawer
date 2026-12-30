import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readTurnBudget } from './chatReasoning';

const invoke = vi.hoisted(() => vi.fn<(name: string, args: unknown) => Promise<unknown>>());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const accountId = 'a'.repeat(64);
const budget = {
  accountId, model: 'fixture', canonicalModelId: 'fixture', maxContextTokens: 128_000,
  effectiveOutputReserveTokens: 8_192, capacitySource: 'canonical-config', capacityRevision: 'revision',
};
const unavailable = 'MODEL_CONTEXT_UNAVAILABLE: 模型容量查询暂时不可用（HTTP 503）；未提交模型请求';

function start(current = () => true) {
  const controller = new AbortController();
  const status = vi.fn<(label?: string) => void>();
  const result = readTurnBudget('room', budget.model, true, { signal: controller.signal, accountId, current, status });
  return { controller, status, result };
}

describe('chat budget lookup before model submission', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invoke.mockReset();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('survives repeated 503s and only repeats the same read-only lookup', async () => {
    for (let i = 0; i < 7; i++) invoke.mockRejectedValueOnce(new Error(unavailable));
    invoke.mockResolvedValueOnce(budget);
    const { result, status } = start();
    await vi.advanceTimersByTimeAsync(0);
    for (let attempt = 1; attempt <= 7; attempt++) {
      expect(invoke).toHaveBeenCalledTimes(attempt);
      expect(status).toHaveBeenLastCalledWith(expect.stringContaining('重新连接'));
      await vi.advanceTimersToNextTimerAsync();
    }
    expect(await result).toEqual(budget);
    expect(invoke.mock.calls).toEqual(Array(8).fill([
      'desktop_runtime_context_budget', { conversationId: 'room', model: 'fixture', refresh: true },
    ]));
    expect(status).toHaveBeenLastCalledWith();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels while the native query is in flight and ignores a late reply', async () => {
    let complete!: (value: unknown) => void;
    invoke.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const { controller, result, status } = start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(status).toHaveBeenCalledWith(expect.stringContaining('正在连接'));
    controller.abort();
    await expect(result).rejects.toBe(controller.signal.reason);
    expect(status).toHaveBeenLastCalledWith();
    const count = status.mock.calls.length;
    complete(budget);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledTimes(count);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    'MODEL_CONTEXT_UNAVAILABLE: 容量查询未确认（HTTP 503）',
    'MODEL_CONTEXT_UNAVAILABLE: 容量查询未确认（HTTP 429）',
    'MODEL_CONTEXT_UNAVAILABLE: 模型容量查询失败（TLS 连接失败）',
    'MODEL_CONTEXT_UNAVAILABLE: 钱包认证未通过，请重新登录',
    'MODEL_CONTEXT_UNAVAILABLE: 所选模型不存在或不可用',
    'MODEL_CONTEXT_ACCOUNT_CHANGED: 钱包账户已切换，请重新开始本轮任务',
  ])('does not retry a terminal response or override server backoff (%s)', async reason => {
    invoke.mockRejectedValueOnce(reason);
    const { result, status } = start();
    await expect(result).rejects.toBe(reason);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(status.mock.calls).toEqual([[]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops before the next lookup if the original account is no longer current', async () => {
    invoke.mockRejectedValueOnce(unavailable);
    let current = true;
    const { result } = start(() => current);
    const rejected = expect(result).rejects.toThrow('账户已切换');
    await vi.advanceTimersByTimeAsync(0);
    current = false;
    await vi.advanceTimersToNextTimerAsync();
    await rejected;
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a valid response from a different account after reconnecting', async () => {
    invoke.mockRejectedValueOnce('MODEL_CONTEXT_UNAVAILABLE: 模型容量回执读取中断')
      .mockResolvedValueOnce({ ...budget, accountId: 'b'.repeat(64) });
    const { result } = start();
    const rejected = expect(result).rejects.toThrow('账户已切换');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersToNextTimerAsync();
    await rejected;
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
