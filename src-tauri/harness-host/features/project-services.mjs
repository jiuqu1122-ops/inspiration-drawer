import { createConnection } from 'node:net';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_SERVICES = 8;
const MAX_LOG_BYTES = 48_000;
const LOOPBACK = '127.0.0.1';
const live = row => ['starting', 'running', 'ready', 'stopping'].includes(row.status);

function loopbackReady(port) {
  return new Promise(resolve => {
    const socket = createConnection({ host: LOOPBACK, port });
    const finish = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(250, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export function createProjectServices() {
  const jobs = new Map();
  const snapshot = ({ id, label, port, status, outcome, error }) => ({ id, label, port, status, outcome, error });
  async function stop(row) {
    if (!live(row)) return;
    row.status = 'stopping';
    row.handle.terminate();
    await row.settled;
  }
  async function operate(ctx, request) {
    const { operation, conversationId, root, serviceId } = request;
    if (operation === 'service_list') {
      return [...jobs.values()].filter(row => row.conversationId === conversationId && row.root === root).map(snapshot);
    }
    if (operation === 'service_start') {
      const { argv, port, directory = '.' } = request;
      if (!Array.isArray(argv) || argv.length < 1 || argv.length > 32
        || argv.some(arg => typeof arg !== 'string' || arg.length > 4096 || /\0/u.test(arg)) || !argv[0].trim()
        || typeof directory !== 'string' || isAbsolute(directory) || !Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new Error('请选择项目目录、启动程序和本地服务端口。');
      }
      const canonicalRoot = await realpath(root);
      const cwd = await realpath(resolve(canonicalRoot, directory));
      const location = relative(canonicalRoot, cwd);
      if (isAbsolute(location) || location === '..' || location.startsWith('..' + sep)) throw new Error('服务目录在项目之外。');
      if ([...jobs.values()].some(row => live(row) && row.port === port) || await loopbackReady(port)) throw new Error('该本地端口已被占用。');
      if ([...jobs.values()].filter(live).length >= MAX_SERVICES) throw new Error('运行中的项目服务已达上限。');
      for (const [id, row] of jobs) {
        if (jobs.size < MAX_SERVICES * 3) break;
        if (!live(row)) jobs.delete(id);
      }
      const executable = await ctx.subprocess.resolveExecutable(argv[0], undefined, AbortSignal.timeout(2000));
      const handle = ctx.subprocess.spawn({ argv: [executable, ...argv.slice(1)], cwd,
        stdio: { stdin: 'ignore', stdout: { maxBytes: MAX_LOG_BYTES }, stderr: { maxBytes: MAX_LOG_BYTES } }, graceMs: 1500 });
      const row = { id: randomUUID(), label: argv[0], conversationId, root, port, status: 'starting', handle };
      jobs.set(row.id, row);
      row.settled = (async () => {
        try {
          row.outcome = await handle.done;
          if (!await handle.waitForExit(AbortSignal.timeout(1500))) {
            handle.terminate();
            if (!await handle.waitForExit(AbortSignal.timeout(3000))) throw new Error('未确认服务进程完全退出。');
          }
          row.status = row.status === 'stopping' ? 'stopped' : row.outcome.exitCode === 0 ? 'exited' : 'failed';
        } catch (error) {
          row.error = String(error?.message || error);
          row.status = 'failed';
        }
      })();
      return snapshot(row);
    }
    const row = jobs.get(serviceId);
    if (!row || row.conversationId !== conversationId || (operation !== 'service_stop' && row.root !== root)) throw new Error('当前会话没有这项服务。');
    if (operation === 'service_stop') {
      await stop(row);
      return snapshot(row);
    }
    if (operation !== 'service_poll') throw new Error('未知的项目服务操作。');
    if (row.status === 'starting' || row.status === 'running') {
      const ready = await loopbackReady(row.port);
      if (row.status === 'starting' || row.status === 'running') row.status = ready ? 'ready' : 'running';
    }
    const tail = (channel, offset) => row.handle.collected[channel].readFrom(Number.isSafeInteger(offset) && offset >= 0 ? offset : 0);
    const stdout = tail('stdout', request.stdoutOffset), stderr = tail('stderr', request.stderrOffset);
    return { ...snapshot(row), stdout, stderr };
  }
  return { operate, close: () => Promise.allSettled([...jobs.values()].map(stop)) };
}
