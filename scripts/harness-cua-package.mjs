import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

export const CUA_EXECUTABLE = 'dsh-cua-windows.exe';
export const CUA_MANIFEST = 'cua-helper.json';
export const CUA_BUILD = Object.freeze({
  commit: 'da0d9842537f4ce472691d53ad9467eaa5a0b0a8',
  sdk: '10.0.404',
  version: '0.2.3-alpha.4',
});

export function verifyReleaseCua(directory) {
  const payload = readCuaPayload(directory);
  const patch = readFileSync(new URL('./harness-cua-window-focus.patch', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const expected = { ...CUA_BUILD, patchSha256: createHash('sha256').update(patch).digest('hex') };
  for (const [key, value] of Object.entries(expected)) {
    if (payload.manifest[key] !== value) throw new Error(`Stale desktop helper (${key}). Rebuild with build:chat-harness:computer.`);
  }
  return payload;
}
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');

function checkedRoot(directory) {
  const root = resolve(directory);
  if (realpathSync.native(root).toLowerCase() !== root.toLowerCase()) throw new Error(`Refusing redirected CUA payload: ${root}`);
  return root;
}

function checkedFile(root, name) {
  if (typeof name !== 'string' || !name || isAbsolute(name) || /[\\:\u0000]/u.test(name)
    || name.split('/').some(part => !part || part === '.' || part === '..')) throw new Error(`Invalid CUA payload path: ${name}`);
  let file = root;
  for (const part of name.split('/')) {
    file = join(file, part);
    if (lstatSync(file).isSymbolicLink()) throw new Error(`Refusing linked CUA payload: ${name}`);
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || !stat.size) throw new Error(`Missing or empty CUA payload: ${name}`);
  return file;
}

/** Describe every published net48 runtime file; the executable alone cannot run. */
export function writeCuaManifest(directory, { commit, version, sdk, patchSha256 }) {
  const root = checkedRoot(directory), files = {};
  const walk = (relative = '') => {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (name === CUA_MANIFEST) continue;
      if (entry.isSymbolicLink()) throw new Error(`Refusing linked CUA payload: ${name}`);
      if (entry.isDirectory()) walk(name);
      else files[name] = sha256(checkedFile(root, name));
    }
  };
  walk();
  if (!files[CUA_EXECUTABLE] || !files['CuaProtocol.dll'] || !files[`${CUA_EXECUTABLE}.config`]) {
    throw new Error('Incomplete net48 CUA payload: executable, configuration and CuaProtocol.dll are required');
  }
  const manifest = {
    schemaVersion: 1, platform: 'windows',
    buildKey: createHash('sha256').update(`${commit}\n${sdk}\nwin-x64\n${patchSha256}`).digest('hex'),
    version, commit, architecture: 'x64', framework: 'net48', sdk,
    executable: CUA_EXECUTABLE, sha256: files[CUA_EXECUTABLE], signing: 'unsigned', patchSha256, files,
  };
  writeFileSync(join(root, CUA_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  return readCuaPayload(root);
}

/** Verify a complete build before packaging; ignore unlisted logs or stale output. */
export function readCuaPayload(directory) {
  const root = checkedRoot(directory);
  const manifest = JSON.parse(readFileSync(checkedFile(root, CUA_MANIFEST), 'utf8'));
  if (manifest.schemaVersion !== 1 || manifest.platform !== 'windows' || manifest.architecture !== 'x64'
    || manifest.framework !== 'net48' || manifest.executable !== CUA_EXECUTABLE
    || !/^[a-f0-9]{40}$/u.test(manifest.commit) || !/^[a-f0-9]{64}$/u.test(manifest.patchSha256)
    || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) throw new Error('Invalid CUA payload manifest');
  const files = Object.keys(manifest.files), names = new Set();
  for (const name of files) {
    if (name.toLowerCase() === CUA_MANIFEST || names.has(name.toLowerCase())) throw new Error(`Duplicate or reserved CUA payload path: ${name}`);
    names.add(name.toLowerCase());
    if (!/^[a-f0-9]{64}$/u.test(manifest.files[name]) || sha256(checkedFile(root, name)) !== manifest.files[name]) {
      throw new Error(`CUA payload hash mismatch: ${name}`);
    }
  }
  if (!manifest.files[CUA_EXECUTABLE] || !manifest.files['CuaProtocol.dll'] || !manifest.files[`${CUA_EXECUTABLE}.config`]
    || manifest.sha256 !== manifest.files[CUA_EXECUTABLE]) throw new Error('Incomplete CUA payload manifest');
  return { manifest, files: [...files, CUA_MANIFEST] };
}
