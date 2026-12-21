import { hasTerminalRhinoScriptDiagnostic, rhinoDiagnosticText } from './rhinoErrorDiagnostic';
import { inspectRhinoGh2Sdk } from './rhinoGh2Preflight';
import { RhinoNativeScriptPreflightError, type RhinoScriptIssue } from './rhinoArgumentRecovery';

// A deliberately conservative lexical check, not a Python/C# evaluator. Unknown
// dynamic types still go to Rhino; comments, embedded GH source and strings do
// not become executable calls. No generated script is rewritten or executed here.
function maskNonCode(source: string, csharp: boolean): string {
  const strings = /'''[\s\S]*?(?:'''|$)|"""[\s\S]*?(?:"""|$)|@"(?:""|[^"])*"|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|#[^\r\n]*/g;
  const csStrings = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|@"(?:""|[^"])*"|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;
  return source.replace(csharp ? csStrings : strings, match => match.replace(/[^\r\n]/g, ' '));
}

const GH_REFLECTION_SCAN_GUIDANCE = 'Do not inspect Grasshopper assemblies with Assembly.GetTypes() from RhinoCode. This reflection path is incompatible with the Rhino host assembly set. Use the native GH2 tools instead: inspect the current canvas, search/describe components, apply/connect the graph, solve, then read diagnostics back.';

/**
 * Detect only the known read-only Grasshopper reflection probe. This is a
 * local preflight: the script is not sent to Rhino and is never rewritten.
 * Any possible document/geometry write fails open to the normal executor.
 */
