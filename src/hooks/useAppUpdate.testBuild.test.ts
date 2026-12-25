import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  it('checks in the background, stages on click, and only installs after a separate restart click', async () => {
    vi.stubEnv('VITE_DISABLE_APP_UPDATES', '');
    const update = useAppUpdate({ isMainDrawerWindow: true, showToast: vi.fn() });
    const release = { version: '12.0.0', available: true };
    harness.invoke.mockResolvedValueOnce({ ...release, prepared: false });
    await update.checkAndInstallAppUpdate({ silent: true });
    expect(harness.invoke).toHaveBeenCalledWith('prepare_app_update', expect.objectContaining({ checkOnly: true }));
    expect(update.updateStore.getCurrent()).toEqual({ stage: 'available', version: release.version });
    expect(update.updateStore.getSnapshot()).toBeNull();
    expect(update.updateStore.getAction()).toBe('下载更新');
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
    await update.checkAndInstallAppUpdate();
    expect(unlisten).toHaveBeenCalledOnce();
    expect(harness.invoke).toHaveBeenLastCalledWith('prepare_app_update', expect.objectContaining({ checkOnly: false }));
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

  it('never installs a failed download or lets a failed restart claim success', async () => {
    vi.stubEnv('VITE_DISABLE_APP_UPDATES', '');
    const update = useAppUpdate({ isMainDrawerWindow: true, showToast: vi.fn() });
    harness.invoke.mockRejectedValueOnce(Error('SHA256 mismatch'));
    await update.checkAndInstallAppUpdate();
    await update.restartToUpdate(vi.fn());
    expect(update.updateStore.getCurrent()?.message).toContain('校验失败');
    expect(harness.invoke).toHaveBeenCalledTimes(1);
    harness.invoke.mockResolvedValueOnce({ available: true, version: '12.0.1', prepared: true });
    await update.checkAndInstallAppUpdate();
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
