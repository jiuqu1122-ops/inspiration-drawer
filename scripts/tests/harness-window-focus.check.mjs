import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runCuaWorker } from './fixtures/harness-cua-worker.mjs';

const worker = fileURLToPath(new URL('../../src-tauri/harness-host/local-tools.mjs', import.meta.url));
const preload = new URL('./fixtures/harness-focus-native-stub.mjs', import.meta.url).href;
const windowId = '9007199254740993'; // If coerced to a JS Number, this is a different target.
const appId = 'fixture-app';
const target = { appHandle: 'fixture-handle', windowId };
const capabilities = ['getCapabilities', {}];
const getApp = ['getApp', { selector: appId }];
const focus = ['activateWindow', target];

async function run(args, mode = 'ok', duplicate = false) {
  const { calls, requests, ...reply } = await runCuaWorker(process.execPath, ['--import', preload, worker], {
    type: 'start', tool: 'desktop_control', args: { operation: 'focus', appId, ...args },
  }, { duplicate, env: { ...process.env, DRAWER_FOCUS_STUB: mode } });
  return { reply, calls, requests };
}

test('focus sends only the confirmed string ID on the authorized app handle, once', async () => {
  const { reply, calls } = await run({ windowId, key: 'Enter' }, 'ok', true);
  assert.deepEqual(calls, [capabilities, getApp, focus]);
  assert.deepEqual(reply, { result: { dispatched: true, windowId } });
});

test('missing or non-canonical focus target never reaches native', async () => {
  for (const invalid of [undefined, null, 101, '', ' ', '0', '00101', ' 101', '101x']) {
    const { reply, calls } = await run({ windowId: invalid });
    assert.match(reply.error, /INVALID_ARGUMENT.*windowId/);
    assert.deepEqual(calls, []);
  }
});

test('old or unknown helper is refused before app selection or activation', async () => {
  for (const mode of ['legacy', 'future']) {
    const { reply, calls } = await run({ windowId }, mode);
    assert.match(reply.error, /UNSUPPORTED.*windowId/);
    assert.deepEqual(calls, [capabilities]);
  }
});

test('refused, unconfirmed or uncertain focus never falls back or replays input', async () => {
  for (const mode of ['WINDOW_CHANGED', 'FOREGROUND_DENIED', 'FOREGROUND_REQUIRED', 'NATIVE_TIMEOUT', 'wrong-sibling', 'no-dispatch']) {
    const { reply, calls } = await run({ windowId, key: 'Enter' }, mode);
    assert.match(reply.error, new RegExp(['wrong-sibling', 'no-dispatch'].includes(mode) ? 'FOCUS_UNCONFIRMED' : mode));
    if (mode === 'FOREGROUND_DENIED') assert.match(reply.error, /请勿重复抢占焦点.*手动切换/);
    assert.deepEqual(calls, [capabilities, getApp, focus]);
  }
});

test('foreground refusal on an independently requested key does not trigger focus or retry', async () => {
  const { calls, reply } = await run({ operation: 'press_key', windowId, key: 'Enter' });
  assert.match(reply.error, /FOREGROUND_REQUIRED/);
  assert.deepEqual(calls, [getApp, ['pressKey', { ...target, key: 'Enter', modifiers: [] }]]);
});

