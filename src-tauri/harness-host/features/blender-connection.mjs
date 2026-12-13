// Only the bundled local Blender MCP route is eligible. Discovery, remote
// servers and unrelated tools must never open an application.
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

export function blenderEndpoint(entry, env = process.env) {
  if (entry?.transport !== 'stdio' || entry.enabled === false || typeof entry.command !== 'string') return;
  const command = win32.basename(entry.command).toLowerCase().replace(/\.exe$/, '');
  const args = entry.args ?? [];
  if (!(command === 'blender-mcp' || command === 'blender_mcp'
    || (command === 'uvx' && args[0] === 'blender-mcp')
    || (/^python(w|3)?$/.test(command) && args[0] === '-m' && args[1] === 'blender_mcp'))) return;
  const host = String(entry.env?.BLENDER_HOST ?? env.BLENDER_HOST ?? 'localhost').toLowerCase();
  const port = String(entry.env?.BLENDER_PORT ?? env.BLENDER_PORT ?? '9876');
  if (!['localhost', '127.0.0.1', '::1'].includes(host) || !/^\d{4,5}$/.test(port) || +port < 1024 || +port > 65535) return;
  return { host: host === 'localhost' ? '127.0.0.1' : host, port: +port };
}

const unsent = (text, code = 'MCP_SERVER_UNAVAILABLE') =>
  Object.assign(new Error(text + ' 本次工具尚未执行。'), { code, outcome: 'not_dispatched' });

// This socket carries only a fixed liveness query. The registered MCP tool
// still owns the actual call and executes exactly once, after this gate.
export function pingBlender(endpoint, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const socket = createConnection({ ...endpoint, signal });
    let data = '';
    const finish = state => { socket.destroy(); resolve(state); };
    const timer = setTimeout(() => finish('busy'), 1800);
    socket.on('close', () => { clearTimeout(timer); resolve('busy'); });
    socket.on('error', error => {
      if (signal.aborted) reject(error);
      else finish(error.code === 'ECONNREFUSED' ? 'closed' : 'busy');
    });
    socket.on('connect', () => socket.write('{"type":"ping","params":{}}'));
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      if (data.length > 4096) return finish('unexpected');
      let reply;
      try { reply = JSON.parse(data); } catch { return; }
      if (reply?.status === 'success' && reply.result?.pong === true) return finish('ready');
      // Earlier versions of the Blender adapter predate the ping command.
      if (reply?.status === 'error' && /^Unknown command type: ping$/i.test(reply.message ?? '')) return finish('ready');
      finish('unexpected');
    });
  });
}

async function installedBlender() {
  const script = await readFile(new URL('./blender-locator.ps1', import.meta.url), 'utf8');
  const powershell = win32.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const { stdout } = await promisify(execFile)(powershell,
    ['-NoProfile', '-NonInteractive', '-Command', '$forMcpLaunch=$true;' + script],
    { windowsHide: true, timeout: 12000, maxBuffer: 16384 });
  const path = stdout.trim();
  if (path === 'RUNNING') return 'running';
  return /^[a-z]:\\[^\r\n]*\\blender\.exe$/i.test(path) ? path : null;
}

async function openBlender(executable) {
  const env = { ...process.env };
  for (const key of ['DSH_HOME', 'TMPDIR', 'NODE_OPTIONS']) delete env[key];
  const child = spawn(executable, [], { cwd: win32.dirname(executable), env, detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref();
}

export function createBlenderConnection({ probe = pingBlender, locate = installedBlender, launch = openBlender,
  wait = delay, now = Date.now } = {}) {
  // A single desktop host serves multiple conversations. Serialize the
  // process check + launch, but each caller can cancel its own wait.
  let launchLock = Promise.resolve();
  let lastLaunch = -Infinity;
  function connected() {
    // A later closure is a new cold start, even within the initial grace period.
    lastLaunch = -Infinity;
  }
  return async (endpoint, signal) => {
    const check = () => { if (signal.aborted) throw unsent('已停止等待 Blender。', 'MCP_CANCELLED'); };
    try {
      check();
      let state = await probe(endpoint, signal);
      check();
      if (state === 'ready') return connected();
      if (state === 'closed') {
        const prepare = launchLock.then(async () => {
          check();
          if (now() - lastLaunch < 45000) return;
          const path = await locate();
          check();
          if (path === 'running') return;
          if (!path) throw unsent('未找到已安装的 Blender。便携版请手动打开并启用 MCP for Blender。');
          if (await probe(endpoint, signal) !== 'closed') return;
          check();
          await launch(path);
          lastLaunch = now();
        });
        launchLock = prepare.catch(() => {});
        await prepare;
      }
      const until = now() + (now() - lastLaunch < 45000 ? 45000 : 12000);
      while (state !== 'unexpected' && now() < until) {
        await wait(400, undefined, { signal });
        check();
        state = await probe(endpoint, signal);
        check();
        if (state === 'ready') return connected();
      }
      throw unsent('Blender 插件未就绪。请在 3D 视图按 N，打开 MCP for Blender，确认端口为 '
        + endpoint.port + ' 并点击 Connect to MCP server。');
    } catch (error) {
      check();
      if (error?.outcome === 'not_dispatched') throw error;
      throw unsent('未能自动连接本机 Blender，请检查安装位置和插件状态。');
    }
  };
}

export const ensureBlenderConnection = createBlenderConnection();
