// Python-only adaptation of DeepSeek Harness dsh-v0.2.3-alpha.4's primary runtime builder.
// Upstream MIT license and unmodified release lock live in scripts/primary-runtime/.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { downloadRuntimeAsset } from './download-runtime-asset.mjs';
import { createRequire } from 'node:module';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import lock from './primary-runtime/lock.json' with { type: 'json' };
import { prunePrimaryRuntimePythonTests } from './primary-runtime/prune-python-tests.mjs';

const upstreamSha = 'da0d9842537f4ce472691d53ad9467eaa5a0b0a8';
const repo = fileURLToPath(new URL('../', import.meta.url));
const targetRoot = join(repo, 'src-tauri', 'target');
const requireHost = createRequire(new URL('../src-tauri/harness-host/package.json', import.meta.url));
// The alpha.4 loader requires desktopVersion. Use the pinned DSH release
// so unrelated Drawer version bumps cannot change the sealed Python payload.
const desktopVersion = requireHost('./package.json').dependencies['@deepseek-ai/dsh'];
const target = 'win-x64';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const notFound = error => error?.code === 'ENOENT';
const inside = (root, child) => {
  const part = relative(root, child);
  return part !== '' && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part);
};

async function safeDirectory(directory, create = false) {
  const absolute = resolve(directory);
  const parent = dirname(absolute);
  if (parent !== absolute) await safeDirectory(parent);
  let info;
  try { info = await lstat(absolute); } catch (error) {
    if (!create || !notFound(error)) throw error;
    await mkdir(absolute);
    info = await lstat(absolute);
  }
  if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(absolute)).toLowerCase() !== absolute.toLowerCase()) {
    throw new Error(`Refusing a redirected primary-runtime directory: ${absolute}`);
  }
  return absolute;
}

async function ensureDirectory(directory) {
  try { return await safeDirectory(directory); } catch (error) {
    if (!notFound(error)) throw error;
    await ensureDirectory(dirname(resolve(directory)));
    return safeDirectory(directory, true);
  }
}

/** The exact official format-8 Python-only payload identity. */
export function primaryRuntimePayloadDigest(runtimeLock = lock) {
  const { pythonVersion, pythonRelease, wheels, pythonPackages } = runtimeLock;
  return hash(JSON.stringify({ format: 8, target, pythonVersion, pythonRelease,
    artifact: runtimeLock.targets[target], wheels, pythonPackages }));
}

export function primaryRuntimeMetadata() {
  return { desktopVersion, platform: 'win32', arch: 'x64',
    payloadDigest: primaryRuntimePayloadDigest(), python: lock.pythonVersion, pythonPackages: lock.pythonPackages };
}

