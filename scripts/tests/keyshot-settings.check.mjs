import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { hasLocalKeyshotScript, installKeyshotScripts, isPresetKeyshot, keyshotEntry, probePresetKeyshot } from '../../src-tauri/harness-host/features/keyshot.mjs';

const status = 'mcp__keyshot__keyshot_status';
const scene = 'mcp__keyshot__get_scene_info';
const localScript = 'MCP Files.py';
const settings = { id: 'test', operation: 'mcp_probe', name: 'keyshot', verifyApplication: true };
const reply = data => {
  const text = JSON.stringify(data);
  return { content: [{ type: 'text', text }], structuredContent: { result: text } };
};

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ks-settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, 'runtime');
  const overlay = join(root, 'mcp.patch.yml');
  for (const file of ['primary-runtime/dependencies/python/python.exe', 'ks/launch.py', 'ks/keyshotmcp/server.py',
    'ks/keyshotmcp/addin/MCP start.py', 'ks/keyshotmcp/addin/MCP stop.py']) {
    await mkdir(dirname(join(runtime, file)), { recursive: true });
    await writeFile(join(runtime, file), file);
  }
  const entry = await keyshotEntry(runtime);
  const save = next => writeFile(overlay, JSON.stringify([{ id: 'mcp-manager', config: { servers: { keyshot: next } } }]));
  await save(entry);
  const current = { ...entry, enabled: true, env: {}, cwd: '', url: '', headers: {}, startupTimeoutMs: 30_000, toolLoading: 'eager' };
  const row = { name: 'keyshot', configured: true, status: { state: 'connected' } };
  const manager = { config: { servers: { get: () => ({ keyshot: current }) } }, list: () => [row] };
  const calls = [];
  const run = (read, request = settings) => probePresetKeyshot(request, runtime, overlay, manager, name => ({
    name, async execute(args, { signal }) {
      calls.push([name, args]);
      assert(signal instanceof AbortSignal);
      return read(name);
    },
  }));
  return { root, runtime, entry, current, save, row, run, calls, manager, overlay };
}

test('only the exact explicit KeyShot settings command can start the two fixed empty reads', async t => {
  const { run, calls } = await fixture(t);
  for (const extra of [{ verifyApplication: undefined }, { verifyApplication: false }, { operation: 'mcp_connect' },
    { name: 'KeyShot' }, { tool: 'execute_python' }, { args: {} }, { conversationId: 'chat' }]) {
    await assert.rejects(run(assert.fail, { ...settings, ...extra }), /仅支持/);
  }
  assert.deepEqual(calls, []);
  const result = await run(name => reply(name === status
    ? { lux: true, dossier_sorties: 'private' } : { file: 'private.bip', render_width: 1200 }));
  assert.deepEqual(result, { ok: true, application: true, scene: true });
  assert.deepEqual(calls, [[status, {}], [scene, {}]]);
});

test('confirms MCP Files only from a successful exact application transport marker', async t => {
  const { run } = await fixture(t);
  const testStatus = data => run(name => reply(name === status ? data
    : { file: 'private.bip', transport: 'user-files-v2' }));
  assert.deepEqual(await testStatus({ lux: true, transport: 'user-files-v2', address: 'private directory' }),
    { ok: true, application: true, scene: true, localFiles: true });
  for (const data of [{ lux: false, transport: 'user-files-v2' }, { lux: true, transport: 'user-files-v2-private' },
    { lux: true }, { lux: true, transport: 'tcp' }]) {
    assert.equal((await testStatus(data)).localFiles, undefined);
  }
  const partial = await run(name => reply(name === status ? { lux: true, transport: 'user-files-v2' } : {}));
  assert.equal(partial.localFiles, true);
  assert.equal(partial.scene, false);
});

test('rejects custom and disabled presets, config changes and disconnected instances without probing a new process', async t => {
  const { entry, save, run, calls, current, row, manager, runtime, overlay } = await fixture(t);
  for (const extra of [{ command: 'other.exe' }, { args: [...entry.args, '--extra'] }, { env: { A: 'B' } },
    { cwd: 'elsewhere' }, { enabled: false }, { transport: 'streamable-http' }]) {
    await save({ ...entry, ...extra });
    assert.equal((await run(assert.fail)).ok, false);
  }
  current.enabled = false;
  await save({ ...entry, enabled: false });
  assert.equal(await isPresetKeyshot(runtime, overlay, manager, { allowDisabled: true }), true);
  assert.equal(await isPresetKeyshot(runtime, overlay, manager), false);
  await save(entry);
  current.enabled = true;
  current.env = { PATH: 'other' };
  assert.equal((await run(assert.fail)).ok, false);
  current.env = {};
  row.status.state = 'failed';
  assert.equal((await run(assert.fail)).ok, false);
  assert.deepEqual(calls, []);
  row.status.state = 'connected';
  const changed = await run(async () => {
    await save({ ...entry, command: 'replaced.exe' });
    return reply({ lux: true });
  });
  assert.equal(changed.scene, false);
  assert.deepEqual(calls, [[status, {}]]);
});

