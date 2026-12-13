import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CUA_MANIFEST, readCuaPayload, verifyReleaseCua, writeCuaManifest } from '../harness-cua-package.mjs';

// Windows can supply TEMP as an 8.3 alias. Use the canonical parent like the release build.
const tempRoot = realpathSync.native(tmpdir());

function fixture(t) {
  const directory = mkdtempSync(join(tempRoot, 'drawer-cua-payload-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of ['dsh-cua-windows.exe', 'dsh-cua-windows.exe.config', 'CuaProtocol.dll']) writeFileSync(join(directory, name), name);
  mkdirSync(join(directory, 'zh-Hans'));
  writeFileSync(join(directory, 'zh-Hans', 'System.CommandLine.resources.dll'), 'localized runtime dependency');
  writeCuaManifest(directory, { commit: 'd'.repeat(40), version: '0.2.3-alpha.4', sdk: '10.0.404', patchSha256: 'e'.repeat(64) });
  return directory;
}

test('a signed release rejects a stale but internally consistent desktop helper', t => {
  assert.throws(() => verifyReleaseCua(fixture(t)), /Stale desktop helper/);
});

test('a CUA package includes every published dependency and nested runtime resource', t => {
  const directory = fixture(t);
  writeFileSync(join(directory, 'dsh-cua-windows.log'), 'unlisted runtime log');
  const { manifest, files } = readCuaPayload(directory);
  assert.equal(manifest.framework, 'net48');
  assert.ok(files.includes('CuaProtocol.dll'));
  assert.ok(files.includes('zh-Hans/System.CommandLine.resources.dll'));
  assert.ok(files.includes(CUA_MANIFEST));
  assert.equal(files.includes('dsh-cua-windows.log'), false);
});

test('packaging refuses an executable-only copy or a changed dependency', t => {
  const directory = fixture(t);
  writeFileSync(join(directory, 'CuaProtocol.dll'), 'changed after compilation');
  assert.throws(() => readCuaPayload(directory), /hash mismatch: CuaProtocol.dll/);
  rmSync(join(directory, 'CuaProtocol.dll'));
  assert.throws(() => writeCuaManifest(directory, { commit: 'd'.repeat(40), version: '0.2.3-alpha.4', sdk: '10.0.404', patchSha256: 'e'.repeat(64) }), /Incomplete net48/);
});

test('a manifest cannot copy paths outside its payload or alias a Windows filename', t => {
  const directory = fixture(t), path = join(directory, CUA_MANIFEST);
  const original = JSON.parse(readFileSync(path, 'utf8'));
  for (const name of ['../outside.dll', 'C:/outside.dll', 'sub\\outside.dll', 'CUAPROTOCOL.DLL']) {
    const manifest = structuredClone(original);
    manifest.files[name] = manifest.files['CuaProtocol.dll'];
    writeFileSync(path, JSON.stringify(manifest));
    assert.throws(() => readCuaPayload(directory), /Invalid CUA payload path|Duplicate/);
  }
});

test('packaging refuses a redirected root or dependency directory', t => {
  const directory = fixture(t), outside = mkdtempSync(join(tempRoot, 'drawer-cua-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'dependency.dll'), 'outside');
  const link = join(directory, 'linked');
  symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readCuaPayload(link), /Refusing redirected CUA payload/);
  const path = join(directory, CUA_MANIFEST), manifest = JSON.parse(readFileSync(path, 'utf8'));
  manifest.files['linked/dependency.dll'] = manifest.files['CuaProtocol.dll'];
  writeFileSync(path, JSON.stringify(manifest));
  assert.throws(() => readCuaPayload(directory), /Refusing linked CUA payload/);
});
