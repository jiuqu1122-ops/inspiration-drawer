import { createHash } from 'node:crypto';
import { Worker, parentPort, workerData } from 'node:worker_threads';

// Limit WASM lifetime to one build. The worker never receives a path, command or script.
if (parentPort && workerData?.direct3dm === true) {
  const { buildDirect3dm } = await import('./rhino-direct-3dm.mjs');
  const { bytes, summary } = await buildDirect3dm(workerData.plan);
  if (bytes.length > 10 * 1024 * 1024) throw new Error('免启动模型超过大小限制');
  parentPort.postMessage({
    summary, base64: Buffer.from(bytes).toString('base64'),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
}

export async function runDirect3dm({ plan }, { signal }) {
  signal?.throwIfAborted();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { direct3dm: true, plan }, execArgv: [], env: {},
  });
  let timer, abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(new Error('已停止免启动建模'));
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => reject(new Error('免启动建模超时')), 45000);
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('免启动建模未返回文件')));
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    await worker.terminate();
  }
}
