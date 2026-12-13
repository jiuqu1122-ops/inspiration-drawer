// Real STEP BRep inspection through the separately locked OCCT runtime.
// Inputs, runtime and output directories are supplied by Native, never tool args.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

const CAD_LOCK_SHA256 = '2d80bc1ef70ff040d8388c636253d99b462bfe706d291b4647abb94be4c1126d';
const MAX_INPUT = 128 * 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const within = (root,file) => { const rel=relative(root,file); return rel==='' || (rel!=='..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)); };
const aborted = signal => { if (signal?.aborted) throw signal.reason ?? new DOMException('Cancelled','AbortError'); };

async function ordinary(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('CAD requires an ordinary unlinked file.');
  return info;
}
async function directory(path) {
  if (!isAbsolute(path)) throw new Error('CAD requires a Native absolute directory.');
  if (dirname(path) !== path) await directory(dirname(path));
  const info=await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(path)).toLowerCase() !== path.toLowerCase()) throw new Error('Redirected CAD directory.');
  return path;
}
async function scopedInput(input,roots) {
  if (typeof input !== 'string' || !isAbsolute(input) || !/\.(?:step|stp)$/i.test(input)) throw new Error('CAD input must be a Native-resolved STEP/STP file.');
  let allowed=false;
  for (const root of roots.filter(Boolean)) { await directory(root); if (within(root,input)) allowed=true; }
  if (!allowed) throw new Error('CAD input is outside the bound workspace or Native imports.');
  await directory(dirname(input)); const info=await ordinary(input);
  if (!info.size || info.size>MAX_INPUT) throw new Error('STEP exceeds the 128 MiB inspection limit.');
  return info;
}

/** Validated paths for dependency discovery; never returns a system Python. */
export async function cadRuntimePaths(nativeRuntime) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('The bundled CAD kernel requires Windows x64.');
  if (typeof nativeRuntime !== 'string') throw new Error('Missing Native CAD runtime binding.');
  // Tauri may supply a verbatim drive path. Node cannot lstat its verbatim drive
  // root, and realpath returns ordinary drive paths. Keep UNC/device paths intact.
  const root = nativeRuntime.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
  const cadRuntime=join(root,'cad-runtime'); await directory(cadRuntime);
  const manifest=JSON.parse(await readFile(join(cadRuntime,'cad-runtime.json'),'utf8'));
  if (manifest.version!==1 || manifest.python!=='3.12.14' || manifest.platform!=='win32' || manifest.arch!=='x64'
    || manifest.kernel!=='OCCT 7.9.3' || manifest.lockSha256!==CAD_LOCK_SHA256 || !Array.isArray(manifest.files)) throw new Error('Unreviewed CAD runtime identity.');
  for (const name of ['lock.json','cad_worker.py','cad_helpers.py','python/python.exe','python/python312.dll',
    'python/Lib/site-packages/OCP/OCP.cp312-win_amd64.pyd','python/Lib/site-packages/OCP/__init__.py']) {
    const entry=manifest.files.find(file=>file.path===name);
    if (!entry) throw new Error(`CAD runtime missing ${name}`);
    const path=join(cadRuntime,name); const info=await ordinary(path);
    const checksum=hash(await readFile(path));
    if (info.size!==entry.bytes || checksum!==entry.sha256 || name==='lock.json'&&checksum!==CAD_LOCK_SHA256) throw new Error(`CAD runtime checksum mismatch: ${name}`);
  }
  return {cadRuntime,cadPython:join(cadRuntime,'python','python.exe'),cadScript:join(cadRuntime,'cad_worker.py'),
    cadKernel:'OCCT 7.9.3',cadReadme:join(cadRuntime,'README.md')};
}

