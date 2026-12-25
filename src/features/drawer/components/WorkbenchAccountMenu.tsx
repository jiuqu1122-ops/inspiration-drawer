import { ChartNoAxesColumnIncreasing, Wallet, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import type { CloudAccountSummary } from '../../../types/license';
import { formatCreditAmount } from '../../cloudCreditUsage';
import { formatCompactChineseTokens, getDisplayMembershipQuotas } from '../../canvas/components/CanvasAccountStatus';

import { ThemeView } from './WorkbenchThemeViews';
import { enterpriseValidity, useEnterpriseClock } from './enterpriseValidity';

type AccountAction = {
  label: string;
  icon: LucideIcon;
  run: () => void;
  separator?: boolean;
  disabled?: boolean;
};

export type WorkbenchAccountMenuOptions = {
  name: string;
  initial: string;
  membership?: string;
  actions: AccountAction[];
};

export function railPopoverPosition(
  anchor: Pick<DOMRect, 'right' | 'top' | 'bottom'>,
  menu: Pick<HTMLElement, 'offsetWidth' | 'offsetHeight'>,
  viewportWidth: number,
  pluginLeft?: number,
) {
  const edge = 8;
  const gap = 7;
  // The native plugin window paints above DOM popovers. Use the sidebar when it fits.
  const fits = pluginLeft !== undefined && pluginLeft >= menu.offsetWidth + 2 * edge;
  const right = fits ? Math.min(viewportWidth, pluginLeft) : viewportWidth;
  const left = Math.max(edge, Math.min(anchor.right + gap, right - menu.offsetWidth - edge));
  const bottom = fits && left < anchor.right ? anchor.top - gap : anchor.bottom;
  return { left, top: Math.max(edge, bottom - menu.offsetHeight) };
}

function WorkbenchRailPopover({ label, title, trigger, children, onOpen, profile }: {
  label: string;
  title: string;
  trigger: ReactNode;
  profile?: boolean;
  children: (close: () => void) => ReactNode;
  onOpen: () => void;
}) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  const pluginSurface = () => triggerRef.current?.closest('[data-drawer-shell]')?.querySelector('.workbench-plugin-workspace__surface');
  const placeMenu = () => {
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    if (!menu || !trigger) return;
    const { left, top } = railPopoverPosition(trigger.getBoundingClientRect(), menu, window.innerWidth,
      pluginSurface()?.getBoundingClientRect().left);
    menu.style.bottom = 'auto';
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  };
  useEffect(() => {
    if (!open || !menuRef.current) return;
    const observer = new ResizeObserver(placeMenu);
    observer.observe(menuRef.current);
    const plugin = pluginSurface();
    if (plugin) observer.observe(plugin);
    window.addEventListener('resize', placeMenu);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', placeMenu);
    };
  }, [open]);

  const handleKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
    if (!buttons.length) return;
    event.preventDefault();
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === 'ArrowUp' ? -1 : 1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : current < 0 ? (step > 0 ? 0 : buttons.length - 1) : (current + step + buttons.length) % buttons.length;
    buttons[next].focus({ preventScroll: true });
  };

  return <>
    <button ref={triggerRef} type="button" className="workbench-rail__button workbench-account-trigger"
      popoverTarget={id} aria-label={label} title={title} aria-haspopup="dialog" aria-expanded={open}>
      {trigger}
    </button>
    <div ref={menuRef} id={id} popover="auto" className="workbench-account-menu" role="dialog" aria-label={label}
      onKeyDown={handleKeys} onToggle={event => {
        const isOpen = event.newState === 'open';
        setOpen(isOpen);
        if (isOpen) {
          onOpen();
          placeMenu();
          event.currentTarget.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
        }
      }}>
      {open && profile && <ThemeView slot="profile" />}
      {children(() => menuRef.current?.hidePopover())}
    </div>
  </>;
}

export function WorkbenchAccountMenu({ name, initial, membership, actions, onOpen }: WorkbenchAccountMenuOptions & {
  onOpen: () => void;
}) {
  return <WorkbenchRailPopover profile label="账户菜单" title={name} onOpen={onOpen}
    trigger={<span className="workbench-rail__avatar">{initial}<ThemeView slot="avatar" /></span>}>
    {close => <>
      <header className="workbench-account-menu__identity">
        <span className="workbench-rail__avatar" aria-hidden="true">{initial}</span>
        <div>
          <strong title={name}>{name}</strong>
          {membership && <small title={membership}>{membership}</small>}
        </div>
      </header>
      {actions.map(({ label, icon: Icon, run, separator, disabled }) => (
        <div key={label} className="workbench-account-menu__action" data-divider={separator || undefined}>
          <button type="button" disabled={disabled} onClick={() => { close(); run(); }}>
            <Icon aria-hidden="true" /><span>{label}</span>
          </button>
        </div>
      ))}
    </>}
  </WorkbenchRailPopover>;
}

export function WorkbenchQuotaMenu({ account, onUsage, onOpen, onEnterprise }: {
  onEnterprise?: () => void;
  account: CloudAccountSummary | null;
  onUsage: () => void;
  onOpen: () => void;
}) {
  const enterprise = account?.enterprise;
  const selected = enterprise?.memberships.find(m => m.id === enterprise.selectedMemberId);
  const company = selected ?? enterprise?.owner;
  const term = enterpriseValidity(company, useEnterpriseClock([company]));
  const available = selected?.availableCredits ?? account?.wallet.availableCredits;
  const credits = available?.trim() ? Number(available) : NaN;
  const lowBalance = Number.isFinite(credits) && credits < 100;
  const rounded = Number.isFinite(credits) ? formatCreditAmount(available) : '—';
  const balance = lowBalance && rounded === '100.00' ? available : rounded;
  const quotas = getDisplayMembershipQuotas(account);
  return <WorkbenchRailPopover label={lowBalance ? '额度，剩余积分不足 100' : '额度'}
    title={'剩余积分 ' + balance} onOpen={onOpen}
    trigger={<Wallet aria-hidden="true" data-low-balance={lowBalance || undefined} />}>
    {close => <>
      <header className="workbench-quota-menu__source">{selected ? selected.name + ' · 企业额度'
        : enterprise ? '个人额度' : account?.membership?.plan?.name || '账户额度'}
        {term.label && <div>企业账号{term.label}</div>}
      </header>
      <dl className="workbench-quota-menu__rows">
        <div><dt>剩余积分</dt><dd>{balance}</dd></div>
        {quotas.map(quota => <div key={quota.canonicalModelId + quota.type + quota.period}>
          <dt title={quota.modelName}>{quota.modelName}<small>{quota.period === 'DAILY' ? '今日' : '本月'}</small></dt>
          <dd>{quota.type === 'LLM_TOKENS' ? formatCompactChineseTokens(quota.remaining) + ' Token' : Math.max(0, Math.trunc(quota.remaining)) + ' 张'}</dd>
        </div>)}
      </dl>
      <div className="workbench-account-menu__action" data-divider="true">
        {enterprise && onEnterprise && <button type="button" onClick={() => { close(); onEnterprise(); }}>
          <Wallet aria-hidden /><span>{enterprise.owner ? '企业管理' : enterprise.memberships.some(m => !m.joined) ? '查看企业邀请' : '切换额度与查看明细'}</span>
        </button>}
        <button type="button" disabled={!account} onClick={() => { close(); onUsage(); }}>
          <ChartNoAxesColumnIncreasing aria-hidden="true" /><span>{enterprise ? '个人用量' : '管理用量'}</span>
        </button>
      </div>
    </>}
  </WorkbenchRailPopover>;
}
