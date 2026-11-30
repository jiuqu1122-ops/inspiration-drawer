import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const worker = process.env.DRAWER_DSH_COMPAT_WORKER
  || fileURLToPath(new URL('../../src-tauri/resources/chat-harness/runtime/web-workbench.mjs', import.meta.url));

test('the bundled DSH workbench activates official APIs and requires browser authentication', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(`${tmpdir()}/drawer-dsh-compat-`);
  const child = spawn(process.execPath, ['--expose-internals', worker], {
    cwd: dirname(worker), env: { ...process.env, DSH_HOME: home }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = once(child, 'exit');
  const stdout = createInterface({ input: child.stdout });
  const signal = AbortSignal.timeout(50_000);
  signal.addEventListener('abort', () => child.kill(), { once: true });
  try {
    child.stdin.write('{"models":["fixture-model"]}\n');
    let ready;
    for await (const line of stdout) {
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame.type === 'failed') assert.fail(frame.error);
      if (frame.type === 'ready') { ready = frame; break; }
    }
    assert.ok(ready, 'DSH Web did not start');
    assert.deepEqual(new Set(ready.services), new Set(['session', 'workspace', 'workspaceFiles', 'settings', 'job', 'terminal', 'gateway', 'plugins']));
    const url = new URL(ready.url);
    assert.equal(url.hostname, '127.0.0.1');
    const api = (endpoint, cookie, args = {}) => fetch(`${url.origin}/api/${endpoint}`, {
      method: 'POST', signal, redirect: 'manual',
      body: JSON.stringify({ type: 'client-request', rpcId: 'workbench-fixture', method: endpoint, payload: { args } }),
      headers: { 'content-type': 'application/json', origin: url.origin, ...(cookie && { cookie }) },
    });
    const anonymous = await api('settings/describe');
    assert.equal(anonymous.status, 401);
    await anonymous.body?.cancel();
    const admission = await fetch(url, { signal, redirect: 'manual' });
    assert.equal(admission.status, 303);
    const cookie = admission.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
    assert.ok(cookie, 'Workstation credentials were not issued');
    await admission.body?.cancel();
    const settings = await api('settings/describe', cookie);
    assert.equal(settings.status, 200);
    const settingsResult = await settings.json();
    assert.equal(settingsResult.result.ok, true, JSON.stringify(settingsResult.result.error));
    assert.match(JSON.stringify(settingsResult.result), /"namespaces"\s*:/);
    const sessions = await api('session/list', cookie, { _request: {} });
    assert.equal(sessions.status, 200);
    const sessionResult = await sessions.json();
    assert.equal(sessionResult.result.ok, true, JSON.stringify(sessionResult.result.error));
    assert.match(JSON.stringify(sessionResult.result), /"items":\[\]/);
  } finally {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