test('service availability is distinct from a valid application response and scene metadata', async t => {
  const { run, calls } = await fixture(t);
  for (const invalid of [reply({}), reply({ lux: false }), { ...reply({ lux: true }), isError: true },
    { ...reply({ lux: true }), structuredContent: { result: 'different' } }]) {
    const result = await run(() => invalid);
    assert.equal(result.ok, true);
    assert.equal(result.application, false);
    assert.equal(result.scene, false);
  }
  assert(calls.every(([name]) => name === status));
  for (const invalid of [reply({}), reply({ lux: true }), reply({ file: 'private', error: 'fail' }), reply(null)]) {
    const result = await run(name => name === status ? reply({ lux: true }) : invalid);
    assert.equal(result.application, true);
    assert.equal(result.scene, false);
    assert(!JSON.stringify(result).includes('private'));
  }
  assert.equal((await run(name => reply(name === status ? { lux: true } : { file: '', objects: 0 }))).scene, true);
});

test('never returns scene details, raw errors or credentials, and does not repeat failed reads', async t => {
  const { run, calls } = await fixture(t);
  const failed = await run(name => {
    if (name === status) return reply({ lux: true, pid: 123456 });
    throw Object.assign(new Error('KEYSHOT_BRIDGE_ACCEPT_ERROR: 10013 private-path'), { code: 'MCP_TOOL_ERROR' });
  });
  assert.equal(failed.application, true);
  assert.equal(failed.scene, false);
  assert.match(failed.message, /10013/);
  assert.doesNotMatch(JSON.stringify(failed), /private-path|123456/);
  const unknown = await run(() => { throw new Error('private-path'); });
  assert(!JSON.stringify(unknown).includes('private-path'));
  assert.deepEqual(calls.map(([name]) => name), [status, scene, status]);
});

test('installs the optional local bridge on new and upgraded setups and reuses identical files', async t => {
  const { root, runtime } = await fixture(t);
  assert.equal(await hasLocalKeyshotScript(runtime), false);
  const upgrade = join(root, 'Scripts');
  await mkdir(upgrade);
  assert.deepEqual(await installKeyshotScripts(runtime, upgrade), { copied: 2 });
  await writeFile(join(runtime, 'ks/keyshotmcp/addin', localScript), 'local bridge');
  assert.equal(await hasLocalKeyshotScript(runtime), true);
  assert.deepEqual(await installKeyshotScripts(runtime, upgrade), { copied: 1, localScript: true, retainedStart: true });
  const fresh = join(root, 'new', 'Scripts');
  await mkdir(fresh, { recursive: true });
  assert.deepEqual(await installKeyshotScripts(runtime, fresh), { copied: 3, localScript: true });
  assert.equal(await readFile(join(fresh, localScript), 'utf8'), 'local bridge');
  assert.deepEqual(await installKeyshotScripts(runtime, fresh), { copied: 0, localScript: true, retainedStart: true });
});

test('an existing MCP Files script and previous start script are never overwritten', async t => {
  const { root, runtime } = await fixture(t);
  const scripts = join(root, 'Scripts');
  await mkdir(scripts);
  await writeFile(join(runtime, 'ks/keyshotmcp/addin', localScript), 'local bridge');
  await writeFile(join(scripts, localScript), 'user file');
  await writeFile(join(scripts, 'MCP start.py'), 'previous');
  assert.deepEqual(await installKeyshotScripts(runtime, scripts),
    { copied: 1, localScript: true, retainedStart: true, retainedFiles: 'custom' });
  assert.equal(await readFile(join(scripts, 'MCP start.py'), 'utf8'), 'previous');
  assert.equal(await readFile(join(scripts, localScript), 'utf8'), 'user file');
});

test('a changed start script is never mistaken for a stock script, and no copies precede conflict checks', async t => {
  const { runtime, root } = await fixture(t);
  const scripts = join(root, 'Scripts');
  await mkdir(scripts);
  const target = join(scripts, 'MCP start.py');
  await writeFile(target, 'custom');
  await assert.rejects(installKeyshotScripts(runtime, scripts), /不同版本/);
  assert.deepEqual(await readdir(scripts), ['MCP start.py']);
  assert.equal(await readFile(target, 'utf8'), 'custom');
});

const original = process.env.DRAWER_TEST_KEYSHOT_LEGACY_START;
test('only the exact old stock SHA installs alongside, idempotently, without overwriting either name', {
  skip: !original && 'provide DRAWER_TEST_KEYSHOT_LEGACY_START pointing to the original shipped MCP start.py',
}, async t => {
  const { runtime, root } = await fixture(t);
  const scripts = join(root, 'Scripts');
  await mkdir(scripts);
  const target = join(scripts, 'MCP start.py');
  const alternate = join(scripts, 'MCP start - Drawer.py');
  const stock = await readFile(original);
  await writeFile(target, Buffer.concat([stock, Buffer.from('\n')]));
  await assert.rejects(installKeyshotScripts(runtime, scripts), /不同版本/);
  await writeFile(target, stock);
  assert.deepEqual(await installKeyshotScripts(runtime, scripts), { copied: 2, startScript: 'MCP start - Drawer' });
  assert.deepEqual(await installKeyshotScripts(runtime, scripts), { copied: 0, startScript: 'MCP start - Drawer' });
  assert.equal(await readFile(alternate, 'utf8'), 'ks/keyshotmcp/addin/MCP start.py');
  await writeFile(alternate, 'custom');
  await assert.rejects(installKeyshotScripts(runtime, scripts), /不同版本/);
  await writeFile(join(runtime, 'ks/keyshotmcp/addin', localScript), 'local bridge');
  assert.deepEqual(await installKeyshotScripts(runtime, scripts), { copied: 1, localScript: true, retainedStart: true });
  assert.equal(await readFile(join(scripts, localScript), 'utf8'), 'local bridge');
  assert.equal(await readFile(alternate, 'utf8'), 'custom');
  assert.deepEqual(await readFile(target), stock);
});
