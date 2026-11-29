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

function renderSettings(category: string, code = '') {
  const scope: DrawerHeaderAndSettingsScope = {
    ...oldSettings, cloudAccount: account, licenseStatus: { valid: true, needs_email_registration: false },
    activeSettingCategory: category, showSettings: true, creditRedemptionCode: code,
    drawerAiAnalysisSummary: { total: 0 }, displayItems: [], items: [], TABS: [],
    setCanvasSearchCandidateLimit: vi.fn(), setActiveSettingCategory: vi.fn(),
  };
  return renderToStaticMarkup(<AppFontSizeProvider><DrawerHeaderAndSettings
    scope={scope} page="chat" workbenchChatActive={false} appearance={{ theme: 'system', onThemeChange: vi.fn() }}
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
    />);
    expect(html).toContain('使用邮箱验证码继续');
    expect(html).toContain('type="email"');
    expect(html).not.toMatch(forbiddenControls);
  });
});