function execute(runtime,input,preview,signal) {
  return new Promise((resolve,reject)=>{
    aborted(signal);
    const args=['-I','-B',runtime.cadScript,'--inspect',input,...(preview?['--preview',preview]:[])];
    const env={};
    for (const key of ['SystemRoot','WINDIR','TEMP','TMP']) if (process.env[key]) env[key]=process.env[key];
    env.PATH=dirname(runtime.cadPython)+(process.env.SystemRoot?`;${join(process.env.SystemRoot,'System32')}`:'');
    const child=spawn(runtime.cadPython,args,{cwd:dirname(input),env,windowsHide:true,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='',failure;
    const stop=error=>{ failure??=error; child.kill('SIGKILL'); };
    const cancel=()=>stop(signal.reason??new DOMException('Cancelled','AbortError'));
    const timer=setTimeout(()=>stop(new Error('CAD inspection exceeded its 45 second deadline.')),45000);
    signal?.addEventListener('abort',cancel,{once:true});
    if(signal?.aborted) cancel();
    child.stdout.on('data',chunk=>{ stdout+=chunk.toString(); if(Buffer.byteLength(stdout)>1024*1024) stop(new Error('CAD inspection output is too large.')); });
    child.stderr.on('data',chunk=>{ if(stderr.length<32000) stderr+=chunk.toString().slice(0,32000-stderr.length); });
    child.once('error',error=>{ failure??=error; });
    child.once('close',code=>{
      clearTimeout(timer); signal?.removeEventListener('abort',cancel);
      if(failure) return reject(failure);
      const lines=stdout.split(/\r?\n/).filter(line=>line.startsWith('CAD_RESULT:'));
      if(lines.length!==1) return reject(new Error(`CAD kernel returned no unique receipt${stderr?': '+stderr.slice(0,500):''}`));
      try {
        const result=JSON.parse(lines[0].slice('CAD_RESULT:'.length));
        if(code!==0 || result.parsed!==true) throw new Error(typeof result.error==='string'?result.error:'STEP parsing failed.');
        if(result.operation!=='cad_inspect' || typeof result.valid!=='boolean' || !/^[a-f0-9]{64}$/.test(result.inputSha256)
          || !Number.isSafeInteger(result.solids) || !Array.isArray(result.bbox?.size) || result.bbox.size.length!==3
          || !result.bbox.size.every(value=>Number.isFinite(value)&&value>=0)) throw new Error('Invalid CAD inspection receipt.');
        resolve(result);
      } catch(error) { reject(error); }
    });
  });
}

async function contentHash(input,info,signal,destination) {
  const source=await open(input,'r'); let target;
  try {
    const observed=await source.stat();
    if(observed.ino!==info.ino || observed.dev!==info.dev || observed.size!==info.size || observed.nlink!==1) throw new Error('STEP changed before inspection.');
    if(destination) target=await open(destination,'wx');
    const digest=createHash('sha256'),buffer=Buffer.alloc(128*1024); let size=0;
    while(true) {
      aborted(signal); const {bytesRead}=await source.read(buffer,0,buffer.length,null); if(!bytesRead) break;
      size+=bytesRead; if(size>MAX_INPUT) throw new Error('STEP grew beyond the inspection limit.');
      const bytes=buffer.subarray(0,bytesRead); digest.update(bytes); if(target) await target.writeFile(bytes);
    }
    const after=await source.stat(), current=await ordinary(input);
    if(size!==info.size || after.mtimeMs!==info.mtimeMs || current.ino!==info.ino || current.size!==size || current.mtimeMs!==info.mtimeMs) throw new Error('STEP changed during inspection.');
    return digest.digest('hex');
  } finally { await source.close(); await target?.close(); }
}

/** Parse without preview/export side effects, suitable for Native final verification. */
export async function verifyCad({input,root,importsRoot,nativeRuntime,signal}) {
  aborted(signal); const info=await scopedInput(input,[root,importsRoot]);
  const runtime=await cadRuntimePaths(nativeRuntime);
  const expected=await contentHash(input,info,signal);
  const result=await execute(runtime,input,undefined,signal);
  if(result.inputSha256!==expected || await contentHash(input,info,signal)!==expected) throw new Error('STEP changed during kernel readback.');
  return {...result,sourceInput:input,files:[],imageCount:0};
}

/** Inspect a pinned private copy and optionally produce one true rendered PNG. */
export async function inspectCad({input,root,importsRoot,nativeRuntime,signal,outputDirectory,sourceInput=input}) {
  if(outputDirectory===undefined) return verifyCad({input,root,importsRoot,nativeRuntime,signal});
  aborted(signal); const info=await scopedInput(input,[root,importsRoot]);
  const runtime=await cadRuntimePaths(nativeRuntime);
  await directory(dirname(outputDirectory)); await mkdir(outputDirectory,{recursive:true}); await directory(outputDirectory);
  const temporary=await mkdtemp(join(outputDirectory,'cad-'));
  const snapshot=join(temporary,'input.step'),png=join(temporary,'preview.png');
  try {
    const expected=await contentHash(input,info,signal,snapshot);
    const result=await execute(runtime,snapshot,png,signal);
    if(result.inputSha256!==expected) throw new Error('CAD snapshot hash mismatch.');
    aborted(signal);
    if(result.imageCount===1) {
      if(result.files?.length!==1 || result.files[0].path!==png) throw new Error('Unexpected CAD preview path.');
      const image=await ordinary(png); if(image.size>4*1024*1024) throw new Error('CAD preview exceeds its byte budget.');
      const header=await readFile(png); if(!header.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) throw new Error('CAD preview is not PNG.');
    } else if(result.imageCount!==0 || result.files?.length) throw new Error('Unexpected CAD preview receipt.');
    // Delete the source snapshot; only the validated preview remains as an artifact.
    await rm(snapshot); return {...result,sourceInput};
  } catch(error) { await rm(temporary,{recursive:true,force:true}); throw error; }
}
