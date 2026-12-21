import earcut from 'earcut/dist/earcut.min.js';
import { check, cross, number, parseDirectPlan } from './rhino-direct-plan.mjs';

const axes = [0, 1, 2];
const origin = [0, 0, 0];

// Keep temporary embind wrappers alive until all derived geometry has been
// copied into the model. Always release them, including on failed validation.
function scoped(run) {
  const handles = [];
  try {
    return run(handle => {
      check(handle, '无法构造或读取几何');
      handles.push(handle);
      return handle;
    });
  } finally {
    for (const handle of handles.reverse()) handle.delete();
  }
}

// A stopped pocket needs a floor as well as a rim. Triangulate the horizontal
// faces using shared vertices with the side walls, producing one watertight mesh.
function pocket(r, own, { rings, height, floor }) {
  const mesh = own(new r.Mesh()), vertices = own(mesh.vertices()), faces = own(mesh.faces());
  vertices.useDoublePrecisionVertices = true;
  const caps = rings.map((ring, index) => {
    const bottom = ring.map(([x, y]) => vertices.addPoint3d(x, y, index ? floor : 0));
    const top = ring.map(([x, y]) => vertices.addPoint3d(x, y, height));
    for (let i = 0; i < ring.length; i++) {
      const j = (i + 1) % ring.length;
      faces.addQuadFace(bottom[i], bottom[j], top[j], top[i]);
    }
    return { top, bottom };
  });
  function cap(contours, ids, upwards) {
    const points = contours.flat(), starts = [];
    let offset = contours[0].length;
    for (const contour of contours.slice(1)) { starts.push(offset); offset += contour.length; }
    const coords = points.flat(), indices = earcut(coords, starts);
    check(indices.length && earcut.deviation(coords, starts, 2, indices) < 1e-7, '凹槽轮廓无法可靠三角化');
    // Earcut can bridge aligned holes with an edge spanning several vertices.
    // Restore those vertices so each cap edge matches exactly one wall edge.
    const expected = points.length + 2 * starts.length - 2;
    let splits = expected - indices.length / 3;
    function triangle(a, b, c) {
      check(cross(points[a], points[b], points[c]) > 0, '凹槽表面存在退化三角形');
      if (splits > 0) {
        for (const [u, v, w] of [[a, b, c], [b, c, a], [c, a, b]]) {
          const p = points[u], q = points[v];
          const k = points.findIndex(t => cross(p, q, t) === 0
            && (t[0] - p[0]) * (t[0] - q[0]) + (t[1] - p[1]) * (t[1] - q[1]) < 0);
          if (k < 0) continue;
          splits--;
          triangle(u, k, w);
          triangle(k, v, w);
          return;
        }
      }
      faces.addTriFace(ids[a], ids[upwards ? b : c], ids[upwards ? c : b]);
    }
    for (let i = 0; i < indices.length; i += 3) triangle(indices[i], indices[i + 1], indices[i + 2]);
    check(splits === 0, '凹槽表面无法与侧壁闭合');
  }
  cap(rings, caps.flatMap(c => c.top), true);
  rings.forEach((ring, i) => cap([ring], caps[i].bottom, i > 0));
  check(own(mesh.normals()).computeNormals(), '无法计算凹槽法线');
  return mesh;
}

function construct(r, own, object) {
  const { type, size, radius, height, innerRadius, topRadius = 0, rings, closed } = object;
  const polyline = loop => own(new r.PolylineCurve((closed ? [...loop, loop[0]] : loop).map(([x, y]) => [x, y, 0])));
  switch (type) {
    case 'box': return own(r.Brep.createFromBoundingBox(own(new r.BoundingBox(origin, size))));
    case 'sphere': return own(r.Brep.createFromSphere(own(new r.Sphere(origin, radius))));
    case 'cylinder': {
      const cylinder = own(new r.Cylinder(own(new r.Circle(radius)), height));
      return innerRadius
        ? own(own(r.Extrusion.createPipeExtrusion(cylinder, innerRadius, true, true)).toBrep(true))
        : own(r.Brep.createFromCylinder(cylinder, true, true));
    }
    case 'cone': {
      const line = own(new r.LineCurve([radius, 0, 0], [topRadius, 0, height]));
      const surface = own(r.RevSurface.create(line, own(new r.Line(origin, [0, 0, 1])), 0, 2 * Math.PI));
      return own(r.Brep.createFromRevSurface(surface, true, true));
    }
    case 'polyline': return polyline(rings[0]);
    case 'extrude': {
      if (object.floor) return pocket(r, own, object);
      const extrusion = own(r.Extrusion.createWithPlane(polyline(rings[0]), r.Plane.worldXY(), height, true));
      for (const hole of rings.slice(1)) check(extrusion.addInnerProfile(polyline(hole)), '无法创建内轮廓');
      check(extrusion.profileCount === rings.length && extrusion.isSolid, '挤出未闭合');
      return own(extrusion.toBrep(true));
    }
  }
}

