import { invoke } from '@tauri-apps/api/core';
import { lockRhinoCanvas, registerRhinoNativeTools, RHINO_REFERENCE_REVIEW_TOOL, rhinoToolDefinitions, type RhinoNativeTool } from './rhinoProtocol';
import { RHINO_MODELING_SKILL_RESOURCE_TOOL } from './rhinoProductModelingKnowledge';
import { readRhinoModelingSkillResource } from './rhinoRuntime';
import { rhinoToolObservation } from './rhinoGhSafety';
import { RhinoNativeArgumentError } from './rhinoArgumentRecovery';
import { forbidsRhinoRemoval, headlessDeliveryIntent, requestsRhinoRemoval } from './rhinoRequestIntent';

export const RHINO_HEADLESS_BUILD_TOOL = 'rhino_native_headless_build';
export const RHINO_HEADLESS_INSPECT_TOOL = 'rhino_native_headless_inspect';
export const RHINO_HEADLESS_EXPORT_TOOL = 'rhino_headless_export';
export class RhinoHeadlessGeometryError extends RhinoNativeArgumentError {
  constructor(message: string, readonly dispatched = true) { super(message); }
}

const xyz = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };
const points = { type: 'array', items: xyz, minItems: 3, maxItems: 80 };
const cageIndex = { type: 'integer', minimum: 0, maximum: 383 };
const componentId = { type: 'integer', minimum: 1, maximum: 4294967295 };
const backgroundTools: RhinoNativeTool[] = [
  {
    name: RHINO_HEADLESS_INSPECT_TOOL,
    description: 'Read geometry types, object IDs, dimensions, closure and Brep volumes in millimeters. With subdId, inspect one native SubD cage and return stable native vertex and edge IDs, XYZ control points and crease states.',
    readOnly: true, destructive: false, workflowPhase: 'context',
    inputSchema: { type: 'object', properties: { subdId: { type: 'string', description: 'Existing SubD object ID from the inventory.' } }, additionalProperties: false },
  },
  {
    name: RHINO_HEADLESS_BUILD_TOOL,
    description: 'Commit one verified modeling step in the background 3DM. Use subd to create native Rhino SubD from a consistently wound control cage, with optional crease edges and closure. Use edit_subd to move control points or edit creases on one SubD, using native component IDs from inspect(subdId). SubD stays editable. Primitive, extrude, loft or revolve create closed Breps. These constructions and subd can replace one existing part via ids. Brep difference consumes the housing at ids[0] and the sacrificial cutters after it. Use matching seats and clearance for separate inserts. Brep union consumes all supplied IDs.',
    readOnly: false, destructive: false, workflowPhase: 'build',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['box', 'cylinder', 'sphere', 'extrude', 'loft', 'revolve', 'subd', 'edit_subd', 'difference', 'union', 'move', 'rotate', 'remove'] },
        name: { type: 'string', maxLength: 100 },
        origin: { ...xyz, description: 'Base origin, sphere center or rotation pivot.' },
        axis: { ...xyz, description: 'Plane normal for box/cylinder or rotation/revolution axis.' },
        size: { ...xyz, description: 'Positive XYZ dimensions for box.' },
        radius: { type: 'number', minimum: 0.05 },
        height: { type: 'number', minimum: 0.05 },
        points: { ...points, description: 'Ordered XYZ profile for extrude; ordered meridian for revolve.' },
        sections: { type: 'array', items: points, minItems: 2, maxItems: 12, description: 'Ordered planar loft profiles. For polyline supply corresponding vertices with consistent winding. For smooth use matching counts of at least 4 distinct points; a repeated closing point is optional and counts toward the 80-point input limit.' },
        perforations: {
          type: 'object', additionalProperties: false, required: ['rows', 'columns', 'firstCenter', 'pitch', 'radii'],
          description: 'Extrude only; requires context.capabilities.planarPerforations === true. Through-holes in a simple planar polygon perpendicular to vector. Origin=points[0], U=first edge, N=normalized vector, V=N cross U. UV pairs in mm. rows*columns <= 800. All holes must clear each other and every outer edge by more than tolerance; invalid arrays reject the entire plate.',
          properties: {
            rows: { type: 'integer', minimum: 1, maximum: 800 }, columns: { type: 'integer', minimum: 1, maximum: 800 },
            firstCenter: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'number', minimum: -100000, maximum: 100000 }, description: 'UV center of row 0, column 0.' },
            pitch: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'number', minimum: 0.05, maximum: 100000 }, description: '[column pitch along U, row pitch along V].' },
            radii: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'number', minimum: 0.05, maximum: 100000 }, description: 'Ellipse semiaxes [radiusU, radiusV]; equal for a circle.' },
            oddRowOffset: { type: 'number', minimum: -100000, maximum: 100000, description: 'Signed U offset on odd (zero-based) rows; default 0.' },
          },
        },
        profileCurve: { type: 'string', enum: ['polyline', 'smooth'], description: 'Loft only. Omit for the original polyline loft. Smooth interpolates each section with a closed periodic cubic NURBS, aligning direction and seam to the preceding section. Requires context.capabilities.smoothLoftProfiles.' },
        preserveIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 16, uniqueItems: true, description: 'Difference only. Existing parts to keep with the same IDs and geometry CRC. Must not overlap ids (body or cutters). With verified witnesses the materialRemoval receipt also lists preservedIds. Requires context.capabilities.preserveIds.' },
        removedMaterialPoints: { type: 'array', items: xyz, minItems: 1, maxItems: 32, description: 'Difference only. XYZ witnesses in mm at intended recess locations: each must be inside the original ids[0] and outside ALL resulting solids, more than 0.01 mm from either boundary. Only a committed materialRemoval receipt with status passed and still-present resultIds verifies the specified points. Requires context.capabilities.removedMaterialPoints.' },
        vector: { ...xyz, description: 'Extrusion direction and length, or translation for move.' },
        angleDegrees: { type: 'number', minimum: -360, maximum: 360 },
        ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 16, description: 'Use object IDs from the current workspace inventory. Remove only obsolete parts. Keep the deliverable in the workspace after preview for automatic export. Construct replacements before removing the last parts.' },
        color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
        cageVertices: { type: 'array', items: xyz, minItems: 3, maxItems: 384, description: 'For subd: XYZ control cage coordinates in millimeters. Adjacent faces share vertex indices.' },
        cageFaces: { type: 'array', items: { type: 'array', items: cageIndex, minItems: 3, maxItems: 4 }, minItems: 1, maxItems: 512, description: 'For subd: ordered triangles or quads of zero-based cageVertices indices. Use opposite directions on shared edges. Prefer quads for continuous surface flow.' },
        creaseEdges: { type: 'array', items: { type: 'array', items: cageIndex, minItems: 2, maxItems: 2 }, maxItems: 128, description: 'For subd: pairs of zero-based cageVertices indices identifying actual edges to crease.' },
        requireClosed: { type: 'boolean', description: 'For SubD operations: set true for a closed part; omit for intentional open surfaces. Editing a closed part preserves closure.' },
        cageEdits: {
          type: 'array', minItems: 1, maxItems: 384, description: 'For edit_subd: replace selected control point locations using native vertex IDs from inspection.',
          items: { type: 'object', additionalProperties: false, required: ['vertexId', 'point'], properties: { vertexId: componentId, point: xyz } },
        },
        creaseEdits: {
          type: 'array', minItems: 1, maxItems: 128, description: 'For edit_subd: change the crease state using native edge IDs from inspection.',
          items: { type: 'object', additionalProperties: false, required: ['edgeId', 'crease'], properties: { edgeId: componentId, crease: { type: 'boolean' } } },
        },
      },
    },
  },
];

