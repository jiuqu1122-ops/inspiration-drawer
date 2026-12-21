import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import { bridgeReply, keyshotDiagnostic } from './mcp-diagnostics.mjs';

const scripts = ['MCP start.py', 'MCP stop.py'];
const localScriptName = 'MCP Files.py';
const alongsideFiles = 'MCP Files - Drawer.py';
const originalFilesHash = 'd4ad4b5d6393813310f38a664af6ea6efb05d42dc5474cbfee333b3171a23a09';
const legacyStartHash = '495978dad5ebed59be1b0f874f3903d312712e81fce11397e562443ce80b5071';
const alternateStart = 'MCP start - Drawer';
const options = { mode: 0o600, dirMode: 0o700 };
const regular = async path => (await lstat(path).catch(() => undefined))?.isFile() === true;
export async function keyshotEntry(runtime) {
  const command = join(runtime, 'primary-runtime', 'dependencies', 'python', 'python.exe');
  const launcher = join(runtime, 'ks', 'launch.py');
  if (!await regular(command) || !await regular(launcher) || !await regular(join(runtime, 'ks', 'keyshotmcp', 'server.py'))) return;
  return { transport: 'stdio', command, args: ['-I', '-B', '-S', launcher] };
}

// The name, launcher suffix and upgrade marker are not proof of which program
// is running. Check both the user's saved entry and the SDK's effective one.
export async function isPresetKeyshot(runtime, overlay, manager, { allowDisabled = false } = {}) {
  const preset = await keyshotEntry(runtime);
  if (!preset) return false;
  const rows = JSON.parse(await readFile(overlay, 'utf8'));
  if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.id !== 'mcp-manager') return false;
  const saved = rows[0]?.config?.servers?.keyshot;
  const enabled = saved?.enabled !== false;
  if (!enabled && !allowDisabled) return false;
  if (!isDeepStrictEqual(saved, preset) && !isDeepStrictEqual(saved, { ...preset, enabled })) return false;
  const current = manager.config.servers.get().keyshot;
  if (!current || current.enabled !== enabled || current.transport !== preset.transport
      || current.command !== preset.command || !isDeepStrictEqual(current.args, preset.args)) return false;
  const defaults = { ...preset, enabled, env: {}, cwd: '', url: '', headers: {}, startupTimeoutMs: 30_000, toolLoading: 'eager' };
  return Object.entries(current).every(([key, value]) => value === undefined
    || (Object.hasOwn(defaults, key) && isDeepStrictEqual(value, defaults[key])));
}

const statusTool = 'mcp__keyshot__keyshot_status';
const sceneTool = 'mcp__keyshot__get_scene_info';

function hasSceneInfo(scene) {
  // The bridge forwards lux.getSceneInfo(). An untitled scene may have an
  // empty file name and no objects; these are legitimate successful reads.
  return typeof scene?.file === 'string' || typeof scene?.name === 'string'
    || ['render_width', 'render_height', 'objects', 'triangles'].some(field =>
      Number.isSafeInteger(scene?.[field]) && scene[field] >= 0);
}

// Only the explicit settings request may run these two argument-free reads.
// Reuse the live instance so an extra process cannot contend for the bridge.
export async function probePresetKeyshot(request, runtime, overlay, manager, lookup) {
  if (request.name !== 'keyshot' || request.verifyApplication !== true || request.operation !== 'mcp_probe'
      || Object.keys(request).some(key => !['id', 'operation', 'name', 'verifyApplication'].includes(key))) {
    throw new Error('仅支持测试预置 KeyShot 的应用与场景连接。');
  }
  const report = { ok: false, application: false, scene: false };
  const current = () => manager.list().find(row => row.name === 'keyshot' && row.configured === true)?.status;
  const trusted = () => isPresetKeyshot(runtime, overlay, manager).catch(() => false);
  const unverified = '未能核实已启用的预置 KeyShot 配置，请刷新设置。';
  if (!await trusted()) return { ...report, message: unverified };
  if (current()?.state === 'connecting') {
    for await (const rows of manager.watch(AbortSignal.timeout(6_000))) {
      if (!rows.some(row => row.name === 'keyshot' && row.status.state === 'connecting')) break;
    }
  }
  if (current()?.state !== 'connected') return { ...report, message: '请先连接预置 KeyShot MCP 服务。' };
  report.ok = true;
  for (const name of [statusTool, sceneTool]) {
    if (!await trusted()) return { ...report, message: unverified };
    const tool = current()?.state === 'connected' && lookup(name);
    if (!tool || tool.name !== name) return { ...report, message: '未找到对应的只读工具，请检查 MCP 服务连接。' };
    const signal = AbortSignal.timeout(13_000);
    try {
      const data = bridgeReply(await tool.execute({}, { signal }));
      signal.throwIfAborted();
      if (name === statusTool) {
        if (data?.lux !== true) return { ...report, message: '未收到有效的 KeyShot 应用状态，请检查连接脚本。' };
        report.application = true;
        if (data.transport === 'user-files-v2') report.localFiles = true;
      } else {
        if (!hasSceneInfo(data)) return { ...report, message: '未收到有效的 KeyShot 场景信息。' };
        report.scene = true;
      }
    } catch (error) {
      const message = signal.aborted ? '只读测试超时，请检查 KeyShot 是否正在处理其他任务。'
        : keyshotDiagnostic(error, error?.code) ?? '只读测试未收到有效回执，请检查 KeyShot 脚本控制台。';
      return { ...report, message };
    }
  }
  return report;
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

const existingScript = path => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });

