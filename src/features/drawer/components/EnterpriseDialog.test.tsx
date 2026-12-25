import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CloudAccountSummary } from '../../../types/license';
import { EnterpriseDialog } from './EnterpriseDialog';
import { enterpriseValidity } from './enterpriseValidity';
import { WorkbenchQuotaMenu } from './WorkbenchAccountMenu';

type Enterprise = NonNullable<CloudAccountSummary['enterprise']>;
const member = { id: 'm1', name: '企业甲', joined: true, availableCredits: '200', reservedCredits: '0' };
const base: Enterprise = { userId: 'user', owner: null, selectedMemberId: null, memberships: [] };
const expiresAt = '2030-01-01T16:00:00Z';
const renderDialog = (enterprise: Enterprise) => renderToStaticMarkup(
  <EnterpriseDialog enterprise={enterprise} personal="120" refresh={vi.fn()} close={vi.fn()} />,
);
const renderQuota = (enterprise: Enterprise) => renderToStaticMarkup(
  <WorkbenchQuotaMenu account={{ enterprise, wallet: {
    availableCredits: '120', reservedCredits: '0', lifetimeConsumed: '0', lifetimeGranted: '120',
  } }} onOpen={vi.fn()} onUsage={vi.fn()} />,
);

describe('enterprise validity', () => {
  it('distinguishes indefinite terms from old account snapshots and invalid dates', () => {
    expect(enterpriseValidity({ expiresAt: null }, 0).label).toBe('长期有效');
    expect(enterpriseValidity({}, 0)).toEqual({ label: '', expired: false });
    expect(enterpriseValidity({ expiresAt: 'bad' }, 0).label).toBe('');
    expect(enterpriseValidity({ expired: true }, 0).expired).toBe(true);
  });

  it('expires at the exact cutoff and respects an earlier server expiry', () => {
    const end = Date.parse(expiresAt);
    expect(enterpriseValidity({ expiresAt }, end - 1)).toEqual({
      label: '有效至 2030/01/02 00:00:00（北京时间）', expired: false,
    });
    expect(enterpriseValidity({ expiresAt, expired: false }, end).expired).toBe(true);
    expect(enterpriseValidity({ expiresAt, expired: true }, end - 1).expired).toBe(true);
  });

  it('shows the owner term in the team panel and the active company term in the wallet', () => {
    const enterprise = { ...base, owner: { name: '企业乙', expiresAt: null } };
    expect(renderDialog(enterprise)).toContain('企业账号长期有效');
    expect(renderQuota(enterprise)).toContain('企业账号长期有效');
    expect(renderQuota({ ...enterprise, selectedMemberId: member.id, memberships: [{ ...member, expired: true }] }))
      .toContain('企业账号已到期');
    expect(renderQuota(base)).not.toContain('企业账号');
  });

  it('keeps personal billing and history available for an expired selection', () => {
    const html = renderDialog({ ...base, selectedMemberId: member.id, memberships: [{ ...member, expired: true }] });
    expect(html).toContain('暂停使用');
    expect(html).not.toContain('使用中');
    expect(html).toMatch(/<button class="workbench-control workbench-control--outlined">使用此额度/);
    expect(html).toContain('<button class="workbench-control">明细');
  });

  it('disables expired billing and invitation acceptance while keeping rejection available', () => {
    const html = renderDialog({ ...base, memberships: [
      { ...member, expired: true }, { ...member, id: 'm2', joined: false, expired: true },
    ] });
    expect(html).toMatch(/<button [^>]*disabled=""[^>]*>使用此额度/);
    expect(html).toMatch(/<button [^>]*disabled=""[^>]*>接受邀请/);
    expect(html).toContain('<button class="workbench-control">拒绝');
  });
});
