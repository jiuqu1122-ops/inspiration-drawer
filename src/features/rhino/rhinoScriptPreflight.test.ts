import { describe, expect, it } from 'vitest';
import { assertRhinoScriptPreflight, inspectRhinoScript, rhinoScriptFailureExplanation, RhinoNativeMcpToolError, isConfirmedRhinoScriptFailure } from './rhinoScriptPreflight';
import { RhinoNativeScriptPreflightError, rhinoArgumentRejection, rhinoArgumentRepairCount, rhinoGhReflectionRecoveryState, unresolvedRhinoArgumentRejection } from './rhinoArgumentRecovery';

const python = 'rhino_native_run_python';
const bad = 'face = regions[0].Faces[0]\nsolid = Rhino.Geometry.Surface.CreateExtrusion(face, direction)';
const native = { name: python, description: 'test', readOnly: false, destructive: false, inputSchema: { required: ['script'] } };

describe('GH2 SDK compatibility for native canvas inspection', () => {
  it('rejects both incompatible calls from the hammer-texture turn before dispatch', () => {
    const pluginProbe = 'import Rhino\nfor plugin in Rhino.PlugIns.PlugIn.GetLoadedPlugIns():\n    print(plugin.Name)';
    const canvasProbe = "import Eto.Forms as forms\ned=next(w for w in forms.Application.Instance.Windows if w.GetType().FullName=='Grasshopper2.UI.Editor')\nfor ob in ed.Canvas.Document.Objects:\n    print(ob.GetType().FullName)";
    expect(inspectRhinoScript(python, pluginProbe)).toMatchObject([{code: 'rhino_plugin_loaded_api_missing', line: 2}]);
    expect(inspectRhinoScript(python, canvasProbe)).toMatchObject([{code: 'rhino_gh2_object_list_not_iterable', line: 3}]);
    expect(() => assertRhinoScriptPreflight(python, {script: canvasProbe})).toThrow(RhinoNativeScriptPreflightError);
  });

  it('tracks direct GH2 document aliases and keeps GH1, Rhino and corrected scripts working', () => {
    const imports = 'from Grasshopper2.UI import Editor as E\ncanvas=E.Instance.Canvas\ndoc=canvas.Document\n';
    expect(inspectRhinoScript(python, imports + 'items = doc.Objects\nprint(list(items))'))
      .toMatchObject([{code: 'rhino_gh2_object_list_not_iterable', line: 5}]);
    for (const script of [
      imports + 'print(list(doc.Objects.Forwards))',
      imports + 'doc=other\nprint(list(doc.Objects))',
      'from Grasshopper import Instances\nfor obj in Instances.ActiveCanvas.Document.Objects:\n    print(obj)',
      'for o in __rhino_doc__.Objects:\n    print(o)',
      'from Rhino.PlugIns import PlugIn\nprint(PlugIn.GetInstalledPlugIns())',
      'source = "Rhino.PlugIns.PlugIn.GetLoadedPlugIns()"\n# for obj in Grasshopper2.UI.Editor.Instance.Canvas.Document.Objects:',
    ]) expect(inspectRhinoScript(python, script)).toEqual([]);
  });

  it('rejects a synchronous GH2 solve inside Python but permits unrelated waits and asynchronous starts', () => {
    const active = 'import Grasshopper2 as gh\ndoc = gh.UI.Editor.Instance.Canvas.Document\nsolver = doc.Solution\n';
    const scratch = 'from Grasshopper2.Doc import Document, DocumentState\ndoc = Document(DocumentState(0))\n';
    for (const script of [active + 'solver.StartWait()', active + 'solver.Start(mode).Wait()',
      active + 'value = solver.Start(mode).Result', active + 'solver.Start(mode).GetAwaiter().GetResult()',
      active + 'pending = solver.Start(mode)\nalias = pending\nalias.Wait()',
      scratch + 'doc.Solution.StartWait()']) {
      expect(inspectRhinoScript(python, script)).toMatchObject([{code:'rhino_gh2_sync_solve_from_script'}]);
    }
    for (const script of [active + 'solver.Start(mode)', 'value = other.Solution.StartWait()', active + 'print("solver.StartWait()")']) {
      expect(inspectRhinoScript(python, script)).toEqual([]);
    }
  });
});

describe('GH2 nullable label introspection', () => {
  const header = 'from Grasshopper2.UI import Editor\n';
  it('rejects the reported null Pins dereference before dispatch with an actionable helper', () => {
    const issues = inspectRhinoScript(python, header + 'print(o.Pins.GetType())');
    expect(issues).toMatchObject([{code: 'rhino_gh2_nullable_pins', line: 2}]);
    expect(issues[0].instruction).toContain('drawer_gh2_labels');
  });
  it('allows a direct None guard and ignores comments, embedded source and unrelated APIs', () => {
    for(const script of [header + 'if o.Pins is not None:\n    print(o.Pins.GetType())',
      header + 'if o.Pins is not None:\n    x = 1\n    if x:\n        print(o.Pins.GetType())',
      header + 'print(o.Pins.GetType() if o.Pins is not None else None)',
      header + '# o.Pins.GetType()\nsource = "o.Pins.GetType()"', 'print(o.Pins.GetType())',
      header + 'drawer_gh2_labels({"mode":"inspect"})']) {
      expect(inspectRhinoScript(python, script)).toEqual([]);
    }
    expect(inspectRhinoScript(python, header + 'if o.Pins is not None:\n    x=1\nelse:\n    print(o.Pins.GetType())')[0].code).toBe('rhino_gh2_nullable_pins');
  });
});

const ghReflectionProbe = `import System
for asm in System.AppDomain.CurrentDomain.GetAssemblies():
 if 'Grasshopper' in asm.GetName().Name:
  print(asm.GetName().Name)
  if '2' in asm.GetName().Name:
   for t in asm.GetTypes():
    if t.Name in ['Instances','DocumentServer','Editor'] or 'ScriptComponent' in t.Name:
     print(t.FullName)`;

// API-signature fixtures are fragments, not complete executable modules.
const inspectGeometryFragment = (name: string, script: string) => inspectRhinoScript(name,script).filter(issue => issue.code !== 'rhino_python_missing_import');

