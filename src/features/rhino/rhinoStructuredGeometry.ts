import { z } from 'zod';
import program from './rhinoStructuredGeometry.py?raw';

// The official router only sees a fixed Python program and a data-only plan.
// Boolean operands are transient, named solids. No document IDs are accepted.
const coordinate = z.number().min(-100_000).max(100_000);
const length = z.number().min(0.05).max(100_000);
const xyz = z.array(coordinate).length(3);
const profile = z.array(xyz).min(3).max(80);
const labelChars = /^[\p{L}\p{M}\p{N} ._()（）+·-]+$/u;
const label = z.string().trim().min(1).max(100)
  .refine(value => labelChars.test(value), '名称仅支持文字、数字、空格、圆括号和简单分隔符');
const layerSegments = (value: string) => value.split(/\/|::/).map(segment => segment.replace(/^ +| +$/g, ''));
const layer = z.string().min(1).max(100).refine(value => {
  if (value.length > 100) return false;
  const segments = layerSegments(value);
  return segments.length <= 4 && segments.every(s => labelChars.test(s) && !/^\.+$/.test(s));
}, '图层名可用 / 或 :: 分隔最多 4 段，各段须为非空名称，不能包含路径或控制字符')
  .describe('One label or up to 4 nonempty labels separated by / or ::. Stored as one flat layer joined by ·. No paths.');
