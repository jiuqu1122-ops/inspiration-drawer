import { describe, expect, it } from 'vitest';
import type { ChatUsage } from '../model/chatTypes';
import { imageChargeUsage, mergeChatUsage, tokenUsageScope, walletChargeUsage } from './walletChargeUsage';

describe('per-reply usage', () => {
  it('counts each image request once across reload, independent from tokens and model charges', () => {
    let usage = mergeChatUsage(undefined, imageChargeUsage('a', '12.000001'));
    usage = mergeChatUsage(usage, { inputTokens: 80, outputTokens: 4, ...walletChargeUsage({ requestId: 'a', credits: '35.5968' }) }, 'text');
    usage = mergeChatUsage(JSON.parse(JSON.stringify(usage)), imageChargeUsage('a', '12.000001'));
    usage = mergeChatUsage(usage, imageChargeUsage('b', '7.999999'));
    expect(usage).toMatchObject({ settledCredits: '55.5968', imageCredits: '20' });
    expect(tokenUsageScope(usage!)).toBe('1 次调用 · 合计');
    expect(mergeChatUsage(usage, imageChargeUsage('b', '0.000000'))).toMatchObject({ settledCredits: '47.596801', imageCredits: '12.000001' });
    expect(imageChargeUsage('c', '1e-4')).toBeUndefined();
    expect(imageChargeUsage('', '0.1')).toBeUndefined();
  });
  it('adds each request once after a reload, independently of the number of wallet events', () => {
    let usage: ChatUsage | undefined;
    for (let index = 1; index <= 11; index++) {
      const requestId = `request-${index}`;
      const final = { ...walletChargeUsage({ requestId: `wallet-${index}`, credits: '0.000001' }),
        inputTokens: index * 10, outputTokens: index, cachedTokens: index < 11 ? index * 10 : 0 };
      usage = mergeChatUsage(usage, { inputTokens: final.inputTokens, outputTokens: 0 }, requestId);
      usage = mergeChatUsage(usage, final, requestId);
      usage = mergeChatUsage(JSON.parse(JSON.stringify(usage)), final, requestId);
    }
    expect(usage).toMatchObject({ inputTokens: 660, outputTokens: 66, cachedTokens: 550, settledCredits: '0.000011' });
    expect(tokenUsageScope(usage!)).toBe('11 次调用 · 合计');
  });

  it('retains partial receipts, never fills missing counts with zero and omits an unsupported cache percentage', () => {
    const first = mergeChatUsage(undefined, { inputTokens: 100, cachedTokens: 30 }, 'one');
    const missing = mergeChatUsage(first, undefined, 'two')!;
    expect(missing.inputTokens).toBe(100);
    expect(missing.outputTokens).toBeUndefined();
    expect(missing.cachedTokens).toBeUndefined();
    expect(tokenUsageScope(missing)).toBe('2 次调用 · 部分用量');
    const more = mergeChatUsage(missing, { inputTokens: 10, outputTokens: 0 }, 'two');
    const updated = mergeChatUsage(more, { outputTokens: 1 }, 'one')!;
    expect(updated).toMatchObject({ inputTokens: 110, outputTokens: 1 });
    expect(updated.cachedTokens).toBeUndefined();
    expect(tokenUsageScope(updated)).toBe('2 次调用 · 合计');
  });
});
