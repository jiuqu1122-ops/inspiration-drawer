// Runs in a disposable worker. The model and the CAD kernel stay on this device.
self.onmessage = async ({ data: file }) => {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let meshes;
    if (/\.3dm$/i.test(file.name)) {
      importScripts('rhino3dm.js', 'earcut.js', 'rhino-mesh.js');
      meshes = readRhinoMeshes(await rhino3dm(), bytes);
    } else {
      importScripts('occt-import-js.js');
      const occt = await occtimportjs();
      const result = occt.ReadStepFile(bytes, { linearUnit: 'millimeter' });
      if (!result.success || !result.meshes?.length) throw Error('STEP 中没有可三角化的实体或曲面，请检查文件是否完整。');
      meshes = result.meshes;
    }
    const chunks = [];
    let lines = [], vertices = 0, faces = 0;
    const append = line => {
      lines.push(line);
      if (lines.length === 8192) { chunks.push(lines.join('')); lines = []; }
    };
    for (const mesh of meshes) {
      const xyz = mesh.attributes?.position?.array, ids = mesh.index?.array;
      if (!ids?.length) continue;
      if (!xyz?.length || xyz.length % 3 || ids.length % 3) throw Error('曲面网格数据不完整。');
      if (faces + ids.length / 3 > 1000000 || vertices + xyz.length / 3 > 2000000) {
        throw Error('模型过于复杂，请单独导出要分析的零件。');
      }
      for (let i = 0; i < xyz.length; i += 3) {
        const x = xyz[i], y = xyz[i+1], z = xyz[i+2];
        if (![x, y, z].every(Number.isFinite)) throw Error('模型含有无效坐标。');
        append('v ' + x + ' ' + y + ' ' + z + '\n');
      }
      for (let i = 0; i < ids.length; i += 3) {
        const a = ids[i], b = ids[i+1], c = ids[i+2];
        if (![a,b,c].every(n => Number.isInteger(n) && n >= 0 && n < xyz.length / 3)) throw Error('曲面索引无效。');
        const first = vertices + 1;
        append('f ' + (first+a) + ' ' + (first+b) + ' ' + (first+c) + '\n');
      }
      faces += ids.length / 3;
      vertices += xyz.length / 3;
    }
    if (!faces) throw Error('文件仅包含点或曲线，没有可用于三维预览的面。');
    chunks.push(lines.join(''));
    self.postMessage({ mesh: new Blob(chunks, { type: 'text/plain' }), faces });
  } catch (error) {
    self.postMessage({ error: error?.message || '本机 CAD 读取器无法解析此文件。' });
  }
};
