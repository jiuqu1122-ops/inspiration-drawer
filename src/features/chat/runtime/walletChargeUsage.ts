import type { ChatMessage, ChatTokenCounts, ChatUsage } from '../model/chatTypes';

export function walletChargeUsage(value: unknown): ChatUsage | undefined {
  const row = value as { requestId?: unknown; credits?: unknown } | null;
  if (typeof row?.requestId !== 'string' || !row.requestId || typeof row.credits !== 'string'
    || !/^\d{1,20}(?:\.\d{1,6})?$/.test(row.credits)) return undefined;
  return mergeChatUsage(undefined, { charges: { [row.requestId]: row.credits } });
}

export function imageChargeUsage(clientRequestId: string, credits: string): ChatUsage | undefined {
  if (!clientRequestId || typeof credits !== 'string' || !/^\d{1,20}(?:\.\d{1,6})?$/.test(credits)) return undefined;
  return { imageCharges: { [clientRequestId]: credits } };
}

function settledAmount(amounts: string[]) {
  let total = 0n;
  for (const amount of amounts) {
    const [whole, fraction = ''] = amount.split('.');
    total += BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, '0'));
  }
  const fraction = String(total % 1000000n).padStart(6, '0').replace(/0+$/, '');
  return String(total / 1000000n) + (fraction ? '.' + fraction : '');
}

/** Streaming snapshots and the final receipt describe the same request. Keep only the latest reported value per field. */
export function mergeChatUsage(previous?: ChatUsage, current?: ChatUsage, requestId?: string): ChatUsage | undefined {
  if (!current && !requestId) return previous;
  const usage = { ...previous, ...current };
  if (current?.charges) {
    usage.charges = { ...previous?.charges, ...current.charges };
  }
  if (current?.imageCharges) {
    usage.imageCharges = { ...previous?.imageCharges, ...current.imageCharges };
    usage.imageCredits = settledAmount(Object.values(usage.imageCharges));
  }
  if (current?.charges || current?.imageCharges) {
    usage.settledCredits = settledAmount([...Object.values(usage.charges ?? {}), ...Object.values(usage.imageCharges ?? {})]);
  }
  if (!requestId) return usage;
  const row: ChatTokenCounts = { ...previous?.tokensByRequest?.[requestId] };
  if (current?.inputTokens != null) row.inputTokens = current.inputTokens;
  if (current?.outputTokens != null) row.outputTokens = current.outputTokens;
  if (current?.cachedTokens != null) row.cachedTokens = current.cachedTokens;
  usage.tokensByRequest = { ...previous?.tokensByRequest, [requestId]: row };
  const rows = Object.values(usage.tokensByRequest);
  const sum = (key: keyof ChatTokenCounts) => {
    let total: number | undefined;
    for (const item of rows) if (item[key] != null) total = (total ?? 0) + item[key];
    return Number.isSafeInteger(total) ? total : undefined;
  };
  usage.inputTokens = sum('inputTokens');
  usage.outputTokens = sum('outputTokens');
  // A hit rate needs both numerator and denominator for every measured input.
  usage.cachedTokens = rows.every(item => item.inputTokens != null && item.cachedTokens != null && item.cachedTokens <= item.inputTokens)
    ? sum('cachedTokens') : undefined;
  return usage;
}

export function latestChatUsageMessage(messages: ChatMessage[], conversationId: string) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'assistant' || message.conversationId !== conversationId) continue;
    const usage = message.usage;
    if (usage?.inputTokens != null || usage?.outputTokens != null || usage?.settledCredits != null) return message;
  }
}

export function tokenUsageScope(usage: ChatUsage) {
  const requests = Object.values(usage.tokensByRequest ?? {});
  const hasTokens = usage.inputTokens != null || usage.outputTokens != null;
  if (!requests.length) return hasTokens ? '末次用量' : '';
  const partial = requests.some(item => item.inputTokens == null || item.outputTokens == null)
    || requests.length < Object.keys(usage.charges ?? {}).length;
  return `${requests.length} 次调用 · ${!hasTokens ? '未返回 Token' : partial ? '部分用量' : '合计'}`;
}
