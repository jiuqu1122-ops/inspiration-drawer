import { isAbsolute, win32 } from 'node:path';

export function normalizePluginInstallSpec(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  const unquoted = /^(['"])(.+)\1$/u.exec(trimmed)?.[2] ?? trimmed;
  return isAbsolute(unquoted) || win32.isAbsolute(unquoted) ? `file:${unquoted}` : unquoted;
}
