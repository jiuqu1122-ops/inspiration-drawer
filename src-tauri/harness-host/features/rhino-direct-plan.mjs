// The plan contains local millimetre coordinates only. It has no references to
// existing documents, commands, external resources or executable expressions.
const origin = [0, 0, 0];
const maxCoordinate = 1e6;
const minFeature = 0.01;
const porcelain = ['#DDDCD5', '#B0C3BF', '#E3D8C9', '#B5BFCC', '#D8BFB4', '#C1C9B9'];
// Both viewers consume the same finish. The legacy properties are for Rhino
// display modes which don't use physical materials.
const finishes = new Map([
  ['ceramic', { label: '瓷质', roughness: 0.36, metalness: 0.035, shine: 128, reflectivity: 0.16 }],
  ['plastic', { label: '哑光塑料', roughness: 0.54, metalness: 0, shine: 50, reflectivity: 0.08, color: '#BAC5D0' }],
  ['metal', { label: '金属', roughness: 0.29, metalness: 0.87, shine: 185, reflectivity: 0.62, color: '#B9BEC5' }],
  ['rubber', { label: '橡胶', roughness: 0.84, metalness: 0, shine: 12, reflectivity: 0.02, color: '#3B4348' }],
]);
const fields = new Map([
  ['box', ['size']],
  ['cylinder', ['radius', 'height', 'innerRadius']],
  ['sphere', ['radius']],
  ['cone', ['radius', 'height', 'topRadius']],
  ['polyline', ['points', 'closed']],
  ['extrude', ['points', 'height', 'holes', 'floor']],
]);

export function check(ok, reason) {
  if (!ok) throw new Error('RHINO_DIRECT_3DM: ' + reason);
}

function record(value, allowed) {
  check(value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)),
    '需要普通 JSON 对象');
  for (const key of Reflect.ownKeys(value)) {
    check(allowed.includes(key) && 'value' in Object.getOwnPropertyDescriptor(value, key), '计划中有不支持的字段');
  }
}

function list(value, min, max) {
  check(Array.isArray(value) && value.length >= min && value.length <= max, '数组长度不符合限制');
  check(Object.getPrototypeOf(value) === Array.prototype && Reflect.ownKeys(value).length === value.length + 1,
    '数组中有不支持的字段');
  for (let i = 0; i < value.length; i++) {
    check('value' in (Object.getOwnPropertyDescriptor(value, i) ?? {}), '数组必须为连续的 JSON 数据');
  }
  return value;
}

export function number(value, min = -maxCoordinate, max = maxCoordinate) {
  check(Number.isFinite(value) && value >= min && value <= max, '坐标、尺寸或角度超出范围');
  return value;
}

const vector = (value, count = 3, min) => Array.from(list(value, count, count), v => number(v, min));

function label(value, fallback) {
  if (value === undefined) return fallback;
  check(typeof value === 'string' && value.length <= 80 && /^[\p{L}\p{M}\p{N} _.,()（）·+-]+$/u.test(value)
    && /[\p{L}\p{N}]/u.test(value), '对象名或图层名无效');
  return value.trim().normalize('NFC');
}

export const cross = (a, b, p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const area2 = points => points.reduce((sum, p, i) => sum + cross(points[0], p, points[(i + 1) % points.length]), 0);

function clearOfSegment(p, a, b) {
  const x = b[0] - a[0], y = b[1] - a[1];
  const t = Math.min(1, Math.max(0, ((p[0] - a[0]) * x + (p[1] - a[1]) * y) / (x * x + y * y)));
  return Math.hypot(p[0] - a[0] - t * x, p[1] - a[1] - t * y) >= minFeature;
}

function inside(point, polygon) {
  let result = false;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    if ((a[1] > point[1]) !== (b[1] > point[1]) && (cross(a, b, point) > 0) === (b[1] > a[1])) result = !result;
  }
  return result;
}

