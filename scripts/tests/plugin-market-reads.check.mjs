import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createMarketReadQueue, marketDefaults, upgradeMarketTimeout } from '../../src-tauri/harness-host/features/plugin-market-reads.mjs';

const host = fileURLToPath(new URL('../../src-tauri/harness-host/capabilities.mjs', import.meta.url));
const yaml = createRequire(host)('yaml');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function waitFor(predicate) {
  const deadline = Date.now() + 5_000;
  while (!predicate()) { assert.ok(Date.now() < deadline, 'fixture request did not reach the SDK HTTP reader'); await new Promise(resolve => setTimeout(resolve, 10)); }
}

test('public reads have two slots, bounded waiting, cancellation and EOF drain', async () => {
  const queue = createMarketReadQueue({ parallel: 2, maxQueued: 1, waitMs: 25 });
  const first = deferred(); const second = deferred();
  const a = queue.run(() => first.promise); const b = queue.run(() => second.promise);
  const cancel = new AbortController(); let ran = false;
  const waiting = queue.run(() => { ran = true; }, { signal: cancel.signal });
  await assert.rejects(queue.run(() => {}), { code: 'PLUGIN_MARKET_BUSY' });
  cancel.abort(new Error('cancel fixture'));
  await assert.rejects(waiting, /cancel fixture/);
  await assert.rejects(queue.run(() => { ran = true; }), { code: 'PLUGIN_MARKET_QUEUE_TIMEOUT' });
  const closed = queue.run(() => { ran = true; });
  queue.close();
  await assert.rejects(closed, { code: 'PLUGIN_MARKET_CLOSED' });
  await assert.rejects(queue.run(() => {}), { code: 'PLUGIN_MARKET_CLOSED' });
  assert.equal(ran, false);
  let drained = false; const drain = queue.drain().then(() => { drained = true; });
  first.resolve('a'); await a; await tick(); assert.equal(drained, false);
  second.resolve('b'); assert.equal(await b, 'b'); await drain;
});

test('cancelled active read keeps its slot until the SDK operation actually settles', async () => {
  const queue = createMarketReadQueue({ parallel: 1 }); const work = deferred();
  const cancel = new AbortController();
  const active = queue.run(() => work.promise, { signal: cancel.signal }); await tick();
  cancel.abort(new Error('stop waiting')); await assert.rejects(active, /stop waiting/);
  let began = false; const next = queue.run(() => { began = true; });
  await tick(); assert.equal(began, false);
  work.resolve(); await next; assert.equal(began, true); queue.close(); await queue.drain();
});

test('ordinary SDK config upgrade keeps sources, custom capacity and custom timeouts', async () => {
  for (const timeout of [undefined, 15_000, 60_000, 8_000]) {
    const config = { indexes: ['https://source.example/index.json'], maxBytes: 99_000_000, ...(timeout === undefined ? {} : { fetchTimeoutMs: timeout }) };
    const entry = { options: { id: 'drawer-discover', name: '@deepseek-ai/dsh-plugin-market', config } };
    let edits = 0;
    const editor = { entries: () => [entry], edit: async (row, change) => { edits++; row.options.config = change(row.options.config); } };
    await upgradeMarketTimeout({ get: name => name === 'pluginMarket' ? {} : editor });
    assert.equal(edits, timeout === undefined || timeout === 15_000 ? 1 : 0);
    assert.equal(entry.options.config.fetchTimeoutMs, timeout === undefined || timeout === 15_000 ? 45_000 : timeout);
    assert.deepEqual(entry.options.config.indexes, config.indexes); assert.equal(entry.options.config.maxBytes, 99_000_000);
  }
  assert.equal(marketDefaults.maxBytes, 16 * 1024 * 1024);
});

