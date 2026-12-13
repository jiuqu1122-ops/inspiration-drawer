import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';

const proxies = new Map();
function proxySettings(url) {
  if (process.env.HTTPS_PROXY || process.env.HTTP_PROXY) return process.env;
  if (process.platform !== 'win32') return;
  const origin = new URL(url).origin;
  if (!proxies.has(origin)) {
    const query = [
      '$uri = [Uri]$env:DRAWER_DOWNLOAD_ORIGIN',
      '$proxy = [Net.WebRequest]::GetSystemWebProxy()',
      'if (!$proxy.IsBypassed($uri)) { $proxy.GetProxy($uri).GetLeftPart([UriPartial]::Authority) }',
    ].join('; ');
    const proxy = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], {
      encoding: 'utf8', windowsHide: true, timeout: 15_000, env: { ...process.env, DRAWER_DOWNLOAD_ORIGIN: origin },
    }).trim();
    proxies.set(origin, proxy ? { HTTPS_PROXY: proxy, NO_PROXY: process.env.NO_PROXY } : undefined);
  }
  return proxies.get(origin);
}

// Native fetch captures its dispatcher synchronously. Restore it before yielding
// so concurrent wheel downloads cannot change each other's proxy settings.
function fetchAsset(url, signal) {
  const settings = proxySettings(url);
  const restore = settings && http.setGlobalProxyFromEnv?.(settings);
  try { return fetch(url, { signal }); }
  finally { restore?.(); }
}

// Share a total time budget across attempts. A stalled transfer should leave
// time for another attempt, while a slow but progressing transfer can finish.
export async function downloadRuntimeAsset({ url, sha256, bytes }, cache, timeoutMs, idleMs = 45_000) {
  if (!url.startsWith('https://') || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid runtime asset');
  const destination = join(cache, sha256);
  const maxSize = bytes ?? 512 * 1024 * 1024;
  const deadline = AbortSignal.timeout(timeoutMs);
  for (let attempt = 1; ; attempt++) {
    const pending = join(cache, `.${randomUUID()}`);
    const stall = new AbortController();
    const signal = AbortSignal.any([deadline, stall.signal]);
    const timer = setTimeout(() => stall.abort(), idleMs);
    let status;
    try {
      const response = await fetchAsset(url, signal);
      status = response.status;
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`Runtime download returned HTTP ${status}`);
      }
      const digest = createHash('sha256');
      let received = 0;
      await pipeline(response.body, async function* (source) {
        for await (const chunk of source) {
          timer.refresh();
          received += chunk.length;
          if (received > maxSize) throw new Error('Runtime asset exceeds download limit');
          digest.update(chunk);
          yield chunk;
        }
      }, createWriteStream(pending, { flags: 'wx' }), { signal });
      clearTimeout(timer);
      if ((bytes !== undefined && received !== bytes) || digest.digest('hex') !== sha256) {
        throw new Error('Runtime download checksum mismatch');
      }
      await rename(pending, destination);
      return destination;
    } catch (error) {
      const retry = stall.signal.aborted || status === 408 || status === 429 || status >= 500
        || ['UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(error.cause?.code);
      if (!retry || deadline.aborted || attempt >= 3) {
        throw new Error(`Could not download ${new URL(url).hostname} asset ${sha256} after ${attempt} attempt(s)`, { cause: error });
      }
    } finally {
      clearTimeout(timer);
      await rm(pending, { force: true });
    }
    await delay(500 * attempt, undefined, { signal: deadline });
  }
}