// OpenNURBS accepts intersecting contours as valid curves. Reject those before
// extrusion, including touching, crossing and nested inner boundaries.
function profiles(raw, budget) {
  const extrude = raw.type === 'extrude';
  check(extrude || raw.closed === undefined || typeof raw.closed === 'boolean', 'closed 必须为布尔值');
  const input = [raw.points, ...(extrude && raw.holes !== undefined ? list(raw.holes, 0, 32) : [])];
  let count = 0, closed = extrude || raw.closed === true;
  const edges = [];
  const rings = input.map((loop, index) => {
    const points = Array.from(list(loop, closed ? 3 : 2, 512), p => vector(p, 2));
    count += points.length;
    budget.points += points.length;
    check(count <= 512 && budget.points <= 4096, '轮廓点数超出限制');
    if (distance(points[0], points.at(-1)) === 0) {
      check(extrude || raw.closed !== false, '开放折线不能首尾重合');
      closed = true;
      points.pop();
    }
    if (closed) {
      const area = area2(points);
      check(points.length >= 3 && Math.abs(area) >= minFeature ** 2, '闭合轮廓面积过小');
      if (extrude && (area > 0) !== (index === 0)) points.reverse();
    }
    for (let i = 0; i < points.length - (closed ? 0 : 1); i++) {
      const a = points[i], b = points[(i + 1) % points.length];
      check(distance(a, b) >= minFeature, '轮廓边过短');
      for (const [c, d] of edges) {
        if (a === d || b === c) {
          const [u, v] = a === d ? [c, b] : [d, a];
          const joint = a === d ? a : b;
          check(clearOfSegment(u, joint, v) && clearOfSegment(v, joint, u), '轮廓发生折返');
          continue;
        }
        check(!(cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0)
          && clearOfSegment(c, a, b) && clearOfSegment(d, a, b)
          && clearOfSegment(a, c, d) && clearOfSegment(b, c, d), '轮廓交叉、接触或间距过小');
      }
      edges.push([a, b]);
    }
    return points;
  });
  for (let i = 1; i < rings.length; i++) {
    check(inside(rings[i][0], rings[0]), '孔必须在外轮廓内部');
    for (let j = 1; j < i; j++) {
      check(!inside(rings[i][0], rings[j]) && !inside(rings[j][0], rings[i]), '孔不能嵌套');
    }
  }
  return { rings, closed };
}

function parseObject(raw, i, budget) {
  const type = Object.getOwnPropertyDescriptor(raw ?? {}, 'type')?.value;
  check(fields.has(type), '不支持的几何类型');
  record(raw, ['type', 'name', 'layer', 'color', 'material', 'move', 'rotate', ...fields.get(type)]);
  const object = {
    type, name: label(raw.name, type + '-' + (i + 1)), layer: label(raw.layer, 'Default'),
    move: raw.move === undefined ? origin : vector(raw.move),
  };
  object.material = raw.material === undefined ? 'ceramic' : raw.material;
  const finish = finishes.get(object.material);
  check(finish, '材质只支持 ceramic、plastic、metal、rubber');
  if (!budget.layers.has(object.layer)) budget.layers.set(object.layer, porcelain[budget.layers.size % porcelain.length]);
  const fallback = type === 'polyline' ? '#305165' : finish.color ?? budget.layers.get(object.layer);
  const color = raw.color === undefined ? fallback : raw.color;
  check(typeof color === 'string' && /^#[\da-f]{6}$/i.test(color), '颜色必须为 #RRGGBB');
  object.color = color.toUpperCase();
  object.finish = { ...finish, name: finish.label + ' ' + object.color };
  if (raw.rotate !== undefined) {
    const rotation = raw.rotate;
    record(rotation, ['axis', 'degrees', 'pivot']);
    const axis = vector(rotation.axis), length = Math.hypot(...axis);
    check(length > 1e-12, '旋转轴不能为零');
    object.rotate = {
      axis: axis.map(x => x / length), radians: number(rotation.degrees, -360, 360) * Math.PI / 180,
      pivot: rotation.pivot === undefined ? origin : vector(rotation.pivot),
    };
  }
  if (type === 'box') object.size = vector(raw.size, 3, minFeature);
  if (['cylinder', 'sphere', 'cone'].includes(type)) object.radius = number(raw.radius, minFeature);
  if (['cylinder', 'cone', 'extrude'].includes(type)) object.height = number(raw.height, minFeature);
  if (type === 'cylinder' && raw.innerRadius !== undefined && raw.innerRadius !== 0)
    object.innerRadius = number(raw.innerRadius, minFeature, object.radius - minFeature);
  if (type === 'cone' && raw.topRadius !== undefined && raw.topRadius !== 0)
    object.topRadius = number(raw.topRadius, minFeature);
  if (type === 'extrude' || type === 'polyline') Object.assign(object, profiles(raw, budget));
  if (type === 'extrude' && raw.floor !== undefined && raw.floor !== 0) {
    check(object.rings.length > 1, '有底凹槽必须指定内部轮廓');
    object.floor = number(raw.floor, minFeature, object.height - minFeature);
  }
  return object;
}

export function parseDirectPlan(plan) {
  record(plan, ['units', 'objects']);
  check(plan.units === undefined || plan.units === 'mm', '仅支持毫米');
  const budget = { points: 0, layers: new Map() };
  return Array.from(list(plan.objects, 1, 128), (raw, i) => parseObject(raw, i, budget));
}
