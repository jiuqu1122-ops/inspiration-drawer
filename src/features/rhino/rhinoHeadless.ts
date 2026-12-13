import type { ChatToolCall } from '../chat/model/chatTypes';
import { parseChatToolResult } from '../chat/model/chatTypes';
import { invoke } from '@tauri-apps/api/core';
import { lockRhinoCanvas, registerRhinoNativeTools, RHINO_REFERENCE_REVIEW_TOOL, rhinoToolDefinitions, type RhinoNativeTool } from './rhinoProtocol';
import { RHINO_MODELING_SKILL_RESOURCE_TOOL } from './rhinoProductModelingKnowledge';
import { readRhinoModelingSkillResource } from './rhinoRuntime';
import { rhinoToolObservation } from './rhinoGhSafety';
import { RhinoNativeArgumentError } from './rhinoArgumentRecovery';
import { forbidsRhinoRemoval, headlessDeliveryIntent, requestsRhinoRemoval, requiresRhinoContinuationWrite } from './rhinoRequestIntent';

export const RHINO_HEADLESS_BUILD_TOOL = 'rhino_native_headless_build';
export const RHINO_HEADLESS_INSPECT_TOOL = 'rhino_native_headless_inspect';
export const RHINO_HEADLESS_EXPORT_TOOL = 'rhino_headless_export';
/** Report a failed cut only when independent draft readback still contains its unconsumed operands. */
export function uncutRhinoDraftSummary(calls: ChatToolCall[], readback: unknown): string | undefined {
  const last = [...calls].reverse().find(c => c.toolName === RHINO_HEADLESS_BUILD_TOOL);
  const proof = readback as { verified?: boolean; objects?: Array<{ id?: string; name?: string }> } | null;
  if (!last || last.status !== 'error' || proof?.verified !== true || !Array.isArray(proof.objects)) return;
  const args = parseChatToolResult(last.argumentsJson) as { operation?: string; ids?: string[] } | null;
  const receipt = parseChatToolResult(last.resultJson) as { documentChanged?: boolean } | null;
  if (args?.operation !== 'difference' || !Array.isArray(args.ids) || args.ids.length < 2 || receipt?.documentChanged !== false) return;
  const names = new Map(proof.objects.filter(obj => typeof obj?.id === 'string').map(obj => [obj.id!.toLowerCase(), obj.name]));
  if (!args.ids.every(id => typeof id === 'string' && names.has(id.toLowerCase()))) return;
  const body = names.get(args.ids[0].toLowerCase());
  return `工作稿仍保留${typeof body === 'string' && body.trim() ? '主体「' + body.slice(0, 100) + '」' : '原主体'}及 ${args.ids.length - 1} 个刀具体。本次差集尚未形成目标切口。`;
}