describe('Grasshopper reflection compatibility preflight', () => {
  it('rejects the known read-only Assembly.GetTypes probe before Rhino dispatch', () => {
    expect(inspectGeometryFragment(python, ghReflectionProbe)).toEqual([expect.objectContaining({
      code: 'rhino_gh_reflection_scan',
      api: 'System.Reflection Assembly.GetTypes',
    })]);
    expect(() => assertRhinoScriptPreflight(python, { script: ghReflectionProbe }))
      .toThrow(RhinoNativeScriptPreflightError);
    try { assertRhinoScriptPreflight(python, { script: ghReflectionProbe }); }
    catch (error) { expect((error as RhinoNativeScriptPreflightError).correctionTool).toBe('rhino_native_g2_get_canvas_graph'); }
  });

  it('does not intercept GH scripts that can write geometry or component code', () => {
    expect(inspectGeometryFragment(python, `${ghReflectionProbe}\n__rhino_doc__.Objects.AddPoint((0, 0, 0))`)).toEqual([]);
    expect(inspectGeometryFragment(python, `${ghReflectionProbe}\ncomponent.Code = 'x = 1'`)).toEqual([]);
    expect(inspectGeometryFragment('rhino_native_run_csharp', ghReflectionProbe)).toEqual([]);
  });
});

describe('Rhino extrusion API preflight (local, no script execution)', () => {
  it.each([
    bad,
    'Rhino.Geometry.Surface.CreateExtrusion(regions[0].Faces[0], direction)',
    'from Rhino.Geometry import Surface\nSurface.CreateExtrusion(brep.Faces[0], direction)',
    'from Rhino.Geometry import Surface as S\nS.CreateExtrusion(brep.Faces[0], direction)',
    'import Rhino.Geometry as rg\nrg.Surface.CreateExtrusion(brep.Faces[0], direction)',
    'from Rhino import Geometry as g\ng.Surface.CreateExtrusion(brep.Faces[0], direction)',
    'import Rhino as R\nR.Geometry.Surface.CreateExtrusion(brep.Faces[0], direction)',
    'face = regions[0].Faces[0]\nalias = face\nRhino.Geometry.Surface.CreateExtrusion(alias, direction)',
    'Rhino.Geometry.Surface.CreateExtrusion(\n  regions[0].Faces[0],\n  Rhino.Geometry.Vector3d(0, 5, 0)\n)',
    'face = brep.Faces[0] # retain inner loops\nRhino.Geometry.Surface.CreateExtrusion(face, direction)',
  ])('rejects a face-to-curve mismatch before dispatch: %s', script => {
    const issues = inspectGeometryFragment(python, script);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'rhino_surface_extrusion_argument_type', actualType: 'BrepFace supplied where Curve is required' });
    expect(issues[0].instruction).toContain('preserve all inner loops');
    expect(() => assertRhinoScriptPreflight(python, { script })).toThrow(RhinoNativeScriptPreflightError);
  });
  it.each([
    'Surface.CreateExtrusion(region.ToBrep(), direction)',
    'Surface.CreateExtrusion(Brep.CreatePlanarBreps(loops, tol)[0], direction)',
    'Surface.CreateExtrusion(Brep.CreatePlanarBreps(loops, tol), direction)',
    'Surface.CreateExtrusion(Vector3d(0,0,5), direction)',
    'Surface.CreateExtrusion(profile, True)',
    'Surface.CreateExtrusion(profile, LineCurve(start, end))',
  ])('rejects other known incorrect overload types: %s', script => expect(inspectGeometryFragment(python, script)).toHaveLength(1));
  it.each([
    'Surface.CreateExtrusion(profile, Vector3d(0,0,5))',
    'profile = PolylineCurve(points)\nSurface.CreateExtrusion(profile, direction)',
    'face.CreateExtrusion(pathCurve, True)',
    'regions[0].Faces[0].CreateExtrusion(LineCurve(start, end), True)',
    'Surface.CreateExtrusion(region.Faces[0].OuterLoop.To3dCurve(), direction)',
    'face = brep.Faces[0]\nface = curve\nSurface.CreateExtrusion(face, direction)',
    'face = brep.Faces[0]\ndef unrelated(face):\n return Surface.CreateExtrusion(face, direction)',
    '# Surface.CreateExtrusion(region.Faces[0], direction)\nprint("done")',
    'source = "Surface.CreateExtrusion(region.Faces[0], direction)"',
    "component.Code = '''Surface.CreateExtrusion(region.Faces[0], direction)'''",
    'def dynamic(face, direction):\n return Surface.CreateExtrusion(face, direction)',
    'Surface = custom_api\nSurface.CreateExtrusion(region.Faces[0], direction)',
  ])('does not guess dynamic types or reject valid calls/embedded GH code: %s', script => expect(inspectGeometryFragment(python, script)).toEqual([]));
  it('also catches direct and alias-assigned C# BrepFace arguments', () => {
    expect(inspectGeometryFragment('rhino_native_run_csharp', 'using RG=Rhino.Geometry;\nvar face=brep.Faces[0];\nvar solid=RG.Surface.CreateExtrusion(face, direction);')).toHaveLength(1);
    expect(inspectGeometryFragment('rhino_native_run_csharp', '// Surface.CreateExtrusion(brep.Faces[0], direction)')).toEqual([]);
  });
  it('provides exact source line, typed receipt and bounded-repair accounting', () => {
    try { assertRhinoScriptPreflight(python, { script: bad }); throw new Error('expected rejection'); }
    catch (error) {
      expect(error).toBeInstanceOf(RhinoNativeScriptPreflightError);
      const receipt = rhinoArgumentRejection(native, error as Error);
      expect(receipt).toMatchObject({ kind: 'rhino_native_script_preflight', dispatched: false, scriptExecuted: false, documentChanged: false, correctionTool: python, issues: expect.arrayContaining([expect.objectContaining({ line: 2, code:'rhino_surface_extrusion_argument_type' })]) });
      expect(rhinoArgumentRepairCount([{ toolName: python, resultJson: JSON.stringify(receipt) } as any])).toBe(1);
      expect(rhinoArgumentRepairCount([{ toolName: python, resultJson: JSON.stringify({ ...receipt, dispatched: true }) } as any])).toBe(0);
    }
  });
  it('keeps recovery open through GH2 discovery and requires a build receipt', () => {
    let receipt: any;
    try { assertRhinoScriptPreflight(python, { script: ghReflectionProbe }); }
    catch (error) { receipt = rhinoArgumentRejection(native, error as Error); }
    const rejected: any = { toolName: python, status: 'error', resultJson: JSON.stringify(receipt) };
    const inspected: any = { toolName: 'rhino_native_g2_get_canvas_graph', status: 'completed', resultJson: JSON.stringify({ source: 'rhino', content: '{}' }) };
    const searched: any = { toolName: 'rhino_native_g2_search_components', status: 'completed', resultJson: JSON.stringify({ source: 'rhino', content: '[]' }) };
    expect(rhinoGhReflectionRecoveryState([rejected])).toBe('inspect');
    expect(rhinoGhReflectionRecoveryState([rejected, inspected])).toBe('continue');
    expect(rhinoGhReflectionRecoveryState([rejected, inspected, searched])).toBe('continue');
    expect(rhinoGhReflectionRecoveryState([rejected, inspected, searched], true)).toBe('failed');
    expect(rhinoGhReflectionRecoveryState([rejected, inspected, searched, { toolName: 'rhino_native_g2_apply_graph', status: 'completed', resultJson: JSON.stringify({ source: 'rhino', content: 'graph built' }) }], true)).toBe('complete');
    expect(rhinoGhReflectionRecoveryState([rejected, inspected, searched, { toolName: 'rhino_native_g2_apply_graph', status: 'error', resultJson: JSON.stringify({ error: 'component placement failed' }) }], true)).toBe('failed');
  });

  it('considers the read-only GH canvas correction a valid recovery step', () => {
    let receipt: any;
    try { assertRhinoScriptPreflight(python, { script: ghReflectionProbe }); }
    catch (error) { receipt = rhinoArgumentRejection(native, error as Error); }
    const calls: any[] = [
      { toolName: python, status: 'error', resultJson: JSON.stringify(receipt) },
      { toolName: 'rhino_native_g2_get_canvas_graph', status: 'completed', resultJson: JSON.stringify({ source: 'rhino', content: '{}' }) },
    ];
    expect(unresolvedRhinoArgumentRejection(calls)).toMatchObject({ toolName: 'rhino_native_g2_get_canvas_graph' });
    calls.push({ toolName: 'rhino_native_g2_apply_graph', status: 'completed', resultJson: JSON.stringify({ source: 'rhino', content: 'graph built' }) });
    expect(unresolvedRhinoArgumentRejection(calls)).toBeUndefined();
  });
  it('does not inspect unrelated native tools or malformed schema arguments', () => {
    expect(inspectGeometryFragment('rhino_native_get_context', bad)).toEqual([]);
    expect(() => assertRhinoScriptPreflight(python, {})).not.toThrow();
  });
  it('explains the exact remote error without classifying it as recoverable', () => {
    const remote = 'Rhino.Geometry.BrepFace value cannot be converted to Rhino.Geometry.Curve in method Rhino.Geometry.Surface CreateExtrusion(Rhino.Geometry.Curve, Rhino.Geometry.Vector3d)';
    expect(rhinoScriptFailureExplanation(remote)).toContain('BrepFace.CreateExtrusion');
    expect(rhinoScriptFailureExplanation('Timeout: outcome unknown')).toBeUndefined();
    expect(rhinoScriptFailureExplanation('Boolean operation failed')).toBeUndefined();
  });
});