test('actual host routing keeps writes serial while market reads use their separate slots', async () => {
  const source = await readFile(host, 'utf8');
  const code = source.slice(source.indexOf('let management = Promise.resolve();'), source.indexOf("input.on('close'"));
  const input = new EventEmitter(); const remote = deferred(); const write = deferred(); const starts = []; const replies = [];
  vm.runInNewContext(code, { input, createMarketReadQueue, isRecord: value => value && typeof value === 'object',
    reply: (id, payload) => replies.push({ id, ...payload }),
    operate: async request => { starts.push(request.operation); if (request.operation === 'plugin_market_search') await remote.promise;
      if (request.operation === 'plugin_enable') await write.promise; return request.operation; },
  });
  for (const [id, operation] of [['r', 'plugin_market_search'], ['w1', 'plugin_enable'], ['w2', 'bundle_enable']]) {
    input.emit('line', JSON.stringify({ id, operation }));
  }
  await tick(); assert.deepEqual(starts, ['plugin_market_search', 'plugin_enable']);
  write.resolve(); await tick(); assert.deepEqual(starts, ['plugin_market_search', 'plugin_enable', 'bundle_enable']);
  assert.deepEqual(replies.map(row => row.id), ['w1', 'w2']);
  remote.resolve(); await tick(); assert.deepEqual(replies.map(row => row.id), ['w1', 'w2', 'r']);
});

