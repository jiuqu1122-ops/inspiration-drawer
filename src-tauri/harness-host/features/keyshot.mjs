import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';

const scripts = ['MCP start.py', 'MCP stop.py'];
const options = { mode: 0o600, dirMode: 0o700 };
const regular = async path => (await lstat(path).catch(() => undefined))?.isFile() === true;
export async function keyshotEntry(runtime) {
  const command = join(runtime, 'primary-runtime', 'dependencies', 'python', 'python.exe');
  const launcher = join(runtime, 'ks', 'launch.py');
  if (!await regular(command) || !await regular(launcher) || !await regular(join(runtime, 'ks', 'keyshotmcp', 'server.py'))) return;
  return { transport: 'stdio', command, args: ['-I', '-B', '-S', launcher] };
}

const signature = entry => createHash('sha256').update(JSON.stringify([entry.command, entry.args])).digest('hex');

// A separate marker survives deleting the entry and replacing the whole
// server list. Never adopt another distribution using the same server name.
export async function seedKeyshot(runtime, profile, overlay) {
  const entry = await keyshotEntry(runtime);
  if (!entry) return;
  const marker = join(profile, 'drawer-keyshot.json');
  const previous = await readFile(marker, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const rows = JSON.parse(await readFile(overlay, 'utf8'));
  if (!Array.isArray(rows) || rows.length > 1 || (rows.length && rows[0]?.id !== 'mcp-manager')) return;
  const servers = rows[0]?.config?.servers ?? {};
  const existing = servers.keyshot;
  if (previous !== undefined) {
    if (!existing || existing.transport !== 'stdio' || signature(existing) !== JSON.parse(previous).signature
        || signature(existing) === signature(entry)) return;
  } else if (Object.keys(servers).some(name => name.toLowerCase() === 'keyshot') || Object.keys(servers).length >= 32) {
    await writeFileAtomic(marker, '{}', options);
    return;
  }
  const row = rows[0] ?? { id: 'mcp-manager' };
  const next = { ...row, config: { ...row.config, servers: { ...servers, keyshot: { ...existing, ...entry } } } };
  await writeFileAtomic(overlay, JSON.stringify([next], null, 2), options);
  await writeFileAtomic(marker, JSON.stringify({ signature: signature(entry) }), options);
}

// The user chooses the KeyShot Scripts folder. Do not replace their scripts.
export async function installKeyshotScripts(runtime, directory) {
  if (!await keyshotEntry(runtime)) throw new Error('缺少预置 KeyShot MCP，请检查安装包。');
  if (typeof directory !== 'string' || !isAbsolute(directory) || basename(directory).toLowerCase() !== 'scripts'
      || !(await lstat(directory)).isDirectory() || basename(await realpath(directory)).toLowerCase() !== 'scripts') {
    throw new Error('请选择 KeyShot 资源目录内的 Scripts 文件夹。');
  }
  const plan = [];
  for (const name of scripts) {
    const source = join(runtime, 'ks', 'keyshotmcp', 'addin', name);
    const target = resolve(directory, name);
    const info = await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!info) plan.push({ source, target });
    else if (!info.isFile() || !(await readFile(source)).equals(await readFile(target))) {
      throw new Error('已有不同版本的 ' + name + '，请先备份并移走旧文件。');
    }
  }
  for (const { source, target } of plan) await copyFile(source, target, constants.COPYFILE_EXCL);
  return { copied: plan.length };
}
