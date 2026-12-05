import { invoke } from '@tauri-apps/api/core';
import { save, type SaveDialogOptions } from '@tauri-apps/plugin-dialog';

export type ResultDirectory = { directory: string; customized: boolean };

export async function saveResultAs(options: SaveDialogOptions & { defaultPath: string }) {
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    const location = await invoke<ResultDirectory>('get_result_directory');
    if (location.customized) {
      const leaf = options.defaultPath.split(/[\\/]/).pop() || '';
      const separator = location.directory.includes('\\') ? '\\' : '/';
      return save({ ...options, defaultPath: location.directory.replace(/[\\/]+$/, '') + separator + leaf });
    }
  }
  return save(options);
}