type Target = { canvasId: string; workspaceId: string };
const geometryOptions = { profileCurve: 'smoothLoftProfiles', removedMaterialPoints: 'removedMaterialPoints', preserveIds: 'preserveIds', perforations: 'planarPerforations' } as const;
type Capability = typeof geometryOptions[keyof typeof geometryOptions];
type ActiveTarget = Target & { capabilities: ReadonlySet<Capability>; protectRemove: boolean; forbidRemove: boolean; removableSoleId?: string; committedIds?: string[] };
const active = new Map<string, ActiveTarget>();

function inventoryIds(objects: unknown): string[] {
  if (!Array.isArray(objects) || objects.some(obj => typeof obj?.id !== 'string' || !obj.id))
    throw new Error('后台 Rhino 没有返回有效的模型对象清单。');
  return objects.map(obj => obj.id.toLowerCase()).sort();
}

async function exportCommittedModel(conversationId: string, target: ActiveTarget) {
  const result = await call(conversationId, target, 'export');
  const expected = target.committedIds;
  if (expected) {
    const readback = result.readback as { objects?: unknown } | undefined;
    const savedIds = inventoryIds(readback?.objects);
    if (!savedIds.length || savedIds.length !== expected.length || savedIds.some((id, i) => id !== expected[i]))
      throw new Error('导出的 3DM 与本会话最后一次提交的对象 ID 不一致。');
  }
  return result;
}