describe('structured settled error detection (inspection only)',()=>{
 it('does not infer completion from arbitrary error text or a local exception',()=>{
  const traceback='Traceback (most recent call last):\n line 58\nTypeError: invalid argument';
  expect(isConfirmedRhinoScriptFailure(new Error(traceback))).toBe(false);
  expect(isConfirmedRhinoScriptFailure(new RhinoNativeMcpToolError(traceback))).toBe(true);
  expect(isConfirmedRhinoScriptFailure(new RhinoNativeMcpToolError('TimeoutException: '+traceback))).toBe(false);
  expect(isConfirmedRhinoScriptFailure(new RhinoNativeMcpToolError('Rhino is busy or showing a dialog'))).toBe(false);
 });
 it.each(['KeyError','ImportError','ModuleNotFoundError','UnboundLocalError','OverflowError',
  'System.InvalidOperationException','System.ArgumentException','System.ArithmeticException'])(
 'allows only inspection for a trusted terminal %s traceback',type=>{
  const traceback='Traceback:\n  File "<python>", line 7, in build_part\n'+type+': 未保存自由文本。';
  expect(isConfirmedRhinoScriptFailure(new RhinoNativeMcpToolError(traceback))).toBe(true);
  expect(isConfirmedRhinoScriptFailure(new Error(traceback))).toBe(false);
 });
 it.each(['Failed','KeyError: missing','Traceback:\nFailed: no result',
  'Traceback:\nKeyError: missing\nexecution still pending','Traceback (quoted):\nKeyError: missing',
  'RHINO_NATIVE_OUTCOME_UNCONFIRMED: no receipt','IPC_RESPONSE_LOST: disconnected',
  'NATIVE_EXECUTION_OUTCOME_UNKNOWN: no receipt','RPC_CONNECTION_LOST: disconnected',
  'TimeoutException: expired','TaskCanceledException: stopped'])(
 'does not infer settled execution from %s, even beside a traceback',message=>{
  const traceback='Traceback:\n  File "<python>", line 7\nKeyError: 未保存自由文本。';
  const text=message.startsWith('Traceback')||message==='Failed'||message==='KeyError: missing'
   ?message:message+'\n'+traceback;
  expect(isConfirmedRhinoScriptFailure(new RhinoNativeMcpToolError(text))).toBe(false);
 });
});


describe('extrusion argument counts and multiline syntax',()=>{
 it('recognizes a trailing comma without losing the face type',()=>{
  expect(inspectGeometryFragment('rhino_native_run_python','Surface.CreateExtrusion(\n brep.Faces[0],\n Vector3d(0,0,1),\n)')).toHaveLength(1);
 });
 it.each(['Surface.CreateExtrusion(profile)','Surface.CreateExtrusion(profile,direction,True)'])('rejects an invalid API overload before execution: %s',script=>{
  expect(inspectGeometryFragment('rhino_native_run_python',script)[0]).toMatchObject({code:'rhino_surface_extrusion_arity'});
 });
});