export const isRhinoGhAssemblyReflectionScan = (name: string, script: string): boolean => {
  if (name !== 'rhino_native_run_python') return false;
  const lines = script.split(/\r?\n/).map(raw => {
    const match = raw.match(/^( *)(.*)$/);
    const line = (match?.[2] || '').replace(/\s+#.*$/, '').trim();
    return { indent: match?.[1].length || 0, line };
  }).filter(item => item.line);
  if (lines.length !== 8 || lines[0].line !== 'import System' || lines[0].indent !== 0) return false;

  const [, assemblyLine, grasshopperLine, assemblyPrintLine, versionLine, typeLine, typeFilterLine, typePrintLine] = lines;
  const assemblyMatch = assemblyLine.line.match(/^for ([A-Za-z_]\w*) in System\.AppDomain\.CurrentDomain\.GetAssemblies\(\):$/);
  if (!assemblyMatch || assemblyLine.indent !== 0) return false;
  const assembly = assemblyMatch[1];
  if (!new RegExp(String.raw`^if ['"]Grasshopper['"] in ${assembly}\.GetName\(\)\.Name:$`).test(grasshopperLine.line)) return false;
  const unit = grasshopperLine.indent;
  if (unit < 1 || assemblyPrintLine.indent !== unit * 2
    || !new RegExp(String.raw`^print\(${assembly}\.GetName\(\)\.Name\)$`).test(assemblyPrintLine.line)) return false;
  if (versionLine.indent !== unit * 2
    || !new RegExp(String.raw`^if ['"]2['"] in ${assembly}\.GetName\(\)\.Name:$`).test(versionLine.line)) return false;
  const typeMatch = typeLine.line.match(new RegExp(String.raw`^for ([A-Za-z_]\w*) in ${assembly}\.GetTypes\(\):$`));
  if (!typeMatch || typeLine.indent !== unit * 3) return false;
  const type = typeMatch[1];
  if (typeFilterLine.indent !== unit * 4
    || !new RegExp(String.raw`^if ${type}\.Name in \[[A-Za-z0-9_'",.\s]+\] or ['"]ScriptComponent['"] in ${type}\.Name:$`).test(typeFilterLine.line)) return false;
  return typePrintLine.indent === unit * 5
    && new RegExp(String.raw`^print\(${type}\.FullName\)$`).test(typePrintLine.line);
};

/** Known host/module roots only. Unknown dynamic Python is intentionally not evaluated. */
const PYTHON_NAMESPACE_IMPORTS: Record<string, string> = {
  System: 'import System', Rhino: 'import Rhino', math: 'import math',
  scriptcontext: 'import scriptcontext', rhinoscriptsyntax: 'import rhinoscriptsyntax',
  rg: 'import Rhino.Geometry as rg', sc: 'import scriptcontext as sc', rs: 'import rhinoscriptsyntax as rs',
};
function missingPythonNamespaceImports(code: string): RhinoScriptIssue[] {
  const logical = code.replace(/\\\r?\n/g, ' ');
  // Python.NET can resolve a qualified type while a star import leaves it
  // unbound. Only check known geometry names for that namespace.
  const geometryStar = /\bfrom\s+Rhino\.Geometry\s+import\s*\*/g;
  if (/\b(?:exec|eval|globals|locals|vars|__import__)\s*\(|\bimport\s*\*|\bfrom\s+__future__\s+import[^;]*\bannotations\b/.test(logical.replace(geometryStar, ''))) return [];
  const bound = new Set<string>();
  for (const match of logical.matchAll(/\bimport\s+([^;\r\n]+)/g)) {
    for (const item of match[1].split(',')) {
      const imported = item.trim().match(/^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)(?:\s+as\s+([A-Za-z_]\w*))?$/);
      if (imported) bound.add(imported[2] || imported[1].split('.')[0]);
    }
  }
  for (const match of logical.matchAll(/\bfrom\s+[\w.]+\s+import\s*(?:\(([^)]*)\)|([^;\r\n]+))/g)) {
    for (const item of (match[1] || match[2] || '').split(',')) {
      const imported = item.trim().match(/^([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?$/);
      if (imported) bound.add(imported[2] || imported[1]);
    }
  }
  // Any possible explicit binding suppresses the check, even across scopes.
  // Prefer missing a dynamic error to rejecting valid code.
  for (const match of logical.matchAll(/\b(?:def|class)\s+([A-Za-z_]\w*)|\bas\s+([A-Za-z_]\w*)|\bfor\s+([A-Za-z_]\w*)\s+in|\b([A-Za-z_]\w*)\s*(?::[^=\r\n]+)?=(?!=)/g)) bound.add(match[1] || match[2] || match[3] || match[4]);
  for (const match of logical.matchAll(/\bdef\s+\w+\s*\(([^)]*)\)|\blambda\s+([^:\r\n]+):/g)) {
    for (const name of (match[1] || match[2] || '').matchAll(/[A-Za-z_]\w*/g)) bound.add(name[0]);
  }
  const usageCode = code.replace(/(^|[;\n])([ \t]*)(?:from[ \t]+[\w.]+[ \t]+import[ \t]*(?:\([\s\S]*?\)|[^;\r\n]*)|import[ \t]+[^;\r\n]*)/g, match => match.replace(/[^\r\n]/g, ' '));
  const issues: RhinoScriptIssue[] = [];
  const bare = /(?:^|[^\w.])(Brep|Surface|NurbsSurface|NurbsCurve|Extrusion|Curve|Point3d|Vector3d|Transform|Plane|Line|Arc|Circle|LoftType|Interval|Mesh|SubD|PolylineCurve|PipeCapMode)\s*(?=\.|\()/gm;
  for (const match of usageCode.matchAll(bare)) {
    const name = match[1];
    if (bound.has(name)) continue;
    bound.add(name);
    issues.push({code:'rhino_python_missing_import', api:name, line:usageCode.slice(0,match.index + match[0].indexOf(name)).split('\n').length,
      actualType:'Rhino.Geometry type without an explicit Python binding',
      instruction:'Use import Rhino.Geometry as rg and qualify geometry types, e.g. rg.' + name + '. A wildcard import may leave names undefined. For API signatures use inspectMethods when offered. Nothing was dispatched. Correct this call without repeating earlier writes.'});
  }
  for (const [name, statement] of Object.entries(PYTHON_NAMESPACE_IMPORTS)) {
    if (bound.has(name)) continue;
    const use = new RegExp('(^|[^\\w.])' + name + '\\s*\\.', 'm').exec(usageCode);
    if (!use) continue;
    issues.push({ code:'rhino_python_missing_import', line:code.slice(0, use.index + use[1].length).split('\n').length,
      api:name, actualType:'Known Python namespace is used without an explicit import or binding',
      instruction:statement + ' before the first use of ' + name + '. Keep the complete script and original design; fix imports before dispatch. from System import Guid alone does not bind System. Do not rely on imports or variables from previous tool calls. This local rejection executed nothing; never repeat any earlier completed write.',
    });
  }
  return issues;
}

const PYTHON_ENUM_NONE_GUIDANCE = 'In Rhino Python 3 (Python.NET), .NET enum members named None are exposed as NONE. Use rg.PipeCapMode.NONE (no cap), not .None, .None_ or getattr(rg.PipeCapMode, "None"). For code shared with IronPython, explicitly import rhinocompat as compat and use compat.ENUM_NONE(rg.PipeCapMode). Preserve the requested cap behavior; Flat/Round change the geometry. This local rejection dispatched nothing; correct the complete script within the remaining preflight budget without replaying earlier completed writes.';

// Names verified against both Rhino 8 and Rhino 9 SDKs. Only correct case variants
// of known members so a newer enum member or a dynamic lookup can still be used.
const GEOMETRY_ENUM_MEMBERS: Record<string, readonly string[]> = {
  PipeCapMode: ['Flat', 'Round'],
  MeshPipeCapStyle: ['Flat', 'Box', 'Dome'],
  LoftType: ['Normal', 'Loose', 'Tight', 'Straight', 'Developable', 'Uniform'],
  CurveKnotStyle: ['Uniform', 'Chord', 'ChordSquareRoot', 'UniformPeriodic', 'ChordPeriodic', 'ChordSquareRootPeriodic'],
  CurveOffsetCornerStyle: ['Sharp', 'Round', 'Smooth', 'Chamfer'],
  BlendContinuity: ['Position', 'Tangency', 'Curvature'],
  PointContainment: ['Unset', 'Inside', 'Outside', 'Coincident'],
  BrepSolidOrientation: ['Inward', 'Outward', 'Unknown'],
  SubDEdgeTag: ['Unset', 'Smooth', 'Crease', 'SmoothX'],
  CurveEnd: ['Start', 'End', 'Both'],
};
const wrongEnumCase = (type: string, member: string) => Object.prototype.hasOwnProperty.call(GEOMETRY_ENUM_MEMBERS, type)
  ? GEOMETRY_ENUM_MEMBERS[type].find(candidate => member !== candidate && member.toLowerCase() === candidate.toLowerCase())
  : undefined;

/** Check known Rhino namespace bindings only; never evaluate or rewrite Python. */
function pythonApiIssues(script: string, code: string): RhinoScriptIssue[] {
  const ironPython = /^\uFEFF?[ \t]*#![ \t]*python[ \t]+2\b/i.test(script);
  const roots = new Map<string, string>([['Rhino', 'Rhino']]);
  // A possible explicit rebinding anywhere makes the receiver ambiguous.
  const shadowed = new Set<string>();
  const imports = code.replace(/\\\r?\n/g, ' ');
  for (const match of imports.matchAll(/(?:^|[;:\n])[ \t]*(?:from[ \t]+([\w.]+)[ \t]+)?import[ \t]*(?:\(([^)]*)\)|([^;\r\n]*))/g)) {
    for (const item of (match[2] || match[3] || '').split(',')) {
      const imported = item.trim().match(/^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)(?:\s+as\s+([A-Za-z_]\w*))?$/);
      if (!imported) continue;
      const root = imported[2] || imported[1].split('.')[0];
      const namespace = match[1] ? `${match[1]}.${imported[1]}` : imported[2] ? imported[1] : root;
      if (/^Rhino(?:\.|$)/.test(namespace)) {
        if (roots.has(root) && roots.get(root) !== namespace) shadowed.add(root);
        roots.set(root, namespace);
      } else shadowed.add(root);
    }
  }
  for (const match of code.matchAll(/\b(?:def|class)\s+([A-Za-z_]\w*)|\bfor\s+([A-Za-z_]\w*)\s+in|\b([A-Za-z_]\w*)\s*(?::[^=\r\n]+)?=(?!=)/g)) shadowed.add(match[1] || match[2] || match[3]);
  for (const match of code.matchAll(/\bdef\s+\w+\s*\(([^)]*)\)|\blambda\s+([^:\r\n]+):/g)) {
    // A namespace referenced by a default value (axis=rg.Vector3d.ZAxis)
    // remains a namespace. Only formal parameter names create bindings.
    for (const token of (match[1] || match[2] || '').matchAll(/(?:^|,)\s*\*{0,2}([A-Za-z_]\w*)/g)) shadowed.add(token[1]);
  }
  const rhinoPath = (receiver: string) => {
    const [root, ...parts] = receiver.replace(/\s/g, '').split('.');
    const namespace = roots.get(root);
    return namespace && !shadowed.has(root) && (parts.length || namespace !== 'Rhino')
      ? [namespace, ...parts].join('.') : undefined;
  };
  const issues: RhinoScriptIssue[] = [];
  const wrongNamespaces = new Set<string>();
  const add = (receiver: string, member: string, index: number) => {
    const api = rhinoPath(receiver);
    if (!api) return;
    const line = code.slice(0, index).split('\n').length;
    const misplaced = /^Rhino\.Geometry\.(Layer|ObjectAttributes|ObjectColorSource)(?:\.|$)/.exec(api + '.' + member)?.[1];
    if (misplaced && !wrongNamespaces.has(misplaced)) {
      wrongNamespaces.add(misplaced);
      issues.push({ code: 'rhino_docobjects_namespace', line, api: 'Rhino.Geometry.' + misplaced,
        actualType: 'Rhino.DocObjects.' + misplaced,
        instruction: 'Import Rhino.DocObjects as rd and use rd.' + misplaced + '. Prepare layers and object attributes before adding geometry. This script has not run.' });
    }
    if (!ironPython && (member === 'None' || member === 'None_')) {
      issues.push({ code: 'rhino_python_enum_none', line, api: `${api}.${member}`,
        actualType: 'Python 3 keyword / missing Python.NET enum attribute', instruction: PYTHON_ENUM_NONE_GUIDANCE });
      return;
    }
    const type = /^Rhino\.Geometry\.(\w+)$/.exec(api)?.[1];
    if (type === 'LoftType' && member === 'Smooth') {
      issues.push({ code: 'rhino_python_invalid_loft_type', line, api: api + '.Smooth',
        actualType: 'Rhino 8/9 LoftType has no Smooth member',
        instruction: 'Use LoftType.Normal for a normal loft. For a smooth skin, align section direction and seams, and use smooth input curves. The final flag is False unless the last section connects back to the first. This script has not run.' });
      return;
    }
    if (type === 'CurveKnotStyle' && member === 'Periodic') {
      issues.push({ code: 'rhino_python_invalid_curve_knot_style', line, api: api + '.Periodic',
        actualType: 'Rhino 8/9 CurveKnotStyle has no Periodic member',
        instruction: 'For a periodic interpolated curve, choose CurveKnotStyle.UniformPeriodic for uniform spacing, ChordPeriodic for chord length or ChordSquareRootPeriodic for square-root chord length. Keep the intended periodic seam and verify the resulting curve before writing. This script has not run.' });
      return;
    }
    const expected = type && wrongEnumCase(type, member);
    if (expected) issues.push({ code: 'rhino_python_enum_member_case', line, api: `${api}.${member}`,
      actualType: 'RhinoCommon enum member names are case-sensitive',
      instruction: `Use ${receiver.replace(/\s/g, '')}.${expected} to preserve the requested geometry. Fix the full script before sending; this script has not run.` });
  };
  for (const match of code.matchAll(/\b([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)\s*\.\s*([A-Za-z_]\w*)\b/g)) add(match[1], match[2], match.index!);
  // The code mask locates the call; inspect only its literal member argument.
  // A third/default argument may intentionally implement cross-runtime lookup.
  for (const match of code.matchAll(/(^|[^\w.])getattr\s*\(\s*([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)\s*,/gm)) {
    const attribute = /^\s*(['"])([A-Za-z_]\w*)\1\s*,?\s*\)/.exec(script.slice(match.index! + match[0].length));
    if (attribute) add(match[2], attribute[2], match.index! + match[1].length);
  }
  return issues.concat(pythonGeometryCalls(code, rhinoPath));
}

export const inspectRhinoPythonApi = (script: string) => pythonApiIssues(script, maskNonCode(script, false));

type KnownType = 'Point3d' | 'Plane' | 'Ray3d' | 'RayShootEvent[]' | 'RayShootEvent' | 'BrepFace' | 'Brep' | 'Brep[]' | 'Curve' | 'Vector3d' | 'Boolean' | 'Number' | 'RhinoDoc' | 'RhinoObject' | 'ObjectAttributes' | 'AnalyticBrep' | 'NonUniformTransform';
function expressionType(expression: string, known: Map<string, KnownType>): KnownType | undefined {
  let value = expression.trim();
  while (/^\([^()]*\)$/.test(value)) value = value.slice(1, -1).trim();
  if (/^[A-Za-z_]\w*$/.test(value) && known.has(value)) return known.get(value);
  // A Plane often contains a Point3d origin. A nested constructor or the
  // receiver of a chained call cannot determine the expression's type.
  const ctor = /^(?:new\s+)?(?:Rhino\.Geometry|rg)\.(Point3d|Plane|Ray3d)\s*\(/.exec(value);
  if (ctor && callArguments(value, ctor[0].length, true)) return ctor[1] as 'Point3d' | 'Plane' | 'Ray3d';
  if (/^(?:Rhino\.Geometry|rg)\.Point3d\.Origin$/.test(value)) return 'Point3d';
  if (/^(?:Rhino\.Geometry|rg)\.Plane\.World(?:XY|YZ|ZX)$/.test(value)) return 'Plane';
  const eventIndex = value.match(/^([A-Za-z_]\w*)\s*\[[^[\]]+\]$/);
  if (eventIndex && known.get(eventIndex[1]) === 'RayShootEvent[]') return 'RayShootEvent';
  const rayShoot = value.match(/\b(?:Rhino\.Geometry|rg)\.Intersect\.Intersection\.RayShoot\s*\(/);
  if (rayShoot) {
    const args = callArguments(value, rayShoot.index! + rayShoot[0].length);
    // Only prove the geometry-first overload when the second argument is a known Ray3d.
    if (args?.length === 3 && expressionType(args[1], known) === 'Ray3d' && expressionType(args[0], known) !== 'Ray3d') return 'RayShootEvent[]';
  }
  if (/\b(?:Sphere|Cylinder|Cone|Torus)\s*\([\s\S]*\)\s*\.ToBrep\s*\([^()]*\)$/.test(value)) return 'AnalyticBrep';
  const duplicated = value.match(/^([A-Za-z_]\w*)\.DuplicateBrep\s*\(\s*\)$/);
  if (duplicated) return known.get(duplicated[1]) === 'AnalyticBrep' ? 'AnalyticBrep' : 'Brep';
  const scale = value.match(/\b(?:Rhino\.Geometry|rg)\.Transform\.Scale\s*\(/);
  if (scale) {
    const args = callArguments(value, scale.index! + scale[0].length);
    const factors = args?.length === 4 ? args.slice(1) : [];
    if (factors.length === 3 && factors.every(factor => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(factor)) && new Set(factors.map(Number)).size > 1) return 'NonUniformTransform';
  }
  if (known.get(value) === 'RhinoDoc') return 'RhinoDoc';
  const lookup = /^([\w.]+)\s*\.\s*Objects\s*\.\s*(?:FindId|Find|FindByRuntimeSerialNumber)\s*\(/.exec(value);
  if (lookup && known.get(lookup[1]) === 'RhinoDoc' && callArguments(value, lookup[0].length, true)) return 'RhinoObject';
  const attributes = /^([A-Za-z_]\w*)\s*\.\s*Attributes(?:\s*\.\s*Duplicate\s*\(\s*\))?$/.exec(value);
  if (attributes && known.get(attributes[1]) === 'RhinoObject') return 'ObjectAttributes';
  if (/\.Faces\s*\[[^[\]]+\]$/.test(value)) return 'BrepFace';
  if (/\b(?:ToBrep|DuplicateFace)\s*\([^()]*\)$/.test(value)) return 'Brep';
  if (/\bCreatePlanarBreps\s*\([\s\S]*\)\s*\[[^\]]+\]$/.test(value)) return 'Brep';
  if (/\bCreatePlanarBreps\s*\([\s\S]*\)$/.test(value)) return 'Brep[]';
  if (/\b(?:PolylineCurve|LineCurve|ArcCurve|NurbsCurve|ToNurbsCurve|To3dCurve)\s*\([\s\S]*\)$/.test(value)) return 'Curve';
  if (/\bVector3d\s*\([\s\S]*\)$/.test(value) || /\bVector3d\.Unit[XYZ]$/.test(value)) return 'Vector3d';
  if (/^(?:True|False|true|false)$/.test(value)) return 'Boolean';
  if (/^[+-]?\d+(?:\.\d+)?$/.test(value)) return 'Number';
  return undefined;
}

function knownAssignments(code: string): Map<string, KnownType> {
  const assignments = new Map<string, string[]>();
  const shadowed = new Set<string>();
  // Ambiguous names (formal parameters/loop variables/reassignments) are not
  // propagated across scopes. Missing a dynamic type is preferable to guessing.
  for (const match of code.matchAll(/(?:def\s+\w+|(?:public|private|internal|protected)\s+(?:\w+\s+)*\w+)\s*\(([^)]*)\)/g)) {
    for (const token of match[1].matchAll(/[A-Za-z_]\w*/g)) shadowed.add(token[0]);
  }
  const objectLoops = new Map<string, string[]>();
  for (const match of code.matchAll(/\bfor\s+([A-Za-z_]\w*)\s+in\b(?:\s+([\w.]+)\.Objects\s*:)?/g)) {
    if (!match[2]) shadowed.add(match[1]);
    else {
      const docs = objectLoops.get(match[1]) || [];
      docs.push(match[2]);
      objectLoops.set(match[1], docs);
      assignments.set(match[1], []);
    }
  }
  for (const match of code.matchAll(/\blambda\s+([^:\r\n]+):/g)) {
    for (const token of match[1].matchAll(/[A-Za-z_]\w*/g)) shadowed.add(token[0]);
  }
  for (const match of code.replace(/;/g, '\n').matchAll(/^\s*(?:(?:var|BrepFace|Brep|Curve|Surface|Vector3d)\s+)?([A-Za-z_]\w*)\s*=\s*([^=\r\n][^\r\n]*)/gm)) {
    const values = assignments.get(match[1]) || [];
    values.push(match[2].trim());
    assignments.set(match[1], values);
  }
  const known = new Map<string, KnownType>();
  // Only trace lookups through a host document or a single unambiguous alias.
  for (const path of ['doc', '__rhino_doc__', 'sc.doc', 'scriptcontext.doc', 'Rhino.RhinoDoc.ActiveDoc']) {
    const root = path.split('.')[0];
    if (!assignments.has(root) && !shadowed.has(root)) known.set(path, 'RhinoDoc');
  }
  for (let pass = 0; pass < 4; pass++) {
    for (const [name, values] of assignments) {
      if (shadowed.has(name)) continue;
      // A common object name is reused for enumeration, creation and readback.
      // Require every binding to prove the same type, including every loop.
      if (values.length !== 1 || objectLoops.has(name)) {
        if ((objectLoops.get(name) || []).every(doc => known.get(doc) === 'RhinoDoc')
          && values.every(value => expressionType(value, known) === 'RhinoObject')) known.set(name, 'RhinoObject');
        continue;
      }
      const type = expressionType(values[0], known);
      if (type) known.set(name, type);
    }
  }
  return known;
}

function callArguments(code: string, start: number, requireEnd = false): string[] | undefined {
  const args: string[] = [];
  const stack = [')'];
  let beginning = start;
  for (let index = start; index < code.length; index++) {
    const char = code[index];
    if (char === '(' || char === '[' || char === '{') stack.push(char === '(' ? ')' : char === '[' ? ']' : '}');
    else if (char === ')' || char === ']' || char === '}') {
      if (stack.pop() !== char) return undefined;
      if (!stack.length) {
        if (requireEnd && index !== code.length - 1) return undefined;
        const last = code.slice(beginning, index).trim();
        if (last) args.push(last);
        return args;
      }
    } else if (char === ',' && stack.length === 1) {
      args.push(code.slice(beginning, index).trim()); beginning = index + 1;
      if (args.length > 16) return undefined;
    }
  }
  return undefined;
}

const TORUS_GUIDANCE = 'Use Brep.CreateFromTorus(Torus(basePlane, majorRadius, minorRadius)). For an existing Circle, use its Plane and Radius as the first two Torus arguments. Build and validate all parts in memory before adding objects or layers.';
const PIPE_GUIDANCE = 'Brep.CreatePipe(rail, radius, localBlending, cap, fitRail, absoluteTolerance, angleToleranceRadians) needs a Boolean fitRail after cap. For variable radius, replace radius with railRadiiParameters and radii. Preserve the intended shape and validate every returned Brep before committing.';
const SPHERE_GUIDANCE = 'Use Brep.CreateFromSphere(Sphere(center, radius)) with exactly one Sphere. Omit mesh subdivision counts for a Brep. Check the returned Brep for null, IsValid and IsSolid before any document writes. Do not replay earlier completed writes.';
const CYLINDER_GUIDANCE = 'Use Brep.CreateFromCylinder(cylinder, capBottom, capTop). Set both flags to True for a closed solid, or choose each end separately for an open part. Verify the finite cylinder and returned Brep in memory before any writes.';

/** Only direct calls on known imports. Never guess a variable's type or count unpacked arguments. */
function pythonGeometryCalls(code: string, rhinoPath: (receiver: string) => string | undefined): RhinoScriptIssue[] {
  const issues: RhinoScriptIssue[] = [];
  const directCircle = (arg: string) => {
    const call = /^([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)\s*\(/.exec(arg);
    // Circle(...).Plane or a chained method can be a valid Plane.
    return call && rhinoPath(call[1]) === 'Rhino.Geometry.Circle' && !!callArguments(arg, call[0].length, true);
  };
  for (const match of code.matchAll(/\b([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)\s*\(/g)) {
    const api = rhinoPath(match[1]);
    if (!api || !/^Rhino\.Geometry\.(?:Torus|Brep\.Create(?:FromTorus|Pipe|FromSphere|FromCylinder))$/.test(api)) continue;
    const args = callArguments(code, match.index! + match[0].length);
    if (!args || args.some(arg => !arg || /^(?:\*|\w+\s*=(?!=))|\blambda\b/.test(arg))) continue;
    const line = code.slice(0, match.index).split('\n').length;
    if (api === 'Rhino.Geometry.Torus' && args.length === 3 && directCircle(args[0])) {
      issues.push({ code: 'rhino_torus_requires_plane', line, api, actualType: 'Circle supplied where Plane is required', instruction: TORUS_GUIDANCE });
    } else if (api === 'Rhino.Geometry.Brep.CreateFromTorus' && (args.length === 2 || args.length === 1 && directCircle(args[0]))) {
      issues.push({ code: 'rhino_brep_requires_torus', line, api, actualType: args.length === 2 ? 'Two arguments supplied, expected one Torus' : 'Circle supplied where Torus is required', instruction: TORUS_GUIDANCE });
    } else if (api === 'Rhino.Geometry.Brep.CreatePipe' && args.length === 6) {
      issues.push({ code: 'rhino_pipe_arity', line, api, actualType: 'Six arguments supplied, expected seven or eight', instruction: PIPE_GUIDANCE });
    } else if (api === 'Rhino.Geometry.Brep.CreateFromSphere' && args.length !== 1) {
      issues.push({ code: 'rhino_sphere_arity', line, api, actualType: args.length + ' arguments supplied, expected one Sphere', instruction: SPHERE_GUIDANCE });
    } else if (api === 'Rhino.Geometry.Brep.CreateFromCylinder' && args.length === 2) {
      issues.push({ code: 'rhino_cylinder_arity', line, api, actualType: 'Two arguments supplied, expected Cylinder and two cap flags', instruction: CYLINDER_GUIDANCE });
    }
    if (issues.length >= 8) break;
  }
  return issues;
}

const EXTRUSION_GUIDANCE = 'Surface.CreateExtrusion(profile: Curve, direction: Vector3d) only extrudes a curve. For a trimmed BrepFace (including holes), use face.CreateExtrusion(pathCurve: Curve, cap: bool), check the returned Brep for null/IsValid/IsSolid, and preserve all inner loops. Do not replace the face with only its outer boundary, delete holes, flatten freeform geometry, or commit objects until all in-memory parts validate.';

const MESH_PARAMETER_GUIDANCE = 'Rhino DocObjects.BrepObject/RhinoObject has no SetMeshParameters method. For optional per-object render meshing use SetRenderMeshParameters(MeshingParameters) and check its boolean return value; omit cosmetic render-mesh tuning when it is not needed. Do not replace the model with a mesh or repeat completed geometry writes.';
const ATTRIBUTE_COMMIT_GUIDANCE = 'ObjectAttributes has no CommitChanges method. For new geometry, prepare names, layers and colors on ObjectAttributes before adding it. For an existing object, use attrs = obj.Attributes.Duplicate(), edit attrs, then check doc.Objects.ModifyAttributes(obj.Id, attrs, True). Read back the existing ID and attributes. Do not add the geometry again.';
const OBJECT_NAME_LOOKUP_GUIDANCE = 'RhinoCommon ObjectTable has no FindByObjectName method. For name lookup, use Objects.FindByFilter(new Rhino.DocObjects.ObjectEnumeratorSettings()) and filter the returned RhinoObject values by Attributes.Name, then use the real Id of the found object for later operations. Alternatively, enumerate the bound document Objects and compare Attributes.Name. Do not invent or call ObjectTable.FindByObjectName. This local preflight ran before Rhino dispatch; correct the lookup and follow verificationAdvice without replaying any completed writes.';

function inspectKnownRhinoApis(code: string, known: Map<string, KnownType>): RhinoScriptIssue[] {
  const issues: RhinoScriptIssue[] = [];
  for (const match of code.matchAll(/\b([A-Za-z_]\w*(?:\s*\[[^[\]\r\n]+\])?)\s*\.\s*([XYZ])\b/g)) {
    if (expressionType(match[1], known) !== 'RayShootEvent') continue;
    issues.push({ code: 'rhino_rayshoot_event_coordinate', line: code.slice(0, match.index).split('\n').length,
      api: 'RayShootEvent.' + match[2], actualType: 'RayShootEvent, not Point3d',
      instruction: 'The geometry-first RayShoot overload returns RayShootEvent[]. Read the hit point via event.Point.X/Y/Z, handle an empty hit array and preserve GeometryIndex/BrepFaceIndex when needed. Do not change design or replay prior completed writes. This local preflight has not dispatched the script.' });
  }
  for (const match of code.matchAll(/\bObjects\s*\.\s*FindByObjectName\s*\(/g)) {
    issues.push({ code: 'rhino_object_table_find_by_object_name', line: code.slice(0, match.index).split('\n').length,
      api: 'ObjectTable.FindByObjectName', actualType: 'RhinoCommon ObjectTable does not expose this member in Rhino 8 or Rhino 9',
      instruction: OBJECT_NAME_LOOKUP_GUIDANCE });
  }
  for (const match of code.matchAll(/\b([A-Za-z_]\w*)\s*\.\s*SetMeshParameters\s*\(/g)) {
    if (known.get(match[1]) !== 'RhinoObject') continue;
    issues.push({ code: 'rhino_object_mesh_api', line: code.slice(0, match.index).split('\n').length,
      api: `${match[1]}.SetMeshParameters`, actualType: 'RhinoObject/BrepObject', instruction: MESH_PARAMETER_GUIDANCE });
  }
  for (const match of code.matchAll(/\b([A-Za-z_]\w*(?:\s*\.\s*Attributes)?)\s*\.\s*CommitChanges\s*\(\s*\)/g)) {
    if (code.slice(0, match.index).trimEnd().endsWith('.') || expressionType(match[1], known) !== 'ObjectAttributes') continue;
    issues.push({ code: 'rhino_attributes_commit', line: code.slice(0, match.index).split('\n').length,
      api: 'ObjectAttributes.CommitChanges', actualType: 'Rhino.DocObjects.ObjectAttributes', instruction: ATTRIBUTE_COMMIT_GUIDANCE });
  }
  for (const match of code.matchAll(/\b([A-Za-z_]\w*)\s*\.Transform\s*\(/g)) {
    if (known.get(match[1]) !== 'AnalyticBrep') continue;
    const args = callArguments(code, match.index! + match[0].length);
    if (args?.length !== 1 || expressionType(args[0], known) !== 'NonUniformTransform') continue;
    if (new RegExp('\\b' + match[1] + '\\.MakeDeformable\\s*\\(').test(code.slice(0, match.index))) continue;
    issues.push({ code: 'rhino_analytic_brep_deformation', line: code.slice(0, match.index).split('\n').length,
      api: `${match[1]}.Transform`, actualType: 'analytic Brep under non-uniform scaling',
      instruction: 'Duplicate the analytic Brep, call MakeDeformable() and check success before non-uniform Transform. Validate Transform success, IsValidWithLog, required IsSolid/orientation/bounds/volume for every staged part before committing the complete assembly. If conversion fails, reconstruct that part at target dimensions; never skip an invalid part or repeat completed document writes.' });
  }
  // Only literal Rhino scale factors are judged. Dynamic expressions, user
  // geometry functions and unrelated Transform classes are not evaluated.
  for (const match of code.matchAll(/\b(?:Rhino\.Geometry|rg)\.Transform\.Scale\s*\(/g)) {
    const args = callArguments(code, match.index! + match[0].length);
    if (!args) continue;
    if (args.length === 4 && expressionType(args[0], known) === 'Point3d') {
      issues.push({ code: 'rhino_nonuniform_scale_requires_plane', line: code.slice(0, match.index).split('\n').length,
        api: 'Transform.Scale(Plane, Double, Double, Double)', actualType: 'Point3d supplied where Plane is required',
        instruction: 'Non-uniform Scale needs a Plane plus three factors. Use a verified plane at the intended pivot, not Point3d; the Point3d overload accepts only one uniform factor. Check the intended local axes and pivot, make analytic Breps deformable, validate all geometry before writes. This local rejection dispatched nothing.' });
    }
    const factors = args.length === 4 ? args.slice(1) : args.length === 2 ? args.slice(1) : [];
    if (!factors.length || !factors.every(value => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value))) continue;
    const values = factors.map(Number);
    if (values.some(value => value === 0)) issues.push({ code: 'rhino_singular_scale', line: code.slice(0, match.index).split('\n').length,
      api: 'Transform.Scale', actualType: 'zero scale factor collapses solid geometry',
      instruction: 'Use finite non-zero scale factors for solid modeling. Never flatten or silently discard a failed part. Build and validate all parts in memory before committing any objects.' });
  }
  return issues;
}

export function inspectRhinoScript(name: string, script: string): RhinoScriptIssue[] {
  if (!['rhino_native_run_python', 'rhino_native_run_csharp'].includes(name)) return [];
  const code = maskNonCode(script, name.endsWith('run_csharp'));
  const imports = name === 'rhino_native_run_python' ? missingPythonNamespaceImports(code) : [];
  const issues: RhinoScriptIssue[] = [];
  if (name === 'rhino_native_run_python') issues.push(...pythonApiIssues(script, code), ...inspectRhinoGh2Sdk(script, code));
  if (name === 'rhino_native_run_python' && /\b(?:from|import)\s+Grasshopper2\b/.test(code)) {
    const lines = code.split('\n');
    for (const match of code.matchAll(/\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\.Pins)\.GetType\s*\(/g)) {
      const lineIndex = code.slice(0, match.index).split('\n').length - 1;
      const escaped = match[1].replace(/\./g, '\\.');
      const guard = new RegExp(`^\\s*if\\s+${escaped}\\s*(?:is\\s+not\\s+None\\s*:|:)`);
      let parentIndent = lines[lineIndex].search(/\S/);
      let guarded = new RegExp(`\\bif\\s+${escaped}\\s+is\\s+not\\s+None\\s+else\\b`).test(lines[lineIndex]);
      for (let index = lineIndex - 1; index >= 0 && !guarded; index--) {
        const indent = lines[index].search(/\S/);
        if (indent < 0 || indent >= parentIndent) continue;
        guarded = guard.test(lines[index]);
        parentIndent = indent;
      }
      if (guarded) continue;
      issues.push({ code: 'rhino_gh2_nullable_pins', line: lineIndex + 1, api: match[1] + '.GetType',
        actualType: 'GH2 Pins may be null or absent',
        instruction: 'For label editing use drawer_gh2_labels({"mode":"inspect"}) via run_python, then commit exact IDs/expectedLabel against expectedDocumentId. Do not discover ports through Pins: use Objects.Forwards and nullable Parameters.Inputs/Outputs. If custom reflection is necessary, check the actual property for None before GetType().' });
    }
  }
  if (isRhinoGhAssemblyReflectionScan(name, script)) {
    const position = code.search(/\bGetTypes\s*\(\s*\)/);
    issues.push({
      code: 'rhino_gh_reflection_scan',
      line: code.slice(0, position).split('\n').length,
      api: 'System.Reflection Assembly.GetTypes',
      actualType: 'Grasshopper assembly type enumeration',
      instruction: GH_REFLECTION_SCAN_GUIDANCE,
    });
  }
  const known = knownAssignments(code);
  issues.push(...inspectKnownRhinoApis(code, known));
  if (!script.includes('CreateExtrusion')) return [...issues,...imports];
  const redefinedRoots = new Set<string>();
  for (const match of code.matchAll(/^\s*(?:(?:class|def)\s+([A-Za-z_]\w*)|(?:(?:var|dynamic)\s+)?([A-Za-z_]\w*)\s*=)/gm)) redefinedRoots.add(match[1] || match[2]);
  const surfaceNames = new Set(['Surface', 'Rhino.Geometry.Surface']);
  for (const match of code.matchAll(/\bimport\s+Rhino\.Geometry\s+as\s+(\w+)|\bfrom\s+Rhino\s+import\s+Geometry\s+as\s+(\w+)|\busing\s+(\w+)\s*=\s*Rhino\.Geometry\s*;/g)) surfaceNames.add(`${match[1] || match[2] || match[3]}.Surface`);
  for (const match of code.matchAll(/\bimport\s+Rhino\s+as\s+(\w+)/g)) surfaceNames.add(`${match[1]}.Geometry.Surface`);
  for (const match of code.matchAll(/\bfrom\s+Rhino\.Geometry\s+import\s+([^\r\n]+)/g)) {
    const surface = match[1].match(/(?:^|,)\s*Surface(?:\s+as\s+(\w+))?\s*(?:,|$)/);
    if (surface?.[1]) surfaceNames.add(surface[1]);
  }
  for (const match of code.matchAll(/\b([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)\s*\.\s*CreateExtrusion\s*\(/g)) {
    const receiver = match[1].replace(/\s/g, '');
    if (!surfaceNames.has(receiver) || redefinedRoots.has(receiver.split('.')[0])) continue; // face.CreateExtrusion is a different, valid API.
    const args = callArguments(code, match.index! + match[0].length);
    if (!args) continue;
    if (args.length !== 2) {
      issues.push({ code: 'rhino_surface_extrusion_arity', line: script.slice(0, match.index).split('\n').length, api: 'Rhino.Geometry.Surface.CreateExtrusion', actualType: `${args.length} arguments supplied; exactly Curve + Vector3d are required`, instruction: EXTRUSION_GUIDANCE });
      if (issues.length >= 8) break;
      continue;
    }
    const first = expressionType(args[0], known);
    const second = expressionType(args[1], known);
    const incorrect = first && first !== 'Curve' ? { actualType: first, expected: 'Curve' }
      : second && second !== 'Vector3d' ? { actualType: second, expected: 'Vector3d' } : undefined;
    if (!incorrect) continue;
    issues.push({ code: 'rhino_surface_extrusion_argument_type', line: script.slice(0, match.index).split('\n').length,
      api: 'Rhino.Geometry.Surface.CreateExtrusion', actualType: `${incorrect.actualType} supplied where ${incorrect.expected} is required`, instruction: EXTRUSION_GUIDANCE });
    if (issues.length >= 8) break;
  }
  return [...issues,...imports];
}

export function assertRhinoScriptPreflight(name: string, args: Record<string, unknown>): void {
  if (typeof args.script !== 'string') return;
  const issues = inspectRhinoScript(name, args.script);
  if (issues.length) {
    const correctionTool = issues.some(issue => issue.code === 'rhino_gh_reflection_scan')
      ? 'rhino_native_g2_get_canvas_graph'
      : name;
    throw new RhinoNativeScriptPreflightError(issues, correctionTool);
  }
}

/** Diagnostic only: a remote TypeError is NOT evidence that nothing was written. */
export function rhinoScriptFailureExplanation(error: unknown): string | undefined {
  const text = rhinoDiagnosticText(error);
  if (/PipeCapMode/.test(text) && /has no attribute\s+['"]None['"]/.test(text)) return 'Rhino Python 3 将 .NET 枚举的 None 成员暴露为大写 NONE。无封口应使用 rg.PipeCapMode.NONE，getattr(rg.PipeCapMode, "None") 仍会失败；跨 Python 版本可显式导入 rhinocompat as compat 并调用 compat.ENUM_NONE(rg.PipeCapMode)。不要改成 Flat/Round 来绕过错误，这会改变封口形状。先核对当前文档和部分写入，再定向纠正，不能直接重放失败脚本。';
  const enumError = text.match(/type object\s+['"](?:Rhino\.Geometry\.)?(\w+)['"]\s+has no attribute\s+['"](\w+)['"]/);
  if (enumError) {
    const [, type, member] = enumError;
    if (type === 'CurveKnotStyle' && member === 'Periodic') {
      return 'CurveKnotStyle 没有 Periodic 成员。周期插值曲线可按等距、弦长或弦长平方根参数化分别选用 CurveKnotStyle.UniformPeriodic、ChordPeriodic 或 ChordSquareRootPeriodic。先核对已写入的对象，保留周期接缝并验证曲线。';
    }
    const expected = wrongEnumCase(type, member);
    if (expected) return `RhinoCommon 枚举区分大小写。请使用 ${type}.${expected}。先核对当前文档中已写入的部件，再补做这一步。`;
  }
  if (/BrepObject|RhinoObject/.test(text) && /SetMeshParameters/.test(text)) return '脚本调用了 Rhino 对象不存在的 SetMeshParameters。可选的渲染网格设置应使用 SetRenderMeshParameters；不能因此重放已经完成的几何建模。';
  if (/ObjectAttributes['"]?\s+object has no attribute\s+['"]CommitChanges['"]/.test(text)) return 'ObjectAttributes 上没有 CommitChanges 方法。先回读文档并定位已创建的对象，复制 obj.Attributes.Duplicate() 后补齐属性，再用 doc.Objects.ModifyAttributes(obj.Id, attrs, True) 提交并核对返回值。不要重复添加几何体。';
  if (/\bgeometry (?:is )?invalid\b/i.test(text)) return '请在内存里逐件检查几何，并记录失败部件、输入尺寸和空返回值。若使用 CreateFromLoft，closed=True 会把末截面绕回首截面，至少需要三个截面。沿轴排列的截面通常用 False，再按需封盖。先核实已有对象，避免重复写入。';
  if (/Transformed solid invalid|transform(?:ed|ation)?[^\n]{0,60}(?:invalid|failed)/i.test(text)) return '实体在变换后未通过有效性检查。需核对缩放因子、变换矩阵、几何类型和实体朝向；不能只凭此错误认定参考图有问题，也不能忽略失败部件或自动重跑已执行脚本。';
  if (/RayShootEvent/.test(text) && /(?:has no attribute|does not contain|not.*member)[^\n]{0,80}['"]?[XYZ]/i.test(text)) return '脚本把 RayShootEvent 命中事件当作 Point3d 读取坐标。RhinoCommon 的 RayShoot(geometry, ray, maxReflections) 返回事件数组，应读取 event.Point.X/Y/Z；RayShoot(ray, geometry, maxReflections) 才返回点数组。先确认所调用重载、真实类型及当前文档部分写入，再做一次定向纠正，不能直接重放原脚本。';
  if (/Point3d[^\n]{0,100}(?:converted|convert)[^\n]{0,80}Plane/i.test(text) && /(?:Transform[. ]+)?Scale\(Rhino[.]Geometry[.]Plane/i.test(text)) return '三轴缩放把 Point3d 当成了 Plane。非均匀缩放应以实际中心和局部轴定义基准平面，并传入三个缩放因子；点重载只接受一个统一缩放因子。先检查文档状态，不能重放失败脚本。';
  const missing = text.match(/(?:NameError:\s*)?name\s+['"]([A-Za-z_]\w*)['"]\s+is not defined/i);
  if (missing) {
    const name = missing[1];
    const line = [...text.matchAll(/\bline\s+(\d+)/gi)].slice(-1)[0]?.[1];
    const importStatement = PYTHON_NAMESPACE_IMPORTS[name];
    return 'Python 脚本使用了未定义的名称 ' + name + (line ? '（第 ' + line + ' 行）' : '') + '。'
      + (importStatement ? '需要在使用前明确写入 ' + importStatement + '；不能依赖上一轮工具调用的导入。' : '需要先定义该名称或补齐正确的导入。');
  }
  if (/BrepFace[\s\S]{0,180}(?:cannot be converted|could not be converted)[\s\S]{0,100}(?:Rhino\.Geometry\.)?Curve/i.test(text)
    && /(?:Surface\s*\.?\s*CreateExtrusion|Rhino\.Geometry\.Surface[\s\S]{0,50}CreateExtrusion)/i.test(text)) {
    return '\u5efa\u6a21\u811a\u672c\u628a\u9762\uff08BrepFace\uff09\u4f20\u7ed9\u4e86\u53ea\u63a5\u53d7\u66f2\u7ebf\uff08Curve\uff09\u7684\u62c9\u4f38\u65b9\u6cd5\u3002\u9762\u62c9\u4f38\u5e94\u6539\u7528 BrepFace.CreateExtrusion\uff0c\u5e76\u4fdd\u7559\u5185\u5b54\u3002';
  }
  return undefined;
}

/** A structured MCP isError receipt, not a transport rejection or local guess. */
export class RhinoNativeMcpToolError extends Error {
  constructor(message: string) { super(message); this.name = 'RhinoNativeMcpToolError'; }
}

/** Allows inspection only, NEVER retries. Timeouts/disconnects stay uncertain. */
export const isConfirmedRhinoScriptFailure = (error: unknown): boolean => error instanceof RhinoNativeMcpToolError
  && hasTerminalRhinoScriptDiagnostic(error.message);

/** Reuse the conservative lexical mask for document-write evidence, never evaluate code. */
export const rhinoExecutableScriptCode = (name: string, source: string) => maskNonCode(source, name.endsWith('run_csharp'));
