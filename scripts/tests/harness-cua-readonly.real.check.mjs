// Opt in on an unlocked Windows x64 host: $env:DRAWER_CUA_READ_SMOKE='1'; node --test <this file>
// No discovery of personal apps, no reading the user's foreground window, no focus/input, no screenshots.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, realpath, rmdir, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { runCuaWorker } from './fixtures/harness-cua-worker.mjs';
import { readCuaPayload } from '../harness-cua-package.mjs';

const { AbortSignal } = globalThis;
const runtime = process.env.DRAWER_CUA_SMOKE_RUNTIME ? resolve(process.env.DRAWER_CUA_SMOKE_RUNTIME)
  : fileURLToPath(new URL('../../src-tauri/resources/chat-harness/runtime/', import.meta.url));
const source = new URL('../../src-tauri/harness-host/local-tools.mjs', import.meta.url);
const fixtureSource = fileURLToPath(new URL('./fixtures/harness-cua-read-window.cs', import.meta.url));
async function removeOwnedFile(file) {
  // The shared native service releases the executable after its 10s idle timeout.
  const deadline = Date.now() + 70_000;
  for (;;) {
    try { await unlink(file); return; }
    catch (e) { if (e.code === 'ENOENT') return; if (!['EBUSY', 'EPERM'].includes(e.code) || Date.now() >= deadline) throw e; await delay(250); }
  }
}

test('real Windows: worker observes an exact background window and describes its actions', {
  skip: process.env.DRAWER_CUA_READ_SMOKE !== '1', timeout: 120_000,
}, async context => {
  assert.equal(process.platform, 'win32'); assert.equal(process.arch, 'x64');
  const temp = await realpath(tmpdir()), stage = await mkdtemp(join(temp, 'drawer-c08-read-'));
  const appId = join(stage, 'C08ReadFixture.exe'), worker = join(stage, 'local-tools.mjs');
  const modules = join(stage, 'node_modules'), features = join(stage, 'features'), cuaDir = join(stage, 'cua');
  const nativeBundle = join(stage, 'windows-native-runtime.mjs');
  let fixture, exit, cuaFiles = [];
  try {
    await mkdir(cuaDir);
    await symlink(join(runtime, 'node_modules'), modules, 'junction');
    await symlink(join(runtime, 'features'), features, 'junction');
    cuaFiles = readCuaPayload(join(runtime, 'cua')).files;
    await Promise.all([copyFile(source, worker), copyFile(join(runtime, 'windows-native-runtime.mjs'), nativeBundle),
      ...cuaFiles.map(async name => {
        const destination = join(cuaDir, name);
        await mkdir(dirname(destination), { recursive: true });
        await copyFile(join(runtime, 'cua', name), destination);
      })]);
    const csc = join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
    const built = spawnSync(csc, ['/nologo', '/target:exe', `/out:${appId}`, '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', fixtureSource], { windowsHide: true, encoding: 'utf8' });
    assert.ifError(built.error); assert.equal(built.status, 0, built.stdout);
    const run = (args, allow = true) => runCuaWorker(join(runtime, 'node.exe'), [worker],
      { type: 'start', tool: 'desktop_control', args }, { allow });
    const caps = await run({ operation: 'get_capabilities' });
    assert.equal(caps.error, undefined); assert.equal(caps.result.sessionLocked, false); assert.equal(caps.result.permissions.accessibility, true);
    fixture = spawn(appId, [], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    exit = once(fixture, 'exit');
    const lines = createInterface({ input: fixture.stdout });
    const [ids] = await once(lines, 'line', { signal: AbortSignal.timeout(6000) }); lines.close();
    assert.match(ids, /^[1-9]\d* [1-9]\d*$/);
    const [windowId, sibling] = ids.split(' '); assert.notEqual(windowId, sibling);
    const windows = await run({ operation: 'list_windows', appId });
    assert.equal(windows.error, undefined);
    assert.equal(windows.result.appId, appId);
    const seen = windows.result.windows;
    assert.ok(seen.length === 2 && seen.some(w => w.windowId === windowId && w.title === 'C08 fixture target') &&
      seen.some(w => w.windowId === sibling && w.title === 'C08 fixture sibling'), 'Expected only the two test-owned windows');
    const observed = await run({ operation: 'observe', appId, windowId });
    assert.equal(observed.error, undefined);
    assert.equal(observed.result.windowId, windowId);
    assert.match(observed.result.tree, /C08 fixture button/);
    assert.match(observed.result.tree, /C08 synthetic value/);
    assert.equal(observed.requests.length, 1);
    const button = /^ *- \[([-\d/]+)\] Button\b/m.exec(observed.result.tree);
    assert.ok(button, 'Expected the button in the selected background window');
    const described = await run({ operation: 'list_actions', appId, windowId, elementId: button[1] });
    assert.equal(described.error, undefined);
    assert.equal(described.result.windowId, windowId);
    assert.ok(described.result.actions.includes('Invoke.Invoke'), 'Expected the button action name');
    const denied = await run({ operation: 'screenshot', appId, windowId }, false);
    assert.match(denied.error, /APP_ACCESS_DENIED/);
    const captured = await run({ operation: 'screenshot', appId, windowId });
    assert.equal(captured.error, undefined);
    assert.equal(captured.result.windowId, windowId);
    assert.equal(captured.result.mimeType, 'image/png');
    assert.ok(Buffer.from(captured.result.data, 'base64').subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')));
  } catch (error) {
    context.diagnostic(String(error));
    throw error;
  } finally {
    if (fixture && fixture.exitCode === null && fixture.signalCode === null) fixture.kill();
    if (exit) await exit;
    assert.equal(dirname(await realpath(stage)), temp);
    // Unlink the junction itself; never recurse into packaged resources or delete any unowned path.
    for (const file of [modules, features, appId, worker, nativeBundle, ...cuaFiles.map(name => join(cuaDir, name)), join(cuaDir, 'dsh-cua-windows.log')]) await removeOwnedFile(file);
    const dependencyDirectories = [...new Set(cuaFiles.map(name => dirname(join(cuaDir, name))))]
      .filter(directory => directory !== cuaDir).sort((a, b) => b.length - a.length);
    for (const directory of dependencyDirectories) await rmdir(directory);
    await rmdir(cuaDir); await rmdir(stage);
  }
});