const bounds = (min, max) => ({ min, max, size: max.map((x, i) => x - min[i]) });

// OpenNURBS control-point boxes overestimate a rotated circle or sphere.
// Project the generating profile through the same rigid transform instead.
function dimensions(object, transform) {
  const { type, size, radius, height, rings } = object;
  const intervals = axes.map(i => {
    const [x, y, z] = axes.map(j => transform['m' + i + j]);
    const offset = transform['m' + i + '3'];
    let low, high;
    if (type === 'sphere') {
      low = -radius; high = radius;
    } else if (type === 'cone' || type === 'cylinder') {
      const radial = Math.hypot(x, y);
      const top = (type === 'cylinder' ? radius : object.topRadius ?? 0) * radial;
      low = Math.min(-radius * radial, z * height - top);
      high = Math.max(radius * radial, z * height + top);
    } else {
      const profile = size ? [0, size[0] * x, size[1] * y, size[0] * x + size[1] * y]
        : rings[0].map(([a, b]) => a * x + b * y);
      const depth = z * (height ?? size?.[2] ?? 0);
      low = Math.min(...profile) + Math.min(0, depth);
      high = Math.max(...profile) + Math.max(0, depth);
    }
    return [number(low + offset), number(high + offset)];
  });
  return bounds(intervals.map(row => row[0]), intervals.map(row => row[1]));
}

function validGeometry(r, geometry, object) {
  check(geometry.isValid, '几何无效');
  if (object.type === 'polyline') {
    check(geometry instanceof r.PolylineCurve && geometry.isClosed === object.closed, '折线状态不符');
    return 'PolylineCurve';
  }
  if (object.floor) {
    check(geometry instanceof r.Mesh && geometry.isClosed, '凹槽网格未闭合');
    const [manifold, oriented, boundary] = geometry.isManifold(true);
    check(manifold && oriented && !boundary, '凹槽网格必须是有向闭合流形');
    return 'Mesh';
  }
  check(geometry instanceof r.Brep && geometry.isManifold && geometry.isSolid, '实体未闭合');
  return 'Brep';
}

function rgb(color) {
  const value = Number.parseInt(color.slice(1), 16);
  return { r: value >> 16, g: (value >> 8) & 255, b: value & 255, a: 255 };
}

function addFinish(r, own, table, { color, finish }) {
  const material = own(new r.Material());
  material.name = finish.name;
  material.diffuseColor = rgb(color);
  material.shine = finish.shine;
  material.reflectivity = finish.reflectivity;
  material.reflectionGlossiness = 1 - finish.roughness;
  material.fresnelReflections = finish.metalness < 0.5;
  material.toPhysicallyBased();
  const pbr = own(material.physicallyBased());
  check(pbr.supported, '无法创建物理材质');
  pbr.roughness = finish.roughness;
  pbr.metallic = finish.metalness;
  const index = table.add(material);
  check(index >= 0, '材质创建失败');
  return index;
}

function verifyFinish(r, own, table, attributes, { color, finish }) {
  check(attributes.materialSource === r.ObjectMaterialSource.MaterialFromObject
    && attributes.materialIndex >= 0 && attributes.materialIndex < table.count, '3DM 缺少对象材质');
  const material = own(table.get(attributes.materialIndex)), pbr = own(material.physicallyBased());
  const near = (a, b) => Math.abs(a - b) < 1e-6;
  check(material.name === finish.name && near(material.shine, finish.shine) && near(material.reflectivity, finish.reflectivity)
    && pbr.supported && near(pbr.roughness, finish.roughness) && near(pbr.metallic, finish.metalness), '3DM 回读材质参数不符');
  const expected = rgb(color), actual = attributes.objectColor, diffuse = material.diffuseColor, base = pbr.baseColor;
  check(attributes.colorSource === r.ObjectColorSource.ColorFromObject && ['r', 'g', 'b'].every(c =>
    actual[c] === expected[c] && diffuse[c] === expected[c] && near(base[c], expected[c] / 255)), '3DM 回读颜色不符');
}