export async function hasLocalKeyshotScript(runtime) {
  const info = await existingScript(join(runtime, 'ks', 'keyshotmcp', 'addin', localScriptName));
  if (!info) return false;
  if (!info.isFile() || info.size === 0) throw new Error('预置 KeyShot 本机连接脚本无效，请检查安装包。');
  return true;
}

// The user chooses the KeyShot Scripts folder. Do not replace their scripts.
export async function installKeyshotScripts(runtime, directory) {
  if (!await keyshotEntry(runtime)) throw new Error('缺少预置 KeyShot MCP，请检查安装包。');
  if (typeof directory !== 'string' || !isAbsolute(directory) || basename(directory).toLowerCase() !== 'scripts'
      || !(await lstat(directory)).isDirectory() || basename(await realpath(directory)).toLowerCase() !== 'scripts') {
    throw new Error('请选择 KeyShot 资源目录内的 Scripts 文件夹。');
  }
  const plan = [];
  let alongside = false;
  let retainedFiles;
  let retainedStart = false;
  const localScript = await hasLocalKeyshotScript(runtime);
  for (const name of localScript ? [...scripts, localScriptName] : scripts) {
    const source = join(runtime, 'ks', 'keyshotmcp', 'addin', name);
    const bundled = await readFile(source);
    let destination = name;
    for (;;) {
      const target = resolve(directory, destination);
      const info = await existingScript(target);
      if (!info) { plan.push({ source, target }); break; }
      // Files imports the reviewed 1.1.1 start script without starting TCP.
      // Retain the user's files and never launch or overwrite a custom script.
      if (localScript && info.isFile() && destination !== alongsideFiles) {
        if (destination === 'MCP start.py') {
          const current = info.size <= 1_048_576 ? await readFile(target) : undefined;
          if ((!current || (!bundled.equals(current) && createHash('sha256').update(current).digest('hex') !== legacyStartHash))
              && !await existingScript(resolve(directory, localScriptName))) {
            throw new Error('现有 MCP start.py 版本与文件连接不兼容。请保留备份并使用 1.1.1 原版或预置脚本。');
          }
          retainedStart = true;
        }
        if (destination === localScriptName) {
          const current = info.size <= Math.max(bundled.length, 1_048_576) ? await readFile(target) : undefined;
          if (!current || !bundled.equals(current)) {
            retainedFiles = current && createHash('sha256').update(current).digest('hex') === originalFilesHash ? 'original' : 'custom';
            if (retainedFiles === 'original') {
              destination = alongsideFiles;
              continue;
            }
          }
        }
        break;
      }
      if (info.isFile() && info.size <= Math.max(bundled.length, 1_048_576)) {
        const current = await readFile(target);
        if (bundled.equals(current)) break;
        if (destination === 'MCP start.py' && createHash('sha256').update(current).digest('hex') === legacyStartHash) {
          alongside = true;
          destination = alternateStart + '.py';
          continue;
        }
      }
      throw new Error('已有不同版本的 ' + destination + '，请先备份并移走旧文件。');
    }
  }
  for (const { source, target } of plan) await copyFile(source, target, constants.COPYFILE_EXCL);
  return { copied: plan.length, ...(alongside && { startScript: alternateStart }), ...(localScript && { localScript }),
    ...(retainedFiles && { retainedFiles }), ...(retainedStart && { retainedStart }) };
}
