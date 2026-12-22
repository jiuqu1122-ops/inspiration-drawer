// @ts-expect-error The browser tsconfig omits Node types. Only the test runs Python.
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { RhinoNativeArgumentError } from './rhinoArgumentRecovery';
import { canonicalRhinoScriptArguments, OFFICIAL_SCRIPT_GUIDANCE, resolveRhinoInputs, withRhinoInputs } from './rhinoOfficialInputs';
import type { RhinoNativeTool } from './rhinoProtocol';
import { validateRhinoNativeArguments } from './rhinoWorkflow';

const native: RhinoNativeTool = {
  name: 'rhino_native_run_python', rawName: 'run_python', transport: 'official-mcp', targetMode: 'draft',
  description: 'Run Python', readOnly: false, destructive: false,
  inputSchema: { type: 'object', properties: { script: { description: 'Script' } }, required: ['script'] },
};

describe('official Rhino Python input variants', () => {
  it('keeps native modeling and signature lookup without steering a reference image toward a fixed rectangular loft', () => {
    const offered = { function: { name: native.name, parameters: native.inputSchema } };
    const image = withRhinoInputs(offered, native);
    expect(image.function.parameters.properties).toEqual({ script: expect.any(Object), inspectMethods: expect.any(Object) });
    expect(OFFICIAL_SCRIPT_GUIDANCE).toContain('inspectMethods');
    expect(JSON.stringify(image) + OFFICIAL_SCRIPT_GUIDANCE).not.toMatch(/roundedRectangleSections|"operation":"box"/);
    expect(() => resolveRhinoInputs(native, { geometry: {} })).toThrow(/script/);
    expect(native.inputSchema.required).toEqual(['script']);
  });

  it('rejects private routing fields and invalid camera targets in the shared pre-dispatch validation', () => {
    for (const key of ['slot','pid','documentId','target','savedModelDraft','savedEmptyDraft','repairOf']) {
      const invalid = validateRhinoNativeArguments(native, { script:'pass', [key]: 'hidden-value' });
      expect(invalid).toMatchObject({ valid:false, invalid:[key], message:expect.stringContaining('操作未发送') });
      expect(JSON.stringify(invalid)).not.toContain('hidden-value');
    }
    const camera = { ...native, name:'rhino_native_get_viewport_image', rawName:'get_viewport_image', inputSchema:{} };
    expect(validateRhinoNativeArguments(camera, {target:{x:1,y:2,z:3}})).toEqual({valid:true});
    for (const target of [{x:0,y:0}, {x:0,y:0,z:Infinity}, {x:0,y:0,z:1,slot:2}, null]) {
      expect(validateRhinoNativeArguments(camera, {target})).toMatchObject({valid:false, invalid:['target']});
    }
    expect(validateRhinoNativeArguments(camera, {outputPath:'blocked'})).toMatchObject({valid:false});
  });
  it('uses plain script strings even when the native catalog omits their type', () => {
    const model = withRhinoInputs({ function: { name: native.name, parameters: native.inputSchema } }, native);
    expect(model.function.parameters.properties).toMatchObject({ script: { type: 'string' } });
    for (const script of [{ code: 'print(42)' }, { script: 'print(42)' }]) {
      const raw = JSON.stringify({ script });
      expect(JSON.parse(canonicalRhinoScriptArguments(native, raw))).toEqual({ script: 'print(42)' });
      expect(canonicalRhinoScriptArguments(undefined, raw)).toBe(raw);
    }
    for (const args of [{ script: { code: 'x', extra: 1 } }, {script: { script: 'x' }, documentId: 2},
      { script: ['x'] }, { script: { code: { code: 'x' } } }, { script: '' }]) {
      const raw = JSON.stringify(args);
      expect(canonicalRhinoScriptArguments(native, raw)).toBe(raw);
      expect(validateRhinoNativeArguments(native, args).valid).toBe(false);
    }
  });

  it('preserves the MCP script requirement and validates the compiled query against it', () => {
    const tool = withRhinoInputs({ function: { name: native.name, parameters: native.inputSchema } }, native);
    expect(tool.function.parameters.required).toBeUndefined();
    expect(tool.function.parameters.properties).toHaveProperty('inspectMethods');
    const query = { inspectMethods: ['Intersection.CurveBrep'] };
    expect(validateRhinoNativeArguments(native, query)).toMatchObject({ valid: false, missing: ['script'] });
    expect(validateRhinoNativeArguments(native, resolveRhinoInputs(native, query))).toEqual({ valid: true });
    expect(validateRhinoNativeArguments(native, resolveRhinoInputs(native, {}))).toMatchObject({ valid: false });
    expect(() => resolveRhinoInputs(native, { ...query, script: 'build()' })).toThrow(RhinoNativeArgumentError);
    expect(() => resolveRhinoInputs(native, { inspectMethods: ['Intersection.CurveBrep()'] })).toThrow(RhinoNativeArgumentError);
  });

  it('finds nested intersection methods and non-callable properties without executing them', () => {
    const inspectMethods = ['Intersection.CurveBrep', 'Mesh.SolidOrientation', 'Brep.CreateFromLoft', 'Brep.Unknown',
      'Layer.Name', 'Layer.Unknown', 'Layer.OptionalProperty', 'ObjectTable.ModifyAttributes',
      'Rhino.Geometry.Brep.CreateFromLoft', 'Rhino.Geometry.Intersect.Intersection.CurveBrep',
      'DocObjects.Tables.ObjectTable.ModifyAttributes', 'Rhino.DocObjects.Layer.Name'];
    const { script } = resolveRhinoInputs(native, { inspectMethods });
    const fixture = `
import sys, types
class Intersection:
    @staticmethod
    def CurveBrep():
        """Boolean CurveBrep(...)"""
        raise AssertionError("called CurveBrep")
class Mesh:
    @property
    def SolidOrientation(self):
        """Int32 SolidOrientation"""
        raise AssertionError("instantiated Mesh")
class Brep:
    @staticmethod
    def CreateFromLoft():
        """Brep[] CreateFromLoft(...)"""
        raise AssertionError("called CreateFromLoft")
rg = types.ModuleType("Rhino.Geometry")
rg.Mesh, rg.Brep = Mesh, Brep
class Incompatible:
    def __get__(self, instance, owner):
        raise RuntimeError("member not supported by this runtime")
class Layer:
    OptionalProperty = Incompatible()
    @property
    def Name(self):
        """String Name"""
        raise AssertionError("read an instance property")
class ObjectTable:
    @staticmethod
    def ModifyAttributes():
        """Boolean ModifyAttributes(...)"""
        raise AssertionError("modified a document")
rd = types.ModuleType("Rhino.DocObjects")
rd.Layer, rd.Tables = Layer, types.SimpleNamespace(ObjectTable=ObjectTable)
sys.modules["Rhino"] = types.SimpleNamespace(Geometry=rg, DocObjects=rd)
sys.modules["Rhino.DocObjects"] = rd
sys.modules["Rhino.Geometry"] = rg
sys.modules["Rhino.Geometry.Intersect"] = types.SimpleNamespace(Intersection=Intersection)
exec(compile(sys.stdin.read(), "<query>", "exec"))
`;
    const run = spawnSync('python', ['-I', '-S', '-B', '-X', 'utf8', '-c', fixture], {
      input: script, encoding: 'utf8', timeout: 10_000,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      'Intersection.CurveBrep': 'Boolean CurveBrep(...)',
      'Mesh.SolidOrientation': 'Int32 SolidOrientation',
      'Brep.CreateFromLoft': 'Brep[] CreateFromLoft(...)',
      'Brep.Unknown': 'unavailable',
      'Layer.Name': 'String Name',
      'Layer.Unknown': 'unavailable',
      'Layer.OptionalProperty': 'unavailable',
      'ObjectTable.ModifyAttributes': 'Boolean ModifyAttributes(...)',
      'Rhino.Geometry.Brep.CreateFromLoft': 'Brep[] CreateFromLoft(...)',
      'Rhino.Geometry.Intersect.Intersection.CurveBrep': 'Boolean CurveBrep(...)',
      'DocObjects.Tables.ObjectTable.ModifyAttributes': 'Boolean ModifyAttributes(...)',
      'Rhino.DocObjects.Layer.Name': 'String Name',
    });
  });
});
