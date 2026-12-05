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
