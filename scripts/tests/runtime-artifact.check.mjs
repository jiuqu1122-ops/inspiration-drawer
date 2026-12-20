import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { createHash } from 'node:crypto';

const runtime = process.env.DRAWER_DSH_TURN_RUNTIME;
const helper = runtime ? join(runtime, 'verify-artifact.mjs') : fileURLToPath(new URL('../../src-tauri/harness-host/verify-artifact.mjs', import.meta.url));
const require = createRequire(pathToFileURL(helper));
const rhino3dm = (await import(pathToFileURL(require.resolve('rhino3dm/rhino3dm.min.js')).href)).default;

async function probe(request) {
  const child = spawn(process.execPath, [helper], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let text = '', diagnostic = '';
  child.stdout.on('data', bytes => { text += bytes; });
  child.stderr.on('data', bytes => { diagnostic += bytes; });
  const result = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => { try { resolve({ code, value: JSON.parse(text) }); } catch { reject(new Error(diagnostic || text)); } });
  });
  child.stdin.end(JSON.stringify(request));
  return result;
}

test('fixed Rhino decoder reads actual geometry and reports a content revision without changing the artifact', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'runtime-artifact-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const rhino = await rhino3dm();
  const document = new rhino.File3dm();
  document.objects().addPointXYZ(1, 2, 3);
  const bytes = Buffer.from(document.toByteArray()); document.destroy();
  const path = join(directory, '实际几何.3dm');
  await writeFile(path, bytes);
  const { code, value } = await probe({ kind: 'rhino', path });
  assert.equal(code, 0); assert.equal(value.readbackVerified, true); assert.equal(value.geometryValid, true);
  assert.equal(value.objectCount, 1); assert.equal(value.observedRevision, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(await readFile(path), bytes);
  await writeFile(path, 'invalid geometry file');
  const rejected = await probe({ kind: 'rhino', path });
  assert.equal(rejected.code, 1); assert.equal(rejected.value.readbackVerified, false);
});

test('3DM readback reopens two bicubic NURBS surfaces from a workspace delivery', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'runtime-nurbs-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const rhino = await rhino3dm();
  const document = new rhino.File3dm();
  for (const offset of [0, 12]) {
    const surface = rhino.NurbsSurface.create(3, true, 4, 4, 4, 4);
    surface.knotsU().createUniformKnots(1);
    surface.knotsV().createUniformKnots(1);
    const points = surface.points();
    for (let u = 0; u < 4; u++) for (let v = 0; v < 4; v++) points.set(u, v, [u, v, offset + u * v * 0.05, 1]);
    assert.equal(surface.isValid, true);
    document.objects().addSurface(surface, null);
    surface.delete();
  }
  const bytes = Buffer.from(document.toByteArray());
  document.destroy();
  const path = join(directory, '双曲面.3dm');
  await writeFile(path, bytes);
  const { code, value } = await probe({ kind: 'rhino', path });
  assert.equal(code, 0);
  assert.equal(value.readbackVerified, true);
  assert.equal(value.geometryValid, true);
  assert.equal(value.objectCount, 2);
  assert.equal(value.observedRevision, createHash('sha256').update(bytes).digest('hex'));
});

test('malformed input never emits file names, secrets or invented successful checks', async () => {
  const result = await probe({ kind: 'rhino', path: 'private-secret-path', authorization: 'private-token' });
  assert.equal(result.code, 1); assert.equal(result.value.ok, false);
  assert(!JSON.stringify(result.value).includes('private'));
});
