import { afterEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { saveResultAs } from './saveResultAs';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

it('opens the native Save As dialog in the selected result folder with the suggested file name', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  vi.mocked(invoke).mockResolvedValue({ directory: 'E:\\设计成果\\', customized: true });
  vi.mocked(save).mockResolvedValue('D:\\交付\\零件.stp');
  const filters = [{ name: 'STEP', extensions: ['step', 'stp'] }];
  const path = await saveResultAs({ defaultPath: 'C:/previous/零件.stp', filters });
  expect(save).toHaveBeenCalledWith({ defaultPath: 'E:\\设计成果\\零件.stp', filters });
  expect(path).toBe('D:\\交付\\零件.stp');
});

it('uses the normal dialog default after resetting the preference', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  vi.mocked(invoke).mockResolvedValue({ directory: 'C:/AppData/generated', customized: false });
  await saveResultAs({ defaultPath: '零件.png' });
  expect(save).toHaveBeenCalledWith({ defaultPath: '零件.png' });
});

it('lets the user pick another drive with the same filename and filters when settings cannot be read', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  vi.mocked(invoke).mockRejectedValue(new Error('读取结果目录设置失败'));
  vi.mocked(save).mockResolvedValueOnce('D:\\交付\\原图.webp');
  const filters = [{ name: 'WEBP 图片', extensions: ['webp'] }];
  await expect(saveResultAs({ defaultPath: 'X:\\离线目录\\原图.webp', filters })).resolves.toBe('D:\\交付\\原图.webp');
  expect(save).toHaveBeenCalledExactlyOnceWith({ defaultPath: '原图.webp', filters });
});

it('does not retry when the user cancels the fallback dialog', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  vi.mocked(invoke).mockRejectedValue('settings unavailable');
  vi.mocked(save).mockResolvedValueOnce(null);
  await expect(saveResultAs({ defaultPath: '生成图片.png' })).resolves.toBeNull();
  expect(save).toHaveBeenCalledExactlyOnceWith({ defaultPath: '生成图片.png' });
});
