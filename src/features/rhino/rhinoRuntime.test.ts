import { describe, expect, it, vi } from 'vitest';
import * as bundled from './runtime/entry';
import { invoke } from '@tauri-apps/api/core';
import { assertRhinoScriptPreflight, buildRhinoWorkflowInstruction, ensureRhinoRuntimeLoaded, guardRhinoGeometryStageScript, inspectRhinoScript, readRhinoModelingSkillResource, rhinoRuntimeStatus, validateRhinoRuntimeModule } from './rhinoRuntime';
import { RhinoNativeScriptPreflightError } from './rhinoArgumentRecovery';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => path }));

describe('independent Rhino runtime contract and bundled fallback', () => {
  it('rejects incompatible/incomplete modules before exposing their functions', () => {
    expect(() => validateRhinoRuntimeModule(bundled)).not.toThrow();
    expect(() => validateRhinoRuntimeModule({ ...bundled, apiVersion: 2 })).toThrow('incompatible');
    expect(() => validateRhinoRuntimeModule({ ...bundled, guardRhinoGhScript: undefined })).toThrow('incompatible');
    expect(() => validateRhinoRuntimeModule({ ...bundled, inspectRhinoScript: vi.fn(() => null) })).toThrow('self-check');
  });
  it('retains host error identities and the corrected enum preflight', () => {
    expect(() => assertRhinoScriptPreflight('rhino_native_run_python', { script: 'import Rhino.Geometry as rg\ncap=rg.PipeCapMode.None' })).toThrow(RhinoNativeScriptPreflightError);
    expect(() => assertRhinoScriptPreflight('rhino_native_run_python', { script: 'import Rhino.Geometry as rg\ncap=rg.PipeCapMode.NONE' })).not.toThrow();
    expect(() => assertRhinoScriptPreflight('rhino_native_run_python', { script: 'import Rhino.Geometry as rg\ncap=rg.PipeCapMode.ROUND' })).toThrow(/PipeCapMode\.Round/);
    expect(buildRhinoWorkflowInstruction()).toContain('PipeCapMode.NONE');
    expect(guardRhinoGeometryStageScript('stage=DrawerGeometryStage()')).toContain('<drawer-geometry-stage>');
  });
  it('keeps host checks and runtime-only rules while replacing the old nested Point3d diagnosis', async () => {
    const cached = (name: string, script: string) => {
      const issues = [];
      if (script.includes('Transform.Scale') && script.includes('Point3d')) {
        issues.push({ code: 'rhino_nonuniform_scale_requires_plane', line: 2, api: 'Transform.Scale' });
      }
      if (script.includes('cached_only')) issues.push({ code: 'cached_only', line: 3, api: name });
      return issues;
    };
    const oldRuntime = Object.keys(bundled).filter(name => name !== 'modelingSkillVersion').map(name => {
      const implementation = name === 'apiVersion' ? '1' : name === 'inspectRhinoScript' ? cached.toString() : '() => []';
      return `export const ${name} = ${implementation};`;
    }).join('\n');
    vi.mocked(invoke).mockResolvedValueOnce({ path: `data:text/javascript,${encodeURIComponent(oldRuntime)}`, version: 'cached-fixture', sha256: '' });
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    try {
      await ensureRhinoRuntimeLoaded();
      expect(rhinoRuntimeStatus().version).toBe('cached-fixture');
      expect(readRhinoModelingSkillResource('references/modeling-methods.md').content).toContain('SubD.CreateFromMesh');
      const python = 'rhino_native_run_python';
      const scale = 'import Rhino.Geometry as rg\nxf=rg.Transform.Scale(rg.Plane(rg.Point3d(x,y,z),rg.Vector3d.XAxis,rg.Vector3d.YAxis),1.25,0.72,0.42)';
      expect(inspectRhinoScript(python, scale)).toEqual([]);
      expect(inspectRhinoScript(python, scale + '\ncached_only()')).toMatchObject([{ code: 'cached_only' }]);
      expect(inspectRhinoScript(python, 'import Rhino.Geometry as rg\nxf=rg.Transform.Scale(rg.Point3d(x,y,z),1.25,0.72,0.42)'))
        .toMatchObject([{ code: 'rhino_nonuniform_scale_requires_plane', line: 2 }]);
      expect(inspectRhinoScript('rhino_native_run_csharp',
        'var xf = Rhino.Geometry.Transform.Scale(new Rhino.Geometry.Plane(new Rhino.Geometry.Point3d(x,y,z),a,b),2,3,4);')).toEqual([]);
      expect(inspectRhinoScript(python, 'item=doc.Objects.FindId(gid)\nitem.Attributes.CommitChanges()'))
        .toMatchObject([{ code: 'rhino_attributes_commit' }]);
      expect(guardRhinoGeometryStageScript('stage=DrawerGeometryStage()')).toContain('def require_groove(');
      expect(() => assertRhinoScriptPreflight('rhino_native_run_python', { script: 'import Rhino.Geometry as rg\ncap=rg.PipeCapMode.ROUND' })).toThrow(/PipeCapMode\.Round/);
      expect(() => assertRhinoScriptPreflight('rhino_native_run_python', {
        script: 'import Rhino.Geometry as rg\nrg.Torus(rg.Circle(plane, major), 0, minor)',
      })).toThrow(/Circle supplied where Plane is required/);
      expect(() => assertRhinoScriptPreflight('rhino_native_run_python', {
        script: 'import Rhino.Geometry as rg\nrg.Brep.CreatePipe(curve, r, True, cap, tol, angle)',
      })).toThrow(/fitRail/);
    } finally { vi.unstubAllGlobals(); }
  });
});