describe('self-contained native Python imports before dispatch',()=>{
 it.each([
  ['System.Guid.Empty','System',1],
  ['from System import Guid\nattrs.ObjectColor = System.Drawing.Color.Red','System',2],
  ['import Rhino.Geometry as rg\nids = System.Collections.Generic.List[System.Guid]()','System',2],
  ['doc.Objects.AddBrep(solid)\nattrs.ObjectColor = System.Drawing.Color.Red','System',2],
  ['color = Rhino.ApplicationSettings.AppearanceSettings.DefaultLayerColor','Rhino',1],
  ['angle = math.pi','math',1],
  ['pt = rg.Point3d(0,0,0)','rg',1],
  ['sc.doc.Views.Redraw()','sc',1],
  ['import Rhino\nfrom Rhino.Geometry import *\nd=__rhino_doc__\nprint(Brep.CreateFromLoft.__doc__); print(NurbsSurface.CreateThroughPoints.__doc__)', 'Brep',4],
  ['import Rhino.Geometry as rg\np=Point3d(0,0,0)', 'Point3d',2],
 ])('rejects missing %s import before any native request', (script,name,line)=>{
   expect(inspectRhinoScript(python,script)).toContainEqual(expect.objectContaining({code:'rhino_python_missing_import',api:name,line}));
   try{assertRhinoScriptPreflight(python,{script});throw new Error('expected rejection');}catch(error){
    expect(error).toBeInstanceOf(RhinoNativeScriptPreflightError);const receipt=rhinoArgumentRejection(native,error as Error);
    expect(receipt).toMatchObject({dispatched:false,scriptExecuted:false,documentChanged:false,correctionTool:python});
   }
 });
 it.each([
  'import System\nx=System.Guid.Empty',
  'import System.Drawing\nx=System.Drawing.Color.Red',
  'import System as S\nx=S.Guid.Empty',
  'from System import Guid\nx=Guid.Empty',
  'from System import (\n Guid,\n String\n)\nx=Guid.Empty',
  'from System.Drawing import Color\nx=Color.Red',
  'import Rhino.Geometry as rg\nx=rg.Point3d(0,0,0)',
  'import Rhino, System, math\nx=System.Guid.Empty',
  '# System.Guid.Empty\ntext="System.Drawing.Color.Red"',
  'code="""x=System.Guid.Empty"""',
  'def operate(System):\n return System.Guid.Empty',
  'System = get_dynamic_namespace()\nx=System.Guid.Empty',
  'from library import System\nx=System.Guid.Empty',
  'from library import *\nx=System.Guid.Empty',
  'from Rhino.Geometry import Brep\nprint(Brep.CreateFromLoft.__doc__)',
  'import Rhino.Geometry as G\nprint(G.Brep.CreateFromLoft.__doc__)',
  'from Rhino.Geometry import (Brep, Point3d)\np=Point3d(0,0,0)',
  'from Rhino.Geometry import *\n# Brep.JoinBreps()\nprint("Brep.CreateFromLoft")',
  'globals().update(dynamic_bindings)\nx=System.Guid.Empty',
  'from __future__ import annotations\ndef f(x: System.Guid): pass',
  'obj.System.Guid.Empty',
 ])('does not reject valid bindings, strings/comments, or unknown dynamic code: %s',script=>{
  expect(inspectRhinoScript(python,script).filter(issue=>issue.code==='rhino_python_missing_import')).toEqual([]);
 });
 it('never rewrites code or treats a remote NameError as a zero-write retry',()=>{
  const script='attrs.ObjectColor=System.Drawing.Color.Red';expect(()=>assertRhinoScriptPreflight(python,{script})).toThrow();expect(script).toBe('attrs.ObjectColor=System.Drawing.Color.Red');
  const remote=new RhinoNativeMcpToolError('Traceback (most recent call last):\n line 65\nNameError: name \'System\' is not defined');
  expect(isConfirmedRhinoScriptFailure(remote)).toBe(true);expect(remote).not.toBeInstanceOf(RhinoNativeScriptPreflightError);
 });
});