function geometryCapabilities(value: unknown) {
  const result = new Set<Capability>();
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const flag of Object.values(geometryOptions)) {
      if (Object.prototype.hasOwnProperty.call(value, flag) && (value as Record<string, unknown>)[flag] === true) result.add(flag);
    }
  }
  return result;
}

function workspaceFor(conversationId: string, canvasId: string, useExistingWorkspace: boolean) {
  const key = `rhino-headless-workspace:${conversationId}:${canvasId}`;
  let saved: string | null | undefined;
  try { saved = localStorage.getItem(key); } catch { /* A new turn can use a session-only workspace. */ }
  if (saved && /^[a-f0-9-]{36}$/.test(saved)) return saved;
  if (useExistingWorkspace) throw new Error('找不到此会话和画布绑定的 Rhino 后台工作区。请先打开原工作件。');
  const created = crypto.randomUUID();
  try {
    localStorage.setItem(key, created);
  } catch { /* Use the new workspace for this turn only. */ }
  return created;
}

const call = (conversationId: string, target: Target, tool: string, args: Record<string, unknown> = {}, requestedMajor?: 8 | 9) =>
  invoke<Record<string, unknown>>('rhino_headless_mcp_call', {
    conversationId, workspaceId: target.workspaceId, tool, arguments: args,
    ...(requestedMajor && { requestedMajor }),
  });

export const hasHeadlessRhinoTurn = (conversationId: string) => active.has(conversationId);

export function getHeadlessRhinoTools() {
  return [
    ...rhinoToolDefinitions.filter(tool => [RHINO_REFERENCE_REVIEW_TOOL, RHINO_MODELING_SKILL_RESOURCE_TOOL].some(name => name === tool.function.name)),
    ...backgroundTools.map(tool => ({ type: 'function' as const, function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } })),
  ];
}

