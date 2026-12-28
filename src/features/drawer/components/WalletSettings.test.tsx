import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountLoginDialog } from '../../../app/components/AccountLoginDialog';
import { CanvasOverlayPanels, type CanvasOverlayPanelsScope } from '../../canvas/components/CanvasOverlayPanels';
import { AppFontSizeProvider } from '../../preferences/AppFontSizeContext';
import { DrawerHeaderAndSettings, type DrawerHeaderAndSettingsScope } from './DrawerHeaderAndSettings';

const account = {
  email: 'wallet@example.test',
  displayName: 'Wallet user',
  wallet: { availableCredits: '123', reservedCredits: '0', lifetimeGranted: '123', lifetimeConsumed: '0' },
};
const member = { id: 'm1', name: '设计部', joined: true, availableCredits: '2345.67000', reservedCredits: '90' };
const enterprise = { userId: 'user', owner: null, username: 'studio.alice', selectedMemberId: null, memberships: [member] };
const oldSettings = {
  isByokUnlocked: true,
  isCanvasAiPanelOpen: true,
  shouldShowLegacyAiSettings: () => true,
  canvasAiCredentialSource: 'local',
  canvasAgent: { settings: { provider: 'codex', apiCredentialSource: 'user_settings' } },
};
const forbiddenControls = /自定义\s*API|取消自定义|自带\s*(?:API|Key)|API\s*(?:Key|Base URL)|GPT 登录|解锁码|旧密钥/iu;
const getItem = vi.fn((key: string) => key === 'drawer_ai_key' ? '旧密钥' : null);