async function launch(directory) {
  const child = spawn(process.execPath, ['--expose-internals', host, directory], { env: { ...process.env, DSH_HOME: directory }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const exited = once(child, 'exit'); const pending = new Map(); let seq = 0; let diagnostics = '';
  child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-16_000); });
  createInterface({ input: child.stdout }).on('line', line => {
    let reply; try { reply = JSON.parse(line); } catch { return; }
    const entry = pending.get(reply.id); if (!entry) return;
    pending.delete(reply.id); clearTimeout(entry.timer);
    if (reply.error) entry.reject(new Error(reply.error)); else entry.resolve(reply.result);
  });
  child.on('exit', () => { for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error(diagnostics || 'host exited')); } pending.clear(); });
  return { child, exited, call(operation, args = {}) {
    const id = String(++seq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timeout: ${operation}\n${diagnostics}`)); }, 30_000);
      pending.set(id, { resolve, reject, timer }); child.stdin.write(JSON.stringify({ id, operation, ...args }) + '\n');
    });
  }, async close() { if (child.exitCode !== null) return; child.stdin.end(); await exited; } };
}

test('actual SDK slow reads do not block local catalog/list, respect two slots, and close on EOF', { timeout: 45_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-market-isolation-')); let runtime;
  const waiting = []; const observed = [];
  const server = createServer((request, response) => {
    observed.push(request.url);
    if (request.url === '/large.json') return response.writeHead(200, { 'content-type': 'application/json', 'content-length': 17 * 1024 * 1024 }).end('{}');
    waiting.push(response);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); server.close(); await runtime?.close(); await rm(directory, { recursive: true, force: true }); });
  runtime = await launch(directory);
  await runtime.call('plugin_market_enable', { enabled: true });
  const base = `http://127.0.0.1:${server.address().port}`;
  const urls = [...[1, 2, 3].map(i => `${base}/${i}.json`), `${base}/large.json`];
  await runtime.call('plugin_market_sources', { urls });
  const row = yaml.parse(await readFile(join(directory, 'profile', 'cordis.patch.yml'), 'utf8')).flatMap(patch => patch.insert ?? []).find(row => row.id === 'drawer-discover');
  assert.equal(row.config.fetchTimeoutMs, 45_000); assert.equal(row.config.maxBytes, 16 * 1024 * 1024);
  const first = runtime.call('plugin_market_search', { url: urls[0] });
  const second = runtime.call('plugin_market_search', { url: urls[1] });
  const third = runtime.call('plugin_market_search', { url: urls[2] });
  await waitFor(() => observed.length >= 2);
  const started = Date.now();
  assert.equal(await runtime.call('plugin_ui_catalog'), null);
  assert.ok(Array.isArray((await runtime.call('plugin_list')).bundles));
  assert.ok(Date.now() - started < 1500, 'local state must not wait for the remote request');
  assert.equal(observed.length, 2);
  const index = JSON.stringify({ format: 1, title: 'Isolated fixture', plugins: [] });
  waiting[1].writeHead(200, { 'content-type': 'application/json' }).end(index);
  assert.equal((await second).total, 0);
  await waitFor(() => observed.length >= 3);
  waiting[2].writeHead(200, { 'content-type': 'application/json' }).end(index); await third;
  await assert.rejects(runtime.call('plugin_market_search', { url: urls[3] }), /body exceeds 16777216 bytes/);
  // A normal EOF must dispose the SDK service and abort the remaining HTTP read.
  const failed = assert.rejects(first, /disposed|abort|closed|stopped/i);
  await Promise.race([runtime.close(), new Promise((_, reject) => setTimeout(() => reject(new Error('EOF did not drain host')), 5000).unref())]);
  await failed;
});

test('existing SDK profile upgrades only the old timeout and leaves custom capacity/source intact', { timeout: 45_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-market-upgrade-')); let runtime = await launch(directory);
  t.after(async () => { await runtime.close(); await rm(directory, { recursive: true, force: true }); });
  await runtime.call('plugin_market_enable', { enabled: true }); await runtime.close();
  const path = join(directory, 'profile', 'cordis.patch.yml');
  const patches = yaml.parse(await readFile(path, 'utf8'));
  const row = patches.flatMap(patch => patch.insert ?? []).find(row => row.id === 'drawer-discover');
  row.config = { indexes: ['https://unchanged.example/index.json'], fetchTimeoutMs: 15_000, maxBytes: 99_000_000 };
  await writeFile(path, yaml.stringify(patches)); runtime = await launch(directory);
  assert.deepEqual((await runtime.call('plugin_market_status')).indexes.map(row => row.url), row.config.indexes);
  const upgraded = yaml.parse(await readFile(path, 'utf8')).findLast(patch => patch.id === 'drawer-discover' && patch.config)?.config;
  assert.equal(upgraded.fetchTimeoutMs, 45_000); assert.equal(upgraded.maxBytes, 99_000_000); assert.deepEqual(upgraded.indexes, row.config.indexes);
  await runtime.close();
  const custom = yaml.parse(await readFile(path, 'utf8'));
  custom.findLast(patch => patch.id === 'drawer-discover' && patch.config).config.fetchTimeoutMs = 60_000;
  const customText = yaml.stringify(custom); await writeFile(path, customText); runtime = await launch(directory);
  await runtime.call('plugin_market_status'); assert.equal(await readFile(path, 'utf8'), customText);
});

test('catalog publisher aborts a hanging idempotent POST and retries the same report', async () => {
  const source = await readFile(new URL('../../src-tauri/harness-host/plugin-panel-client/client.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('      let entries = [];'), source.indexOf('      const select = event =>'));
  const callbacks = []; const calls = []; let timeout; let publish;
  vm.runInNewContext(code + '\n testPublish(publish);', {
    ctx: { slots: { entries: kind => kind === 'main' ? [{ options: { key: 'fixture' } }] : [{ options: { id: 'fixture', label: 'Fixture' } }] }, layout: { panelInfo: { getSnapshot: () => ({ activePanelId: 'fixture' }) } } },
    themes: [], AbortController, queueMicrotask: callback => callbacks.push(callback),
    setTimeout: callback => { timeout = callback; return 1; }, clearTimeout() {}, testPublish: value => { publish = value; },
    fetch: (_url, options) => {
      calls.push(options);
      if (calls.length === 1) return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('timeout'))));
      return Promise.resolve({ ok: true });
    },
  });
  publish(); const first = callbacks.shift()(); publish(); assert.equal(callbacks.length, 0);
  timeout(); await first;
  publish(); await callbacks.shift()(); assert.equal(calls.length, 2); assert.equal(calls[0].body, calls[1].body);
  publish(); await callbacks.shift()(); assert.equal(calls.length, 2, 'successful state is not republished');
});
