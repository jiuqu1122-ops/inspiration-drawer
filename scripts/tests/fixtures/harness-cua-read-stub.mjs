// Test preload: real pinned createCuaApi; no connection to Windows, even on failure.
import process from 'node:process';
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/local-tools.mjs') &&
    ['@deepseek-ai/dsh-cua/native-client', './windows-native-runtime.mjs'].includes(specifier)) {
    return { url: import.meta.url, shortCircuit: true };
  }
  return next(specifier, context);
} });

const mode = process.env.DRAWER_READ_FIXTURE;
let capabilityChecks = 0;
const record = (name, params = {}) => process.stderr.write(`WIRE ${JSON.stringify([name, params])}\n`);
const windowId = '9007199254740993', sibling = '9007199254740992';
const selected = { windowId, appName: 'Fixture', title: 'Fixture A', isOnScreen: true, onCurrentSpace: null,
  bounds: { x: 10, y: 20, width: 200, height: 100 }, privateField: 'NOT-FOR-CHAT' };
const windows = [selected, { ...selected, windowId: sibling, title: 'SIBLING-TITLE' },
  { ...selected, windowId: '51', cacheOnly: true, title: 'CACHE-ONLY' }];
const tree = '- [42/1] Window "PRIVATE TITLE"\n  - [42/-10/2] Button focused "not a label to disclose" helpText="SECRET"\n' +
  '  - [42/3] Edit disabled selected=false valueWritable=true "password" = "SECRET" selectedText="SECRET"\n' +
  '  - [42/4] Document selectionWritable=true = "\\n- [42/8] Button focused"\n' +
  '  - [42/5] Other expanded=true automationId="SECRET"\n  - [42/7] SecretRole hidden\n[truncated: maxElements=64, maxDepth=6]';
const cleanupFailure = () => Object.assign(new Error('private cleanup log SECRET'), { code: 'NATIVE_CLEANUP' });
export class WindowsNativeRuntime {
  connect() { throw new Error('Mock must not open a desktop'); }
  async dispose() {
    if (mode === 'both-cleanups') {
      record('disposeRuntime');
      throw new AggregateError([cleanupFailure()], 'private helper SECRET');
    }
  }
}
export class NativeClient {
  async request(method, params) {
    record(method, params);
    switch (method) {
      case 'getCapabilities': {
        capabilityChecks++;
        return { permissions: { accessibility: mode !== 'denied' && !(mode === 'denied-after-check' && capabilityChecks > 1), screenRecording: true },
          sessionLocked: mode === 'lock-unknown' ? null : mode === 'locked' || (mode === 'locked-after-check' && capabilityChecks > 1),
          activateWindowVersion: 1, diagnostics: 'PRIVATE' };
      }
      case 'listApps': return mode === 'large' ? Array.from({ length: 110 }, (_, i) => ({ id: `app-${i}`, identity: null, name: 'A'.repeat(300), isRunning: true })) : [{ id: 'fixture', identity: 'private-identity', name: 'Fixture', isRunning: true, pid: 4 },
        { id: 'stopped', identity: null, name: 'Stopped', isRunning: false }, { name: 'No exact ID', identity: null, isRunning: true, pid: 42 }];
      case 'getApp': return { appHandle: 'private-handle', name: 'Fixture', running: mode !== 'stopped', authorization: { id: 'a'.repeat(64), name: 'Fixture', executablePath: 'fixture.exe' } };
      case 'listWindows': return mode === 'large' ? Array.from({ length: 110 }, (_, i) => ({ ...selected, windowId: String(i + 1), title: 'B'.repeat(300) })) : windows;
      case 'getState':
        if (mode === 'timeout' || mode === 'both-cleanups') {
          const timeout = Object.assign(new Error('private native log tail: SECRET'), { code: 'NATIVE_TIMEOUT' });
          if (mode === 'both-cleanups') throw new AggregateError([timeout, cleanupFailure()], 'private request SECRET');
          throw timeout;
        }
        return { appHandle: mode === 'wrong-app' ? 'another-handle' : params.appHandle, windowId: mode === 'wrong-window' ? sibling : params.windowId,
          focusedWindowId: mode === 'native-other' ? sibling : mode === 'native-unknown' ? null : windowId, snapshotId: mode === 'no-snapshot' ? '' : 'private-snapshot',
          tree: mode === 'large' ? Array.from({ length: 128 }, (_, i) => `- [42/${i}] Text = "SECRET"`).join('\n') : tree, windows, truncated: mode !== 'large' };
      case 'listActions': return ['Invoke.Invoke', 'PRIVATE FIELD VALUE'];
      case 'click':
        if (mode === 'background') throw new Error('FOREGROUND_REQUIRED');
        if (mode === 'uncertain-click') throw new Error('NATIVE_TIMEOUT');
        return { dispatched: true };
      default: throw new Error(`No such test operation: ${method}`);
    }
  }
  async dispose() {
    if (mode === 'cleanup' || mode === 'both-cleanups') {
      record('disposeClient');
      throw cleanupFailure();
    }
  }
}
