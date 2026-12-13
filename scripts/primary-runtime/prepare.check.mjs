import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { downloadPrimaryRuntimeAsset, prepareHarnessPrimaryRuntime, primaryRuntimeMetadata, unpackPrimaryRuntimeWheel } from '../build-harness-primary-runtime.mjs';
import { prunePrimaryRuntimePythonTests } from './prune-python-tests.mjs';
import lock from './lock.json' with { type: 'json' };

const requireHost = createRequire(new URL('../../src-tauri/harness-host/package.json', import.meta.url));
const { zipSync } = requireHost('fflate');
const testRoot = fileURLToPath(new URL('../../src-tauri/target/', import.meta.url));

test('the official DSH loader accepts the locked Python metadata independently of the Drawer version', () => {
  const { parsePrimaryRuntime } = requireHost('@deepseek-ai/dsh-tool-workspace-dependencies');
  const metadata = primaryRuntimeMetadata();
  assert.equal(metadata.desktopVersion, requireHost('@deepseek-ai/dsh-tool-workspace-dependencies/package.json').version);
  assert.deepEqual(parsePrimaryRuntime(metadata), metadata);
  const { desktopVersion, ...missingVersion } = metadata;
  assert.throws(() => parsePrimaryRuntime(missingVersion), { code: 'WORKSPACE_DEPENDENCY_INVALID_PAYLOAD' });
});

async function fixture(use) {
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(join(testRoot, 'primary-contract-'));
  try { await use(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('reuses only a checksum-verified offline asset and refuses corruption without destroying it', async () => fixture(async root => {
  const bytes = Buffer.from('pinned archive bytes');
  const checksum = createHash('sha256').update(bytes).digest('hex');
  const file = join(root, checksum);
  await writeFile(file, bytes);
  assert.equal(await downloadPrimaryRuntimeAsset('https://invalid.example/offline-asset', checksum, root), file);
  await writeFile(file, 'corruption');
  await assert.rejects(downloadPrimaryRuntimeAsset('https://invalid.example/offline-asset', checksum, root), /checksum mismatch/u);
  assert.equal(await readFile(file, 'utf8'), 'corruption');
}));

test('rejects hardlinked cache bytes before any download or overwrite', async () => fixture(async root => {
  const bytes = Buffer.from('linked');
  const checksum = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(root, 'original'), bytes);
  await link(join(root, 'original'), join(root, checksum));
  await assert.rejects(downloadPrimaryRuntimeAsset('https://invalid.example/offline-asset', checksum, root), /linked/u);
  assert.equal(await readFile(join(root, 'original'), 'utf8'), 'linked');
}));

test('refuses wheel layouts that need install schemes while preserving normal library/license files', async () => fixture(async root => {
  const valid = join(root, 'normal.whl');
  const invalid = join(root, 'relocated.whl');
  const output = join(root, 'site-packages');
  await mkdir(output);
  await writeFile(valid, zipSync({ 'sample.py': Buffer.from('value = 42\n'), 'sample-1.0.dist-info/licenses/LICENSE': Buffer.from('license') }));
  await unpackPrimaryRuntimeWheel(valid, output);
  assert.equal(await readFile(join(output, 'sample-1.0.dist-info/licenses/LICENSE'), 'utf8'), 'license');
  await writeFile(invalid, zipSync({ 'sample-1.0.data/purelib/outside.py': Buffer.from('value = 7\n') }));
  await assert.rejects(unpackPrimaryRuntimeWheel(invalid, output), /unsupported relocation/u);
  assert.equal((await readdir(output)).includes('outside.py'), false);
}));

test('pruning removes actual test files and their CSV rows while retaining native/testing helpers', async () => fixture(async root => {
  const Papa = requireHost('papaparse');
  for (const name of ['numpy', 'pandas']) {
    const paths = [`${name}/tests/values,small.csv`, `${name}/testing/helper.py`, `${name}/_core/_multiarray_tests.pyd`];
    for (const path of paths) {
      const target = join(root, path);
      await mkdir(join(target, '..'), { recursive: true });
      await writeFile(target, 'data');
    }
    const metadata = join(root, `${name}-${lock.pythonPackages[name]}.dist-info`);
    await mkdir(metadata);
    await writeFile(join(metadata, 'RECORD'), `${Papa.unparse(paths.map(path => [path, 'sha256=abc', '4']), { newline: '\n' })}\n`);
  }
  prunePrimaryRuntimePythonTests(root);
  for (const name of ['numpy', 'pandas']) {
    assert.equal((await readdir(join(root, name))).includes('tests'), false);
    assert.equal(await readFile(join(root, name, '_core/_multiarray_tests.pyd'), 'utf8'), 'data');
    const record = await readFile(join(root, `${name}-${lock.pythonPackages[name]}.dist-info/RECORD`), 'utf8');
    assert.equal(record.includes('tests/'), false);
    assert.equal(record.includes('testing/helper.py'), true);
  }
}));

test('canonical resources cannot be selected as a primary-runtime build output', async () => {
  if (process.platform !== 'win32' || process.arch !== 'x64') return;
  await assert.rejects(prepareHarnessPrimaryRuntime({ output: fileURLToPath(new URL('../../src-tauri/resources/chat-harness/', import.meta.url)), smoke: false }), /isolated under src-tauri\/target/u);
});
