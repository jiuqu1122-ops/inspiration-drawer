import { win32 as path } from 'node:path';

const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/iu;

export function hasAsciiControl(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export const validPart = part => part.length > 0 && part.length <= 255 && part.isWellFormed()
  && !hasAsciiControl(part) && !/[\\/:*?"<>|]/u.test(part) && !/[. ]$/u.test(part) && !deviceName.test(part);

// Rust canonicalizes local drives with the verbatim prefix. Validate the
// components before joining, so UNC/device paths, traversal and aliases
// cannot turn into ordinary drive paths. Callers still check workspace scope.
export function localDrivePath(value) {
  if (typeof value !== 'string' || value.length > 2_048) return;
  const input = (/^\\\\\?\\[A-Za-z]:\\/u.test(value) ? value.slice(4) : value).replaceAll('/', '\\');
  const drive = input.slice(0, 3);
  if (!/^[A-Za-z]:\\$/u.test(drive)) return;
  const rest = input.slice(3).replace(/\\$/u, '');
  const parts = rest ? rest.split('\\') : [];
  if (parts.length > 48 || !parts.every(validPart)) return;
  return { drive, parts, absolute: path.join(drive, ...parts) };
}