describe('Rhino object API and singular-transform preflight', () => {
  it('reports both invalid calls before even the first script write is dispatched', () => {
    const script = [
      'import Rhino.Geometry as rg',
      'gid = doc.Objects.AddBrep(body)',
      'o = doc.Objects.FindId(gid); o.Attributes.ObjectColor = color; o.Attributes.CommitChanges()',
      'part = rg.Brep.CreateFromSphere(',
      '    rg.Sphere(c, 1.0), 12, 8,',
      ')',
    ].join('\n');
    expect(inspectRhinoScript(python, script)).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'rhino_attributes_commit', line: 3, instruction: expect.stringContaining('ModifyAttributes(obj.Id, attrs, True)') }),
      expect.objectContaining({ code: 'rhino_sphere_arity', line: 4, instruction: expect.stringContaining('Brep.CreateFromSphere(Sphere(center, radius))') }),
    ]));
    try {
      assertRhinoScriptPreflight(python, { script });
      throw new Error('Expected a local rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(RhinoNativeScriptPreflightError);
      expect(rhinoArgumentRejection(native, error as Error)).toMatchObject({
        correctionTool: python, dispatched: false, scriptExecuted: false, documentChanged: false,
      });
    }
  });
  it.each([
    'item = __rhino_doc__.Objects.FindId(gid)\nitem.Attributes.CommitChanges()',
    'doc=__rhino_doc__\nfor o in doc.Objects:\n    print(o.Attributes.Name)\ndef add(gid):\n    o=doc.Objects.FindId(gid); o.Attributes.Name=name\n    o.Attributes.ObjectColor=color; o.Attributes.CommitChanges()\nfor gid in ids:\n    o=doc.Objects.FindId(gid)',
    'import scriptcontext as sc\ndoc = sc.doc\nitem = doc.Objects.FindId(get_id())\na = item.Attributes.Duplicate()\na.CommitChanges()',
    'obj = doc.Objects.FindByRuntimeSerialNumber(serial); a = obj.Attributes; a.CommitChanges()',
  ])('tracks attribute receivers only through direct document lookups in %s', script => {
    expect(inspectRhinoScript(python, script)).toMatchObject([{ code: 'rhino_attributes_commit' }]);
  });
  it.each([
    'o = doc.Objects.FindId(id)\no.Attributes.ObjectColor = color\no.CommitChanges()',
    'o = doc.Objects.FindId(id)\na = o.Attributes.Duplicate()\na.Name = "part"\nassert doc.Objects.ModifyAttributes(o.Id, a, True)',
    'o = custom_api()\no.Attributes.CommitChanges()',
    'o = other.Objects.FindId(id)\no.Attributes.CommitChanges()',
    'doc = custom_api()\no = doc.Objects.FindId(id)\no.Attributes.CommitChanges()',
    'o = custom(doc.Objects.FindId(id))\no.Attributes.CommitChanges()',
    'o = doc.Objects.FindId(id).custom()\no.Attributes.CommitChanges()',
    'o = doc.Objects.FindId(id)\no = another_api()\no.Attributes.CommitChanges()',
    'o = doc.Objects.FindId(id)\nfor o in other.Objects:\n    o.Attributes.CommitChanges()',
    'for o in doc.Objects:\n    print(o)\no = custom()\no.Attributes.CommitChanges()',
    'o = doc.Objects.FindId(id)\ndef update(o):\n    o.Attributes.CommitChanges()',
    'o = doc.Objects.FindId(id)\nupdate = lambda o: o.Attributes.CommitChanges()',
    'o = doc.Objects.FindId(id)\ncustom.o.Attributes.CommitChanges()',
    'o = doc.Objects.FindId(id)\ngetattr(o.Attributes, method)()',
    'o = doc.Objects.FindId(id)\ns = "o.Attributes.CommitChanges()"\n# o.Attributes.CommitChanges()',
  ])('allows valid commits and skips uncertain object receivers in %s', script => {
    expect(inspectRhinoScript(python, script)).toEqual([]);
  });
  it('keeps a remote attribute failure distinct from a local rejection', () => {
    const error = new RhinoNativeMcpToolError("AttributeError: 'ObjectAttributes' object has no attribute 'CommitChanges'");
    expect(rhinoScriptFailureExplanation(error)).toContain('不要重复添加几何体');
    expect(error).not.toBeInstanceOf(RhinoNativeScriptPreflightError);
  });
  it('gives conditional loft advice for a geometry error without banning closed lofts', () => {
    const error = new RhinoNativeMcpToolError('Exception: core geometry invalid');
    expect(rhinoScriptFailureExplanation(error)).toContain('closed=True');
    expect(inspectRhinoScript(python, 'import Rhino.Geometry as rg\nrg.Brep.CreateFromLoft(cs, a, b, rg.LoftType.Normal, True)')).toEqual([]);
  });
  it('rejects the reported document-object mesh API before any model writes run', () => {
    const script = 'import Rhino\nobj = __rhino_doc__.Objects.FindId(object_id)\nobj.SetMeshParameters(parameters)';
    expect(inspectRhinoScript(python, script)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'rhino_object_mesh_api', line: 3 })]));
    expect(() => assertRhinoScriptPreflight(python, { script })).toThrow(RhinoNativeScriptPreflightError);
  });
  it('allows the real rendering method and does not guess custom receiver types', () => {
    expect(inspectGeometryFragment(python, 'obj = doc.Objects.FindId(id)\nobj.SetRenderMeshParameters(mp)')).toEqual([]);
    expect(inspectGeometryFragment(python, 'custom = custom_api()\ncustom.SetMeshParameters(mp)')).toEqual([]);
    expect(inspectGeometryFragment(python, '# obj.SetMeshParameters(mp)\nsource = "rg.Transform.Scale(plane, 0, 1, 1)"')).toEqual([]);
  });
  it('rejects literal zero scale factors, but permits nonzero, negative and dynamic transforms', () => {
    expect(inspectGeometryFragment(python, 'rg.Transform.Scale(rg.Plane.WorldXY, 1, 0, 1)')[0]).toMatchObject({ code: 'rhino_singular_scale' });
    expect(inspectGeometryFragment(python, 'rg.Transform.Scale(origin, 0)')[0]).toMatchObject({ code: 'rhino_singular_scale' });
    expect(inspectGeometryFragment(python, 'rg.Transform.Scale(plane, -1, 2, 3)')).toEqual([]);
    expect(inspectGeometryFragment(python, 'rg.Transform.Scale(plane, factor, 1, 1)')).toEqual([]);
  });
});


describe('analytic solid deformation preflight', () => {
  const script = 'import Rhino.Geometry as rg\nsolid = rg.Sphere(rg.Point3d.Origin, 5).ToBrep()\ncopy = solid.DuplicateBrep()\nscale = rg.Transform.Scale(rg.Plane.WorldXY, 1, 2, 3)\ncopy.Transform(scale)';
  it('catches a general analytic-Brep/non-uniform-scale hazard before execution', () => {
    expect(inspectRhinoScript(python, script)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'rhino_analytic_brep_deformation', line: 5 })]));
  });
  it('accepts explicit deformable preparation and does not guess unknown/dynamic geometry', () => {
    expect(inspectRhinoScript(python, script.replace('copy.Transform(scale)', 'copy.MakeDeformable()\ncopy.Transform(scale)'))).toEqual([]);
    expect(inspectGeometryFragment(python, 'solid = make_freeform()\nsolid.Transform(rg.Transform.Scale(plane, 1, 2, 3))')).toEqual([]);
  });
});


it.each(['Exception: Open solid: Pendant leaf_0','AssertionError: External wall is curved','ZeroDivisionError: division by zero'])('allows only settled error inspection, not replay, for %s',message=>{
 const error=new RhinoNativeMcpToolError('Traceback (most recent call last):\n line 13\n'+message);
 expect(isConfirmedRhinoScriptFailure(error)).toBe(true);
 expect(isConfirmedRhinoScriptFailure(new RhinoNativeMcpToolError('TimeoutException: '+error.message))).toBe(false);
 expect(isConfirmedRhinoScriptFailure(new Error(error.message))).toBe(false);
});


describe('unsupported Rhino ObjectTable name lookup preflight',()=>{
  it.each([
    [python,'import Rhino\nobj = __rhino_doc__.Objects.FindByObjectName("Body")'],
    ['rhino_native_run_csharp','var obj = doc.Objects.FindByObjectName("Body");'],
  ])('rejects FindByObjectName before Rhino dispatch with the supported alternative', (tool,script)=>{
    const issue=inspectRhinoScript(tool,script).find(item=>item.code==='rhino_object_table_find_by_object_name');
    expect(issue).toMatchObject({api:'ObjectTable.FindByObjectName',actualType:expect.stringContaining('Rhino 8 or Rhino 9')});
    expect(issue?.instruction).toContain('FindByFilter');
    expect(issue?.instruction).toContain('Attributes.Name');
    expect(()=>assertRhinoScriptPreflight(tool,{script})).toThrow(RhinoNativeScriptPreflightError);
  });
  it('ignores comments and string literals and allows supported lookup APIs',()=>{
    expect(inspectGeometryFragment(python,'# doc.Objects.FindByObjectName(name)\ntext="Objects.FindByObjectName()"')).toEqual([]);
    expect(inspectGeometryFragment(python,'objects = doc.Objects.FindByFilter(settings)\nfound = [obj for obj in objects if obj.Attributes.Name == name]')).toEqual([]);
  });
});

