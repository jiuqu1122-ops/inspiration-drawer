import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const MAX_ROOT_ENTRIES = 512;
const MAX_DOCUMENT_BYTES = 36 * 1024 + 16;
const DISALLOWED_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const absent = () => Object.assign(new Error('Skill document is unavailable'), { code: 'FS_NOT_FOUND' });

export const localPath = path => resolve(process.platform === 'win32'
  ? path.replace(/^\\\\\?\\(?=[a-z]:\\)/iu, '') : path);

function partsWithin(parent, path) {
  const child = relative(parent, path);
  if (isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`)) return undefined;
  return child ? child.split(sep) : [];
}

async function ordinaryPath(path) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || relative(path, localPath(await realpath(path)))) return undefined;
    return info;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw error;
  }
}

export async function skillFileVersion(path) {
  const info = await ordinaryPath(path);
  if (info?.isFile() && info.nlink === 1 && info.size <= MAX_DOCUMENT_BYTES) {
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  }
}

export async function readSkillFile(path, signal) {
  signal?.throwIfAborted();
  if (await skillFileVersion(path) === undefined) throw absent();
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(path, flags);
  try {
    const info = await handle.stat();
    const current = await ordinaryPath(path);
    if (!current || info.dev !== current.dev || info.ino !== current.ino
      || !info.isFile() || info.nlink !== 1 || info.size > MAX_DOCUMENT_BYTES) throw absent();
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    signal?.throwIfAborted();
    const after = await handle.stat();
    if (length !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw absent();
    let content;
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)); }
    catch { throw absent(); }
    if (DISALLOWED_CHARACTER.test(content)) throw absent();
    return content;
  } finally {
    await handle.close();
  }
}

// Supply the official provider with read access to its declared skill roots.
// The exact project .git probe prevents upstream's parent walk from selecting
// a different project. Project and user roots remain ranked by upstream.
export function skillFileSystem(project, sharedRoots) {
  function targetFor(path) {
    return { targetKey: path, displayPath: path };
  }

  function checked(target) {
    const path = target.displayPath;
    const workspace = project();
    if (workspace && path === join(workspace, '.git')) return path;
    const roots = workspace
      ? [join(workspace, '.dsh', 'skills'), join(workspace, '.agents', 'skills'), ...sharedRoots]
      : sharedRoots;
    if (!roots.some(root => (partsWithin(root, path)?.length ?? Infinity) <= 2)) throw absent();
    return path;
  }

  return {
    async resolve(path) { return targetFor(checked(targetFor(localPath(path)))); },
    processPath(target) { return checked(target); },
    async stat(target, signal) {
      signal?.throwIfAborted();
      const info = await ordinaryPath(checked(target));
      if (info?.isDirectory()) return { type: 'directory' };
      if (info?.isFile() && info.nlink === 1 && info.size <= MAX_DOCUMENT_BYTES) return { type: 'file' };
    },
    async readText(target, signal) { return readSkillFile(checked(target), signal); },
    async listDir(target) {
      const path = checked(target);
      if (!(await ordinaryPath(path))?.isDirectory()) throw absent();
      const result = [];
      let count = 0;
      for await (const entry of await opendir(path)) {
        if (++count > MAX_ROOT_ENTRIES) throw new Error('Skill directory exceeds its entry limit');
        const type = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : undefined;
        if (type) result.push({ name: entry.name, type, target: targetFor(join(path, entry.name)) });
      }
      return result;
    },
  };
}
