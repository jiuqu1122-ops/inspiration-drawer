import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it, vi } from 'vitest';
import { getStatsJob, runSessionStats } from '../../src/features/chat/runtime/chatHarnessJobs.ts';

// The history rows and Tauri envelope are fixtures. Everything from the JS feature host's
// stdin to the published DSH services and back through the real UI client is production code.
const packagedNode = resolve('src-tauri/resources/chat-harness/runtime/node.exe');
// Renderer-only installs do not install the separate native host. If a host is present, missing job packages must fail.
const hasHost = existsSync(resolve('src-tauri/harness-host/node_modules/@deepseek-ai/cordis/package.json'));
const runtime = process.platform === 'win32' && existsSync(packagedNode) ? packagedNode : process.execPath;
it.skipIf(!hasHost || (runtime === process.execPath && Number(process.versions.node.split('.')[0]) < 24))('reads two history pages over the product IPC contract, then cancels a second scan with a read outstanding', async () => {
  const dataDir = join(tmpdir(), `drawer-c18-no-writes-${randomUUID()}`);
  const child = spawn(runtime,
    ['--permission', '--allow-fs-read=*', resolve('src-tauri/harness-host/features-host.mjs'), dataDir],
    { stdio: 'pipe', windowsHide: true });
  const pending = new Map();
  let seq = 0, diagnostics = '';
  child.stderr.on('data', chunk => { diagnostics += String(chunk); });
  const closed = new Promise(resolveClose => {
    child.on('error', error => { for (const p of pending.values()) p.reject(error); });
    child.once('close', () => {
      for (const p of pending.values()) p.reject(new Error(`job host closed: ${diagnostics}`));
      resolveClose();
    });
  });
  const output = createInterface({ input: child.stdout });
  output.on('line', line => {
    const frame = JSON.parse(line);
    const p = pending.get(frame.id);
    if (!p) throw new Error('unexpected IPC frame');
    pending.delete(frame.id);
    if (frame.error) p.reject(new Error(frame.error));
    else p.resolve(frame.result);
  });
  let readStarted, finishRead;
  const reading = new Promise(ready => { readStarted = ready; });
  const delayed = new Promise(ready => { finishRead = ready; });
  const frames = [];
  const row = (n, content) => ({ id: `m-${n}`, conversationId: 'A', content,
    status: 'completed', role: 'assistant', createdAt: n, attachments: [], toolCalls: [] });
  const invoke = async (command, args) => {
    if (command === 'chat_list_messages') {
      if (args.options.conversationId === 'B') { readStarted(); await delayed; return { hasMore: false, messages: [] }; }
      if (args.options.beforeId === 'm-2') return { hasMore: false, messages: [row(0, '甲乙'), row(1, '甲乙')] };
      return { hasMore: true, nextBeforeId: 'm-2', nextBeforeCreatedAt: 2, messages: Array.from({ length: 50 }, (_, i) => row(i + 2, '🙂')) };
    }
    if (command !== 'desktop_harness_capability') throw new Error(`unexpected product command: ${command}`);
    const id = String(++seq);
    const line = JSON.stringify({ ...args.request, conversationId: args.conversationId, id });
    frames.push(line);
    return new Promise((res, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('job IPC timed out')); }, 5000);
      pending.set(id, { resolve(value) { clearTimeout(timer); res(value); }, reject(error) { clearTimeout(timer); reject(error); } });
      child.stdin.write(`${line}\n`);
    });
  };
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
  try {
    const a = [];
    const final = await runSessionStats('A', new AbortController().signal, j => a.push(j));
    expect(a.map(j => j.progress)).toEqual(['正在读取本机会话记录', '已统计 50 条消息（1 页）']);
    expect(final.status).toBe('completed');
    expect(final.result).toEqual({ messages: 52, characters: 54, calls: 0, completed: 0, failed: 0, stopped: 0, limited: false });
    expect(await getStatsJob('A')).toEqual(final);
    expect(await getStatsJob('B')).toBeNull();
    await expect(getStatsJob('B', final.id)).rejects.toThrow();
    const controller = new AbortController();
    const b = runSessionStats('B', controller.signal, () => {});
    await Promise.race([reading, b.then(() => { throw new Error('scan ended before reading'); })]);
    controller.abort();
    const stopped = await b;
    expect(stopped.status).toBe('killed');
    expect(await getStatsJob('B', stopped.id)).toEqual(stopped);
    const callsBeforeLateRead = frames.length;
    finishRead(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(frames).toHaveLength(callsBeforeLateRead);
    expect(frames.join('\n')).not.toMatch(/甲乙|🙂|m-2/);
    expect(existsSync(dataDir)).toBe(false);
  } finally {
    finishRead(); vi.unstubAllGlobals(); child.stdin.end();
    const guard = setTimeout(() => child.kill(), 2000);
    try { await closed; } finally { clearTimeout(guard); output.close(); }
  }
}, 10_000);
