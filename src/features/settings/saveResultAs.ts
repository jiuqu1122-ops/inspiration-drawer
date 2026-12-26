import { invoke } from '@tauri-apps/api/core';
import { save, type SaveDialogOptions } from '@tauri-apps/plugin-dialog';

export type ResultDirectory = { directory: string; customized: boolean };

export async function saveResultAs(options: SaveDialogOptions & { defaultPath: string }) {
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    // An unreadable preference must not prevent choosing another destination.
    const location = await invoke<ResultDirectory>('get_result_directory').catch(() => null);
    const leaf = options.defaultPath.split(/[\\/]/).pop() || '';
    if (!location) return save({ ...options, defaultPath: leaf });
    if (location.customized) {
      const separator = location.directory.includes('\\') ? '\\' : '/';
      return save({ ...options, defaultPath: location.directory.replace(/[\\/]+$/, '') + separator + leaf });
    }
  }
  return save(options);
}
