import type { RhinoNativeTool } from './rhinoProtocol';
import { RhinoNativeArgumentError } from './rhinoArgumentRecovery';

type Data = Record<string, unknown>;
const method = /^(?:(?:Rhino\.)?(?:Geometry(?:\.Intersect)?|DocObjects(?:\.Tables)?)\.)?[A-Z][A-Za-z0-9]{0,63}\.[A-Z][A-Za-z0-9]{0,63}$/;
const inspectionLimit = 16;
const python = 'rhino_native_run_python';

const SCRIPT_GUIDANCE =
  'For API lookup use {"inspectMethods":["Brep.CreateFromLoft","Intersection.CurveBrep","Mesh.SolidOrientation","Layer.Name"]}. This only reads signatures and never builds parts. '
  + 'Use explicit import Rhino.Geometry as rg and qualified types such as rg.Brep in scripts. Never rely on import *. '
  + 'Layer, ObjectAttributes and ObjectColorSource belong to Rhino.DocObjects. Set attributes before adding objects or update an existing ID with doc.Objects.ModifyAttributes(id, attrs, True). '
  + 'For an open-ended loft through closed sections use closed=False, then check and cap planar ends. Check for null and validate each part in memory before adding it. '
  + 'If a construction fails before adding any solids, adjust the failed dimensions or profile and check the new receipt. Preserve correct parts. If a reviewed main shape is wrong, validate its replacement in memory and replace the affected shape within the authorized scope.';

export const OFFICIAL_SCRIPT_GUIDANCE =
  'Use run_python with a single script string for RhinoCommon modeling or inspectMethods to check signatures. Choose the method for each part from the actual constraints. '
  + 'Compare candidate geometry in memory before committing. For images, estimate the reference camera and project samples at multiple sections. Compare contour spans and gaps in the same frame, adjust the candidate, then check fresh Rhino views. Do not invent measurements when the camera or scale is unknown. '
  + SCRIPT_GUIDANCE;

// Extend only the model-facing schema. The live MCP catalog and target remain
// untouched. All variants pass through the same permission and dispatch path.
export function supportsRhinoInputs(tool?: RhinoNativeTool) {
  if (tool?.transport !== 'official-mcp' || tool.name !== python || tool.rawName !== 'run_python' || tool.readOnly) return false;
  const props = tool.inputSchema.properties as Data | undefined;
  const required = tool.inputSchema.required;
  return !!props?.script && !props.geometry && !props.inspectMethods
    && (required === undefined || (Array.isArray(required) && required.every(key => key === 'script')));
}

export function withRhinoInputs<T extends {function:{name:string}}>(offered: T, native: RhinoNativeTool): T {
  if (offered.function.name !== python || !supportsRhinoInputs(native)) return offered;
  const original = offered.function as {description?: string; parameters?: Data};
  const schema = original.parameters ?? native.inputSchema;
  const { required: _script, ...fields } = schema;
  return { ...offered, function: { ...offered.function,
    description: (original.description || native.description) + ' Supply script for RhinoCommon modeling, or inspectMethods to check signatures.',
    parameters: { ...fields, properties: { ...(schema.properties as Data),
      script: { ...(schema.properties as { script: Data }).script, type: 'string', minLength: 1,
        description: 'Python source as one plain string. No nested code or script object.' },
      inspectMethods: { type: 'array', items: { type: 'string', pattern: method.source }, minItems: 1, maxItems: inspectionLimit,
        description: 'Read public Rhino.Geometry and Rhino.DocObjects signatures and properties, e.g. Brep.CreateFromLoft, Intersection.CurveBrep or Layer.Name. No expressions or arguments.' },
    } },
  } };
}

// Normalize only a single unambiguous source envelope before recording the call.
// Replay checks, approvals, preflight and execution must all see the same script.
export function canonicalRhinoScriptArguments(tool: RhinoNativeTool | undefined, raw: string): string {
  if (tool?.transport !== 'official-mcp' || !['run_python', 'run_csharp'].includes(tool.rawName ?? '')) return raw;
  let args;
  try { args = JSON.parse(raw); } catch { return raw; }
  if (!args || Object.keys(args).length !== 1 || !args.script || typeof args.script !== 'object') return raw;
  const keys = Object.keys(args.script);
  if (keys.length !== 1 || !['script', 'code'].includes(keys[0])) return raw;
  const source = args.script[keys[0]];
  return typeof source === 'string' && source.trim() ? JSON.stringify({ script: source }) : raw;
}

// Fixed query, no eval or method invocation. Missing types/members produce data,
// so an unavailable overload never becomes a failed, potentially mutating script.
function inspectMethods(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > inspectionLimit
    || value.some(item => typeof item !== 'string' || !method.test(item))) {
    throw new RhinoNativeArgumentError('inspectMethods 每批可查询 1 至 ' + inspectionLimit + ' 个公开成员，请分批查询。接受 Type.Member 或 Rhino.Geometry、Rhino.DocObjects 下的完整名称。');
  }
  return [
    'import Rhino.Geometry as rg',
    'import json',
    '_info = {}',
    'for _key in ' + JSON.stringify(value) + ':',
    '    try:',
    '        _parts = _key.split(".")',
    '        _type, _member = _parts[-2:]',
    '        _scope = ".".join(_parts[:-2]).replace("Rhino.", "")',
    '        if _type == "Intersection" and _scope in ("", "Geometry.Intersect"):',
    '            from Rhino.Geometry.Intersect import Intersection as _owner',
    '        elif _scope:',
    '            import Rhino.DocObjects as rd',
    '            _owner = getattr({"Geometry": rg, "DocObjects": rd, "DocObjects.Tables": getattr(rd, "Tables", None)}.get(_scope), _type, None)',
    '        else:',
    '            _owner = getattr(rg, _type, None)',
    '            if _owner is None:',
    '                import Rhino.DocObjects as rd',
    '                _owner = getattr(rd, _type, None)',
    '                if _owner is None:',
    '                    _owner = getattr(getattr(rd, "Tables", None), _type, None)',
    '        _item = getattr(_owner, _member, None)',
    '        _info[_key] = str(_item.__doc__ or "available")[:1200] if _item is not None else "unavailable"',
    '    except Exception:',
    '        _info[_key] = "unavailable"',
    'print(json.dumps(_info))',
  ].join('\n');
}

export function resolveRhinoInputs(tool: RhinoNativeTool, args: Data): Data {
  if (!supportsRhinoInputs(tool) || !('geometry' in args || 'inspectMethods' in args)) return args;
  if ('geometry' in args || Object.keys(args).length !== 1) {
    throw new RhinoNativeArgumentError('请求未执行。请根据任务编写 RhinoCommon 源码，使用 script 字符串。查询签名时只传 inspectMethods。');
  }
  return { script: inspectMethods(args.inspectMethods) };
}
