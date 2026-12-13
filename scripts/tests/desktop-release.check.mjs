import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { downloadRuntimeAsset } from '../download-runtime-asset.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('stalled runtime downloads and transient HTTP errors retry into a fresh verified file', async t => {
  const root = fixture(t);
  const data = Buffer.from('complete');
  const sha256 = createHash('sha256').update(data).digest('hex');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    calls++;
    if (calls === 1) {
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(Buffer.from('part'));
        signal.addEventListener('abort', () => controller.error(signal.reason));
      } }));
    }
    if (calls === 2) return new Response(null, { status: 503 });
    return new Response(data);
  });
  const file = await downloadRuntimeAsset({ url: 'https://example.invalid/test', sha256, bytes: data.length }, root, 12_000, 250);
  assert.equal(calls, 3);
  assert.deepEqual(readFileSync(file), data);
  assert.deepEqual(readdirSync(root), [sha256]);
});

test('runtime checksum and size failures never publish or retry invalid bytes', async t => {
  const root = fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('bad'));
  for (const bytes of [2, 3]) {
    await assert.rejects(downloadRuntimeAsset({ url: 'https://example.invalid/test', sha256: 'a'.repeat(64), bytes }, root, 5000),
      error => /download limit|checksum mismatch/.test(error.cause?.message));
    assert.deepEqual(readdirSync(root), []);
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test('the installation check follows packaged files across dependency layouts and detects corrupt and missing assets', t => {
  const root = fixture(t);
  const built = join(root, 'build');
  const installed = join(root, 'installed');
  mkdirSync(join(built, 'node_modules/pkg/empty'), { recursive: true });
  const check = () => spawnSync(process.execPath,
    [join(import.meta.dirname, '..', 'check-installed-harness.mjs'), built, installed], { encoding: 'utf8' });
  for (const layout of ['node_modules/pkg', 'node_modules/consumer/node_modules/other']) {
    for (const dir of [built, installed]) {
      mkdirSync(join(dir, layout), { recursive: true });
      writeFileSync(join(dir, layout, 'theme.css'), 'blue');
    }
  }
  const result = check();
  assert.equal(result.status, 0, result.stderr);
  const asset = join(installed, 'node_modules/pkg/theme.css');
  writeFileSync(asset, 'pink');
  assert.match(check().stderr, /Installed runtime differs/);
  rmSync(asset);
  assert.match(check().stderr, /ENOENT/);
});

test('release preparation refuses stale, prefix-matched and empty signatures before replacing a previous manifest', t => {
  const dir = fixture(t);
  const bundle = join(dir, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
  mkdirSync(bundle, { recursive: true });
  mkdirSync(join(dir, 'scripts'));
  mkdirSync(join(dir, 'dist-updater'));
  const script = join(dir, 'scripts', 'prepare-github-release.mjs');
  copyFileSync(join(import.meta.dirname, '..', 'prepare-github-release.mjs'), script);
  const manifest = join(dir, 'dist-updater', 'latest.json');
  writeFileSync(manifest, 'previous');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.0.1' }));
  writeFileSync(join(dir, 'src-tauri', 'tauri.conf.json'), JSON.stringify({ productName: 'Test App', version: '1.0.1' }));
  const run = version => spawnSync(process.execPath, [script, version], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: 'example/test' },
  });
  const add = (version, sig) => {
    const file = join(bundle, `Test App_${version}_x64-setup.exe`);
    writeFileSync(file, 'installer');
    writeFileSync(file + '.sig', sig);
  };
  add('1.0.10', 'stale');
  assert.notEqual(run('1.0.1').status, 0);
  assert.notEqual(run('1.0.10').status, 0);
  add('1.0.1', ' ');
  assert.notEqual(run('1.0.1').status, 0);
  assert.equal(readFileSync(manifest, 'utf8'), 'previous');
  add('1.0.1', 'current');
  const prepared = run('1.0.1');
  assert.equal(prepared.status, 0, prepared.stderr);
  const update = JSON.parse(readFileSync(manifest, 'utf8'));
  assert.equal(update.platforms['windows-x86_64'].signature, 'current');
  assert.equal(update.size, 9);
});
