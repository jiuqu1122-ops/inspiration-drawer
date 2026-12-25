import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CloudAccountSummary } from '../../../types/license';
import { WorkbenchQuotaMenu } from './WorkbenchAccountMenu';

const renderQuota = (personal: string | null, company?: string, selected = false) => {
  const account: CloudAccountSummary | null = personal === null ? null : {
    wallet: { availableCredits: personal, reservedCredits: '0', lifetimeGranted: '200', lifetimeConsumed: '0' },
    ...(company !== undefined && { enterprise: {
      owner: null, userId: 'user', selectedMemberId: selected ? 'member' : null,
      memberships: [{ id: 'member', name: '企业', joined: true, availableCredits: company, reservedCredits: '0' }],
    } }),
  };
  return renderToStaticMarkup(<WorkbenchQuotaMenu account={account} onOpen={vi.fn()} onUsage={vi.fn()} onEnterprise={vi.fn()} />);
};

describe('wallet icon', () => {
  it.each(['0', '99', '99.999999'])('marks only the trigger below 100 at %s', balance => {
    const html = renderQuota(balance, '200');
    expect(html.split('</button>')[0]).toContain('data-low-balance="true"');
    expect(html.match(/data-low-balance/g)).toHaveLength(1);
  });
  it.each(['100', '100.000000', '101', '', 'unknown', null])('stays neutral at %s', balance => {
    expect(renderQuota(balance)).not.toContain('data-low-balance');
  });
  it('uses the currently selected wallet and retains the balance tooltip', () => {
    const html = renderQuota('200', '99.999999', true);
    expect(html).toContain('title="剩余积分 99.999999"');
    expect(html).toContain('data-low-balance="true"');
    expect(renderQuota('0', '100', true)).not.toContain('data-low-balance');
    expect(renderQuota('200', '0', false)).not.toContain('data-low-balance');
  });
});
