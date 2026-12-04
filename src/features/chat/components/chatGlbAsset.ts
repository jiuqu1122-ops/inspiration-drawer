import { convertFileSrc } from '@tauri-apps/api/core';

export function chatModelAssetUrl(path: string | undefined, extension: 'png' | 'glb') {
  // Rust may return a canonical Windows drive path with a verbatim prefix.
  const local = path?.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
  if (!local || !/^(?:[a-z]:[\\/]|\/(?![\\/]))/i.test(local) || !local.toLowerCase().endsWith('.' + extension)) return;
  try { return convertFileSrc(local); } catch { return; }
}
