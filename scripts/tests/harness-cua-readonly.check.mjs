import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCuaWorker } from './fixtures/harness-cua-worker.mjs';

const worker = fileURLToPath(new URL('../../src-tauri/harness-host/local-tools.mjs', import.meta.url));
const preload = new URL('./fixtures/harness-cua-read-stub.mjs', import.meta.url).href;
const appId = 'fixture', windowId = '9007199254740993', elementId = '42/-10/2';
const target = { appHandle: 'private-handle', windowId };
const caps = ['getCapabilities', {}], get = ['getApp', { selector: appId }];
const state = ['getState', { ...target, maxElements: 2000, maxDepth: 25 }];
const actions = ['listActions', { ...target, snapshotId: 'private-snapshot', elementId }];

function run(operation, args = {}, mode = '', allow = true, duplicate = false) {
  return runCuaWorker(process.execPath, ['--import', preload, worker], {
    type: 'start', tool: 'desktop_control', args: { operation, appId, windowId, ...args },
  }, { env: { ...process.env, DRAWER_READ_FIXTURE: mode }, allow, duplicate });
}

test('discovery reports supported capabilities and native app selectors; window discovery first needs consent', async () => {
  const capabilityReply = await run('get_capabilities', {}, 'lock-unknown');
  assert.deepEqual(capabilityReply.result, { platform: 'windows', sessionLocked: null, permissions: { accessibility: true, screenRecording: true } });
  assert.deepEqual((await run('list_apps')).result.apps, [
    { id: appId, name: 'Fixture', isRunning: true }, { id: 'stopped', name: 'Stopped', isRunning: false },
  ]);
  const { calls, requests, result } = await run('list_windows');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].id, 'a'.repeat(64));
  assert.deepEqual(calls, [caps, caps, get, ['listWindows', { appHandle: target.appHandle }]]);
  assert.deepEqual(result.windows.map(window => window.windowId), [windowId, '9007199254740992']);
  assert.doesNotMatch(JSON.stringify(result), /CACHE-ONLY|NOT-FOR-CHAT|appHandle/);
});

test('authorized reads return native control labels and values, including in the background', async () => {
  for (const mode of ['background', 'native-other', 'native-unknown']) {
    const observed = await run('observe', {}, mode, true, true);
    assert.deepEqual(observed.calls, [caps, caps, get, state]);
    assert.equal(observed.result.windowId, windowId);
    assert.match(observed.result.tree, /Document selectionWritable=true/);
    assert.match(observed.result.tree, /"not a label to disclose"/);
    const described = await run('list_actions', { elementId }, mode);
    assert.deepEqual(described.calls, [caps, caps, get, state, actions]);
    assert.ok(described.result.actions.includes('Invoke.Invoke'));
  }
  const extended = await run('observe', { maxElements: 4000, maxDepth: 50, details: true }, 'large');
  assert.deepEqual(extended.calls[3][1], { ...target, maxElements: 4000, maxDepth: 50, details: true });
  assert.equal(extended.result.tree.split('\n').length, 128);
});

test('a denied application never reaches state, action or screenshot capture', async () => {
  for (const op of ['observe', 'list_actions', 'screenshot']) {
    const reply = await run(op, { elementId }, '', false);
    assert.match(reply.error, /APP_ACCESS_DENIED/);
    assert.equal(reply.result, undefined);
    assert.deepEqual(reply.calls, [caps, caps, get]);
  }
});

test('rejects substituted identities, missing permission and invalid snapshots', async () => {
  for (const [mode, code, calls] of [
    ['locked', 'SESSION_LOCKED', [caps]], ['lock-unknown', 'SESSION_LOCKED', [caps]], ['denied', 'PERMISSION_DENIED', [caps]],
    ['locked-after-check', 'SESSION_LOCKED', [caps, caps]], ['denied-after-check', 'PERMISSION_DENIED', [caps, caps]],
    ['stopped', 'APP_NOT_RUNNING', [caps, caps, get]],
    ['wrong-app', 'NATIVE_PROTOCOL', [caps, caps, get, state]], ['wrong-window', 'NATIVE_PROTOCOL', [caps, caps, get, state]],
    ['no-snapshot', 'NATIVE_PROTOCOL', [caps, caps, get, state]], ['timeout', 'NATIVE_TIMEOUT', [caps, caps, get, state]],
  ]) {
    const reply = await run('list_actions', { elementId }, mode);
    assert.match(reply.error, new RegExp(code), mode);
    assert.doesNotMatch(reply.error, /SECRET|private-|SIBLING/);
    assert.equal(reply.result, undefined);
    assert.deepEqual(reply.calls, calls, mode);
  }
});

test('cleanup failures withhold content, retain the operation refusal and never retry observation or input', async () => {
  const cleanup = await run('observe', {}, 'cleanup');
  const timeout = await run('observe', {}, 'both-cleanups');
  const denied = await run('observe', {}, 'cleanup', false);
  const click = await run('click', { x: 3, y: 4 }, 'cleanup');
  for (const reply of [cleanup, timeout, denied, click]) {
    assert.match(reply.error, /NATIVE_CLEANUP/);
    assert.doesNotMatch(reply.error, /private|SECRET|TITLE|SIBLING/);
    assert.equal(reply.result, undefined);
  }
  assert.match(cleanup.error, /重新列出目标窗口/);
  assert.match(timeout.error, /NATIVE_TIMEOUT/);
  assert.deepEqual(timeout.calls, [caps, caps, get, state, ['disposeClient', {}], ['disposeRuntime', {}]]);
  assert.match(denied.error, /APP_ACCESS_DENIED/);
  assert.deepEqual(denied.calls, [caps, caps, get, ['disposeClient', {}]]);
  assert.match(click.error, /不要自动重放/);
  assert.equal(click.calls.filter(([method]) => method === 'click').length, 1);
});

test('refuses unsupported dispatch and invalid canonical IDs before opening native', async () => {
  for (const [op, args] of [['getState', {}], ['cua_run_code', {}], ['performAction', {}],
    ['list_windows', { appId: '  ' }], ['observe', { appId: '\\\\host\\app.exe' }], ['observe', { windowId: 123 }],
    ['click', { windowId: '001' }], ['type', { windowId: '0' }], ['press_key', { windowId: '' }],
    ['list_actions', { elementId: {} }], ['list_actions', { elementId: '42/1 Invoke()' }]]) {
    const { calls, error } = await run(op, args);
    assert.match(error, /INVALID_ARGUMENT|UNSUPPORTED/);
    assert.deepEqual(calls, []);
  }
});

test('click uses only the exact geometry snapshot and respects the native foreground refusal', async () => {
  const root = ['getState', { ...target, maxElements: 1, maxDepth: 1 }];
  const click = ['click', { ...target, snapshotId: 'private-snapshot', x: 3, y: 4, clickCount: 1 }];
  for (const [mode, calls, error] of [
    ['wrong-window', [caps, caps, get, root], /NATIVE_PROTOCOL/],
    ['background', [caps, caps, get, root, click], /FOREGROUND_REQUIRED/], ['uncertain-click', [caps, caps, get, root, click], /NATIVE_TIMEOUT/],
  ]) {
    const reply = await run('click', { x: 3, y: 4 }, mode, true, true);
    assert.match(reply.error, error);
    assert.deepEqual(reply.calls, calls);
  }
});
