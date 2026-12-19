import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { seedKeyshot, installKeyshotScripts } from '../../src-tauri/harness-host/features/keyshot.mjs';
import { newMcpConnection } from '../../src-tauri/harness-host/features/mcp-connect.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'keyshot-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const overlay = join(root, 'mcp.patch.yml');
  const save = servers => writeFile(overlay, JSON.stringify([{ id: 'mcp-manager', config: { servers } }]));
  const read = async () => JSON.parse(await readFile(overlay, 'utf8'))[0]?.config.servers;
  async function build(name) {
    const runtime = join(root, name);
    await mkdir(join(runtime, 'primary-runtime/dependencies/python'), { recursive: true });
    await mkdir(join(runtime, 'ks/keyshotmcp/addin'), { recursive: true });
    for (const file of ['primary-runtime/dependencies/python/python.exe', 'ks/launch.py', 'ks/keyshotmcp/server.py',
      'ks/keyshotmcp/addin/MCP start.py', 'ks/keyshotmcp/addin/MCP stop.py']) await writeFile(join(runtime, file), file);
    return runtime;
  }
  const runtime = await build('版本 1');
  const seed = (location = runtime) => seedKeyshot(location, root, overlay);
  return { root, runtime, build, save, read, seed, overlay };
}

test('KeyShot can be removed permanently, restored, or moved with an installed update', async t => {
  const { root, runtime, seed, read, save, build, overlay } = await fixture(t);
  await writeFile(overlay, '[]');
  await seed(join(root, 'unbundled'));
  assert.equal(await read(), undefined);
  await seed();
  const { keyshot } = await read();
  assert.deepEqual(keyshot, await newMcpConnection({ preset: 'keyshot', name: 'keyshot' }, runtime));
  await save({ keyshot: { ...keyshot, enabled: false }, other: { url: 'https://example.com/' } });
  const upgraded = await build('版本 2');
  await seed(upgraded);
  assert.equal((await read()).keyshot.enabled, false);
  assert.equal((await read()).keyshot.args[3], join(upgraded, 'ks/launch.py'));
  assert.equal((await read()).other.url, 'https://example.com/');
  await save({});
  await seed(upgraded);
  await seed();
  assert.deepEqual(await read(), {});
});

test('preserves pre-existing custom entries across upgrade, removal and restart', async t => {
  const { seed, read, save } = await fixture(t);
  const existing = { keyshot: { command: 'custom.exe' } };
  await save(existing); await seed();
  assert.deepEqual(await read(), existing);
  await save({}); await seed();
  assert.deepEqual(await read(), {});
});

test('KeyShot Scripts installation is explicit, repeatable and never overwrites', async t => {
  const { root, runtime } = await fixture(t);
  const folder = join(root, 'Scripts');
  await mkdir(folder);
  await assert.rejects(installKeyshotScripts(runtime, root), /Scripts/);
  assert.equal((await installKeyshotScripts(runtime, folder)).copied, 2);
  assert.equal((await installKeyshotScripts(runtime, folder)).copied, 0);
  await writeFile(join(folder, 'MCP start.py'), 'original');
  await assert.rejects(installKeyshotScripts(runtime, folder), /不同版本/);
  assert.equal(await readFile(join(folder, 'MCP start.py'), 'utf8'), 'original');
});

test('single MCP additions never accept raw manager options, login secrets or archive launchers', async () => {
  assert.equal((await newMcpConnection({ name: 'figma', preset: 'figma' })).url, 'http://127.0.0.1:3845/mcp');
  for (const args of [{ url: 'http://user:password@example.org/mcp' }, { command: 'file.zip' },
    { url: 'https://example.org/', command: 'helper' }, { command: 'helper', expected: null },
    { preset: 'figma', args: ['unexpected'] }, { name: '__proto__', command: 'python' }]) {
    await assert.rejects(newMcpConnection({ name: 'figma', ...args }));
  }
});
