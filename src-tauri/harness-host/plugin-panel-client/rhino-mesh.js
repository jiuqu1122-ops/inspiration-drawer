// Geometry adapters used only inside the disposable local CAD worker.
function* readRhinoMeshes(rhino, bytes) {
  const model = rhino.File3dm.fromByteArray(bytes);
  if (!model) throw Error('不是有效的 Rhino 3DM 文件，或读取器不支持其版本。');
  const objects = model.objects(), definitions = model.instanceDefinitions();
  const units = model.settings().modelUnitSystem;
  const factors = {
    Angstroms: 1e-7, Nanometers: 1e-6, Microns: 0.001, Millimeters: 1, Centimeters: 10,
    Decimeters: 100, Meters: 1000, Dekameters: 1e4, Hectometers: 1e5, Kilometers: 1e6,
    Megameters: 1e9, Gigameters: 1e12, Microinches: 0.0000254, Mils: 0.0254,
    Inches: 25.4, Feet: 304.8, Yards: 914.4, Miles: 1609344, PrinterPoints: 25.4/72,
    PrinterPicas: 25.4/6, NauticalMiles: 1852000, AstronomicalUnits: 149597870700000,
    LightYears: 9.4607304725808e18, Parsecs: 3.085677581491367e19,
  };
  const factor = Object.entries(factors).find(([name]) => rhino.UnitSystem[name].value === units.value)?.[1];
  if (!factor) throw Error('文件没有可换算为毫米的模型单位，请在 Rhino 文档属性中指定单位后保存。');
  const types = rhino.ObjectType;
  const fromMesh = mesh => {
    const buffers = mesh.toThreejsBuffers(false);
    return { position: buffers.position, index: buffers.index };
  };
  const fromBrep = function* (brep) {
    const faces = brep.faces();
    for (let i = 0; i < faces.count; i++) {
      const face = faces.get(i);
      const display = face.getMesh(rhino.MeshType.Render) || face.getMesh(rhino.MeshType.Any);
      if (display) { yield fromMesh(display); continue; }
      const single = face.duplicateFace(false);
      if (single?.isSurface) yield rhinoSurfaceGrid(face, face.orientationIsReversed);
      else if (face.isPlanar()) yield rhinoPlanarTrims(rhino, brep, face);
      else throw Error('修剪曲面缺少显示网格。请在 Rhino 着色视图打开并正常保存，或导出 STEP。');
    }
  };
  const geometryMeshes = function* (geometry) {
    const kind = geometry.objectType;
    if (kind === types.Mesh) yield fromMesh(geometry);
    else if (kind === types.Brep) yield* fromBrep(geometry);
    else if (kind === types.Extrusion) {
      const display = geometry.getMesh(rhino.MeshType.Render);
      if (display) yield fromMesh(display);
      else yield* fromBrep(geometry.toBrep(true));
    } else if (kind === types.Surface) yield rhinoSurfaceGrid(geometry, false);
    else if (kind === types.SubD) {
      const subd = geometry.duplicate();
      if (subd.faceCount > 50000 || !subd.subdivide() || !subd.subdivide()) throw Error('SubD 太复杂，无法生成显示网格。');
      const mesh = rhino.Mesh.createFromSubDControlNet(subd, false);
      if (!mesh) throw Error('SubD 网格生成失败。');
      yield fromMesh(mesh);
    }
  };
  let visited = 0;
  function* visit(object, matrices, ancestry) {
    if (++visited > 200000) throw Error('块实例过多，请单独导出要分析的零件。');
    const geometry = object.geometry();
    if (geometry.objectType === types.InstanceReference) {
      const id = geometry.parentIdefId;
      if (ancestry.includes(id) || ancestry.length >= 64) throw Error('块定义存在循环或嵌套过深。');
      const definition = definitions.findId(id);
      if (!definition) throw Error('缺少引用的块定义，请先将外部块嵌入 3DM。');
      const transforms = [geometry.xform.toFloatArray(true), ...matrices];
      for (const childId of definition.getObjectIds()) {
        const child = objects.findId(childId);
        if (!child) throw Error('块定义引用了缺失的对象。');
        yield* visit(child, transforms, [...ancestry, id]);
      }
      return;
    }
    // A mirrored block reverses triangle winding as well as transforming its vertices.
    const mirrored = matrices.reduce((flip, m) => {
      const determinant = m[0]*(m[5]*m[10]-m[6]*m[9]) - m[1]*(m[4]*m[10]-m[6]*m[8])
        + m[2]*(m[4]*m[9]-m[5]*m[8]);
      return flip !== (determinant < 0);
    }, false);
    for (const mesh of geometryMeshes(geometry)) {
      const xyz = Float64Array.from(mesh.position);
      for (let i = 0; i < xyz.length; i += 3) {
        let x = xyz[i], y = xyz[i+1], z = xyz[i+2];
        for (const m of matrices) {
          const tx = m[0]*x + m[1]*y + m[2]*z + m[3];
          const ty = m[4]*x + m[5]*y + m[6]*z + m[7];
          z = m[8]*x + m[9]*y + m[10]*z + m[11];
          x = tx; y = ty;
        }
        xyz[i] = x*factor; xyz[i+1] = y*factor; xyz[i+2] = z*factor;
      }
      const indices = mirrored ? Uint32Array.from(mesh.index) : mesh.index;
      if (mirrored) for (let i = 0; i < indices.length; i += 3) {
        [indices[i+1], indices[i+2]] = [indices[i+2], indices[i+1]];
      }
      yield { attributes: { position: { array: xyz } }, index: { array: indices } };
    }
  }
  for (let i = 0; i < objects.count; i++) {
    const object = objects.get(i);
    if (!object.attributes().isInstanceDefinitionObject) yield* visit(object, [], []);
  }
}

