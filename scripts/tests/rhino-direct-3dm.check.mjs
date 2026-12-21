import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { env } from 'node:process';
import test from 'node:test';
import { pathToFileURL, URL } from 'node:url';

const moduleUrl = env.DRAWER_DSH_TURN_RUNTIME
  ? pathToFileURL(join(env.DRAWER_DSH_TURN_RUNTIME, 'features/rhino-direct-3dm.mjs'))
  : new URL('../../src-tauri/harness-host/features/rhino-direct-3dm.mjs', import.meta.url);
const { buildDirect3dm } = await import(moduleUrl.href);
const require = createRequire(moduleUrl);
const rhino3dm = (await import(pathToFileURL(require.resolve('rhino3dm/rhino3dm.min.js')).href)).default;
const r = await rhino3dm();

const rectangle = (x, y, width, depth) => [[x, y], [x + width, y], [x + width, y + depth], [x, y + depth]];
const plate = { type: 'extrude', points: rectangle(0, 0, 40, 30), height: 15,
  holes: [rectangle(2, 2, 18, 26), rectangle(22, 2, 16, 26)] };
const box = { type: 'box', size: [12, 7, 3] };
const rotate = { axis: [0, 0, 5], degrees: 90, pivot: [2, 0, 0] };
function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} expected near ${expected}`);
}

test('reopens independent named Breps and planar curves with exact millimetre placement', async () => {
  const objects = [
    { ...box, name: '底座', layer: '壳体', color: '#9143c9', rotate, move: [5, 2, 1] },
    { type: 'cylinder', radius: 5, height: 8, layer: '转动件' },
    { type: 'cylinder', radius: 3, height: 22, innerRadius: 2, layer: '转动件', rotate: { axis: [1, 0, 0], degrees: -90 } },
    { type: 'cone', radius: 4, height: 6 },
    { type: 'cone', radius: 7, topRadius: 3, height: 4 },
    { type: 'sphere', radius: 9, rotate: { axis: [0, 1, 2], degrees: 45 } },
    { ...plate, name: '多孔板', layer: '壳体' },
    { type: 'polyline', points: [[1, 2], [4, 5], [3, 7]] },
    { type: 'polyline', points: rectangle(2, 4, 1, 3), closed: true },
  ];
  const { bytes, summary } = await buildDirect3dm({ units: 'mm', objects });
  assert.ok(bytes instanceof Uint8Array && bytes.byteLength > 1000);
  assert.equal(summary.objectCount, objects.length);
  assert.equal(summary.solidCount, 7);
  assert.equal(summary.layerCount, 3);
  assert.equal(summary.geometryValid && summary.readbackVerified, true);
  assert.equal(summary.units, 'mm');
  assert.deepEqual(summary.objects[0].min, [0, 0, 1]);
  assert.deepEqual(summary.objects[0].max, [7, 12, 4]);
  assert.deepEqual(summary.objects[2].size, [6, 22, 6]);
  assert.deepEqual(summary.objects[5].size, [18, 18, 18]);
  assert.deepEqual(summary.size, [49, 39, 24]);
  const doc = r.File3dm.fromByteArray(bytes);
  try {
    assert.equal(doc.settings().modelUnitSystem, r.UnitSystem.Millimeters);
    assert.equal(doc.settings().modelAbsoluteTolerance, 0.001);
    const table = doc.objects(), layers = doc.layers();
    assert.equal(table.count, objects.length);
    for (let i = 0; i < table.count; i++) {
      const item = table.get(i), attrs = item.attributes(), geometry = item.geometry();
      const layer = layers.get(attrs.layerIndex);
      try {
        assert.equal(layer.name, objects[i].layer ?? 'Default');
        assert.equal(attrs.name, objects[i].name ?? objects[i].type + '-' + (i + 1));
        assert.equal(attrs.id, summary.objects[i].id);
        if (i === 0) {
          assert.equal(attrs.colorSource, r.ObjectColorSource.ColorFromObject);
          assert.deepEqual(attrs.objectColor, { r: 145, g: 67, b: 201, a: 255 });
        }
        assert.equal(geometry.isValid, true);
        if (i < 7) {
          assert.ok(geometry instanceof r.Brep && geometry.isSolid && geometry.isManifold);
          const faces = geometry.faces();
          assert.equal(faces.count, [6, 3, 4, 2, 3, 1, 14][i]);
          faces.delete();
        } else {
          assert.ok(geometry instanceof r.PolylineCurve);
          assert.equal(geometry.isClosed, i === 8);
        }
      } finally { layer.delete(); geometry.delete(); attrs.delete(); item.delete(); }
    }
  } finally { doc.destroy(); }
});

// Sum oriented tetrahedra, independently checking that the floor and pockets
// survived serialisation, not just the outer envelope of a solid block.
function signedVolume(mesh) {
  const vertices = mesh.vertices(), faces = mesh.faces();
  const triangle = ([x, y, z], [a, b, c], [u, v, w]) =>
    (x * (b * w - c * v) + y * (c * u - a * w) + z * (a * v - b * u)) / 6;
  let total = 0;
  for (let i = 0; i < faces.count; i++) {
    const [a, b, c, d] = faces.get(i).map(index => vertices.point3dAt(index));
    total += triangle(a, b, c) + triangle(a, c, d);
  }
  vertices.delete(); faces.delete();
  return total;
}

test('a shell with a floor and aligned open pockets is one outward-oriented closed manifold', async () => {
  const object = { ...plate, points: [...plate.points, plate.points[0]].reverse(), floor: 2,
    rotate: { axis: [3, 1, 2], degrees: 73 }, move: [20, 13, 4] };
  const { bytes, summary } = await buildDirect3dm({ objects: [object] });
  assert.equal(summary.solidCount, 1);
  assert.equal(summary.objects[0].geometryType, 'Mesh');
  const doc = r.File3dm.fromByteArray(bytes);
  try {
    assert.equal(doc.objects().count, 1);
    const item = doc.objects().get(0), mesh = item.geometry();
    assert.ok(mesh instanceof r.Mesh && mesh.isValid && mesh.isClosed);
    assert.deepEqual(mesh.isManifold(true), [true, true, false]);
    near(signedVolume(mesh), 40 * 30 * 15 - (18 + 16) * 26 * 13);
    mesh.delete(); item.delete();
  } finally { doc.destroy(); }
});

test('accepts concave outlines, arbitrary offsets and opposite winding without mutating the input', async () => {
  const points = [[10, 10], [20, 10], [20, 14], [15, 14], [15, 20], [10, 20]];
  const profile = { ...plate, points, holes: [rectangle(11, 11, 3, 7).reverse()] };
  const plan = { objects: [profile, { ...profile, floor: 2 }] };
  const original = JSON.stringify(plan);
  const { summary } = await buildDirect3dm(plan);
  assert.equal(JSON.stringify(plan), original);
  assert.deepEqual(summary.min, [10, 10, 0]);
  assert.deepEqual(summary.max, [20, 20, 15]);
  assert.deepEqual(summary.objects.map(o => o.geometryType), ['Brep', 'Mesh']);
});

test('binds real Rhino materials and PBR properties to each object, sharing identical finishes only', async () => {
  const objects = [
    { ...box, color: '#C29147', material: 'metal' },
    { ...box, color: '#c29147', material: 'metal', move: [14, 0, 0] },
    { ...box, color: '#C29147', material: 'plastic', move: [28, 0, 0] },
    { ...box, material: 'rubber', move: [42, 0, 0] },
    { ...box, move: [56, 0, 0] },
  ];
  const { bytes, summary } = await buildDirect3dm({ objects });
  assert.equal(summary.materialCount, 4);
  const doc = r.File3dm.fromByteArray(bytes);
  try {
    const table = doc.materials();
    assert.equal(table.count, 4);
    objects.forEach((_, index) => {
      const item = doc.objects().get(index), attributes = item.attributes();
      assert.equal(attributes.materialSource, r.ObjectMaterialSource.MaterialFromObject);
      assert.equal(attributes.materialIndex, [0, 0, 1, 2, 3][index]);
      const material = table.get(attributes.materialIndex), pbr = material.physicallyBased();
      try {
        assert.equal(pbr.supported, true);
        assert.equal(material.name, ['金属 #C29147', '金属 #C29147', '哑光塑料 #C29147', '橡胶 #3B4348', '瓷质 #DDDCD5'][index]);
        assert.equal(material.shine, [185, 185, 50, 12, 128][index]);
        near(material.reflectivity, [0.62, 0.62, 0.08, 0.02, 0.16][index]);
        near(pbr.metallic, [0.87, 0.87, 0, 0, 0.035][index]);
        near(pbr.roughness, [0.29, 0.29, 0.54, 0.84, 0.36][index]);
        if (index < 3) assert.deepEqual(material.diffuseColor, { r: 194, g: 145, b: 71, a: 255 });
        assert.deepEqual(attributes.objectColor, material.diffuseColor);
        for (const channel of ['r', 'g', 'b']) near(pbr.baseColor[channel], material.diffuseColor[channel] / 255);
      } finally { pbr.delete(); material.delete(); attributes.delete(); item.delete(); }
    });
  } finally { doc.destroy(); }
});

test('rejects malformed geometry, intersections, ambiguous data, external references and excessive plans', async () => {
  const reject = plan => assert.rejects(buildDirect3dm(plan), /RHINO_DIRECT_3DM/);
  for (const object of [
    { ...box, size: [2, 1, 0] }, { ...box, move: [1, 1, NaN] }, { ...box, move: [0, 0, Infinity] },
    { ...box, rotate: { ...rotate, axis: [0, 0, 0] } }, { ...box, rotate: { ...rotate, degrees: 361 } },
    { ...box, name: '../bad' }, { ...box, layer: 'C:/private' }, { ...box, script: 'x' },
    { ...box, color: 'red' }, { ...box, color: '#abc' }, { ...box, color: '#000000ff' },
    { ...box, material: 'unlisted' }, { ...box, material: { texture: 'external' } },
    { type: 'python', script: 'x' }, { type: 'sphere', radius: '3' },
    { type: 'cylinder', radius: 1, height: 5, innerRadius: 1 }, { type: 'cone', radius: 3, topRadius: -1, height: 8 },
    { ...plate, floor: 15 }, { ...plate, floor: 2, holes: [] },
    { ...plate, points: [[0, 0], [1, 0], [1, 0]] },
    { ...plate, points: [[0, 0], [4, 4], [0, 4], [3, 0]], holes: [] },
    { ...plate, holes: [rectangle(37, 12, 4, 4)] }, { ...plate, holes: [rectangle(0, 12, 4, 4)] },
    { ...plate, holes: [rectangle(2, 2, 8, 8), rectangle(4, 4, 3, 3)] },
    { ...plate, holes: [rectangle(2, 2, 8, 8), rectangle(8, 8, 5, 5)] },
    { ...plate, holes: Array(33).fill(plate.holes[0]) },
    { type: 'polyline', closed: true, points: [[0, 0], [1, 1]] },
    { type: 'polyline', points: Array(513).fill([0, 0]) },
  ]) await reject({ objects: [object] });
  for (const plan of [null, {}, { units: 'cm', objects: [box] }, { objects: [box], path: 'output.3dm' },
    { objects: [] }, { objects: Array(129).fill(box) }]) await reject(plan);
  const malicious = { ...box, get move() { throw new Error('unexpected accessor'); } };
  await reject({ objects: [malicious] });
  const { summary } = await buildDirect3dm({ objects: [box] });
  assert.equal(summary.objectCount, 1);
});