export class RhinoHeadlessGeometryError extends RhinoNativeArgumentError {
  constructor(message: string, readonly dispatched = true, readonly reason?: 'removal_not_authorized' | 'ineffective_transform' | 'conflicting_preserve_ids') { super(message); }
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
    description: 'Commit one verified modeling step in the background 3DM. Use subd to create native Rhino SubD from a consistently wound control cage, with optional crease edges and closure. Use edit_subd to move control points or edit creases on one SubD, using native component IDs from inspect(subdId). SubD stays editable. Primitive, extrude, loft or revolve create closed Breps. These constructions and subd can replace one existing part via ids. Brep difference consumes the target solid at ids[0] and the sacrificial cutters after it. Allow the required clearance between mating solids. Brep union consumes all supplied IDs.',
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
        roundedRectangleSections: {
          type: 'array', minItems: 2, maxItems: 12,
          description: 'Loft only, when context.capabilities.roundedRectangleSections is true. Use this instead of sections/profileCurve for exact rounded rectangles. Each horizontal XY section has its own center [x,y,z], X width, Y depth and circular corner radius in mm. Order by strictly increasing or decreasing center Z (spacing >0.01 mm). Both dimensions must exceed 2*radius by >0.01 mm. Four tangent lines and four quarter-circles per layer; straight interpolation between layers preserves flats and prevents bulging.',
          items: {
            type: 'object', additionalProperties: false, required: ['center', 'width', 'depth', 'radius'],
            properties: {
              center: xyz,
              width: { type: 'number', minimum: 0.05, maximum: 100000 },
              depth: { type: 'number', minimum: 0.05, maximum: 100000 },
              radius: { type: 'number', minimum: 0.05, maximum: 100000 },
            },
          },
        },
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
        cutterExtension: {
          type: 'object', additionalProperties: false, required: ['direction', 'distance'],
          description: 'Difference only, one cutter. Stretch a private copy along a signed world axis by distance in mm, fixing its opposite bounding plane. Use when a prismatic cutter ends short of the intended exit face. Choose the extension from the inspected geometry and retain the specified depth and wall thickness. Requires context.capabilities.cutterExtension.',
          properties: { direction: { type: 'string', enum: ['+X', '-X', '+Y', '-Y', '+Z', '-Z'] }, distance: { type: 'number', minimum: 0.05, maximum: 100000 } },
        },
        preserveIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 16, uniqueItems: true, description: 'Difference only. Existing parts to keep with the same IDs and geometry CRC. Must not overlap ids (body or cutters). With verified witnesses the materialRemoval receipt also lists preservedIds. Requires context.capabilities.preserveIds.' },
        removedMaterialPoints: { type: 'array', items: xyz, minItems: 1, maxItems: 32, description: 'Difference only. XYZ witnesses in mm at intended recess locations: each must be inside the original ids[0] and outside ALL resulting solids, more than 0.01 mm from either boundary. Only a committed materialRemoval receipt with status passed and still-present resultIds verifies the specified points. Requires context.capabilities.removedMaterialPoints.' },
        vector: { ...xyz, description: 'Extrusion direction and length, or translation for move.' },
        angleDegrees: { type: 'number', minimum: -360, maximum: 360 },
        ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 16, description: 'Use full object IDs from this workspace. For difference, first build the distinct cutter as its own solid; pass [bodyId, cutterId, ...]. Section coordinates and cutterExtension do not create the cutter. For union supply all operands. Construct replacements before removing the last part and keep the deliverable for export.' },
        transparency: { type: 'number', minimum: 0, maximum: 1, description: 'Native 3DM object material for constructed Breps, SubDs and Boolean results. 0 is opaque; 1 is fully transparent. Use color as the material diffuse tint. On replacement/Boolean results omission retains the first operand’s assigned transparency. Requires context.capabilities.objectTransparency.' },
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
const geometryOptions = { roundedRectangleSections: 'roundedRectangleSections', transparency: 'objectTransparency', cutterExtension: 'cutterExtension', profileCurve: 'smoothLoftProfiles', removedMaterialPoints: 'removedMaterialPoints', preserveIds: 'preserveIds', perforations: 'planarPerforations' } as const;
type Capability = typeof geometryOptions[keyof typeof geometryOptions];
type ActiveTarget = Target & {
  legacyReadOnly?: boolean;
  capabilities: ReadonlySet<Capability>; protectRemove: boolean; forbidRemove: boolean; removableSoleId?: string;
  committedIds?: string[]; inventoryChanged?: boolean; needsCommitForExport: boolean;
  preview?: { id: string; revision?: string; sameRevisionIds?: string[] };
};
const active = new Map<string, ActiveTarget>();
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

function inventoryIds(objects: unknown): string[] {
  if (!Array.isArray(objects) || objects.some(obj => typeof obj?.id !== 'string' || !obj.id))
    throw new Error('后台 Rhino 没有返回有效的模型对象清单。');
  return objects.map(obj => obj.id.toLowerCase()).sort();
}

function assertCurrentTarget(conversationId: string, target: ActiveTarget) {
  if (active.get(conversationId) !== target || target.inventoryChanged) throw new Error('后台 Rhino 工作件或对象清单已变化，请重新打开原工作件。');
}

async function exportCommittedModel(conversationId: string, target: ActiveTarget) {
  assertCurrentTarget(conversationId, target);
  if (target.needsCommitForExport) throw new Error('本轮要求的建模或修改尚未取得提交回执，不能将原版本作为本次结果导出。');
  const result = await call(conversationId, target, 'export');
  assertCurrentTarget(conversationId, target);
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
  if (saved && uuid.test(saved)) return { key, workspaceId: saved, reused: true };
  if (useExistingWorkspace) throw new Error('找不到此会话和画布绑定的 Rhino 后台工作区。请先打开原工作件。');
  return { key, workspaceId: crypto.randomUUID(), reused: false };
}

const call = (conversationId: string, target: Target, tool: string, args: Record<string, unknown> = {}, requestedMajor?: 8 | 9) =>
  invoke<Record<string, unknown>>('rhino_headless_mcp_call', {
    conversationId, workspaceId: target.workspaceId, tool, arguments: args,
    ...(requestedMajor && { requestedMajor }),
  });

