import { isAbsolute, win32 } from 'node:path';

export function normalizePluginInstallSpec(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  const unquoted = /^(['"])(.+)\1$/u.exec(trimmed)?.[2] ?? trimmed;
  return isAbsolute(unquoted) || win32.isAbsolute(unquoted) ? `file:${unquoted}` : unquoted;
}

// HMR can apply the saved bundle while Node retains the previous local module
// path and client graph. Preserve DSH's own failure and restart diagnostics.
export function localUpgradeResult(result) {
  return result.application === 'applied' && !result.restartReason
    ? { ...result, application: 'restart-required', restartReason: 'local-package-upgrade' }
    : result;
}

export async function installPluginSpec(plugins, spec, expected) {
  const previous = /^(?:file|link):/u.test(spec) ? await plugins.listBundles() : [];
  const result = await plugins.installBundle(spec, expected ? { expected } : undefined);
  const upgrade = result.bundle && result.version && previous.some(bundle =>
    bundle.installed && bundle.name === result.bundle && bundle.version && bundle.version !== result.version);
  return upgrade ? localUpgradeResult(result) : result;
}
