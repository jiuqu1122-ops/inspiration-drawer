import { describe,expect,it,vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { CanvasAiModelCandidate,CanvasImageItem } from '../../features/canvasModel';
import type { CloudAccountSummary } from '../../types/license';
import { canvasAiGroupedModelChoiceValue } from '../../utils/canvasAiConfig';
import { confirmCloudAccountLogoutImpl,getCanvasAiUnifiedImageModelValueImpl,loginEnterpriseAccountImpl,redeemCloudCreditsImpl,refreshCloudAccountImpl,verifyEmailAccountImpl } from './appLifecycleActions';
import { reconcileCanvasAiModelsWithCatalog } from '../../features/canvasWalletVideoModelContext';
import { runAppLifecycleEffect21 } from './appLifecycleEffects';
import { getCanvasImageInputBufferItemsForNodeImpl } from '../../features/canvas/controllers/canvasMediaActions';

vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: vi.fn(), invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => ({ cursorPosition: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));

const catalogOption = (
  canonicalModelId: string,
  displayName: string,
  routeModel: string,
  providerChannelId: string,
) => {
  const route: CanvasAiModelCandidate = {
    source: 'wallet',
    provider: 'new-api',
    model: routeModel,
    canonicalModelId,
    displayName,
    providerChannelId,
  };
  return {
    label: displayName,
    value: canvasAiGroupedModelChoiceValue('wallet', {
      ...route,
      model: canonicalModelId,
    }, [route]),
  };
};

describe('wallet credit redemption', () => {
  const context = (creditRedemptionCode: string) => ({
    creditRedemptionCode, formatLicenseCommandError: String, setCreditRedemptionError: vi.fn(),
    setCloudAccount: vi.fn(), setCreditRedemptionCode: vi.fn(), setIsRedeemingCredits: vi.fn(), showToast: vi.fn(),
  });

  it('rejects the old short activation code before invoking native commands', async () => {
    vi.mocked(invoke).mockClear();
    const ui = context('  UnDesign ');
    await redeemCloudCreditsImpl(ui);
    expect(invoke).not.toHaveBeenCalled();
    expect(ui.setCreditRedemptionError).toHaveBeenCalledWith('请输入有效的额度兑换码');
  });

  it('redeems through the wallet exactly once and displays its resulting balance', async () => {
    const account = { wallet: { availableCredits: '32' } };
    vi.mocked(invoke).mockClear().mockResolvedValueOnce({ account, redeemedCredits: '12' });
    const ui = context(' CREDIT-123456 ');
    await redeemCloudCreditsImpl(ui);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('redeem_credit_code', { code: 'CREDIT-123456' });
    expect(ui.setCloudAccount).toHaveBeenCalledWith(account);
    expect(ui.setCreditRedemptionCode).toHaveBeenCalledWith('');
  });

  it('surfaces a rejected wallet voucher without trying a second command', async () => {
    vi.mocked(invoke).mockClear().mockRejectedValueOnce('invalid voucher');
    const ui = context('CREDIT-INVALID');
    await redeemCloudCreditsImpl(ui);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('redeem_credit_code', { code: 'CREDIT-INVALID' });
    expect(ui.setCreditRedemptionError).toHaveBeenCalledWith('invalid voucher');
    expect(ui.setCloudAccount).not.toHaveBeenCalled();
  });
});

it('keeps the email challenge after a device conflict and clears it after a successful retry', async () => {
  const error = 'account_binding_conflict: Account or device binding conflict';
  const status = { is_valid: true };
  vi.mocked(invoke).mockClear().mockRejectedValueOnce(error).mockResolvedValueOnce(status);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const ui = {
    cloudAccountRefreshFlightRef: { current: vi.fn() }, setCloudAccount: vi.fn(),
    registrationEmail: 'user@example.test', registrationDisplayName: '', registrationInviteCode: '',
    emailChallengeId: 'sent-challenge', emailVerificationCode: '123456',
    formatLicenseCommandError: String, refreshCloudAccount: vi.fn(),
    setEmailChallengeId: vi.fn(), setEmailRegistrationError: vi.fn(), setEmailVerificationCode: vi.fn(),
    setIsEmailVerifying: vi.fn(), setLicenseStatus: vi.fn(), showToast: vi.fn(),
  };

  try {
    await verifyEmailAccountImpl(ui);
    expect(ui.setEmailChallengeId).not.toHaveBeenCalled();
    expect(ui.setEmailVerificationCode).not.toHaveBeenCalled();
    expect(ui.setEmailRegistrationError).toHaveBeenLastCalledWith(error);
    expect(ui.setCloudAccount).not.toHaveBeenCalled();
    expect(ui.cloudAccountRefreshFlightRef.current).not.toBeNull();

    await verifyEmailAccountImpl(ui);
    expect(vi.mocked(invoke).mock.calls[1]).toEqual(vi.mocked(invoke).mock.calls[0]);
    expect(ui.setLicenseStatus).toHaveBeenCalledWith(status);
    expect(ui.cloudAccountRefreshFlightRef.current).toBeNull();
    expect(ui.setCloudAccount).toHaveBeenCalledExactlyOnceWith(null);
    expect(ui.setEmailChallengeId).toHaveBeenCalledWith('');
    expect(ui.setEmailVerificationCode).toHaveBeenCalledWith('');
  } finally {
    log.mockRestore();
  }
});

describe('enterprise account login', () => {
  const context = () => ({
    cloudAccountRefreshFlightRef: { current: null },
    formatLicenseCommandError: (error: unknown) => String(error).replace(/^[a-z_]+: /, ''),
    refreshCloudAccount: vi.fn(), setCloudAccount: vi.fn(), setEmailChallengeId: vi.fn(),
    setEmailRegistrationError: vi.fn(), setEmailVerificationCode: vi.fn(),
    setIsEmailVerifying: vi.fn(), setLicenseStatus: vi.fn(), showToast: vi.fn(),
  });
  const status = { valid: true, needs_email_registration: false };
  const password = ' test passphrase ';

  it('normalizes only the account and refreshes the wallet without a verification code', async () => {
    const ui = context();
    vi.mocked(invoke).mockClear().mockResolvedValueOnce(status);
    await loginEnterpriseAccountImpl(ui, '  Studio.A-12_3  ', password);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('login_enterprise_account', { username: 'studio.a-12_3', password });
    expect(ui.setLicenseStatus).toHaveBeenCalledWith(status);
    expect(ui.setEmailChallengeId).toHaveBeenCalledWith('');
    expect(ui.setEmailVerificationCode).toHaveBeenCalledWith('');
    expect(ui.refreshCloudAccount).toHaveBeenCalledExactlyOnceWith(true);
    expect(ui.setIsEmailVerifying.mock.calls).toEqual([[true], [false]]);
  });

  it('uses the same UTF-16 password limits as subaccount creation', async () => {
    const ui = context();
    const input = '123456🔑';
    vi.mocked(invoke).mockClear().mockResolvedValueOnce(status);
    await loginEnterpriseAccountImpl(ui, 'studio', input);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('login_enterprise_account', { username: 'studio', password: input });
  });

  it.each([['ab', password], ['-john', password], ['a@b.example', password], ['alice', '1234567'],
    ['alice', '        '], ['alice', 'x'.repeat(129)], ['alice', '🔑'.repeat(65)]])('rejects invalid input for %s', async (name, input) => {
    const ui = context();
    vi.mocked(invoke).mockClear();
    await loginEnterpriseAccountImpl(ui, name, input);
    expect(invoke).not.toHaveBeenCalled();
    expect(ui.setEmailRegistrationError).toHaveBeenCalledOnce();
  });

  it('keeps errors safe, allows retry and does not invalidate a successful login on a slow wallet', async () => {
    const ui = context();
    vi.mocked(invoke).mockClear().mockRejectedValueOnce('invalid_enterprise_credentials: 子账号或密码错误')
      .mockRejectedValueOnce(new Error('unexpected ' + password)).mockResolvedValueOnce(status);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await loginEnterpriseAccountImpl(ui, 'studio', password);
      expect(ui.setEmailRegistrationError).toHaveBeenLastCalledWith('子账号或密码错误');
      await loginEnterpriseAccountImpl(ui, 'studio', password);
      expect(log).not.toHaveBeenCalled();
      expect(JSON.stringify(ui.setEmailRegistrationError.mock.calls)).not.toContain(password);
      expect(ui.setLicenseStatus).not.toHaveBeenCalled();
      ui.refreshCloudAccount.mockRejectedValueOnce(new Error('offline'));
      await loginEnterpriseAccountImpl(ui, 'studio', password);
      expect(ui.showToast).toHaveBeenLastCalledWith(expect.stringContaining('已登录'));
      expect(ui.setLicenseStatus).toHaveBeenCalledExactlyOnceWith(status);
    } finally { log.mockRestore(); }
  });

  it('drops stale startup balances after switching to a password-only account', async () => {
    const ui = context();
    const sync = { ...ui, refreshLicenseStatus: vi.fn(), setIsCloudAccountLoading: vi.fn(), setCloudAccountSyncError: vi.fn() };
    let finish!: (value: unknown) => void;
    const member = { email: null, enterprise: { userId: 'member', username: 'studio' } };
    vi.mocked(invoke).mockClear().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(status).mockResolvedValueOnce(member);
    const startup = refreshCloudAccountImpl(sync, true);
    ui.refreshCloudAccount.mockImplementation(() => refreshCloudAccountImpl(sync, true));
    await loginEnterpriseAccountImpl(ui, 'studio', password);
    finish({ email: 'old@example.test' });
    await expect(startup).rejects.toThrow('账号已切换');
    expect(ui.setCloudAccount.mock.calls).toEqual([[null], [member]]);
    expect(sync.refreshLicenseStatus).toHaveBeenCalledOnce();
  });

  it('discards a pending enterprise wallet response after logout', async () => {
    const ui = {
      ...context(), refreshLicenseStatus: vi.fn(), setIsCloudAccountLoading: vi.fn(), setCloudAccountSyncError: vi.fn(),
      canvasAgent: { refreshSettings: vi.fn().mockResolvedValue(undefined) }, closeConfirmDialog: vi.fn(),
      isCloudAccountLoggingOut: false, setCanvasAiCloudImageModels: vi.fn(), setConfirmDialog: vi.fn(),
      setCreditRedemptionCode: vi.fn(), setCreditRedemptionError: vi.fn(), setIsCloudAccountLoggingOut: vi.fn(),
      setRegistrationDisplayName: vi.fn(), setRegistrationEmail: vi.fn(), setShowCreditUsage: vi.fn(),
    };
    let finish!: (value: unknown) => void;
    vi.mocked(invoke).mockClear().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ valid: false, needs_email_registration: true });
    const pending = refreshCloudAccountImpl(ui, true);
    confirmCloudAccountLogoutImpl(ui);
    await ui.setConfirmDialog.mock.calls[0]![0].actions[0].onClick();
    finish({ email: null, enterprise: { userId: 'member', username: 'studio' } });
    await expect(pending).rejects.toThrow('账号已切换');
    expect(ui.setCloudAccount).toHaveBeenCalledExactlyOnceWith(null);
    expect(ui.setIsCloudAccountLoading).toHaveBeenLastCalledWith(false);
    expect(ui.refreshLicenseStatus).not.toHaveBeenCalled();
  });
});

