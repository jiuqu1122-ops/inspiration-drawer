import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { version } from '../../package.json';
import { releaseNotesFor } from '../app/releaseNotes';
const harness = vi.hoisted(() => ({ effects: [] as Array<() => unknown>, invoke: vi.fn(), listen: vi.fn() }));
vi.mock('react', () => ({
  useEffect: (effect: () => unknown) => harness.effects.push(effect),
  useRef: (current: unknown) => ({ current }),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  useState: (initial: unknown) => [typeof initial === 'function' ? initial() : initial, vi.fn()],
}));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: () => Promise.resolve('8.0.27') }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: harness.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: harness.listen }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn(async () => {}) }));
import { isAppUpdateEnabled, useAppUpdate } from './useAppUpdate';
beforeEach(() => {
  harness.effects.length = 0; harness.invoke.mockReset(); harness.listen.mockReset();
  vi.stubGlobal('localStorage', { getItem: vi.fn(() => null), setItem: vi.fn() });
  vi.stubGlobal('window', { setTimeout: vi.fn(() => 1), clearTimeout: vi.fn() });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
describe('local test installer update policy', () => {
  it('only shows current notes on a visible manual check, without offering a download', async () => {
    vi.stubEnv('VITE_DISABLE_APP_UPDATES', '');
    const showToast = vi.fn();
    const update = useAppUpdate({ isMainDrawerWindow: true, showToast });
    const current = { version, available: false, prepared: false, notes: '公告内容' };
    harness.invoke.mockResolvedValue(current);
    await update.checkAndInstallAppUpdate({ silent: true });
    expect(update.updateStore.getCurrent()).toBeNull();
    await update.checkAndInstallAppUpdate();
    expect(update.updateStore.getSnapshot()).toEqual({ stage: 'current', version, notes: current.notes });
    expect(update.updateStore.getAction()).toBeNull();
    await update.confirmUpdateDownload(version);
    await update.restartToUpdate(vi.fn());
    expect(harness.invoke).toHaveBeenCalledTimes(2);
    expect(harness.listen).not.toHaveBeenCalled();
    update.dismissUpdate();
    expect(update.updateStore.getCurrent()).toBeNull();
    const pending = update.checkAndInstallAppUpdate();
    update.dismissUpdate();
    await pending;
    expect(update.updateStore.getSnapshot()).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('falls back to local release notes for missing notes and older mirrors, and keeps errors distinct', async () => {
    vi.stubEnv('VITE_DISABLE_APP_UPDATES', '');
    const update = useAppUpdate({ isMainDrawerWindow: true, showToast: vi.fn() });
    const local = releaseNotesFor(version);
    expect(local).toContain(version);
    for (const result of [{ version, notes: ' ' }, { version: '1.0.0', notes: '旧版' }]) {
      harness.invoke.mockResolvedValueOnce({ ...result, available: false, prepared: false });
      await update.checkAndInstallAppUpdate();
      expect(update.updateStore.getSnapshot()).toEqual({ stage: 'current', version, notes: local });
      update.dismissUpdate();
    }
    harness.invoke.mockRejectedValueOnce(Error('offline'));
    await update.checkAndInstallAppUpdate();
    expect(update.updateStore.getSnapshot()?.stage).toBe('error');
  });

  it('checks silently, requires visible release notes and confirmation, then asks separately to restart', async () => {
    vi.stubEnv('VITE_DISABLE_APP_UPDATES', '');
    const update = useAppUpdate({ isMainDrawerWindow: true, showToast: vi.fn() });
    const release = { version: '12.0.0', available: true, notes: '- 新版更新说明' };
    harness.invoke.mockResolvedValueOnce({ ...release, prepared: false });
    await update.checkAndInstallAppUpdate({ silent: true });
    expect(harness.invoke).toHaveBeenCalledWith('prepare_app_update', expect.objectContaining({ checkOnly: true }));
    expect(update.updateStore.getCurrent()).toEqual({ stage: 'available', version: release.version, notes: release.notes });
    expect(update.updateStore.getSnapshot()).toBeNull();
    expect(update.updateStore.getAction()).toBe('查看更新内容');
    await update.confirmUpdateDownload(release.version);
    await update.checkAndInstallAppUpdate();
    expect(update.updateStore.getSnapshot()?.notes).toBe(release.notes);
    await update.checkAndInstallAppUpdate({ silent: true });
    expect(update.updateStore.getSnapshot()?.notes).toBe(release.notes);
    update.dismissUpdate();
    await update.confirmUpdateDownload(release.version);
    expect(update.updateStore.getSnapshot()).toBeNull();
    await update.checkAndInstallAppUpdate();
    await update.confirmUpdateDownload('12.0.1');
    expect(harness.invoke).toHaveBeenCalledOnce();
    expect(harness.listen).not.toHaveBeenCalled();
    const unlisten = vi.fn();
    harness.listen.mockResolvedValueOnce(unlisten);
    harness.invoke.mockImplementationOnce(async (_, { progressId }) => {
      const emit = harness.listen.mock.calls[0][1];
      emit({ payload: { progressId: 'other', stage: 'found' } });
      expect(update.updateStore.getSnapshot()?.stage).toBe('checking');
      emit({ payload: { progressId, stage: 'downloading', total: 400, loaded: 117 } });
      expect(update.updateStore.getSnapshot()?.percent).toBe(29);
      expect(update.updateStore.getAction()).toBe('查看更新进度');
      update.dismissUpdate();
      emit({ payload: { progressId, stage: 'download-finished' } });
      expect(update.updateStore.getSnapshot()).toBeNull();
      expect(update.updateStore.getCurrent()?.stage).toBe('verifying');
      return { ...release, prepared: true };
    });
    await Promise.all([update.confirmUpdateDownload(release.version), update.confirmUpdateDownload(release.version)]);
    expect(unlisten).toHaveBeenCalledOnce();
    expect(harness.invoke).toHaveBeenLastCalledWith('prepare_app_update', expect.objectContaining({
      checkOnly: false, expectedVersion: release.version,
    }));
    expect(update.updateStore.getSnapshot()?.stage).toBe('ready');
    update.dismissUpdate();
    await update.checkAndInstallAppUpdate({ silent: true });
    expect(update.updateStore.getSnapshot()).toBeNull();
    expect(update.updateStore.getAction()).toContain('更新已就绪');
    await update.checkAndInstallAppUpdate();
    expect(update.updateStore.getSnapshot()?.stage).toBe('ready');
    await update.restartToUpdate(async () => { throw Error('cannot save'); });
    expect(update.updateStore.getSnapshot()?.message).toContain('未能保存');
    expect(harness.invoke).toHaveBeenCalledTimes(2);
    const save = vi.fn(async () => {});
    await Promise.all([update.restartToUpdate(save), update.restartToUpdate(save)]);
    expect(save).toHaveBeenCalledOnce();
    expect(harness.invoke).toHaveBeenCalledTimes(3);
    expect(harness.invoke).toHaveBeenLastCalledWith('install_prepared_app_update', { version: release.version });
  });

  it.each(['light', 'dark'])('hands the effective %s workbench theme to the installer after saving', async theme => {
    vi.stubEnv('VITE_DISABLE_APP_UPDATES', '');
    let dark = theme !== 'dark';
    vi.stubGlobal('document', { querySelector: (selector: string) => selector === '[data-drawer-theme="true"]'
      ? { classList: { contains: (name: string) => name === 'dark' && dark } } : null });
    const update = useAppUpdate({ isMainDrawerWindow: true, showToast: vi.fn() });
    harness.invoke.mockResolvedValueOnce({ available: true, version: '12.0.0', prepared: true });
    await update.checkAndInstallAppUpdate();
    await update.restartToUpdate(async () => { dark = theme === 'dark'; });
    expect(harness.invoke).toHaveBeenLastCalledWith('install_prepared_app_update', { version: '12.0.0', theme });
  });

  it.each(['light', 'dark', 'system', 'unknown'])('only forwards a resolved saved theme (%s) without a workbench', async saved => {
    vi.stubEnv('VITE_DISABLE_APP_UPDATES', '');
    vi.mocked(localStorage.getItem).mockImplementation(key => key === 'theme' ? saved : null);
    const update = useAppUpdate({ isMainDrawerWindow: true, showToast: vi.fn() });
    harness.invoke.mockResolvedValueOnce({ available: true, version: '12.0.0', prepared: true });
    await update.checkAndInstallAppUpdate();
    await update.restartToUpdate(async () => {});
    expect(harness.invoke).toHaveBeenLastCalledWith('install_prepared_app_update', {
      version: '12.0.0', ...(['light', 'dark'].includes(saved) && { theme: saved }),
    });
  });

  it('only checks on a first manual click and asks again if the manifest version changed', async () => {
    vi.stubEnv('VITE_DISABLE_APP_UPDATES', '');
    const update = useAppUpdate({ isMainDrawerWindow: true, showToast: vi.fn() });
    const release = { available: true, version: '12.0.0', prepared: false };
    const newer = { ...release, version: '12.0.1', notes: '第二版说明' };
    harness.invoke.mockResolvedValueOnce(release).mockResolvedValueOnce(newer).mockResolvedValueOnce({ ...newer, prepared: true });
    await update.checkAndInstallAppUpdate();
    expect(harness.invoke).toHaveBeenCalledWith('prepare_app_update', expect.objectContaining({ checkOnly: true }));
    expect(harness.listen).not.toHaveBeenCalled();
    expect(update.updateStore.getSnapshot()?.stage).toBe('available');
    await update.confirmUpdateDownload(release.version);
    expect(update.updateStore.getSnapshot()).toMatchObject({
      stage: 'available', version: newer.version, notes: newer.notes, message: expect.stringContaining('版本已变更'),
    });
    await update.confirmUpdateDownload(release.version);
    expect(harness.invoke).toHaveBeenCalledTimes(2);
    await update.confirmUpdateDownload(newer.version);
    expect(harness.invoke).toHaveBeenLastCalledWith('prepare_app_update', expect.objectContaining({
      checkOnly: false, expectedVersion: newer.version,
    }));
    expect(update.updateStore.getSnapshot()?.stage).toBe('ready');
  });

  it('does not pop up release notes after dismissing a manual check', async () => {
    vi.stubEnv('VITE_DISABLE_APP_UPDATES', '');
    const update = useAppUpdate({ isMainDrawerWindow: true, showToast: vi.fn() });
    harness.invoke.mockResolvedValueOnce({ available: true, version: '12.0.0', prepared: false });
    const check = update.checkAndInstallAppUpdate();
    update.dismissUpdate();
    await check;
    expect(update.updateStore.getSnapshot()).toBeNull();
    expect(update.updateStore.getAction()).toBe('查看更新内容');
    expect(harness.listen).not.toHaveBeenCalled();
  });

  it('never installs a failed download or lets a failed restart claim success', async () => {
    vi.stubEnv('VITE_DISABLE_APP_UPDATES', '');
    const update = useAppUpdate({ isMainDrawerWindow: true, showToast: vi.fn() });
    const release = { available: true, version: '12.0.1', prepared: false };
    harness.invoke.mockResolvedValueOnce(release).mockRejectedValueOnce(Error('SHA256 mismatch'));
    await update.checkAndInstallAppUpdate();
    await update.confirmUpdateDownload(release.version);
    await update.restartToUpdate(vi.fn());
    expect(update.updateStore.getCurrent()?.message).toContain('校验失败');
    expect(harness.invoke).toHaveBeenCalledTimes(2);
    harness.invoke.mockResolvedValueOnce(release).mockResolvedValueOnce({ ...release, prepared: true });
    await update.checkAndInstallAppUpdate();
    expect(harness.invoke).toHaveBeenLastCalledWith('prepare_app_update', expect.objectContaining({ checkOnly: true }));
    expect(update.updateStore.getSnapshot()?.stage).toBe('available');
    await update.confirmUpdateDownload(release.version);
    harness.invoke.mockRejectedValueOnce(Error('missing package'));
    await update.restartToUpdate(async () => {});
    expect(update.updateStore.getSnapshot()?.stage).toBe('error');
  });
  it('keeps ordinary production builds opted into existing update behavior', () => {
    vi.stubEnv('VITE_DISABLE_APP_UPDATES', '');
    expect(isAppUpdateEnabled()).toBe(true);
    const update = useAppUpdate({ isMainDrawerWindow: true, showToast: vi.fn() });
    expect(update.showAppUpdatePromptArrow).toBe(true);
    expect(update.updateAction).toBeNull();
    harness.effects.forEach(effect => effect());
    expect(window.setTimeout).toHaveBeenCalledWith(expect.any(Function), 15000);
  });
  it('does not show prompts or schedule any automatic update in a test installer', () => {
    vi.stubEnv('VITE_DISABLE_APP_UPDATES', 'true');
    expect(isAppUpdateEnabled()).toBe(false);
    const update = useAppUpdate({ isMainDrawerWindow: true, showToast: vi.fn() });
    expect(update.showAppUpdatePromptArrow).toBe(false);
    harness.effects.forEach(effect => effect());
    expect(window.setTimeout).not.toHaveBeenCalled();
    expect(localStorage.setItem).not.toHaveBeenCalled();
    expect(harness.invoke).not.toHaveBeenCalled(); expect(harness.listen).not.toHaveBeenCalled();
  });
  it('also blocks the manual UI entry without invoking or listening to the native updater', async () => {
    vi.stubEnv('VITE_DISABLE_APP_UPDATES', 'true');
    const showToast = vi.fn();
    const update = useAppUpdate({ isMainDrawerWindow: true, showToast });
    await update.checkAndInstallAppUpdate();
    expect(showToast).toHaveBeenCalledWith('当前为内部测试包，已关闭在线更新');
    showToast.mockClear();
    await update.checkAndInstallAppUpdate({ silent: true });
    expect(showToast).not.toHaveBeenCalled();
    expect(harness.invoke).not.toHaveBeenCalled(); expect(harness.listen).not.toHaveBeenCalled();
    expect(window.setTimeout).not.toHaveBeenCalled();
  });
});