function rhinoSurfaceGrid(face, reversed) {
  const position = [], index = [];
  const [u0, u1] = face.domain(0), [v0, v1] = face.domain(1);
  const count = direction => face.degree(direction) === 1 && face.spanCount(direction) === 1
    ? 1 : Math.min(192, Math.max(32, face.spanCount(direction)*8));
  const nu = count(0), nv = count(1);
  for (let j = 0; j <= nv; j++) {
    for (let i = 0; i <= nu; i++) {
      position.push(...face.pointAt(u0+(u1-u0)*i/nu, v0+(v1-v0)*j/nv));
      if (i === nu || j === nv) continue;
      const a = j*(nu+1)+i, b = a+1, c = a+nu+2, d = a+nu+1;
      if (reversed) index.push(a,c,b, a,d,c);
      else index.push(a,b,c, a,c,d);
    }
  }
  return { position, index };
}

// Project the actual ordered boundary loops of a flat trimmed face. Inner rings remain holes.
function rhinoPlanarTrims(rhino, brep, face) {
  const outer = face.outerLoop();
  if (!outer) throw Error('修剪平面缺少外边界。');
  const loops = [outer], rings = face.loops, edges = brep.edges();
  for (let i = 0; i < rings.count; i++) {
    const loop = rings.get(i);
    if (loop.loopType === rhino.BrepLoopType.Inner) loops.push(loop);
  }
  const u = face.domain(0), v = face.domain(1);
  const normal = face.normalAt((u[0]+u[1])/2, (v[0]+v[1])/2);
  const axis = normal.map(Math.abs).indexOf(Math.max(...normal.map(Math.abs)));
  const position = [], flat = [], holes = [];
  for (const [ringIndex, ring] of loops.entries()) {
    if (ringIndex) holes.push(position.length/3);
    for (let i = 0; i < ring.trimCount; i++) {
      const trim = ring.trims.get(i);
      if (trim.edgeIndex < 0) continue;
      const edge = edges.get(trim.edgeIndex);
      const [a,b] = edge.domain;
      const count = edge.isLinear() ? 1 : Math.min(2048, Math.max(64, edge.spanCount * 8));
      for (let k = 0; k < count; k++) {
        const t = trim.isReversed ? 1-k/count : k/count;
        const point = edge.pointAt(a+(b-a)*t);
        position.push(...point);
        flat.push(point[(axis+1)%3], point[(axis+2)%3]);
      }
    }
  }
  const index = earcut(flat, holes);
  if (!index.length || earcut.deviation(flat, holes, 2, index) > 1e-5) throw Error('修剪平面的边界无法三角化。');
  if ((normal[axis] < 0) !== face.orientationIsReversed) {
    for (let i = 0; i < index.length; i += 3) [index[i+1], index[i+2]] = [index[i+2], index[i+1]];
  }
  return { position, index };
}
