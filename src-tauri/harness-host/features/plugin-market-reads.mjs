export const marketDefaults = Object.freeze({ fetchTimeoutMs: 45_000, maxBytes: 16 * 1024 * 1024 });

// Ordinary SDK config fields require ConfigEditor; Settings only edits volatile fields.
export async function upgradeMarketTimeout(ctx) {
  if (!ctx.get('pluginMarket')) return;
  const editor = ctx.get('configEditor');
  const entry = editor?.entries().find(row => row.options.id === 'drawer-discover'
    && row.options.name === '@deepseek-ai/dsh-plugin-market');
  if (!entry) return;
  const timeout = entry.options.config?.fetchTimeoutMs;
  if (timeout !== undefined && timeout !== 15_000) return;
  await editor.edit(entry, current => ({ ...current, fetchTimeoutMs: marketDefaults.fetchTimeoutMs }));
}

// Slow public reads must not occupy the profile/HMR mutation queue. A timed-out
// waiter is removed, and an aborted active read retains its slot until it settles.
export function createMarketReadQueue({ parallel = 2, maxQueued = 8, waitMs = 8_000 } = {}) {
  let closed = false;
  const active = new Set();
  const queued = [];
  const error = (code, message) => Object.assign(new Error(message), { code });
  const closedError = () => error('PLUGIN_MARKET_CLOSED', '插件目录读取已停止。');
  function pump() {
    while (!closed && active.size < parallel && queued.length) {
      const item = queued.shift();
      item.started = true;
      item.clearWait();
      const work = Promise.resolve().then(item.task);
      active.add(work);
      work.then(item.resolve, item.reject).finally(() => { item.cleanup(); active.delete(work); pump(); });
    }
  }
  return {
    run(task, { signal } = {}) {
      if (closed) return Promise.reject(closedError());
      if (signal?.aborted) return Promise.reject(signal.reason ?? closedError());
      if (active.size >= parallel && queued.length >= maxQueued) {
        return Promise.reject(error('PLUGIN_MARKET_BUSY', '插件目录读取请求过多，请稍后重试。'));
      }
      return new Promise((resolve, reject) => {
        let timer;
        const abort = () => {
          const index = queued.indexOf(item);
          if (index >= 0) queued.splice(index, 1);
          else if (!item.started) return;
          item.cleanup(); reject(signal.reason ?? closedError());
        };
        const item = { task, resolve, reject, started: false, clearWait() { clearTimeout(timer); },
          cleanup() { clearTimeout(timer); signal?.removeEventListener('abort', abort); } };
        queued.push(item);
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => {
          const index = queued.indexOf(item);
          if (index < 0) return;
          queued.splice(index, 1); item.cleanup();
          reject(error('PLUGIN_MARKET_QUEUE_TIMEOUT', '插件目录读取排队超时，请重试。'));
        }, waitMs);
        pump();
      });
    },
    close() {
      closed = true;
      for (const item of queued.splice(0)) { item.cleanup(); item.reject(closedError()); }
    },
    async drain() { await Promise.allSettled([...active]); },
  };
}
