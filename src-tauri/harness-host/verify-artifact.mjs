// Native-only, read-only 3DM verification. No model adapter, tools or profiles.
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BYTES = 128 * 1024 ** 2;
let text = '';
try {
  for await (const chunk of process.stdin) {
    text += chunk;
    if (Buffer.byteLength(text) > 16_384) throw new Error('input budget');
  }
  const request = JSON.parse(text);
  if (['cad','media'].includes(request.kind)) {
    if (typeof request.path!=='string' || typeof request.expectedSha256!=='string'
      || !/^[a-f0-9]{64}$/.test(request.expectedSha256)
      || Object.keys(request).some(key=>!['kind','path','expectedSha256'].includes(key))) throw new Error('input');
    const nativeRuntime = fileURLToPath(new URL('.',import.meta.url));
    const signal = AbortSignal.timeout(45_000);
    const result = request.kind==='cad'
      ? await (await import('./dsh-cad-product.mjs')).verifyCad({input:request.path,root:dirname(request.path),nativeRuntime,signal})
      : await (await import('./dsh-media-native.mjs')).verifyMedia(request.path,{root:dirname(request.path),nativeRuntime:join(nativeRuntime,'media-runtime'),signal,expectedSha256:request.expectedSha256});
    const observedRevision = result.inputSha256 ?? result.sourceSha256;
    const parsed = result.parsed===true && observedRevision===request.expectedSha256 && (request.kind!=='cad'||result.valid===true);
    process.stdout.write(JSON.stringify({...result,ok:parsed,parsed,observedRevision})+'\n');
    if (!parsed) process.exitCode=1;
  } else {
  if (request.kind !== 'rhino' || typeof request.path !== 'string'
    || Object.keys(request).some(key => !['kind', 'path'].includes(key))) throw new Error('input');
  const handle = await open(request.path, 'r');
  let bytes;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size < 32 || info.size > MAX_BYTES) throw new Error('file budget');
    bytes = await handle.readFile();
    if (bytes.length !== info.size) throw new Error('file changed');
  } finally { await handle.close(); }
  // Load only for 3DM so a missing decoder cannot disable CAD or media checks.
  // The packaged CAD viewer ships the minified entry and its companion WASM.
  const { default: rhino3dm } = await import('rhino3dm/rhino3dm.min.js');
  const rhino = await rhino3dm();
  const file = rhino.File3dm.fromByteArray(new Uint8Array(bytes));
  if (!file) throw new Error('invalid 3dm');
  try {
    const objects = file.objects();
    if (!Number.isSafeInteger(objects.count) || objects.count > 100_000) throw new Error('object budget');
    let valid = true;
    for (let index = 0; index < objects.count; index++) {
      const geometry = objects.get(index).geometry();
      valid &&= geometry?.isValid === true;
      geometry?.delete?.();
    }
    process.stdout.write(JSON.stringify({ ok: true, parsed: true, readbackVerified: true,
      observedRevision: createHash('sha256').update(bytes).digest('hex'), geometryValid: valid, objectCount: objects.count }) + '\n');
  } finally { file.destroy(); }
  }
} catch {
  process.stdout.write(JSON.stringify({ ok: false, parsed: false, readbackVerified: false, geometryValid: false }) + '\n');
  process.exitCode = 1;
} finally { process.stdin.destroy(); }