export const hasHeadlessRhinoTurn = (conversationId: string) => active.has(conversationId);
export function hasHeadlessRhinoWorkspace(conversationId: string, canvasId: string): boolean {
  if (active.get(conversationId)?.canvasId === canvasId) return true;
  try { return uuid.test(localStorage.getItem(`rhino-headless-workspace:${conversationId}:${canvasId}`) || ''); }
  catch { return false; }
}

const stalePreview = '后台 Rhino 工作件或视口已变化，请重新获取四视图并验收。';
const nativeRevision = /^(?:plugin|standalone):[89]:[a-f0-9]{64}$/;

/** Check the exact host-issued capture selected for this review, including after a turn switch. */
export async function verifyHeadlessReviewRevision(conversationId: string, viewportReceipt: unknown, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const target = active.get(conversationId);
  const receipt = viewportReceipt && typeof viewportReceipt === 'object' ? viewportReceipt as Record<string, unknown> : undefined;
  const id = receipt?.headlessPreviewId;
  if (id === undefined && !target) return;
  const preview = target?.preview;
  if (!target || !preview?.revision || (id !== preview.id && (typeof id !== 'string' || !preview.sameRevisionIds?.includes(id))) || receipt?.source !== 'rhino' || receipt.documentId !== 0) throw new Error(stalePreview);
  assertCurrentTarget(conversationId, target);
  let onAbort: (() => void) | undefined;
  try {
    const read = call(conversationId, target, 'revision');
    // A read-only native hash may still be queued behind another kernel request.
    const result = signal ? await Promise.race([read, new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    })]) : await read;
    signal?.throwIfAborted();
    assertCurrentTarget(conversationId, target);
    if (target.preview !== preview || result?.headlessRevision !== preview.revision
      || result.cancelled || result.isError || result.error || result.reusedCompletedReceipt) throw new Error(stalePreview);
  } catch (error) {
    signal?.throwIfAborted();
    if (target.preview === preview) target.preview = undefined;
    throw new Error(error instanceof Error ? error.message : String(error));
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

export const LEGACY_RHINO_READ_ONLY_NOTICE = '旧 Rhino 草稿现以只读方式保留，可检查、预览或导出；要继续建模请新建对话，原草稿和对象记录不会自动迁移或重建。';
export function getHeadlessRhinoTools(conversationId?: string) {
  const legacyReadOnly = conversationId ? active.get(conversationId)?.legacyReadOnly === true : false;
  return [
    ...rhinoToolDefinitions.filter(tool => [RHINO_REFERENCE_REVIEW_TOOL, RHINO_MODELING_SKILL_RESOURCE_TOOL].some(name => name === tool.function.name)),
    ...backgroundTools.filter(tool => !legacyReadOnly || tool.readOnly).map(tool => ({ type: 'function' as const, function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } })),
  ];
}