export async function prepareBackgroundRhinoTurn(conversationId: string, canvasId: string, requestedMajor?: 8 | 9, request = '', useExistingWorkspace = false) {
  const workspace = { canvasId, workspaceId: workspaceFor(conversationId, canvasId, useExistingWorkspace) };
  const unlock = lockRhinoCanvas(`rhino-headless:${conversationId}`);
  try {
    const context = await call(conversationId, workspace, 'context', {}, requestedMajor);
    const { protectRemove, allowEmptyResult, allowSoleRemoval } = headlessDeliveryIntent(request);
    const removableSoleId = allowSoleRemoval && Array.isArray(context.objects) && context.objects.length === 1
      ? inventoryIds(context.objects)[0] : undefined;
    const existingObjects = useExistingWorkspace && Array.isArray(context.objects) && context.objects.length > 0
      && context.objects.every(object => object?.valid === true) ? inventoryIds(context.objects) : undefined;
    const target: ActiveTarget = { ...workspace, protectRemove: protectRemove || (useExistingWorkspace && !allowEmptyResult),
      forbidRemove: useExistingWorkspace && (forbidsRhinoRemoval(request) || !requestsRhinoRemoval(request)), removableSoleId,
      capabilities: geometryCapabilities(context.capabilities), committedIds: existingObjects };
    active.set(conversationId, target);
    registerRhinoNativeTools(conversationId, backgroundTools);
    return {
      context: JSON.stringify(context),
      hasExistingRevision: !!existingObjects,
      allowEmptyResult: allowEmptyResult && (!allowSoleRemoval || !!removableSoleId),
      documentName: typeof context.rhinoVersion === 'string' ? `本机后台 Rhino ${context.rhinoVersion}` : '本机后台 Rhino',
      modelingInstruction: 'This turn uses local headless Rhino. The background build tool can create and edit native Rhino SubD in the same working document. For SubD or 细分建模 requests, use operation subd with an explicit control cage, then inspect its native control points and edges with subdId and refine with edit_subd. Plan matching openings and mating surfaces into the cage topology. Model separate parts separately as required by the assembly. Preserve native SubD through the exported 3DM. The host saves each validated step and automatically exports a 3DM and a preview. Verify geometry type, bounds, closure where required, fit and silhouette with inspection and fresh previews. Interactive Rhino and Grasshopper commands are unavailable in this mode.',
      exportModel: () => exportCommittedModel(conversationId, target),
      release: () => {
        if (active.get(conversationId) === target) {
          active.delete(conversationId);
          registerRhinoNativeTools(conversationId, []);
        }
        unlock();
      },
    };
  } catch (error) {
    unlock();
    throw error;
  }
}

export async function executeHeadlessRhinoTool(conversationId: string, canvasId: string, name: string, args: Record<string, unknown>) {
  const target = active.get(conversationId);
  if (!target || target.canvasId !== canvasId) throw new Error('后台 Rhino 任务的画布或会话已切换。');
  switch (name) {
    case RHINO_MODELING_SKILL_RESOURCE_TOOL: return readRhinoModelingSkillResource(args.resourcePath);
    case RHINO_HEADLESS_INSPECT_TOOL: return call(conversationId, target, 'inspect', args);
    case RHINO_HEADLESS_BUILD_TOOL:
      if (args.operation === 'remove' && target.forbidRemove)
        throw new Error('本轮未授权删除这些 Rhino 对象。');
      // Old kernels silently ignore unknown JSON keys. Never send a request whose semantics they cannot honor.
      for (const [field, flag] of Object.entries(geometryOptions)) {
        if (field in args && !target.capabilities.has(flag))
          throw new RhinoHeadlessGeometryError(`Host did not advertise ${flag}. Update the background host; do not retry by dropping ${field}.`, false);
      }
      try {
        const soleRemoval = typeof target.removableSoleId === 'string' && Array.isArray(args.ids) && args.ids.length === 1
          && typeof args.ids[0] === 'string' && args.ids[0].toLowerCase() === target.removableSoleId;
        const input = args.operation === 'remove' ? { ...args, requireRemainingPart: target.protectRemove && !soleRemoval } : args;
        const result = await call(conversationId, target, 'build', input);
        if (result.committed === true && Array.isArray(result.objects)) target.committedIds = inventoryIds(result.objects);
        return result;
      }
      catch (error) {
        const message = String(error);
        const prefix = 'RHINO_HEADLESS_GEOMETRY_REJECTED: ';
        if (message.startsWith(prefix)) throw new RhinoHeadlessGeometryError(message.slice(prefix.length));
        throw error;
      }
    case RHINO_REFERENCE_REVIEW_TOOL: {
      const result = await call(conversationId, target, 'preview');
      return rhinoToolObservation(name, [{ type: 'image', mimeType: 'image/png', data: String(result.data || '') }], 0);
    }
    default: throw new Error('当前后台 Rhino 没有开放这个工具。');
  }
}
