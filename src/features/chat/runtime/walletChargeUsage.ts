import type { ChatUsage } from '../model/chatTypes';

export function walletChargeUsage(value: unknown): ChatUsage | undefined {
  const row = value as { requestId?: unknown; credits?: unknown } | null;
  if (typeof row?.requestId !== 'string' || !row.requestId || typeof row.credits !== 'string'
    || !/^\d{1,20}(?:\.\d{1,6})?$/.test(row.credits)) return undefined;
  return mergeChatUsage(undefined, { charges: { [row.requestId]: row.credits } });
}

export function mergeChatUsage(previous?: ChatUsage, current?: ChatUsage): ChatUsage | undefined {
  if (!current) return previous;
  if (!previous?.charges && !current.charges) return current;
  const charges = { ...previous?.charges, ...current.charges };
  let total = 0n;
  for (const amount of Object.values(charges)) {
    const [whole, fraction = ''] = amount.split('.');
    total += BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, '0'));
  }
  const fraction = String(total % 1000000n).padStart(6, '0').replace(/0+$/, '');
  const settledCredits = String(total / 1000000n) + (fraction ? '.' + fraction : '');
  return { ...previous, ...current, charges, settledCredits };
}