beforeEach(() => vi.stubGlobal('localStorage', { getItem }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

function renderSettings(category: string, code = '', identity: DrawerHeaderAndSettingsScope['cloudAccount'] = account) {
  const scope: DrawerHeaderAndSettingsScope = {
    ...oldSettings, cloudAccount: identity, licenseStatus: { valid: true, needs_email_registration: false },
    activeSettingCategory: category, showSettings: true, creditRedemptionCode: code,
    drawerAiAnalysisSummary: { total: 0 }, displayItems: [], items: [], TABS: [],
    setCanvasSearchCandidateLimit: vi.fn(), setActiveSettingCategory: vi.fn(),
  };
  return renderToStaticMarkup(<AppFontSizeProvider><DrawerHeaderAndSettings
    scope={scope} page="chat" workbenchChatActive={false} appearance={{ theme: 'system', onThemeChange: vi.fn() }}
    enterpriseAction={identity?.enterprise ? { label: '企业额度与明细', run: vi.fn() } : undefined}
    onImportMaterials={vi.fn()} onOpenDrawerChat={vi.fn()} onWriteIdea={vi.fn()}
    notes={{ create: vi.fn(), closeAll: vi.fn(), creating: false, count: 0, shortcut: '' }}
    calendar={{ filter: '', filters: [], setFilter: vi.fn(), today: vi.fn() }}
  /></AppFontSizeProvider>);
}

describe('wallet-only desktop controls', () => {
  it.each(['ai', 'ai-overview', 'license'])('renders settings from an upgraded profile opened at %s', category => {
    const html = renderSettings(category);
    expect(html).toContain('账户与额度');
    expect(html).not.toMatch(forbiddenControls);
    expect(html).not.toContain('data-settings-key="ai');
    expect(getItem).not.toHaveBeenCalledWith('drawer_ai_key');
    if (category !== 'license') expect(html).toContain('aria-label="主题模式"');
    if (category === 'license') {
      for (const label of ['wallet@example.test', '退出登录', '可用积分', '123', '使用兑换码', '使用明细', '充值积分']) {
        expect(html).toContain(label);
      }
    }
  });

  it('shows a member name, login and personal balance for an enterprise account without an email', () => {
    const member = { ...account, email: null, displayName: '设计师', enterprise: { username: 'studio.alice' } };
    const html = renderSettings('license', '', member);
    for (const label of ['设计师', 'studio.alice', '企业子账号', '个人可用积分', '123', '退出登录']) expect(html).toContain(label);
    expect(html).not.toContain(account.email);
    expect(html).not.toContain('企业可用积分');
    expect(renderSettings('license', '', { ...member, displayName: null })).toContain('<h4>studio.alice</h4>');
  });

  it('shows a subaccount allocation before switching, even when its personal wallet is empty', () => {
    const html = renderSettings('license', '', { ...account, email: null, wallet: { ...account.wallet, availableCredits: '0' }, enterprise });
    expect(html).toMatch(/企业可用积分<\/h4>.*?2,345\.67<\/p>.*?设计部/u);
    expect(html).toContain('切换额度与查看明细');
    expect(html).toMatch(/个人可用积分 · 使用中<\/h4>.*?>0\.00<\/p>/u);
  });

  it('marks only the selected joined company and keeps the personal balance separate', () => {
    const html = renderSettings('license', '', { ...account, enterprise: {
      ...enterprise, username: null, selectedMemberId: 'm2', memberships: [
        member, { ...member, id: 'm2', name: '工作室', availableCredits: '567', expiresAt: null },
        { ...member, id: 'm3', joined: false, name: '待接受邀请', availableCredits: '876' },
      ],
    } });
    expect(html.match(/企业可用积分/g)).toHaveLength(2);
    expect(html).toMatch(/企业可用积分 · 使用中<\/h4>.*?>567\.00<\/p>.*?工作室 · 长期有效/u);
    expect(html).toMatch(/个人可用积分<\/h4>.*?>123\.00<\/p>/u);
    expect(html).not.toMatch(/待接受邀请|876\.00|个人可用积分 · 使用中/u);
  });

  it.each([{ expired: true }, { expiresAt: '2020-01-01T16:00:00Z' }])('marks an expired selection as suspended without falling back to personal billing', term => {
    const html = renderSettings('license', '', { ...account, enterprise: {
      ...enterprise, selectedMemberId: member.id, memberships: [{ ...member, ...term }],
    } });
    expect(html).toMatch(/企业剩余积分 · 暂停使用.*?2,345\.67.*?设计部 · 已到期/u);
    expect(html).not.toMatch(/企业可用积分|使用中/u);
  });

  it('accepts normal wallet vouchers and disables the retired short code', () => {
    const redeem = /<button type="submit"[^>]*>兑换<\/button>/u;
    expect(renderSettings('license', 'UNDESIGN').match(redeem)?.[0]).toContain('disabled');
    const voucherButton = renderSettings('license', 'CREDIT-123456').match(redeem)?.[0];
    expect(voucherButton).toBeDefined();
    expect(voucherButton).not.toContain('disabled');
  });

  it('renders the canvas toolbar and balance even with an old settings panel open flag', () => {
    const scope = {
      ...oldSettings, cloudAccount: account, isCanvasMode: true, canvasItems: [], canvasNavItems: [],
      canvasAiPromptPresetSelectOptions: [], canvasWorkflowSelectOptions: [], canvasGeneratedItemsForList: [],
      canvasLayersUi: {}, canvasSelectedIds: [], canvasScale: 1,
    } as unknown as CanvasOverlayPanelsScope;
    const html = renderToStaticMarkup(<CanvasOverlayPanels scope={scope} showAccountStatus />);
    expect(html).toContain('data-canvas-toolbar');
    expect(html).toContain('123');
    expect(html).not.toMatch(forbiddenControls);
    expect(getItem).not.toHaveBeenCalledWith('drawer_ai_key');
  });

  it('keeps email login available before a wallet session exists', () => {
    const html = renderToStaticMarkup(<AccountLoginDialog
      checking={false} sending={false} verifying={false} codeSent={false} email="" code=""
      displayName="" inviteCode="" error="" onEmail={vi.fn()} onCode={vi.fn()} onDisplayName={vi.fn()}
      onInviteCode={vi.fn()} onChangeEmail={vi.fn()} onClearError={vi.fn()} onSend={vi.fn()} onVerify={vi.fn()} onRetry={vi.fn()}
      onEnterpriseLogin={vi.fn()}
    />);
    expect(html).toContain('使用邮箱验证码继续');
    expect(html).toContain('子账号登录');
    expect(html).not.toContain('type="password"');
    expect(html).toContain('type="email"');
    expect(html).not.toMatch(forbiddenControls);
  });
});
