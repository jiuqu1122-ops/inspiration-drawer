// Pinned, offline-reusable Windows media payload. No global installation or first-use download.
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { downloadRuntimeAsset } from './download-runtime-asset.mjs';
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import assets from './media-runtime/assets.json' with { type: 'json' };

const repo = fileURLToPath(new URL('../', import.meta.url));
const requireHost = createRequire(new URL('../src-tauri/harness-host/package.json', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const beneath = (root, path) => { const rel = relative(root,path); return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); };
async function ordinary(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('Linked media-runtime file is unavailable.');
  return info;
}
async function safeDirectory(path, create = false) {
  const absolute = resolve(path), parent = dirname(absolute);
  if (parent !== absolute) await safeDirectory(parent,create);
  let info;
  try { info = await lstat(absolute); } catch(error) {
    if (error.code !== 'ENOENT' || !create) throw error;
    await mkdir(absolute); info = await lstat(absolute);
  }
  if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(absolute)).toLowerCase() !== absolute.toLowerCase()) throw new Error('Redirected media-runtime directory.');
}
export async function downloadMediaAsset(asset,cache) {
  await safeDirectory(cache,true);
  const file = join(cache,asset.sha256);
  try {
    const info = await ordinary(file);
    if (info.size !== asset.bytes || hash(await readFile(file)) !== asset.sha256) throw new Error('Media cache hash mismatch.');
    return file;
  } catch(error) { if (error.code !== 'ENOENT') throw error; }
  return downloadRuntimeAsset(asset, cache, 600_000);
}
async function collect(root,folder=root) {
  await safeDirectory(folder);
  const files = [];
  for (const entry of await readdir(folder,{withFileTypes:true})) {
    const file = join(folder,entry.name);
    if (entry.isDirectory()) files.push(...await collect(root,file));
    else {
      const info = await ordinary(file);
      files.push({path:relative(root,file).split(sep).join('/'),bytes:info.size,sha256:hash(await readFile(file))});
    }
  }
  return files.sort((a,b)=>a.path.localeCompare(b.path));
}
async function command(executable,args,cwd) {
  await new Promise((done,reject)=> {
    const child = spawn(executable,args,{cwd,windowsHide:true,stdio:['ignore','pipe','pipe']});
    let diagnostics = '';
    for (const stream of [child.stdout,child.stderr]) stream.on('data',chunk=> { diagnostics = (diagnostics+chunk.toString()).slice(-8000); });
    child.once('error',reject); child.once('exit',code=>code===0?done():reject(new Error(`Media dependency installation failed (${code}): ${diagnostics}`)));
  });
}
export async function verifyHarnessMediaRuntime(output) {
  output=resolve(output);await safeDirectory(output);
  const manifestFile=join(output,'media-runtime.json');await ordinary(manifestFile);
  const raw=await readFile(manifestFile);
  const expected=(await readFile(join(repo,'scripts/media-runtime/payload.sha256'),'utf8')).trim();
  if(!/^[a-f0-9]{64}$/.test(expected)||hash(raw)!==expected)throw new Error('Unreviewed media runtime manifest.');
  const manifest=JSON.parse(raw);
  if(manifest.version!==1||manifest.target!=='win-x64'||!Array.isArray(manifest.files))throw new Error('Invalid media manifest identity.');
  const files=await collect(output);
  const actual=files.filter(file=>file.path!=='media-runtime.json');
  if(JSON.stringify(actual)!==JSON.stringify(manifest.files))throw new Error('Media runtime file closure/hash mismatch.');
  const info=JSON.parse(await readFile(join(output,'runtime.json'),'utf8'));
  if(info.assetsSha256!==hash(await readFile(join(repo,'scripts/media-runtime/assets.json')))
    ||info.dependencyLockSha256!==hash(await readFile(join(repo,'scripts/media-runtime/package-lock.json'))))throw new Error('Media runtime lock identity mismatch.');
  return {path:output,files:actual.length,bytes:actual.reduce((sum,file)=>sum+file.bytes,0),manifestSha256:expected};
}
export async function prepareHarnessMediaRuntime({output,cache,npmCli}={}) {
  output = resolve(output??join(repo,'src-tauri/target/harness-media/media-runtime'));
  cache = resolve(cache??join(repo,'src-tauri/target/harness-media/cache'));
  const target = resolve(repo,'src-tauri/target');
  if (!beneath(target,output) || !beneath(target,cache)) throw new Error('Media build output and cache must be under src-tauri/target.');
  await safeDirectory(dirname(output),true); await safeDirectory(cache,true);
  let exists=false;try {await lstat(output);exists=true;} catch(error){if(error.code!=='ENOENT')throw error;}
  if(exists)return await verifyHarnessMediaRuntime(output);
  const temporary = join(dirname(output),`.media-${randomUUID()}`); await mkdir(temporary);
  try {
    for (const name of ['package.json','package-lock.json']) await cp(join(repo,'scripts/media-runtime',name),join(temporary,name));
    const lock = JSON.parse(await readFile(join(temporary,'package-lock.json'),'utf8'));
    if (lock.packages['node_modules/sherpa-onnx-node']?.version !== '1.13.8'
      || lock.packages['node_modules/sherpa-onnx-win-x64']?.version !== '1.13.8') throw new Error('Unreviewed media native dependency.');
    npmCli ??= process.env.npm_execpath;
    if (!npmCli || !isAbsolute(npmCli)) throw new Error('A trusted npm CLI path is required to prepare media dependencies.');
    await command(process.execPath,[npmCli,'ci','--ignore-scripts','--legacy-peer-deps','--omit=dev','--no-audit','--no-fund','--cache',join(cache,'npm')],temporary);
    const zip = await downloadMediaAsset(assets.ffmpeg,cache);
    const extracted = join(temporary,'ffmpeg'); await mkdir(extracted);
    const extractZip = requireHost('extract-zip');
    await extractZip(zip,{dir:extracted,onEntry(entry) {
      if (/\\|(^|\/)\.\.($|\/)/.test(entry.fileName) || ((entry.externalFileAttributes>>>16)&0xf000)===0xa000) throw new Error('Unsafe FFmpeg archive member.');
    }});
    const [distribution] = await readdir(extracted);
    await rename(join(extracted,distribution,'bin'),join(extracted,'bin'));
    for (const name of await readdir(join(extracted,distribution))) {
      await rename(join(extracted,distribution,name),join(extracted,name));
    }
    await rm(join(extracted,distribution),{recursive:true});
    await mkdir(join(temporary,'models'));
    for (const model of assets.models) await cp(await downloadMediaAsset(model,cache),join(temporary,'models',model.name));
    await cp(join(repo,'scripts/media-runtime/licenses'),join(temporary,'licenses'),{recursive:true});
    await cp(join(repo,'scripts/media-runtime/NOTICE.txt'),join(temporary,'NOTICE.txt'));
    await writeFile(join(temporary,'runtime.json'),JSON.stringify({version:1,target:'win-x64',upstreamSha:assets.upstreamSha,
      ffmpeg:assets.ffmpeg.url,sensevoice:'0.2.3-alpha.4',sherpa:'1.13.8',assetsSha256:hash(await readFile(join(repo,'scripts/media-runtime/assets.json'))),
      dependencyLockSha256:hash(await readFile(join(repo,'scripts/media-runtime/package-lock.json')))},null,2)+'\n');
    const files = await collect(temporary);
    const manifest=JSON.stringify({version:1,target:'win-x64',files},null,2)+'\n';
    const pinPath=join(repo,'scripts/media-runtime/payload.sha256');
    let expected;try{expected=(await readFile(pinPath,'utf8')).trim();}catch(error){if(error.code!=='ENOENT')throw error;}
    if(expected!==undefined&&hash(manifest)!==expected)throw new Error('Fresh media payload differs from the reviewed manifest.');
    await writeFile(join(temporary,'media-runtime.json'),manifest);
    await rename(temporary,output);
    return {path:output,files:files.length,bytes:files.reduce((sum,file)=>sum+file.bytes,0)};
  } catch(error) { await rm(temporary,{recursive:true,force:true}); throw error; }
}
if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [output,cache,npmCli] = process.argv.slice(2);
  console.log(JSON.stringify(await prepareHarnessMediaRuntime({output,cache,npmCli})));
}