export async function prepareBackgroundRhinoTurn(conversationId: string, canvasId: string, requestedMajor?: 8 | 9, request = '', useExistingWorkspace = false, options: {legacyReadOnly?: boolean} = {}) {
  const { key, workspaceId, reused } = workspaceFor(conversationId, canvasId, useExistingWorkspace);
  const workspace = { canvasId, workspaceId };
  const unlock = lockRhinoCanvas(`rhino-headless:${conversationId}:${crypto.randomUUID()}`);
  try {
    const context = await call(conversationId, workspace, 'context', {}, requestedMajor);
    const legacyReadOnly = options.legacyReadOnly === true || context.legacyReadOnly === true;
    const { protectRemove, allowEmptyResult, allowSoleRemoval } = headlessDeliveryIntent(request);
    const removableSoleId = allowSoleRemoval && Array.isArray(context.objects) && context.objects.length === 1
      ? inventoryIds(context.objects)[0] : undefined;
    const ids = reused && !context.error && !context.isError && !context.cancelled && !context.reusedCompletedReceipt
      && Array.isArray(context.objects) && context.objects.length && context.objects.every(obj => obj?.valid === true && typeof obj.id === 'string' && uuid.test(obj.id))
      ? inventoryIds(context.objects) : undefined;
    const existingObjects = ids && new Set(ids).size === ids.length ? ids : undefined;
    const continuing = useExistingWorkspace || !!existingObjects;
    const target: ActiveTarget = { ...workspace, legacyReadOnly, protectRemove: protectRemove || (continuing && !allowEmptyResult),
      forbidRemove: continuing && (forbidsRhinoRemoval(request) || (!requestsRhinoRemoval(request) && !requiresRhinoContinuationWrite(request))), removableSoleId,
      capabilities: geometryCapabilities(context.capabilities), committedIds: existingObjects,
      needsCommitForExport: !legacyReadOnly && !!existingObjects && requiresRhinoContinuationWrite(request) };
    active.set(conversationId, target);
    registerRhinoNativeTools(conversationId, backgroundTools.filter(tool => !target.legacyReadOnly || tool.readOnly));
    if (!reused) {
      try { localStorage.setItem(key, workspaceId); } catch { /* Keep the bound workspace for this turn only. */ }
    }
    return {
      context: JSON.stringify(context),
      hasExistingRevision: !!existingObjects,
      allowEmptyResult: allowEmptyResult && (!allowSoleRemoval || !!removableSoleId),
      documentName: typeof context.rhinoVersion === 'string' ? `本机后台 Rhino ${context.rhinoVersion}` : '本机后台 Rhino',
      modelingInstruction: 'This turn uses local headless Rhino. The background build tool can create and edit native Rhino SubD in the same working document. For SubD or 细分建模 requests, use operation subd with an explicit control cage, then inspect its native control points and edges with subdId and refine with edit_subd. Plan matching openings and mating surfaces into the cage topology. Before difference, inspect target and cutter bounds along the cut axis. For a blind cavity, extend the cutter through the entry face while leaving the specified material thickness at the bottom; for a through-hole, extend it beyond both boundary faces. For a solid with an open cross-section, form a closed material outline from the two wall boundaries and their end connections; leave the specified opening clear. For exact rounded-rectangle outlines, use operation loft with roundedRectangleSections when advertised. Specify measured center, width, depth and corner radius at each height; describe target and tool solids independently. Reserve smooth point interpolation for freeform outlines. On supported hosts, difference.cutterExtension corrects the reach of a prismatic cutter in the same step. Material witnesses only verify a cut. For transparent parts on hosts advertising objectTransparency, assign numeric transparency on the actual part and verify its assigned material in inspect and the exported 3DM readback. The four-view sheet shows opaque shaded geometry for silhouette and assembly inspection; use the 3DM material in Rendered mode to inspect transparency. Model separate parts separately as required by the assembly. Preserve native SubD through the exported 3DM. The host saves each validated step and automatically exports a 3DM and a preview. Verify geometry type, bounds, closure where required, fit and silhouette with inspection and fresh previews. Interactive Rhino and Grasshopper commands are unavailable in this mode.',
      ...(target.legacyReadOnly ? {modelingInstruction: LEGACY_RHINO_READ_ONLY_NOTICE + ' Use only read-only inspect, reference preview, revision and verified export. No fixed builder, script execution, spawning a replacement kernel or changing the original document is available.'} : {}),
      exportModel: async (mode?: 'draft') => {
        if (mode !== 'draft') return exportCommittedModel(conversationId, target);
        // A lost build receipt can leave either revision on disk. Export the
        // bound saved document, with native readback, without replaying the write.
        if (active.get(conversationId) !== target) throw new Error('后台 Rhino 任务的工作件已切换。');
        const draft = await call(conversationId, target, 'export', { draft: true });
        if (active.get(conversationId) !== target) throw new Error('后台 Rhino 任务的工作件已切换。');
        return draft;
      },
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
  assertCurrentTarget(conversationId, target);
  if (target.legacyReadOnly && ![RHINO_MODELING_SKILL_RESOURCE_TOOL, RHINO_HEADLESS_INSPECT_TOOL, RHINO_REFERENCE_REVIEW_TOOL].some(tool => tool === name))
    throw new Error(LEGACY_RHINO_READ_ONLY_NOTICE);
  switch (name) {
    case RHINO_MODELING_SKILL_RESOURCE_TOOL: return readRhinoModelingSkillResource(args.resourcePath);
    case RHINO_HEADLESS_INSPECT_TOOL: {
      const result = await call(conversationId, target, 'inspect', args);
      const expected = target.committedIds;
      if (args.subdId === undefined && expected) {
        const objects = result.objects;
        const ids = Array.isArray(objects) && objects.every(obj => obj?.valid === true && typeof obj.id === 'string') ? inventoryIds(objects) : [];
        target.inventoryChanged = ids.length !== expected.length || ids.some((id, i) => id !== expected[i]);
      }
      assertCurrentTarget(conversationId, target);
      return result;
    }
    case RHINO_HEADLESS_BUILD_TOOL: {
      if (Array.isArray(args.preserveIds)) {
        const preserved = args.preserveIds.filter((id): id is string => typeof id === 'string').map(id => id.toLowerCase());
        const consumed = new Set(Array.isArray(args.ids) ? args.ids.filter((id): id is string => typeof id === 'string').map(id => id.toLowerCase()) : []);
        if (new Set(preserved).size !== preserved.length || preserved.some(id => consumed.has(id))) {
          throw new RhinoHeadlessGeometryError('保留清单与切除对象重叠，或含重复对象。本次没有改动模型。请重读零件清单，保留独立部件，必要时先创建独立刀具再完成切除。', false, 'conflicting_preserve_ids');
        }
      }
      if ((args.operation === 'move' && Array.isArray(args.vector) && args.vector.length === 3 && args.vector.every(v => v === 0))
        || (args.operation === 'rotate' && typeof args.angleDegrees === 'number' && args.angleDegrees % 360 === 0)) {
        throw new RhinoHeadlessGeometryError('这次变换会保持几何原样。请按评审意见提交实际形变；读取现状可用只读检查工具。', false, 'ineffective_transform');
      }
      const removesWholeModel = target.protectRemove && !target.removableSoleId && Array.isArray(args.ids)
        && target.committedIds?.every(id => (args.ids as unknown[]).some(candidate => typeof candidate === 'string' && candidate.toLowerCase() === id));
      if (args.operation === 'remove' && (target.forbidRemove || removesWholeModel))
        throw new RhinoHeadlessGeometryError('本轮未授权删除这些 Rhino 对象，此操作未执行。', false, 'removal_not_authorized');
      // Old kernels silently ignore unknown JSON keys. Never send a request whose semantics they cannot honor.
      for (const [field, flag] of Object.entries(geometryOptions)) {
        if (field in args && !target.capabilities.has(flag)) {
          const hint = field === 'cutterExtension'
            ? '当前绑定的 Rhino 内核不支持 cutterExtension。插件模式请更新插件并重启该 Rhino 实例，独立后台请更新桌面端。本次未写入。'
            : `Host did not advertise ${flag}. Update the background host; do not retry by dropping ${field}.`;
          throw new RhinoHeadlessGeometryError(hint, false);
        }
      }
      const reviewedPreview = target.preview;
      const pendingWrite = { id: crypto.randomUUID() };
      try {
        const soleRemoval = typeof target.removableSoleId === 'string' && Array.isArray(args.ids) && args.ids.length === 1
          && typeof args.ids[0] === 'string' && args.ids[0].toLowerCase() === target.removableSoleId;
        const input = args.operation === 'remove' ? { ...args, requireRemainingPart: target.protectRemove && !soleRemoval } : args;
        target.preview = pendingWrite;
        const result = await call(conversationId, target, 'build', input);
        assertCurrentTarget(conversationId, target);
        if (result.committed === true && Array.isArray(result.objects)) {
          target.committedIds = inventoryIds(result.objects);
          if (result.operation === args.operation) target.needsCommitForExport = false;
        }
        return result;
      }
      catch (error) {
        const message = String(error);
        const prefix = 'RHINO_HEADLESS_GEOMETRY_REJECTED: ';
        if (message.startsWith(prefix)) {
          // The transactional kernel rejected the edit before changing its checkpoint. The next
          // correction still verifies its hash, and a concurrent capture always takes precedence.
          if (target.preview === pendingWrite) target.preview = reviewedPreview;
          throw new RhinoHeadlessGeometryError(message.slice(prefix.length));
        }
        throw error;
      }
    }
    case RHINO_REFERENCE_REVIEW_TOOL: {
      const previous = target.preview;
      const preview: NonNullable<ActiveTarget['preview']> = { id: crypto.randomUUID() };
      target.preview = preview;
      const result = await call(conversationId, target, 'preview');
      assertCurrentTarget(conversationId, target);
      if (target.preview !== preview) throw new Error(stalePreview);
      if (result?.cancelled || result?.isError || result?.error || result?.reusedCompletedReceipt) throw new Error(stalePreview);
      if (typeof result?.headlessRevision !== 'string' || !nativeRevision.test(result.headlessRevision)) {
        throw new Error('后台 Rhino 四视图缺少工作件修订，请重新取景。');
      }
      const observation = rhinoToolObservation(name, [{ type: 'image', mimeType: 'image/png', data: typeof result.data === 'string' ? result.data : undefined }], 0);
      if (!observation.viewportImageCount) throw new Error('后台 Rhino 未返回有效的四视图图像，请重新取景。');
      preview.revision = result.headlessRevision;
      if (previous?.revision === preview.revision) {
        preview.sameRevisionIds = [previous.id, ...(previous.sameRevisionIds || [])].slice(0, 64);
      }
      return { ...observation, previewDisplayMode: 'opaque-shaded-geometry', headlessPreviewId: preview.id };
    }
    default: throw new Error('当前后台 Rhino 没有开放这个工具。');
  }
}
