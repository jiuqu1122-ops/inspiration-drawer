import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const host = process.env.DRAWER_TEST_PLUGIN_HOST || fileURLToPath(new URL('../../src-tauri/harness-host/capabilities.mjs', import.meta.url));
const { pluginPanelEntryIds } = await import(pathToFileURL(join(dirname(host), 'plugin-panels.mjs')));
const require = createRequire(host);
const packages = join(dirname(host), 'node_modules', '@deepseek-ai');
const added = ['client-ui-react', 'client-ui-slots', 'client-ui-primitives'];
const names = pluginPanelEntryIds.filter(id => !['drawer-plugin-static', 'drawer-plugin-panel-client'].includes(id))
  .map(id => id.replace(/^drawer-plugin-/u, ''));

// These are the actual alpha.4 web-shell static table entries. Installed packages
// outside the active host rows do not become browser modules automatically.
const staticIds = ['@deepseek-ai/cordis', 'zod', '@deepseek-ai/dsh-client-store'];
test('every active client has all its injected services, including transitive dependencies', () => {
  // Module imports can succeed while Cordis silently waits for a missing service.
  // Check the full active set, without activating any package requested by a third party.
  const active = new Set([...staticIds, ...names.map(name => '@deepseek-ai/dsh-' + name)]);
  const missing = [];
  for (const name of names) {
    const manifest = JSON.parse(readFileSync(join(packages, 'dsh-' + name, 'package.json'), 'utf8'));
    for (const dependency of manifest.dsh?.client?.inject ?? []) {
      if (!active.has(dependency)) missing.push({ owner: manifest.name, dependency });
    }
  }
  assert.deepEqual(missing, []);
});
function fixture(selected) {
  const context = vm.createContext({ console, AbortController, setTimeout, clearTimeout, queueMicrotask,
    URL, TextEncoder, TextDecoder, process: { env: { NODE_ENV: 'production' } } });
  function registrations(name) {
    const entries = [];
    context.window = { __ModuleLoader__: { load: row => entries.push(row) } };
    const directory = join(packages, 'dsh-' + name, 'lib');
    const files = readdirSync(directory).filter(file => /^client(?:\.[^.]+)*\.js$/u.test(file) && !file.endsWith('.node.js'));
    files.sort((a, b) => a === 'client.js' ? -1 : b === 'client.js' ? 1 : a.localeCompare(b));
    for (const file of files) vm.runInContext(readFileSync(join(directory, file), 'utf8'), context, { timeout: 5_000 });
    return entries;
  }
  const bootstrap = registrations('client-modules')[0];
  const exports = bootstrap.factory(() => { throw new Error('Unexpected bootstrap import'); });
  const rows = selected.flatMap(name => {
    const manifest = JSON.parse(readFileSync(join(packages, 'dsh-' + name, 'package.json'), 'utf8'));
    if (!manifest.dsh?.client) return [];
    return [{ id: manifest.name, url: 'memory:' + name, initialUrl: 'memory:' + name, rev: 'fixture',
      external: [], inject: manifest.dsh.client.inject ?? [], isolation: { script: false, style: false } }];
  });
  const registered = rows.filter(row => row.id !== bootstrap.id).flatMap(row => registrations(row.id.replace('@deepseek-ai/dsh-', '')));
  const system = new exports.ClientModuleSystem({
    manifest: { rev: 'fixture', modules: rows, plugins: rows.map(row => ({ id: row.id, inject: row.inject, immediately: true })) },
    registrationTarget: { mode: 'queue', pendingQueue: [...registered] },
    bootstrapModule: { id: bootstrap.id, exports },
    staticModules: staticIds.map(id => ({ id, factory: () => id === '@deepseek-ai/cordis' ? require(id) : {} })),
    loadBundle: async url => { throw new Error('Unexpected network fetch: ' + url); },
  });
  return { system, registered: [bootstrap, ...registered] };
}

test('alpha.4 renderer reproduces the missing React and slots providers without the host rows', async () => {
  const original = names.filter(name => !added.includes(name));
  for (const [extra, missing] of [[[], 'react/jsx-runtime'], [['client-ui-react'], '@deepseek-ai/dsh-client-ui-slots/client']]) {
    const { system } = fixture([...original, ...extra]);
    try { await assert.rejects(system.import('@deepseek-ai/dsh-client-ui-renderer'), error => error.message.includes(missing)); }
    finally { await system.dispose(); }
  }
});

test('the fixed active host rows materialize the real alpha.4 renderer without a network load', async () => {
  const { system } = fixture(names);
  try {
    const renderer = await system.import('@deepseek-ai/dsh-client-ui-renderer');
    assert.equal(typeof renderer.SlotRegistry, 'function');
    assert.equal(typeof renderer.apply, 'function');
    const slots = await system.import('@deepseek-ai/dsh-client-ui-slots');
    assert.equal(typeof slots.SlotCore, 'function');
  } finally { await system.dispose(); }
});

test('every real fixed browser factory and provided chunk has a registered module dependency', async () => {
  const { system, registered } = fixture(names);
  try {
    const ids = new Set([...staticIds, ...registered.flatMap(row => [row.id, ...Object.keys(row.provides ?? {})])]);
    const unresolved = [];
    for (const row of registered) {
      for (const factory of [row.factory, ...Object.values(row.provides ?? {})]) {
        for (const match of String(factory).matchAll(/\brequire(?:\.async)?\((["'`])([^"'`]+)\1\)/gu)) {
          const dependency = match[2];
          if (dependency.includes('${')) continue;
          if (dependency.startsWith('./') && registered.some(chunk => chunk.id === row.id && chunk.chunk === dependency.slice(2))) continue;
          if (!ids.has(dependency) && !ids.has(dependency.replace(/\/client$/u, ''))) unresolved.push({ owner: row.id, dependency });
        }
      }
    }
    assert.deepEqual(unresolved, []);
  } finally { await system.dispose(); }
});