const operations = ['box', 'cylinder', 'sphere', 'extrude', 'loft', 'revolve', 'difference', 'union'] as const;
const part = z.strictObject({
  operation: z.enum(operations),
  name: label.optional(),
  layer: layer.optional(),
  color: z.string().regex(/^#[\da-fA-F]{6}$/).optional(),
  origin: xyz.optional().describe('Base corner of box, cylinder base center, sphere center or point on revolution axis. Default [0,0,0].'),
  axis: xyz.optional().describe('Direction for box/cylinder/revolve. Default +Z.'),
  size: z.array(length).length(3).optional().describe('Box XYZ dimensions.'),
  radius: length.optional(),
  height: length.optional(),
  points: profile.optional().describe('Extrude: ordered polygon. Revolve: ordered meridian, full turn.'),
  vector: xyz.optional().describe('Extrude direction and length.'),
  sections: z.array(profile).min(2).max(12).optional().describe('Loft: corresponding planar rings with matching start point and winding.'),
  profileCurve: z.enum(['polyline', 'smooth']).optional().describe('Smooth uses periodic cubic interpolation, 4+ distinct points per section.'),
  roundedRectangleSections: z.array(z.strictObject({ center: xyz, width: length, depth: length, radius: length }))
    .min(2).max(12).optional().describe('Loft alternative: XY rounded rectangles ordered by Z, min(width, depth) > 2*radius + 0.01 mm on every section.'),
  ids: z.array(label).min(2).max(16).optional().describe('Batch union or difference consumes earlier part names, never document IDs. Difference = body minus remaining cutters.'),
});
const plan = part.extend({
  operation: z.enum([...operations, 'batch']),
  parts: z.array(part.required({ name: true })).min(1).max(32).optional()
    .describe('Batch only. Each step needs a unique name. Only unconsumed solids are added.'),
}).describe('All positions and lengths in mm. One solid or a batch of named solids. Layer and #RRGGBB color are optional.');

// Avoid provider-specific $schema/$ref support and keep a single definition
// for the limits advertised to the model and enforced on the client.
const schema = z.toJSONSchema(plan, { target: 'draft-7', reused: 'inline' });
export const rhinoStructuredGeometrySchema = {
  type: 'object', description: schema.description, required: ['operation'], additionalProperties: false,
  properties: schema.properties,
};

type Part = z.infer<typeof part>;
const fields: Record<Part['operation'], string[]> = {
  box: ['size', 'origin', 'axis'], cylinder: ['radius', 'height', 'origin', 'axis'], sphere: ['radius', 'origin'],
  extrude: ['points', 'vector'], revolve: ['points', 'origin', 'axis'], loft: ['sections', 'profileCurve', 'roundedRectangleSections'],
  difference: ['ids'], union: ['ids'],
};
const distance = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const toleranceMm = 0.01;

// Give the caller one bounded list to fix before dispatch. A single invalid
// dimension must not hide errors in the remaining sections or other parts.
function inputError(issues: string[]): Error {
  const limit = 16;
  return new Error(issues.slice(0, limit).map(issue => issue.slice(0, 240)).join('\n') +
    (issues.length > limit ? `\n另有 ${issues.length - limit} 处问题，请一并检查同类参数。` : ''));
}

function validatePart(p: Part, index: number, available: Set<string>, issues: string[]) {
  const fail = (detail: string) => { issues.push(`parts[${index}] ${p.operation} · ${detail}`); };
  const allowed = fields[p.operation];
  for (const key of Object.keys(p)) {
    if (!['operation', 'name', 'layer', 'color', ...allowed].includes(key)) fail(`不支持参数 ${key}`);
  }
  for (const key of allowed) {
    if (!['origin', 'axis', 'sections', 'roundedRectangleSections', 'profileCurve'].includes(key)
      && p[key as keyof Part] === undefined) fail(`缺少参数 ${key}`);
  }
  if (p.axis && Math.hypot(...p.axis) < 1e-9) fail('axis 不能是零向量');
  if (p.vector && Math.hypot(...p.vector) <= toleranceMm) fail('vector 过短');
  if (p.operation === 'loft' && (!p.sections === !p.roundedRectangleSections || (p.roundedRectangleSections && p.profileCurve))) {
    fail('请提供 sections 或 roundedRectangleSections，profileCurve 只能搭配 sections');
  }
  if (p.roundedRectangleSections) {
    let direction = 0;
    p.roundedRectangleSections.forEach(({ center, width, depth, radius }, i, rings) => {
      if (Math.min(width, depth) - 2 * radius <= toleranceMm) {
        fail(`第 ${i + 1} 个截面圆角过大（宽 ${width}，深 ${depth}，半径 ${radius} mm）。` +
          `每个截面均需满足 2 × radius < min(width, depth) − ${toleranceMm} mm，请减小半径或调整截面尺寸。`);
      }
      if (!i) return;
      const dz = center[2] - rings[i - 1].center[2];
      if (Math.abs(dz) <= toleranceMm || (direction && Math.sign(dz) !== direction)) fail('圆角截面 Z 值须严格递增或递减，间距大于 0.01 mm');
      direction = Math.sign(dz);
    });
  }
  let count = 0;
  for (const points of p.sections ?? (p.points ? [p.points] : [])) {
    const ring = distance(points[0], points[points.length - 1]) <= toleranceMm ? points.slice(0, -1) : points;
    if (ring.length < (p.profileCurve === 'smooth' ? 4 : 3)) fail('截面顶点过少');
    if (count && count !== ring.length) fail('截面顶点数不一致');
    if (ring.some((point, i) => ring.slice(0, i).some(other => distance(point, other) <= toleranceMm))) fail('截面存在重复点');
    count = ring.length;
  }
  for (const operand of p.ids ?? []) {
    if (!available.delete(operand)) fail(`请引用同一批中尚未使用的零件名，找不到「${operand}」`);
  }
}

export function buildStructuredRhinoScript(input: unknown): string {
  const result = plan.safeParse(input);
  if (!result.success) {
    throw inputError(result.error.issues.map(issue => `Rhino 参数错误 ${issue.path.join('.')} · ${issue.message}`));
  }
  const { operation, parts, ...parameters } = result.data;
  if (operation === 'batch' ? !parts || Object.keys(parameters).length : !!parts) {
    throw new Error('批量建模请仅提供 operation=batch 和 parts 数组，单个零件请省略 parts');
  }
  const steps: Part[] = operation === 'batch' ? parts! : [{ operation, ...parameters }];
  const issues: string[] = [];
  const names = new Set<string>(), available = new Set<string>();
  const layers = new Map<string, string>();
  steps.forEach((step, index) => {
    validatePart(step, index, available, issues);
    // Layer.Add creates a single label. Keep equivalent hierarchies together,
    // but never merge an explicitly named flat layer with a different hierarchy.
    if (step.layer) {
      const segments = layerSegments(step.layer);
      const flat = segments.join('·'), key = flat.normalize().toLowerCase();
      const source = segments.join('::').normalize().toLowerCase();
      if (layers.has(key) && layers.get(key) !== source) {
        issues.push(`Rhino 参数错误 parts.${index}.layer · 与另一图层合并后的名称冲突，请使用不同的图层名`);
      }
      layers.set(key, source);
      step.layer = flat;
    }
    const name = step.name ?? step.operation;
    if (names.has(name.toLowerCase())) issues.push(`parts[${index}] 零件名重复「${name}」`);
    names.add(name.toLowerCase());
    available.add(name);
  });
  if (issues.length) throw inputError(issues);
  const data = JSON.stringify(steps);
  if (new TextEncoder().encode(data).length > 48 * 1024) throw new Error('单批参数过大，请拆成多个独立批次');
  // Escape the JSON string again as one Python string literal. Never splice
  // labels, coordinates or other user data into executable Python expressions.
  return `${program}\n_drawer_build(__rhino_doc__, json.loads(${JSON.stringify(data)}))\n`;
}