/** SHA-addressed downloads; neither npm resolution nor pip installation occurs. */
export async function downloadPrimaryRuntimeAsset(url, sha256, cache) {
  if (!/^https:\/\//u.test(url) || !/^[a-f0-9]{64}$/u.test(sha256)) throw new Error('Invalid locked primary-runtime asset.');
  await ensureDirectory(cache);
  const destination = join(cache, sha256);
  let bytes;
  try {
    const info = await lstat(destination);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('Refusing a linked download cache entry.');
    bytes = await readFile(destination);
  } catch (error) { if (!notFound(error)) throw error; }
  if (bytes !== undefined) {
    if (hash(bytes) !== sha256) throw new Error(`Primary-runtime cache checksum mismatch: ${sha256}`);
    return destination;
  }
  console.log(`Downloading pinned primary-runtime asset: ${new URL(url).pathname.split('/').at(-1)}`);
  return downloadRuntimeAsset({ url, sha256 }, cache, 300_000);
}

/** Retain every wheel license/metadata file and only accept library-compatible wheel layouts. */
export async function unpackPrimaryRuntimeWheel(archive, destination) {
  const extractZip = requireHost('extract-zip');
  await extractZip(archive, { dir: resolve(destination), onEntry(entry) {
    const [directory, scheme] = entry.fileName.split('/');
    if (directory?.endsWith('.data') && scheme !== '' && scheme !== 'scripts') {
      throw new Error(`Primary-runtime wheel requires unsupported relocation: ${entry.fileName}`);
    }
    if (((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000) throw new Error('Primary-runtime wheel contains a symbolic link.');
  } });
}

async function inventory(directory) {
  const files = [];
  async function scan(current, prefix = '') {
    const entries = (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (path === 'authoring-runtime.json') continue;
      const absolute = join(current, entry.name);
      const info = await lstat(absolute);
      if (info.isSymbolicLink()) throw new Error(`Primary-runtime link rejected: ${path}`);
      if (info.isDirectory()) await scan(absolute, path);
      else {
        if (!info.isFile() || info.nlink !== 1) throw new Error(`Primary-runtime nonregular file rejected: ${path}`);
        files.push({ path, bytes: info.size, sha256: hash(await readFile(absolute)) });
      }
    }
  }
  await scan(directory);
  return files;
}

export async function verifyHarnessPrimaryRuntime(directory) {
  await safeDirectory(directory);
  const manifest = JSON.parse(await readFile(join(directory, 'runtime.json'), 'utf8'));
  if (!isDeepStrictEqual(manifest, primaryRuntimeMetadata())) {
    throw new Error('Primary-runtime metadata does not match the fixed alpha.4 lock.');
  }
  const sealed = JSON.parse(await readFile(join(directory, 'authoring-runtime.json'), 'utf8'));
  const paths = new Set(sealed.files?.map(file => file.path));
  const required = ['runtime.json', 'upstream-lock.json', 'LICENSE.DeepSeek', 'dependencies/python/python.exe',
    ...[...lock.targets[target].wheels, ...lock.wheels].map(({ url }) => {
      const [name, version] = new URL(url).pathname.split('/').at(-1).split('-');
      return `dependencies/python/Lib/site-packages/${name}-${version}.dist-info/METADATA`;
    })];
  if (sealed.version !== 1 || sealed.upstreamSha !== upstreamSha
    || required.some(path => !paths.has(path))
    || JSON.stringify(sealed.files) !== JSON.stringify(await inventory(directory))) {
    throw new Error('Primary-runtime file closure does not match authoring-runtime.json.');
  }
  return { directory, manifest, files: sealed.files };
}

/** Run upstream's real interpreter, venv, pip-check, native-library and editable Office round trips. */
export async function smokeHarnessPrimaryRuntime(directory, temporaryRoot) {
  // venv/ensurepip launch nested interpreters which may regenerate upstream .pyc
  // files even when their parent was invoked with -B. Test an isolated copy.
  const scratch = await mkdtemp(join(temporaryRoot, '.primary-smoke-'));
  try {
    await cp(join(directory, 'dependencies', 'python'), join(scratch, 'python'), { recursive: true });
    runPrimarySmoke(join(scratch, 'python', 'python.exe'), scratch);
  } finally {
    await safeDirectory(scratch);
    await rm(scratch, { recursive: true, force: true });
  }
}

function runPrimarySmoke(python, temporaryRoot) {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/(?:KEY|SECRET|TOKEN|PASSWORD)/iu.test(name)));
  environment.TMP = temporaryRoot;
  environment.TEMP = temporaryRoot;
  const options = { stdio: 'inherit', timeout: 120_000, windowsHide: true, env: environment };
  execFileSync(python, ['-I', '-B', '-c', 'import decimal, xml.parsers.expat, lzma, uuid, numpy, pandas, pypdf; assert numpy.arange(4).sum() == 6; assert pandas.DataFrame({"n":[1,2]}).n.sum() == 3'], options);
  execFileSync(python, ['-I', '-B', fileURLToPath(new URL('./primary-runtime/smoke.py', import.meta.url)),
    JSON.stringify(lock.pythonPackages), lock.pythonVersion], options);
  execFileSync(python, ['-I', '-B', '-m', 'pip', 'check'], options);
}

/** Build a Python-only official payload. The caller may copy this complete directory into a staged carrier. */
export async function prepareHarnessPrimaryRuntime({ output = join(targetRoot, 'harness-primary-v3'),
  cache = join(targetRoot, 'primary-runtime-downloads'), smoke = true } = {}) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Primary-runtime build requires Windows x64.');
  output = resolve(output);
  cache = resolve(cache);
  if (!inside(targetRoot, output)) throw new Error('Primary-runtime output must be isolated under src-tauri/target.');
  if (/^c:/iu.test(output) || /^c:/iu.test(cache)) throw new Error('Primary-runtime build and download cache must stay off C:.');
  await ensureDirectory(output);
  await ensureDirectory(cache);
  const destination = join(output, 'primary-runtime');
  if (await lstat(destination).then(() => true, error => { if (notFound(error)) return false; throw error; })) {
    const result = await verifyHarnessPrimaryRuntime(destination);
    if (smoke) await smokeHarnessPrimaryRuntime(destination, output);
    return result;
  }
  const staging = await mkdtemp(join(output, '.primary-runtime-'));
  try {
    const dependencies = join(staging, 'dependencies');
    await mkdir(dependencies);
    const artifact = lock.targets[target];
    const filename = `cpython-${lock.pythonVersion}+${lock.pythonRelease}-${artifact.pythonTarget}-install_only_stripped.tar.gz`;
    const pythonUrl = `https://github.com/astral-sh/python-build-standalone/releases/download/${lock.pythonRelease}/${encodeURIComponent(filename)}`;
    const wheels = [...artifact.wheels, ...lock.wheels];
    const archives = [];
    // Bounded parallel downloads, each identified by the checked-in official SHA-256.
    const assets = [{ url: pythonUrl, sha256: artifact.pythonSha256 }, ...wheels];
    for (let start = 0; start < assets.length; start += 4) {
      archives.push(...await Promise.all(assets.slice(start, start + 4).map(asset => downloadPrimaryRuntimeAsset(asset.url, asset.sha256, cache))));
    }
    await requireHost('tar').x({ file: archives[0], cwd: dependencies, strict: true });
    const sitePackages = join(dependencies, 'python', 'Lib', 'site-packages');
    await ensureDirectory(sitePackages);
    for (const archive of archives.slice(1)) await unpackPrimaryRuntimeWheel(archive, sitePackages);
    prunePrimaryRuntimePythonTests(sitePackages);
    await writeFile(join(staging, 'runtime.json'), `${JSON.stringify(primaryRuntimeMetadata(), null, 2)}\n`);
    // Keep upstream builder licensing and the source lock alongside interpreter/wheel-owned licenses.
    for (const name of ['LICENSE.DeepSeek', 'lock.json']) {
      await writeFile(join(staging, name === 'lock.json' ? 'upstream-lock.json' : name), await readFile(new URL(`./primary-runtime/${name}`, import.meta.url)));
    }
    if (smoke) await smokeHarnessPrimaryRuntime(staging, output);
    await writeFile(join(staging, 'authoring-runtime.json'), `${JSON.stringify({ version: 1, upstreamSha, files: await inventory(staging) }, null, 2)}\n`);
    await rename(staging, destination);
    return verifyHarnessPrimaryRuntime(destination);
  } finally {
    // Delete only this freshly allocated, verified direct child of our isolated output.
    if (await lstat(staging).then(() => true, error => { if (notFound(error)) return false; throw error; })) {
      if (dirname(staging) !== output || !/^\.primary-runtime-[a-z0-9]{6}$/iu.test(relative(output, staging))) throw new Error('Unexpected staging path.');
      await safeDirectory(staging);
      await rm(staging, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { output: { type: 'string' }, cache: { type: 'string' }, 'no-smoke': { type: 'boolean', default: false } } });
  const result = await prepareHarnessPrimaryRuntime({ output: values.output, cache: values.cache, smoke: !values['no-smoke'] });
  console.log(JSON.stringify({ directory: result.directory, python: result.manifest.python, files: result.files.length,
    payloadDigest: result.manifest.payloadDigest }));
}
