import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { CloudCreditUsageEntry } from '../../types/license';
import { formatCreditAmount, formatCreditUsageAmount, formatCreditUsageDate, formatCreditUsageDescription } from '../../features/cloudCreditUsage';

const count = (value: string) => /^\d+$/.test(value) ? BigInt(value).toLocaleString('zh-CN') : value;

export function CloudCreditUsageRow({ entry }: { entry: CloudCreditUsageEntry }) {
  const [open, setOpen] = useState(false);
  const { turn } = entry;
  const tokens = turn?.usage;
  const description = formatCreditUsageDescription(entry.description);
  const details = tokens ? [
    '输入 ' + count(tokens.input), '缓存读 ' + count(tokens.cacheRead),
    '缓存写 ' + count(tokens.cacheWrite), '输出 ' + count(tokens.output),
  ] : description.details;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 rounded-[var(--ui-radius-panel)] border border-stone-100 bg-stone-50/65 px-3 py-2.5 transition-colors hover:border-stone-200 hover:bg-stone-50 dark:border-stone-800 dark:bg-stone-950/25 dark:hover:border-stone-700 dark:hover:bg-stone-950/40">
      <div className="min-w-0">
        <div className="text-[11px] font-black leading-4 text-stone-700 dark:text-stone-200">
          {turn ? (
            <button type="button" className="inline-flex flex-wrap items-center gap-1 text-left" aria-expanded={open}
              onClick={() => setOpen(!open)}>
              Chat 对话汇总
              <span className="font-medium text-stone-500 dark:text-stone-400">{turn.count} 次调用</span>
              <ChevronDown aria-hidden size={13} className={open ? 'rotate-180' : ''} />
            </button>
          ) : description.title}
        </div>
        {details.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-[9px] font-medium leading-4 text-stone-500 dark:text-stone-400">
            {details.map(detail => <span key={detail} className="whitespace-nowrap tabular-nums">{detail}</span>)}
          </div>
        )}
        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5 text-[9px] font-medium text-stone-400 dark:text-stone-500">
          <span>{formatCreditUsageDate(entry.createdAt)}</span>
          <span className="h-0.5 w-0.5 rounded-full bg-stone-300 dark:bg-stone-600" />
          <span className="tabular-nums">{turn ? '末次结算后' : '结算后'}可用积分 {formatCreditAmount(entry.balanceAfter)}</span>
        </div>
      </div>
      <div className="shrink-0 text-right">
        <div className="text-sm font-black tabular-nums text-stone-800 dark:text-stone-100">{formatCreditUsageAmount(entry.amount, open)}</div>
        <div className="mt-0.5 text-[9px] font-bold text-stone-400 dark:text-stone-500">积分</div>
      </div>
      {turn && open && (
        <ol aria-label="逐次调用明细" className="col-span-2 mt-2 max-h-60 overflow-y-auto overscroll-contain border-t border-stone-200 text-[10px] tabular-nums text-stone-500 dark:border-stone-700 dark:text-stone-400">
          {turn.calls.map(call => {
            const info = formatCreditUsageDescription(call.description);
            return <li key={call.id} className="flex items-start justify-between gap-3 py-1.5">
              <div className="min-w-0 break-words">
                <div>{formatCreditUsageDate(call.createdAt)} · {info.model || info.title}</div>
                {info.details.length > 0 && <div className="text-[9px]">{info.details.join(' · ')}</div>}
              </div>
              <span className="shrink-0 font-medium">{formatCreditUsageAmount(call.amount, true)} 积分</span>
            </li>;
          })}
        </ol>
      )}
    </div>
  );
}
