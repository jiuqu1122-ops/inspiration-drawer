// Preloaded ONLY in a test worker. Record every native method; never open a desktop channel.
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/local-tools.mjs') &&
        ['@deepseek-ai/dsh-cua/native-client', './windows-native-runtime.mjs'].includes(specifier)) {
      return { url: import.meta.url, shortCircuit: true };
    }
    return next(specifier, context);
  },
});

export class WindowsNativeRuntime {
  connect() { throw new Error('No desktop channel in this fixture'); }
  async dispose() {}
}
export class NativeClient {
  async request(method, params) {
    process.stderr.write(`WIRE ${JSON.stringify([method, params])}\n`);
    const mode = process.env.DRAWER_FOCUS_STUB;
    switch (method) {
      case 'getCapabilities': return mode === 'legacy' ? {} : { activateWindowVersion: mode === 'future' ? 2 : 1 };
      case 'getApp': return { appHandle: 'fixture-handle', running: true, authorization: { id: 'b'.repeat(64), name: 'Focus Fixture' } };
      case 'activateWindow':
        if (['FOREGROUND_DENIED', 'WINDOW_CHANGED', 'FOREGROUND_REQUIRED', 'NATIVE_TIMEOUT'].includes(mode)) throw Object.assign(new Error(mode), { code: mode });
        return { dispatched: mode !== 'no-dispatch', windowId: mode === 'wrong-sibling' ? '101' : params.windowId };
      case 'pressKey': throw new Error('FOREGROUND_REQUIRED');
      default: throw new Error(`Unexpected method: ${method}`);
    }
  }
  async dispose() {}
}