function encode(r, objects) {
  const doc = new r.File3dm();
  try {
    // These tables and settings are borrowed from the owning File3dm.
    const settings = doc.settings(), layers = doc.layers(), table = doc.objects();
    settings.modelUnitSystem = r.UnitSystem.Millimeters;
    settings.modelAbsoluteTolerance = 0.001;
    const indices = new Map(), materials = doc.materials(), finishes = new Map();
    const entries = objects.map(object => scoped(own => {
      const { type, name, layer, rotate, move } = object;
      if (!indices.has(layer)) {
        const record = own(new r.Layer());
        record.name = layer;
        const index = layers.add(record);
        check(index >= 0, '图层创建失败');
        indices.set(layer, index);
      }
      const attributes = own(new r.ObjectAttributes());
      attributes.name = name;
      attributes.layerIndex = indices.get(layer);
      const { color, material, finish } = object;
      if (!finishes.has(finish.name)) finishes.set(finish.name, addFinish(r, own, materials, object));
      attributes.materialSource = r.ObjectMaterialSource.MaterialFromObject;
      attributes.materialIndex = finishes.get(finish.name);
      attributes.colorSource = r.ObjectColorSource.ColorFromObject;
      attributes.objectColor = rgb(color);
      const transform = own(rotate ? r.Transform.rotation(rotate.radians, rotate.axis, rotate.pivot) : r.Transform.identity());
      transform.m03 += move[0]; transform.m13 += move[1]; transform.m23 += move[2];
      const extents = dimensions(object, transform);
      const geometry = construct(r, own, object);
      check(geometry.transform(transform), '几何变换失败');
      const geometryType = validGeometry(r, geometry, object);
      const id = table.add(geometry, attributes);
      return { id, name, layer, type, color, material, geometryType, solid: type !== 'polyline', ...extents };
    }));
    const bytes = doc.toByteArray();
    check(bytes?.length > 0 && bytes.length <= 32 * 1024 * 1024, '3DM 数据大小异常');
    return { bytes: Uint8Array.from(bytes), entries, layerCount: indices.size };
  } finally { doc.destroy(); }
}

function verify(r, objects, { bytes, entries, layerCount }) {
  const doc = r.File3dm.fromByteArray(bytes);
  check(doc, '无法重新读取 3DM');
  try {
    const table = doc.objects(), layers = doc.layers(), materials = doc.materials();
    check(doc.settings().modelUnitSystem === r.UnitSystem.Millimeters && table.count === entries.length
      && layers.count === layerCount && new Set(entries.map(entry => entry.id)).size === entries.length,
      '3DM 回读单位或对象数量不符');
    entries.forEach((entry, index) => scoped(own => {
      const item = own(table.get(index)), attributes = own(item.attributes()), geometry = own(item.geometry());
      verifyFinish(r, own, materials, attributes, objects[index]);
      check(attributes.id === entry.id && attributes.name === entry.name && own(layers.get(attributes.layerIndex)).name === entry.layer
        && validGeometry(r, geometry, objects[index]) === entry.geometryType, '3DM 回读对象或图层不符');
      const box = own(geometry.getBoundingBox());
      check(box.isValid && axes.every(i => box.min[i] <= entry.min[i] + 0.001 && box.max[i] >= entry.max[i] - 0.001),
        '3DM 回读尺寸不符');
    }));
    const min = axes.map(i => Math.min(...entries.map(entry => entry.min[i])));
    const max = axes.map(i => Math.max(...entries.map(entry => entry.max[i])));
    return {
      units: 'mm', objectCount: entries.length, solidCount: entries.filter(entry => entry.solid).length,
      layerCount, materialCount: materials.count, geometryValid: true, readbackVerified: true, ...bounds(min, max), objects: entries,
    };
  } finally { doc.destroy(); }
}

let library;
export async function buildDirect3dm(plan) {
  const objects = parseDirectPlan(plan);
  library ??= import('rhino3dm/rhino3dm.min.js').then(module => module.default());
  const r = await library;
  const encoded = encode(r, objects);
  return { bytes: encoded.bytes, summary: verify(r, objects, encoded) };
}
