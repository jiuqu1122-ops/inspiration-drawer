// Independent, locked Windows CAD payload. No pip or global installation.
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { downloadPrimaryRuntimeAsset, unpackPrimaryRuntimeWheel } from './build-harness-primary-runtime.mjs';
import lock from './cad-runtime/lock.json' with { type: 'json' };

const repo = fileURLToPath(new URL('../', import.meta.url));
const target = join(repo, 'src-tauri', 'target');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const lockBytes = await readFile(new URL('./cad-runtime/lock.json', import.meta.url));
const lockSha256 = sha(lockBytes);
const primaryManifestSha256 = 'be274fdae2b57bb55ef38ca7d901ff1af27763039d936ae4a16981ba3ab1ba25';
const inside = (root, file) => { const rel = relative(root, file); return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel); };

async function plainDirectory(path, create = false) {
  path = resolve(path);
  if (dirname(path) !== path) await plainDirectory(dirname(path), create);
  let info;
  try { info = await lstat(path); } catch (error) {
    if (!create || error.code !== 'ENOENT') throw error;
    await mkdir(path); info = await lstat(path);
  }
  if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(path)).toLowerCase() !== path.toLowerCase()) throw new Error('Redirected CAD payload directory.');
  return path;
}
async function ordinary(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error(`CAD payload is not an ordinary file: ${path}`);
  return info;
}
async function inventory(root) {
  const files = [];
  async function scan(dir, prefix = '') {
    for (const name of (await readdir(dir)).sort()) {
      const file = prefix ? `${prefix}/${name}` : name;
      if (file === 'cad-runtime.json') continue;
      const path = join(dir, name), info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error('CAD payload may not contain links.');
      if (info.isDirectory()) await scan(path, file);
      else { await ordinary(path); const bytes = await readFile(path); files.push({ path:file, bytes:bytes.length, sha256:sha(bytes) }); }
    }
  }
  await scan(root); return files;
}
export async function verifyCadRuntime(root) {
  await plainDirectory(root);
  const manifest = JSON.parse(await readFile(join(root, 'cad-runtime.json'), 'utf8'));
  if (manifest.version !== 1 || manifest.lockSha256 !== lockSha256 || manifest.python !== lock.python
    || manifest.platform !== lock.platform || manifest.arch !== lock.arch || manifest.primaryManifestSha256 !== primaryManifestSha256
    || sha(await readFile(join(root,'lock.json'))) !== lockSha256) throw new Error('CAD payload identity mismatch.');
  const actual = await inventory(root);
  if (JSON.stringify(actual) !== JSON.stringify(manifest.files)) throw new Error('CAD payload file closure or checksum mismatch.');
  for (const name of ['cad_worker.py','cad_helpers.py','README.md']) {
    if (sha(await readFile(new URL(`./cad-runtime/${name}`,import.meta.url))) !== actual.find(file=>file.path===name)?.sha256) throw new Error('CAD payload scripts are stale; prepare into a new target directory.');
  }
  for (const required of ['python/python.exe','python/python312.dll','cad_worker.py','cad_helpers.py','lock.json','README.md']) {
    if (!actual.some(file => file.path === required)) throw new Error(`CAD payload missing ${required}`);
  }
  if (!actual.some(file => file.path.endsWith('.pyd')) || !actual.some(file => /dist-info\/METADATA$/.test(file.path))) throw new Error('CAD kernel is incomplete.');
  return manifest;
}
export async function prepareHarnessCadRuntime({ output = join(target,'harness-cad-v4'), primaryRuntime = join(target,'harness-primary-v3','primary-runtime'), cache = join(target,'cad-runtime-downloads') } = {}) {
  output = resolve(output); primaryRuntime = resolve(primaryRuntime);
  if (!inside(target,output)) throw new Error('CAD build output must be a new or verified directory under src-tauri/target.');
  await plainDirectory(output,true);
  const destination = join(output,'cad-runtime');
  try { await lstat(destination); return await verifyCadRuntime(destination); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const primaryBytes=await readFile(join(primaryRuntime,'authoring-runtime.json'));
  if (sha(primaryBytes)!==primaryManifestSha256) throw new Error('Unreviewed primary Python manifest.');
  const primary = JSON.parse(primaryBytes.toString('utf8'));
  if (primary.version !== 1 || primary.upstreamSha !== 'da0d9842537f4ce472691d53ad9467eaa5a0b0a8') throw new Error('Unreviewed primary Python source.');
  const primaryMetadata = JSON.parse(await readFile(join(primaryRuntime,'runtime.json'),'utf8'));
  if (primaryMetadata.python !== lock.python || primaryMetadata.platform !== 'win32' || primaryMetadata.arch !== 'x64') throw new Error('CAD requires pinned Windows Python 3.12.14.');
  const temporary = join(output,`.cad-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await plainDirectory(temporary,true);
  try {
    let copied = 0;
    for (const file of primary.files) {
      const prefix='dependencies/python/';
      if (!file.path.startsWith(prefix) || file.path.startsWith(prefix+'Lib/site-packages/')) continue;
      if (file.path.split('/').some(part=>!part||part==='.'||part==='..'||/[\\:\x00-\x1f]/.test(part))) throw new Error('Invalid Python source path.');
      const source=join(primaryRuntime,file.path), bytes=await readFile(source);
      await ordinary(source);
      if (bytes.length !== file.bytes || sha(bytes) !== file.sha256) throw new Error('Primary Python source changed.');
      const outputFile=join(temporary,'python',file.path.slice(prefix.length));
      await mkdir(dirname(outputFile),{recursive:true}); await copyFile(source,outputFile); copied++;
    }
    if (copied < 100) throw new Error('Incomplete Python source.');
    const libraries=join(temporary,'python','Lib','site-packages'); await mkdir(libraries,{recursive:true});
    for (const wheel of lock.wheels) {
      const archive=await downloadPrimaryRuntimeAsset(wheel.url,wheel.sha256,cache);
      await unpackPrimaryRuntimeWheel(archive,libraries);
    }
    for (const name of ['cad_worker.py','cad_helpers.py','README.md']) await copyFile(new URL(`./cad-runtime/${name}`,import.meta.url),join(temporary,name));
    await mkdir(join(temporary,'licenses'));
    for (const license of lock.licenses) {
      const source=new URL(`./cad-runtime/licenses/${license.path}`,import.meta.url), bytes=await readFile(source);
      if (sha(bytes) !== license.sha256) throw new Error('CAD license checksum mismatch.');
      await copyFile(source,join(temporary,'licenses',license.path));
    }
    await writeFile(join(temporary,'lock.json'),lockBytes);
    const files=await inventory(temporary);
    const manifest={version:1,platform:lock.platform,arch:lock.arch,python:lock.python,kernel:lock.kernel,lockSha256,
      primaryManifestSha256:sha(await readFile(join(primaryRuntime,'authoring-runtime.json'))),files};
    await writeFile(join(temporary,'cad-runtime.json'),JSON.stringify(manifest,null,2)+'\n');
    await verifyCadRuntime(temporary); await rename(temporary,destination);
    return manifest;
  } finally { await rm(temporary,{recursive:true,force:true}); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values }=parseArgs({options:{output:{type:'string'},primary:{type:'string'},cache:{type:'string'}}});
  const manifest=await prepareHarnessCadRuntime({output:values.output,primaryRuntime:values.primary,cache:values.cache});
  console.log(JSON.stringify({files:manifest.files.length,bytes:manifest.files.reduce((sum,file)=>sum+file.bytes,0),lockSha256}));
}
