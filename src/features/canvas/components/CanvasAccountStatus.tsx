import { ChevronDown } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type SyntheticEvent } from 'react';
import type { CloudAccountSummary, CloudMembershipQuota } from '../../../types/license';
import { formatCreditAmount } from '../../cloudCreditUsage';

export type CanvasAccountStatusProps = {
  cloudAccount: CloudAccountSummary | null;
  loading?: boolean;
  initiallyExpanded?: boolean;
};

const quotaPeriodLabel = (period: CloudMembershipQuota['period']) => (
  period === 'DAILY' ? '今日' : '本月'
);

const safeQuotaInteger = (value: number) => (
  Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
);

export const formatCompactChineseTokens = (value: number) => {
  const normalized = safeQuotaInteger(value);
  if (normalized < 10_000) return normalized.toLocaleString('zh-CN');
  const tenThousands = Math.round((normalized / 10_000) * 10) / 10;
  return `${tenThousands.toLocaleString('zh-CN', { maximumFractionDigits: 1, useGrouping: false })}万`;
};

function formatMembershipQuotaAmount(quota: CloudMembershipQuota) {
  const images = quota.type === 'IMAGE_COUNT';
  const format = images ? (value: number) => safeQuotaInteger(value).toLocaleString('zh-CN') : formatCompactChineseTokens;
  return {
    remaining: format(quota.remaining),
    limit: format(quota.limit),
    unit: images ? '张' : 'Token',
  };
}

export const getDisplayMembershipQuotas = (account: CloudAccountSummary | null) => {
  if (account?.enterprise?.selectedMemberId) return [];
  const quotas = account?.membership?.quotas;
  if (!Array.isArray(quotas)) return [];
  return quotas.filter((quota): quota is CloudMembershipQuota => (
    Boolean(quota)
    && (quota.type === 'IMAGE_COUNT' || quota.type === 'LLM_TOKENS')
    && (quota.period === 'DAILY' || quota.period === 'MONTHLY')
    && typeof quota.canonicalModelId === 'string'
    && typeof quota.modelName === 'string'
    && Number.isFinite(quota.limit)
    && Number.isFinite(quota.used)
    && Number.isFinite(quota.remaining)
  ));
};

function QuotaRow({ quota }: { quota: CloudMembershipQuota }) {
  const period = quotaPeriodLabel(quota.period);
  const { remaining, limit, unit } = formatMembershipQuotaAmount(quota);
  const amount = `${period}剩余 ${remaining} / ${limit} ${unit}`;
  return (
    <div className="canvas-account-status__quota-row">
      <dt className="canvas-account-status__model" title={quota.modelName}>{quota.modelName}</dt>
      <dd className="canvas-account-status__amount" title={amount}>
        <span className="sr-only">{amount}</span>
        <span aria-hidden="true">{remaining} {unit}</span>
      </dd>
    </div>
  );
}

export function CanvasAccountStatus({
  cloudAccount,
  loading = false,
  initiallyExpanded = false,
}: CanvasAccountStatusProps) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const detailsId = useId();
  const quotas = useMemo(() => getDisplayMembershipQuotas(cloudAccount), [cloudAccount]);
  const hasQuotas = quotas.length > 0;
  const showDetails = expanded && hasQuotas;
  const selected = cloudAccount?.enterprise?.memberships.find(m => m.id === cloudAccount.enterprise?.selectedMemberId);
  const credits = cloudAccount ? formatCreditAmount(selected?.availableCredits ?? cloudAccount.wallet.availableCredits) : '—';

  useEffect(() => {
    if (!showDetails) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setExpanded(false);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer, true);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointer, true);
  }, [showDetails]);

  useEffect(() => {
    if (quotas.length === 0) setExpanded(false);
  }, [quotas.length]);

  const stopCanvasInteraction = (event: SyntheticEvent) => event.stopPropagation();
  const balance = (
    <>
      <span className="canvas-account-status__label">{selected ? '企业积分' : '积分'}</span>
      <span className="canvas-account-status__credits">{credits}</span>
    </>
  );

  return (
    <div
      ref={rootRef}
      data-canvas-account-status="true"
      data-no-drag="true"
      data-canvas-floating-layer="true"
      data-expanded={showDetails ? 'true' : undefined}
      className="canvas-account-status"
      onPointerDown={stopCanvasInteraction}
      onMouseDown={stopCanvasInteraction}
      onWheel={stopCanvasInteraction}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !showDetails) return;
        event.preventDefault();
        event.stopPropagation();
        setExpanded(false);
        triggerRef.current?.focus();
      }}
    >
      {hasQuotas ? (
        <button
          ref={triggerRef}
          type="button"
          className="canvas-account-status__summary"
          aria-expanded={showDetails}
          aria-controls={showDetails ? detailsId : undefined}
          aria-label={`${showDetails ? '收起' : '查看'}免费额度，账户积分 ${credits}`}
          onClick={() => setExpanded(value => !value)}
        >
          {balance}
          <ChevronDown aria-hidden="true" />
        </button>
      ) : <div className="canvas-account-status__summary">{balance}</div>}

      {showDetails && (
        <div id={detailsId} className="canvas-account-status__details" role="region" aria-label="免费剩余额度" tabIndex={0}>
          <dl className="canvas-account-status__quota-list">
            {quotas.map(quota => (
              <QuotaRow key={`${quota.type}:${quota.canonicalModelId}:${quota.period}`} quota={quota} />
            ))}
          </dl>
        </div>
      )}
      {loading && !cloudAccount && <span className="sr-only" role="status">账户信息加载中</span>}
    </div>
  );
}
