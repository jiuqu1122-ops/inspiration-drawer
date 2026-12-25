import { useEffect, useState } from 'react';
import type { EnterpriseValidity } from '../../../types/license';

type Company = EnterpriseValidity | null | undefined;
const dateTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function enterpriseValidity(company: Company, now: number) {
  const end = company?.expiresAt ? Date.parse(company.expiresAt) : NaN;
  const expired = Boolean(company?.expired) || end <= now;
  const label = Number.isFinite(end)
    ? (expired ? '已到期 · ' : '有效至 ') + dateTime.format(end) + '（北京时间）'
    : expired ? '已到期' : company?.expiresAt === null ? '长期有效' : '';
  return { expired, label };
}

// Re-render when the nearest term ends, including while a confirmation form is open.
export function useEnterpriseClock(companies: Company[]) {
  const [, tick] = useState(0);
  const now = Date.now();
  const next = companies.reduce((soonest, company) => {
    const end = company?.expiresAt && !company.expired ? Date.parse(company.expiresAt) : NaN;
    return end > now ? Math.min(soonest, end) : soonest;
  }, Infinity);
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => tick(value => value + 1), Math.min(next - Date.now(), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [next, now]);
  return now;
}