it('explains RayShootEvent coordinate failures without treating them as zero-write replays',()=>{
 const explanation=rhinoScriptFailureExplanation("AttributeError: 'RayShootEvent' object has no attribute 'Z'");
 expect(explanation).toContain('event.Point.X/Y/Z');
 expect(explanation).toContain('不能直接重放');
});


describe('conservative RayShoot overload coordinate preflight',()=>{
 const prefix='import Rhino.Geometry as rg\nray = rg.Ray3d(origin, direction)\n';
 it('rejects direct coordinates only when the geometry-first overload can be proven',()=>{
  const script=prefix+'events = rg.Intersect.Intersection.RayShoot(geometry, ray, 1)\nhit = events[0]\nz = hit.Z';
  expect(inspectRhinoScript(python,script)).toContainEqual(expect.objectContaining({code:'rhino_rayshoot_event_coordinate',line:5,actualType:'RayShootEvent, not Point3d'}));
  expect(inspectRhinoScript(python,script.replace('hit.Z','events[0].Z'))).toContainEqual(expect.objectContaining({code:'rhino_rayshoot_event_coordinate'}));
 });
 it('allows Point coordinates, the ray-first point overload and unknown dynamic calls',()=>{
  for(const script of [prefix+'events = rg.Intersect.Intersection.RayShoot(geometry, ray, 1)\nhit = events[0]\nz = hit.Point.Z',prefix+'points = rg.Intersect.Intersection.RayShoot(ray, geometry, 1)\nhit = points[0]\nz = hit.Z','ray = dynamic_ray()\nevents = custom.RayShoot(geometry, ray, 1)\nhit = events[0]\nz = hit.Z','# events[0].Z\ntext = "hit.Z"']) {
   expect(inspectGeometryFragment(python,script)).toEqual([]);
  }
 });
});


describe('nonuniform Scale overload preflight',()=>{
 it('distinguishes the nested plane from the separate analytic sphere deformation check', () => {
  const script = [
   'import Rhino.Geometry as rg',
   's=rg.Sphere(rg.Point3d(x,y,z),r).ToBrep()',
   'xf=rg.Transform.Scale(rg.Plane(rg.Point3d(x,y,z),rg.Vector3d.XAxis,rg.Vector3d.YAxis),1.25,0.72,0.42)',
   'if not s.Transform(xf) or not s.IsValid: raise Exception("pad transform invalid")',
  ].join('\n');
  expect(inspectRhinoScript(python, script)).toMatchObject([{ code: 'rhino_analytic_brep_deformation', line: 4 }]);
  expect(inspectRhinoScript(python, script.replace('if not s.Transform', 'assert s.MakeDeformable()\nif not s.Transform'))).toEqual([]);
 });
 it('uses the outer constructor for a plane with a point origin in the shaver script',()=>{
  const pivot = 'rg.Plane(rg.Point3d(x,y,z),rg.Vector3d.XAxis,rg.Vector3d.YAxis)';
  for (const script of [
   'pl='+pivot+'\ns.Transform(rg.Transform.Scale(pl,rx,ry,rz))',
   'rg.Transform.Scale('+pivot+',2,3,4)',
   'rg.Transform.Scale(local_frame(rg.Point3d(0,0,0)),2,3,4)',
   'rg.Transform.Scale(rg.Point3d(1,2,3).DistanceTo(p),2,3,4)',
   'var pl = new Rhino.Geometry.Plane(new Rhino.Geometry.Point3d(0,0,0),x,y);\nRhino.Geometry.Transform.Scale(pl,2,3,4);'
  ]) expect(inspectGeometryFragment(python,script)).toEqual([]);
 });
 it('rejects a known point pivot with three factors before dispatch',()=>{
  for(const pivot of ['rg.Point3d.Origin','rg.Point3d(1,2,3)','origin','new Rhino.Geometry.Point3d(x,y,z)']){
   const script='origin=rg.Point3d(1,2,3)\nrg.Transform.Scale('+pivot+',2,3,4)';
   expect(inspectGeometryFragment(python,script)).toContainEqual(expect.objectContaining({code:'rhino_nonuniform_scale_requires_plane'}));
  }
 });
 it('allows a plane pivot, a uniform point overload and unknown dynamic pivots',()=>{
  for(const script of ['rg.Transform.Scale(rg.Plane.WorldXY,2,3,4)','rg.Transform.Scale(rg.Point3d.Origin,2)','rg.Transform.Scale(pivot,2,3,4)'])expect(inspectGeometryFragment(python,script)).toEqual([]);
 });
});

