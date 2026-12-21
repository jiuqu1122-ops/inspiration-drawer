// @ts-expect-error The browser tsconfig omits Node types; this fixture runs only in Vitest.
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildStructuredRhinoScript, rhinoStructuredGeometrySchema } from './rhinoStructuredGeometry';
import { inspectRhinoScript } from './rhinoScriptPreflight';

const box = { operation: 'box', size: [50, 20, 8], name: '主体', color: '#bf2424', layer: '外壳' };
const hole = { operation: 'cylinder', name: '刀具', origin: [4, 4, -1], height: 10, radius: 2 };
const cut = { operation: 'difference', name: '开孔外壳', ids: ['主体', '刀具'] };
const batch = (...parts: unknown[]) => ({ operation: 'batch', parts });
const profile = [[10, 0, 0], [0, 6, 0], [-10, 0, 0], [0, -6, 0]];
const top = profile.map(([x, y]) => [x, y, 12]);
const rounded = (z: number) => ({ width: 20, depth: 10, radius: 2, center: [0, 0, z] });
function scriptSteps(script: string) {
  const literal = script.match(/_drawer_build\(__rhino_doc__, json\.loads\((.+)\)\)\s*$/)?.[1];
  return JSON.parse(JSON.parse(literal!));
}

describe('structured Rhino build plan', () => {
  it('reports independent parameter problems together and never compiles a partially valid batch', () => {
    const invalid = batch(
      {operation:'loft', name:'outer', roundedRectangleSections:[0,1].map(z => ({...rounded(z), radius:6}))},
      {operation:'cylinder', name:'pin', axis:[0,0,0]},
      {operation:'extrude', name:'rim', vector:[0,0,0], points:profile},
    );
    expect(() => buildStructuredRhinoScript(invalid)).toThrow(/第 1 个截面[\s\S]+第 2 个截面[\s\S]+缺少参数 radius[\s\S]+缺少参数 height[\s\S]+axis[\s\S]+vector/);
    expect(() => buildStructuredRhinoScript(batch({ ...box, size:[0,1,-2] }, { ...hole, radius:-1 })))
      .toThrow(/parts\.0\.size\.0[\s\S]+parts\.0\.size\.2[\s\S]+parts\.1\.radius/);
  });
  it('advertises a flat provider schema without recursive refs or Unicode property regexes', () => {
    expect(rhinoStructuredGeometrySchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: { operation: { enum: expect.arrayContaining(['box', 'loft', 'batch']) },
        parts: { items: { type: 'object', required: expect.arrayContaining(['name', 'operation']) } } },
    });
    expect(JSON.stringify(rhinoStructuredGeometrySchema)).not.toMatch(/\$ref|\$schema|\\p\{/);
  });

  it('keeps every plan as data and passes the actual official Python preflight', () => {
    const input = batch(box, hole, cut, { operation: 'union', name: '总成', ids: ['开孔外壳', '球'] });
    input.parts.splice(3, 0, { operation: 'sphere', radius: 3, name: '球' });
    const script = buildStructuredRhinoScript(input);
    expect(inspectRhinoScript('rhino_native_run_python', script)).toEqual([]);
    expect(script).toContain('import Rhino.Geometry as rg');
    expect(script).toContain('rg.Surface.CreateExtrusion(');
    expect(script).not.toMatch(/ActiveDoc|Brep\.CreateFromExtrusion|\b(?:exec|eval)\(/);
    expect(scriptSteps(script)).toEqual(input.parts);
  });

  it('passes safe layer hierarchies as flat labels in the JSON plan without changing part references', () => {
    const outside = { ...box, layer: '盒体/外壳' }, bottom = { ...cut, layer: '盒体::底部' };
    const script = buildStructuredRhinoScript(batch(outside, hole, bottom));
    expect(inspectRhinoScript('rhino_native_run_python', script)).toEqual([]);
    expect(scriptSteps(script)).toEqual([{ ...box, layer: '盒体·外壳' }, hole, { ...cut, layer: '盒体·底部' }]);
    expect(outside.layer).toBe('盒体/外壳');
    expect(scriptSteps(buildStructuredRhinoScript({ ...box, layer: '展示 :: 盒体 / 左侧(1) :: 外壳' })))
      .toEqual([{ ...box, layer: '展示·盒体·左侧(1)·外壳' }]);
    expect(scriptSteps(buildStructuredRhinoScript(batch(outside, { ...hole, layer: '盒体::外壳' }))))
      .toEqual([{ ...box, layer: '盒体·外壳' }, { ...hole, layer: '盒体·外壳' }]);
  });

  it('refuses ambiguous flat labels in either order before dispatch', () => {
    const nested = { ...box, layer: 'Body/Shell' }, flat = { ...hole, layer: 'body·shell' };
    for (const input of [batch(nested, flat), batch(flat, nested),
      batch({ ...box, layer: 'A·B/C' }, { ...hole, layer: 'A/B·C' })]) {
      expect(() => buildStructuredRhinoScript(input)).toThrow(/parts\.1\.layer.*冲突/);
    }
  });

  it('limits separators to layers and rejects paths, empty segments, controls, code and excessive nesting', () => {
    for (const layer of ['A/', '/A', '::A', 'A::', 'A//B', 'A:: ::B', 'A/./B', 'A/../B', 'A/  /B',
      'C:/work', 'D:\\folder', 'https://example', 'A\\B', 'A:B', 'A/\nB', 'A/B\n', '\tA/B', 'A/"); print(1); #',
      'A/B/C/D/E', 'A/' + 'B'.repeat(99)]) {
      expect(() => buildStructuredRhinoScript(batch(box, { ...hole, layer })), layer).toThrow(/parts\.1\.layer/);
    }
    for (const name of ['盒体/外壳', '盒体::外壳']) {
      expect(() => buildStructuredRhinoScript({ ...box, name })).toThrow(/参数错误 name/);
      expect(() => buildStructuredRhinoScript(batch(box, hole, { ...cut, ids: [name, '刀具'] })))
        .toThrow(/parts\.2\.ids\.0/);
    }
  });

  it('accepts planar profiles, smooth or ruled lofts and revolution', () => {
    for (const step of [
      { operation: 'extrude', points: profile, vector: [0, 0, 2] },
      { operation: 'revolve', points: [[3, 0, 0], [4, 0, 2], [4, 0, 12]] },
      { operation: 'loft', profileCurve: 'polyline', sections: [profile, top] },
      { operation: 'loft', profileCurve: 'smooth', sections: [[...profile, profile[0]], top] },
      { operation: 'loft', roundedRectangleSections: [rounded(0), rounded(2), rounded(7)] },
    ]) expect(() => buildStructuredRhinoScript(step)).not.toThrow();
  });

  it('rejects code, unsupported fields, invalid dimensions or unbound operands before dispatch', () => {
    for (const input of [
      null, {}, { operation: 'box' }, { ...box, axis: [0, 0, 0] }, { ...box, size: [1, -1, 1] },
      { ...hole, height: NaN }, { ...hole, radius: Infinity }, { ...box, script: 'doc.Clear()' },
      { ...box, name: 'A"); print(1); #' }, { ...box, layer: 'unsafe\nprint("x")' }, { ...hole, color: 'blue' },
      { ...box, ids: ['old-id'] }, { ...hole, points: profile }, { operation: 'remove', ids: ['existing'] },
      { operation: 'loft', roundedRectangleSections: [rounded(0), rounded(2), rounded(1)] },
      { operation: 'loft', roundedRectangleSections: [rounded(0), { ...rounded(2), radius: 5 }] },
      { operation: 'loft', sections: [profile, top.slice(0, 3)] },
      { operation: 'loft', sections: [profile, top], roundedRectangleSections: [rounded(0), rounded(2)] },
      { operation: 'loft', profileCurve: 'smooth', sections: [profile.slice(0, 3), top.slice(0, 3)] },
      { operation: 'extrude', points: profile, vector: [0, 0, 0] },
      cut, batch(), batch(box, box), batch(box, { ...box, name: '' }), batch(box, cut),
      batch(box, hole, cut, { ...cut, name: '再次切割' }), batch(box, { ...cut, ids: ['主体', '主体'] }),
      batch(box, { ...cut, ids: ['主体', '12345678-abcd-0123-abcd-123456789012'] }),
      { ...batch(box), layer: 'bad' }, { ...box, parts: [hole] }, batch(batch(box)),
    ]) expect(() => buildStructuredRhinoScript(input), JSON.stringify(input)).toThrow();
  });
});

// Run the generated Python itself with a small fake binding, not a live Rhino
// document. These tests exercise data transfer, staging and rollback, not CAD math.
const fixture = String.raw`
import sys, types, json
from types import SimpleNamespace as NS
mode = sys.argv[1]
rg = types.ModuleType("Rhino.Geometry")
class Box:
    def __init__(self, plane, x, y, z):
        self.IsValid = self.IsSolid = not (mode == "invalid-solid" and z == 1.0)
        self.SolidOrientation = "Outward"
        self.size = NS(X=x, Y=y, Z=z)
    def ToBrep(self): return self
    def GetVolume(self): return self.size.X * self.size.Y * self.size.Z
    def GetBoundingBox(self, accurate): return NS(IsValid=True, Diagonal=self.size)
rg.Box, rg.Plane = Box, lambda *args: NS(IsValid=True)
rg.Point3d = rg.Vector3d = lambda *args: args
rg.Interval = lambda a,b: b-a
sys.modules["Rhino.Geometry"] = rg
sys.modules["Rhino"] = NS(Geometry=rg, UnitSystem=NS(Millimeters="mm"), RhinoMath=NS(UnitScale=lambda a,b: 0.1),
    DocObjects=NS(ObjectAttributes=NS, ObjectColorSource=NS(ColorFromObject=1)))
sys.modules["System"] = NS(Guid=NS(Empty=0))
sys.modules["System.Drawing"] = NS(Color=NS(FromArgb=lambda *rgb: rgb))
events = []
class Layers:
    CurrentLayerIndex = 0
    def FindByFullPath(self,name,missing): return 0
    def __getitem__(self,i): return NS(Name="外壳", IsLocked=mode=="locked", IsVisible=True, IsReference=False)
class Objects:
    items = {101: "user"}
    def AddBrep(self,shape,attr):
        events.append("add")
        if mode == "commit-error" and len(self.items) == 2: return 0
        oid = len(self.items)+1
        self.items[oid] = NS(Geometry=shape,Attributes=attr)
        return oid
    def FindId(self,oid): return self.items.get(oid)
    def Delete(self,oid,quiet): events.append("delete"); del self.items[oid]
__rhino_doc__ = NS(ModelAbsoluteTolerance=0.001, ModelUnitSystem="cm", Objects=Objects(), Layers=Layers(),
    BeginUndoRecord=lambda title: events.append("begin") or 1, EndUndoRecord=lambda serial: events.append("end"))
try:
    exec(compile(sys.stdin.read(), "<structured>", "exec"))
finally:
    print(json.dumps({"events": events, "objects": list(Objects.items.keys())}))
`;

function simulate(mode: string) {
  const input = buildStructuredRhinoScript(batch(box, { ...box, size: [5, 4, 10], name: '小件' }));
  // Match the other Rhino Python fixtures. Cold startup on Windows CI may exceed Vitest's default timeout.
  const run = spawnSync('python', ['-I', '-S', '-B', '-X', 'utf8', '-c', fixture, mode], { input, encoding: 'utf8', timeout: 30_000 });
  if (run.error) throw run.error;
  return run;
}

describe('structured Rhino document staging', { timeout: 45_000 }, () => {
  it('converts document units and reads back IDs, names and bounds', () => {
    const run = simulate('ok');
    expect(run.status, run.stderr).toBe(0);
    const [summary, log] = run.stdout.trim().split(/\r?\n/);
    expect(JSON.parse(summary.replace(/^DRAWER_STRUCTURED_GEOMETRY_V1 /, '')).parts).toMatchObject([
      { name: '主体', id: '2', sizeMm: [50, 20, 8], volumeMm3: 8000, solid: true },
      { name: '小件', id: '3', sizeMm: [5, 4, 10] },
    ]);
    expect(JSON.parse(log)).toEqual({ events: ['begin', 'add', 'add', 'end'], objects: [101, 2, 3] });
  });
  it.each(['invalid-solid', 'locked'])('refuses %s before any document change', mode => {
    const run = simulate(mode);
    expect(run.status, run.stderr).toBe(0);
    const [summary, log] = run.stdout.trim().split(/\r?\n/);
    expect(summary).toMatch(/^DRAWER_GEOMETRY_REJECTED_V1 \{"error":/);
    expect(JSON.parse(log)).toEqual({ events: [], objects: [101] });
  });
  it('removes only new objects after a failed append and never emits a preflight rejection', () => {
    const run = simulate('commit-error');
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('Could not add');
    expect(JSON.parse(run.stdout)).toEqual({ events: ['begin', 'add', 'add', 'delete', 'end'], objects: [101] });
  });
});
