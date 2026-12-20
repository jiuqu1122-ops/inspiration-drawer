import type { RhinoNativeTool } from './rhinoProtocol';
import { RhinoNativeArgumentError } from './rhinoArgumentRecovery';
import { buildStructuredRhinoScript, rhinoStructuredGeometrySchema } from './rhinoStructuredGeometry';

type Data = Record<string, unknown>;
const method = /^[A-Z][A-Za-z0-9]{0,63}\.[A-Z][A-Za-z0-9]{0,63}$/;
const python = 'rhino_native_run_python';

export const OFFICIAL_GEOMETRY_GUIDANCE =
  'For the bound official run_python tool use ONE input at a time. Prefer geometry for new solids: box, cylinder, sphere, extrude, loft, revolve or batch. '
  + 'Example: {"geometry":{"operation":"batch","parts":[{"operation":"box","name":"Body","size":[30,20,10],"layer":"Shell"}]}}. '
  + 'Batch booleans consume earlier part names in the same batch. Use script for other geometry, editing, or specific repair instructions. '
  + 'For API lookup use {"inspectMethods":["Brep.CreateFromLoft","Intersection.CurveBrep","Mesh.SolidOrientation","Layer.Name"]}. This only reads signatures and never builds parts. '
  + 'Use explicit import Rhino.Geometry as rg and qualified types such as rg.Brep in scripts. Never rely on import *. '
  + 'Layer, ObjectAttributes and ObjectColorSource belong to Rhino.DocObjects. Set attributes before adding objects or update an existing ID with doc.Objects.ModifyAttributes(id, attrs, True). '
  + 'For an open-ended loft through closed sections use closed=False, then check and cap planar ends. Check for null and validate each part in memory before adding it. '
  + 'If a construction fails before adding any solids, adjust the failed dimensions or profile and check the new receipt. Never rebuild existing parts.';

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
    description: (original.description || native.description) + ' Supply exactly one of geometry (new solids in mm), inspectMethods (signatures), or script (custom Python).',
    parameters: { ...fields, properties: { ...(schema.properties as Data),
      geometry: rhinoStructuredGeometrySchema,
      inspectMethods: { type: 'array', items: { type: 'string', pattern: method.source }, minItems: 1, maxItems: 8,
        description: 'Read public Rhino.Geometry and Rhino.DocObjects signatures and properties, e.g. Brep.CreateFromLoft, Intersection.CurveBrep or Layer.Name. No expressions or arguments.' },
    } },
  } };
}

// Fixed query, no eval or method invocation. Missing types/members produce data,
// so an unavailable overload never becomes a failed, potentially mutating script.
function inspectMethods(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 8
    || value.some(item => typeof item !== 'string' || !method.test(item))) {
    throw new RhinoNativeArgumentError('inspectMethods 须提供 1 至 8 个 Rhino.Geometry 或 Rhino.DocObjects 类型的公开成员名，如 Brep.CreateFromLoft 或 Layer.Name。');
  }
  return [
    'import Rhino.Geometry as rg',
    'import json',
    '_info = {}',
    'for _key in ' + JSON.stringify(value) + ':',
    '    try:',
    '        _type, _member = _key.split(".")',
    '        if _type == "Intersection":',
    '            from Rhino.Geometry.Intersect import Intersection as _owner',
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
  if (Object.keys(args).length !== 1) throw new RhinoNativeArgumentError('请在 geometry、inspectMethods、script 中仅选一项，不能附加其他参数。');
  if ('inspectMethods' in args) return { script: inspectMethods(args.inspectMethods) };
  try { return {script: buildStructuredRhinoScript(args.geometry)}; }
  catch (error) { throw new RhinoNativeArgumentError(error instanceof Error ? error.message : '几何参数无效。'); }
}