describe('RhinoCommon sphere, torus and pipe Python signatures', () => {
  const imports = 'import Rhino.Geometry as rg\n';
  it('identifies misplaced document types once each and catches a missing cylinder cap flag in the same submission', () => {
    const script = imports + [
      'layer = rg.Layer()',
      'a = rg.ObjectAttributes(); a.ColorSource = rg.ObjectColorSource.ColorFromObject',
      'b = rg.ObjectAttributes()',
      'solid = rg.Brep.CreateFromCylinder(rg.Cylinder(circle, height), True)',
      'def make(axis=rg.Vector3d.ZAxis): return axis',
    ].join('\n');
    expect(inspectRhinoScript(python, script)).toMatchObject([
      { code: 'rhino_docobjects_namespace', line: 2, actualType: 'Rhino.DocObjects.Layer' },
      { code: 'rhino_docobjects_namespace', line: 3, actualType: 'Rhino.DocObjects.ObjectAttributes' },
      { code: 'rhino_docobjects_namespace', line: 3, actualType: 'Rhino.DocObjects.ObjectColorSource' },
      { code: 'rhino_cylinder_arity', line: 5, instruction: expect.stringContaining('cylinder, capBottom, capTop') },
    ]);
  });
  it('rejects all mismatched calls in a single preflight before an earlier document write can run', () => {
    const script = imports + [
      '__rhino_doc__.Objects.Add(body)',
      't = rg.Torus(rg.Circle(rg.Plane(center, rg.Vector3d.ZAxis), r), 0.0, minor)',
      'ring = rg.Brep.CreateFromTorus(rg.Circle(plane, r), minor)',
      'handle = rg.Brep.CreatePipe(rail, radius, True, rg.PipeCapMode.Round, tol, angle)',
      'ridge = rg.Brep.CreatePipe(',
      '    curves[i], radius, True, rg.PipeCapMode.Round, tol, angle,',
      ')',
    ].join('\n');
    const issues = inspectRhinoScript(python, script);
    expect(issues).toMatchObject([
      { code: 'rhino_torus_requires_plane', line: 3, instruction: expect.stringContaining('Torus(basePlane, majorRadius, minorRadius)') },
      { code: 'rhino_brep_requires_torus', line: 4, instruction: expect.stringContaining('Brep.CreateFromTorus') },
      { code: 'rhino_pipe_arity', line: 5, instruction: expect.stringContaining('cap, fitRail, absoluteTolerance') },
      { code: 'rhino_pipe_arity', line: 6 },
    ]);
    try {
      assertRhinoScriptPreflight(python, { script });
      throw new Error('Expected local script rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(RhinoNativeScriptPreflightError);
      expect(rhinoArgumentRejection(native, error as Error)).toMatchObject({
        correctionTool: python, dispatched: false, scriptExecuted: false, documentChanged: false,
      });
    }
  });

  it.each([
    ['from Rhino.Geometry import Circle as C, Torus as T\nT(C(plane, r), 0, minor)', 'rhino_torus_requires_plane'],
    ['from Rhino import Geometry as G\nG.Brep.CreateFromTorus(G.Circle(plane, r))', 'rhino_brep_requires_torus'],
    ['import Rhino\nRhino.Geometry.Brep.CreateFromTorus(circle, radius)', 'rhino_brep_requires_torus'],
    ['from Rhino.Geometry import Brep as B\nB.CreatePipe(curve, r, True, cap, tol, angle)', 'rhino_pipe_arity'],
    ['from Rhino.Geometry import Brep as B\nB.CreateFromSphere(center, radius)', 'rhino_sphere_arity'],
    ['import Rhino\nRhino.Geometry.Brep.CreateFromSphere()', 'rhino_sphere_arity'],
  ])('recognizes RhinoCommon import aliases in %s', (script, code) => {
    expect(inspectRhinoScript(python, script)).toMatchObject([{ code, line: 2 }]);
  });

  it.each([
    'rg.Brep.CreateFromTorus(rg.Torus(plane, major, minor))',
    'rg.Torus(rg.Circle(plane, major).Plane, major, minor)',
    'rg.Torus(rg.Circle(plane, major).Plane.Clone(), major, minor)',
    'rg.Torus(dynamic_plane, major, minor)',
    'rg.Brep.CreatePipe(curve, radius, True, cap, False, tol, angle)',
    'rg.Brep.CreatePipe(curve, [0, 1], [r0, r1], True, cap, False, tol, angle)',
    'rg.Brep.CreatePipe(curve, radius, True, cap, *other, angle)',
    'rg.Brep.CreateFromTorus(*args, **kwargs)',
    'rg.Brep.CreateFromSphere(rg.Sphere(c, 1.0))',
    'import Rhino.DocObjects as rd\nlayer = rd.Layer()\na = rd.ObjectAttributes(); a.ColorSource = rd.ObjectColorSource.ColorFromObject',
    'rg.Brep.CreateFromCylinder(cyl, True, True)',
    'rg.Brep.CreateFromCylinder(cyl, *flags)',
    'def f(rg):\n    return rg.Layer(), rg.ObjectAttributes(), rg.ObjectColorSource.ColorFromObject',
    's = "rg.ObjectAttributes()"\n# rg.Layer()',
    'rg.Brep.CreateFromSphere(sphere)',
    'rg.Mesh.CreateFromSphere(rg.Sphere(c, 1.0), 12, 8)',
    'rg.Brep.CreateFromSphere(*args, **kwargs)',
    'rg.Brep.CreateFromSphere(sphere=s, **args)',
    'other.Brep.CreateFromSphere(sphere, u, v)',
    'def f(rg):\n    return rg.Brep.CreateFromSphere(sphere, u, v)',
    's = "rg.Brep.CreateFromSphere(sphere, u, v)"\n# rg.Brep.CreateFromSphere(c, r)',
    'other.Brep.CreateFromTorus(circle, minor)',
    'rg = another_api()\nrg.Torus(rg.Circle(plane, r), 0, minor)',
    'def f(rg):\n    return rg.Brep.CreateFromTorus(circle, radius)',
    's = "rg.Torus(rg.Circle(plane, r), 0, minor)"\n# rg.Brep.CreateFromTorus(circle, radius)',
  ])('allows supported, dynamic and unrelated calls in %s', script => {
    expect(inspectRhinoScript(python, imports + script)).toEqual([]);
  });
});

describe('Rhino Python 3 None enum compatibility', () => {
  it.each([
    ['import Rhino.Geometry as rg\ncap = rg.PipeCapMode.None', 2],
    ['import Rhino.Geometry as geo\ncap = getattr(geo.PipeCapMode, "None")', 2],
    ['import Rhino\ncap = Rhino.Geometry.PipeCapMode.None', 2],
    ['from Rhino import Geometry as geo\ncap = geo.PipeCapMode.None', 2],
    ['from Rhino.Geometry import PipeCapMode as Cap\ncap = getattr(Cap, \'None\',)', 2],
    ['from Rhino.Geometry import (\n PipeCapMode as Cap,\n)\ncap = Cap.None', 4],
    ['import Rhino\nfilter = Rhino.DocObjects.ObjectType.None', 2],
    ['import Rhino\nkind = Rhino.Geometry.Mesh.MeshType.None', 2],
    ['import Rhino.Geometry as rg\ncap = getattr(\n rg.PipeCapMode,\n "None"\n)', 2],
  ])('rejects the incompatible enum lookup before execution: %s', (script, line) => {
    const issues = inspectRhinoScript(python, script);
    expect(issues).toContainEqual(expect.objectContaining({ code: 'rhino_python_enum_none', line,
      instruction: expect.stringContaining('PipeCapMode.NONE') }));
    try {
      assertRhinoScriptPreflight(python, { script });
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(RhinoNativeScriptPreflightError);
      expect(rhinoArgumentRejection(native, error as Error)).toMatchObject({ dispatched: false, scriptExecuted: false, documentChanged: false, correctionTool: python });
    }
  });

  it.each([
    'import Rhino.Geometry as rg\ncap = rg.PipeCapMode.NONE',
    'import Rhino.Geometry as rg\ncap = getattr(rg.PipeCapMode, "NONE")',
    'import Rhino.Geometry as rg\nimport rhinocompat as compat\ncap = compat.ENUM_NONE(rg.PipeCapMode)',
    'import Rhino.Geometry as rg\ncap = getattr(rg.PipeCapMode, "None", rg.PipeCapMode.NONE)',
    'import Rhino.Geometry as rg\ncap = rg.PipeCapMode.Flat\nother = rg.PipeCapMode.Round',
    '# rg.PipeCapMode.None\ntext = \'getattr(rg.PipeCapMode, "None")\'',
    'source = """import Rhino.Geometry as rg\ncap = rg.PipeCapMode.None\ncap = getattr(rg.PipeCapMode, "None")"""',
    'import Rhino.Geometry as rg\nrg = custom_api()\ncap = getattr(rg.PipeCapMode, "None")',
    'def lookup(Rhino):\n return getattr(Rhino.CustomMode, "None")',
    'from custom_library import CustomMode\ncap = getattr(CustomMode, "None")',
    '#! python 2\nimport Rhino.Geometry as rg\ncap = getattr(rg.PipeCapMode, "None")',
  ])('allows supported enums, intentional defaults, embedded text and unknown receivers: %s', script => {
    expect(inspectRhinoScript(python, script)).toEqual([]);
  });

  it('leaves the C# spelling and original Python source intact', () => {
    const script = 'import Rhino.Geometry as rg\ncap = rg.PipeCapMode.None';
    expect(() => assertRhinoScriptPreflight(python, { script })).toThrow();
    expect(script).toBe('import Rhino.Geometry as rg\ncap = rg.PipeCapMode.None');
    expect(inspectRhinoScript('rhino_native_run_csharp', 'var cap = Rhino.Geometry.PipeCapMode.None;')).toEqual([]);
  });
});

it.each([
  ['import Rhino.Geometry as rg\ncap = rg.PipeCapMode.ROUND', 'rg.PipeCapMode.Round'],
  ['import math, Rhino.Geometry as rg\ncap = rg.PipeCapMode.ROUND', 'rg.PipeCapMode.Round'],
  ['from Rhino.Geometry import PipeCapMode as Cap\ncap = getattr(Cap, "FLAT")', 'Cap.Flat'],
  ['from Rhino import Geometry as geo\nloft = geo.LoftType.NORMAL', 'geo.LoftType.Normal'],
  ['#! python 2\nimport Rhino\nedge = Rhino.Geometry.SubDEdgeTag.CREASE', 'Rhino.Geometry.SubDEdgeTag.Crease'],
])('flags a mis-cased RhinoCommon enum member: %s', (script, correction) => {
  expect(inspectRhinoScript(python, script)).toContainEqual(expect.objectContaining({
    code: 'rhino_python_enum_member_case', instruction: expect.stringContaining(correction),
  }));
});

it('flags nonexistent RhinoCommon loft modes before dispatch without changing other Smooth members', () => {
  for (const script of ['import Rhino.Geometry as rg\nmode = rg.LoftType.Smooth',
    'from Rhino.Geometry import LoftType as Mode\nmode = getattr(Mode, "Smooth")']) {
    expect(inspectRhinoScript(python, script)).toContainEqual(expect.objectContaining({
      code: 'rhino_python_invalid_loft_type', line: 2, instruction: expect.stringContaining('LoftType.Normal'),
    }));
  }
  expect(inspectRhinoScript(python, 'import Rhino.Geometry as rg\nother = rg.SubDEdgeTag.Smooth\nmode = rg.LoftType.Normal')).toEqual([]);
  expect(inspectRhinoScript(python, 'from other import LoftType\nmode = LoftType.Smooth')).toEqual([]);
});

it('explains missing CurveKnotStyle.Periodic without rejecting valid periodic choices or guarded lookups', () => {
  for (const script of [
    'import Rhino.Geometry as rg\nc=rg.Curve.CreateInterpolatedCurve(pts,3,rg.CurveKnotStyle.Periodic)',
    'from Rhino.Geometry import CurveKnotStyle as Knots\nmode = getattr(Knots, "Periodic")',
  ]) {
    expect(inspectRhinoScript(python, script)).toMatchObject([{
      code: 'rhino_python_invalid_curve_knot_style', line: 2, instruction: expect.stringContaining('CurveKnotStyle.UniformPeriodic'),
    }]);
  }
  for (const mode of ['UniformPeriodic', 'ChordPeriodic', 'ChordSquareRootPeriodic']) {
    expect(inspectRhinoScript(python, 'import Rhino.Geometry as rg\nmode = rg.CurveKnotStyle.' + mode)).toEqual([]);
  }
  expect(inspectRhinoScript(python, 'from other import CurveKnotStyle\nmode = CurveKnotStyle.Periodic')).toEqual([]);
  expect(inspectRhinoScript(python, 'import Rhino.Geometry as rg\nmode = getattr(rg.CurveKnotStyle, "Periodic", None)')).toEqual([]);
  expect(rhinoScriptFailureExplanation("type object 'CurveKnotStyle' has no attribute 'Periodic'")).toContain('CurveKnotStyle.UniformPeriodic');
});

it('leaves guarded lookups and non-Rhino enum bindings alone', () => {
  const scripts = [
    'import Rhino.Geometry as rg\ncap = getattr(rg.PipeCapMode, "ROUND", rg.PipeCapMode.Round)',
    'from custom_api import PipeCapMode as Cap\ncap = Cap.ROUND',
    'import Rhino.Geometry as rg\nrg = custom_api()\ncap = rg.PipeCapMode.ROUND',
    'import Rhino.Geometry as rg\nimport custom_api as rg\ncap = rg.PipeCapMode.ROUND',
  ];
  for (const script of scripts) expect(inspectRhinoScript(python, script)).toEqual([]);
  expect(rhinoScriptFailureExplanation("AttributeError: type object 'PipeCapMode' has no attribute 'ROUND'")).toContain('PipeCapMode.Round');
});