describe('refreshCloudAccountImpl', () => {
  it('publishes the settled image quota returned by the account refresh', async () => {
    const updatedAccount: CloudAccountSummary = {
      wallet: {
        availableCredits: '100.000000',
        reservedCredits: '0.000000',
        lifetimeGranted: '100.000000',
        lifetimeConsumed: '0.000000',
      },
      membership: {
        id: 'membership-1',
        status: 'ACTIVE',
        startsAt: '2026-09-01T00:00:00.000Z',
        expiresAt: '2026-10-01T00:00:00.000Z',
        plan: { id: 'plan-1', code: 'pro', name: 'Pro' },
        quotas: [{
          type: 'IMAGE_COUNT',
          canonicalModelId: 'seedream-5-pro',
          modelName: 'Seedream 5 Pro',
          period: 'DAILY',
          limit: 20,
          used: 7,
          remaining: 13,
          resetAt: '2026-09-16T16:00:00.000Z',
        }],
      },
    };
    vi.mocked(invoke).mockResolvedValueOnce(updatedAccount);
    const setCloudAccount = vi.fn();

    await refreshCloudAccountImpl({
      cloudAccountRefreshFlightRef: { current: null },
      formatLicenseCommandError: String,
      refreshLicenseStatus: vi.fn().mockResolvedValue(undefined),
      setCloudAccount,
      setCloudAccountSyncError: vi.fn(),
      setIsCloudAccountLoading: vi.fn(),
      showToast: vi.fn(),
    }, true);

    expect(invoke).toHaveBeenCalledWith('get_cloud_account');
    const renderedAccount = setCloudAccount.mock.lastCall?.[0] as CloudAccountSummary;
    expect(renderedAccount.membership?.quotas?.[0]?.remaining).toBe(13);
  });
});

describe('getCanvasAiUnifiedImageModelValueImpl', () => {
  it('keeps the selected second Catalog image model by canonical ID', () => {
    const first = catalogOption('catalog-image-a', 'Catalog Image A', 'route-image-a', 'channel-a');
    const second = catalogOption('catalog-image-b', 'Catalog Image B', 'route-image-b', 'channel-b');

    expect(getCanvasAiUnifiedImageModelValueImpl({
      canvasAiCloudImageModels: null,
      canvasAiUnifiedImageModelOptions: [first, second],
    }, 'new-api', 'catalog-image-b', 'channel-b')).toBe(second.value);
  });

  it('maps an exact provider route back to its Catalog option', () => {
    const first = catalogOption('catalog-image-a', 'Catalog Image A', 'route-image-a', 'channel-a');
    const second = catalogOption('catalog-image-b', 'Catalog Image B', 'route-image-b', 'channel-b');

    expect(getCanvasAiUnifiedImageModelValueImpl({
      canvasAiCloudImageModels: null,
      canvasAiUnifiedImageModelOptions: [first, second],
    }, 'new-api', 'route-image-b', 'channel-b')).toBe(second.value);
  });

  it('uses the channel to disambiguate one upstream id mapped to two Catalog models', () => {
    const image2 = catalogOption('image2', 'GPT Image 2', 'image2', 'channel-image-2');
    const image25 = catalogOption('gpt-image-medium', 'GPT Image 2.5', 'image2', 'channel-image-2-5');

    expect(getCanvasAiUnifiedImageModelValueImpl({
      canvasAiCloudImageModels: null,
      canvasAiUnifiedImageModelOptions: [image2, image25],
    }, 'new-api', 'image2', 'channel-image-2-5')).toBe(image25.value);
  });

  it('does not display the first picker model when an explicit model is temporarily unavailable', () => {
    const banana = catalogOption('nano-banana-pro', 'Nano Banana Pro', 'gemini-3-pro-image', 'banana-channel');
    const value = getCanvasAiUnifiedImageModelValueImpl({
      canvasAiCloudImageModels: null,
      canvasAiUnifiedImageModelOptions: [banana],
    }, 'new-api', 'gpt-image-medium');

    expect(value).not.toBe(banana.value);
    expect(value).toContain('gpt-image-medium');
  });

  it('does not rewrite an unavailable explicit image model to Banana during option refresh', () => {
    const banana = catalogOption('nano-banana-pro', 'Nano Banana Pro', 'gemini-3-pro-image', 'banana-channel');
    let items = [{
      id: 'image-node',
      item: { id: 'image-node', type: 'text', content: '', createdAt: 1 },
      x: 0,
      y: 0,
      width: 320,
      height: 240,
      ai: {
        type: 'image-generator',
        provider: 'new-api',
        model: 'gpt-image-medium',
        credentialSource: 'wallet',
      },
    }] as CanvasImageItem[];

    runAppLifecycleEffect21({
      canvasAiCloudImageModels: null,
      canvasAiUnifiedImageModelOptions: [banana],
      isCanvasMode: true,
      updateCanvasItemsImmediate: updater => {
        items = updater(items);
        return items;
      },
    });

    expect(items[0].ai?.model).toBe('gpt-image-medium');
  });

  it.each(['image-generator', 'video-generator'] as const)('keeps all historical local routes intact during refresh of %s', type => {
    const local: CanvasAiModelCandidate = { source: 'local', provider: 'new-api', model: 'upstream' };
    const wallet = { ...local, source: 'wallet' as const };
    const items: CanvasImageItem[] = [
      { credentialSource: 'local' as const },
      { providerCandidates: [local] },
      { credentialSource: 'wallet' as const, providerCandidates: [wallet, local] },
    ].map((route, i) => ({
      id: String(i), item: { id: String(i), type: 'text', content: '', createdAt: 1 }, x: 0, y: 0, width: 320, height: 240,
      ai: { type, model: 'upstream', provider: 'new-api', ...route },
    }));
    const catalog = {
      provider: 'NEW_API', models: ['upstream'],
      catalog: [{ id: 'canonical', displayName: 'Wallet model', modality: type === 'image-generator' ? 'image' as const : 'video' as const, aliases: ['upstream'] }],
    };
    expect(reconcileCanvasAiModelsWithCatalog(items, catalog)).toBe(items);
    const update = vi.fn((apply: (previous: CanvasImageItem[]) => CanvasImageItem[]) => apply(items));
    runAppLifecycleEffect21({
      canvasAiCloudImageModels: catalog, isCanvasMode: true,
      canvasAiUnifiedImageModelOptions: [catalogOption('canonical', 'Wallet model', 'upstream', 'channel')],
      updateCanvasItemsImmediate: update,
    });
    expect(update.mock.results[0]?.value).toBe(items);
  });

  it('hydrates a stale video selection with the default Catalog route', () => {
    let items = [{
      id: 'video-node',
      item: { id: 'video-node', type: 'text', content: '', createdAt: 1 },
      x: 0,
      y: 0,
      width: 320,
      height: 240,
      ai: { type: 'video-generator', provider: 'new-api', model: 'catalog-video-b' },
    }] as CanvasImageItem[];
    runAppLifecycleEffect21({
      canvasAiCloudImageModels: {
        provider: 'NEW_API',
        models: [],
        defaultVideoModel: 'catalog-video-b',
        catalog: [{
          id: 'catalog-video-b',
          displayName: 'Catalog Video B',
          modality: 'video',
          aliases: ['route-video-b'],
          capabilities: { resolutions: ['1080p'], durations: [6] },
        }],
        videoChannels: [{
          id: 'video-channel-b',
          name: 'Video channel B',
          provider: 'NEW_API',
          models: ['route-video-b'],
        }],
      },
      canvasAiUnifiedImageModelOptions: [],
      isCanvasMode: true,
      updateCanvasItemsImmediate: updater => {
        items = updater(items);
        return items;
      },
    });

    expect(items[0].ai).toMatchObject({
      provider: 'new-api',
      model: 'catalog-video-b',
      providerChannelId: 'video-channel-b',
      credentialSource: 'wallet',
      providerCandidates: [{
        model: 'route-video-b',
        canonicalModelId: 'catalog-video-b',
      }],
    });
  });

  it('reads the server-driven image reference limit instead of the legacy limit', () => {
    const references = Array.from({ length: 9 }, (_, index) => ({
      id: `reference-${index}`,
      item: {
        id: `reference-${index}`,
        type: 'image' as const,
        content: '',
        createdAt: index + 1,
      },
      x: 0,
      y: 0,
      width: 100,
      height: 100,
    })) as CanvasImageItem[];
    const target = {
      id: 'image-node',
      item: { id: 'image-node', type: 'text', content: '', createdAt: 20 },
      x: 0,
      y: 0,
      width: 320,
      height: 240,
      inputs: references.map(reference => reference.id),
      ai: {
        type: 'image-generator',
        provider: 'new-api',
        model: 'catalog-image-x',
        credentialSource: 'wallet',
        providerCandidates: [{
          source: 'wallet',
          provider: 'new-api',
          model: 'route-image-x',
          canonicalModelId: 'catalog-image-x',
          modelCapabilities: { maxReferenceImages: 9 },
        }],
      },
    } as CanvasImageItem;

    const result = getCanvasImageInputBufferItemsForNodeImpl({
      getCanvasInputItemsForNode: (item, sourceItems = references) => (
        (item.inputs || []).flatMap(id => sourceItems.find(source => source.id === id) || [])
      ),
    }, target, references);

    expect(result).toHaveLength(9);
  });
});
