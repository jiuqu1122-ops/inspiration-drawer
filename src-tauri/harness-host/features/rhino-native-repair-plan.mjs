// Shared by desktop preflight and the private MCP adapter. Parse an expression
// subset into a typed construction plan. No model source is run as Python.
const constructors = new Map(Object.entries({
  Point3d: ['point', 'nnn'], Vector3d: ['vector', 'nnn'], Plane: ['plane', 'pv', 'pvv', 'ppp'],
  Circle: ['circle', 'n', 'pn', 'ln', 'lpn'], Torus: ['torus', 'lnn'], Sphere: ['sphere', 'pn', 'ln'],
  Cylinder: ['cylinder', 'cn'], Cone: ['cone', 'lnn'], Interval: ['interval', 'nn'],
  Box: ['box', 'liii'], BoundingBox: ['bounds', 'pp'],
  'Curve.CreateInterpolatedCurve': ['curve', 'an'],
  'Brep.CreateFromTorus': ['solid', 't'], 'Brep.CreateFromSphere': ['solid', 's'],
  'Brep.CreateFromCylinder': ['solid', 'ybb'], 'Brep.CreateFromCone': ['solid', 'ob'],
  'Brep.CreateFromBox': ['solid', 'x', 'd'], 'Brep.CreatePipe': ['pipe', 'rnbebnn'],
}));
const tags = { point: 'p', vector: 'v', plane: 'l', circle: 'c', torus: 't', sphere: 's',
  cylinder: 'y', cone: 'o', interval: 'i', box: 'x', bounds: 'd', curve: 'r', cap: 'e' };
const constants = new Map(Object.entries({
  'Plane.WorldXY': 'plane', 'Plane.WorldYZ': 'plane', 'Plane.WorldZX': 'plane',
  'Point3d.Origin': 'point', 'Vector3d.XAxis': 'vector', 'Vector3d.YAxis': 'vector', 'Vector3d.ZAxis': 'vector',
  'PipeCapMode.Round': 'cap', 'PipeCapMode.Flat': 'cap',
}));
const math = new Map(['sin','cos','tan','asin','acos','atan','sqrt','exp','log','fabs','floor','ceil'].map(name =>
  [name, name === 'fabs' ? Math.abs : Math[name]]));
math.set('radians', x => x * Math.PI / 180);
math.set('degrees', x => x * 180 / Math.PI);
math.set('atan2', Math.atan2);
const precedence = new Map([['+', 1], ['-', 1], ['*', 2], ['/', 2], ['**', 4]]);
const reserved = new Set(['rg', 'math', 'add_part', 'True', 'False', 'range', 'for', 'in', 'import', 'exec', 'eval', 'doc']);
const tokenPattern = /[ \t\r]+|#[^\r\n]*|\n|[A-Za-z]\w*|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|"[^"\\\r\n]*"|'[^'\\\r\n]*'|\*\*|[()[\].=,+*/-]/gyu;

export const RHINO_REPAIR_INSTRUCTION = [
  'Append missing solids only. Use a self-contained expression subset in script. No imports, document access, arbitrary methods, loops or side effects.',
  'Use simple assignments (one per line), numeric + - * / **, True/False, math.pi, math.tau, math.' + [...math.keys()].join(', math.') + '.',
  'Allowed rg constants and positional calls: ' + [...constants.keys(), ...constructors.keys()].map(key => 'rg.' + key).join(', ') + '.',
  'Create lists of Point3d directly or with [rg.Point3d(...) for i in range(61)] (max 256). Use rg.Curve.CreateInterpolatedCurve(points, 3).',
  'Collect 1..16 valid closed Breps with add_part(geometry, "new unique name"). Examples: add_part(rg.Brep.CreateFromTorus(rg.Torus(rg.Plane.WorldXY, 8, 0.4)), "Rim") and add_part(rg.Brep.CreatePipe(rail, 0.5, False, rg.PipeCapMode.Round, True, 0.01, 0.02)[0], "Handle").',
].join(' ');

function fail(reason) { throw new Error('补做脚本未发送。' + reason); }
function numeric(value) {
  if (!Number.isFinite(value) || Math.abs(value) > 1e8) fail('只能使用范围内的有限数值。');
  return value;
}
function tokensOf(script) {
  if (typeof script !== 'string' || !script.length || script.length > 8192) fail('脚本长度须为 1 到 8192 个字符。');
  const tokens = [];
  let depth = 0;
  for (let i = 0; i < script.length;) {
    tokenPattern.lastIndex = i;
    const token = tokenPattern.exec(script)?.[0];
    if (!token) fail('只支持简单赋值、几何表达式和 add_part。');
    i += token.length;
    if (token === '\n' ? depth > 0 : /^[ \t\r#]/u.test(token)) continue;
    if (token === '(' || token === '[') depth++;
    if (token === ')' || token === ']') depth--;
    if (depth < 0 || depth > 32 || tokens.length >= 2048) fail('括号不匹配或表达式过长。');
    tokens.push(token);
  }
  return tokens;
}
function kind(arg) {
  if (typeof arg === 'number') return 'n';
  if (typeof arg === 'boolean') return 'b';
  if (Array.isArray(arg) && arg.length >= 2 && arg.length <= 256 && arg.every(a => a?.type === 'point')) return 'a';
  return tags[arg?.type] ?? '?';
}

// Closures form the expression tree. Identifiers only resolve to numbers,
// booleans, point lists or references to previously planned geometry.
export function buildRhinoRepairPlan(script) {
  const tokens = tokensOf(script), vars = new Map(), steps = [], parts = [];
  let index = 0, budget = 30000, solids = 0, curves = 0;
  function take(value) {
    if (tokens[index] !== value) return false;
    index++;
    return true;
  }
  function need(value) { if (!take(value)) fail('检查括号、换行和参数，预期 ' + value + '。'); }
  function variable() {
    const name = tokens[index++];
    if (!name || !/^[A-Za-z]\w*$/u.test(name) || reserved.has(name)) fail('请使用简单的局部变量名。');
    return name;
  }
  function geometry(key, args) {
    const spec = constructors.get(key);
    const type = args ? spec?.[0] : constants.get(key);
    if (!type || (args && !spec.slice(1).includes(args.map(kind).join('')))) fail('请检查 rg.' + key + ' 的名称、参数数量和类型。');
    if (steps.length >= 1024 || (type === 'curve' && ++curves > 16)
      || ((type === 'pipe' || type === 'solid') && ++solids > 16)) fail('几何操作过多。');
    if (key === 'Curve.CreateInterpolatedCurve' && (![1, 3, 5].includes(args[1]) || args[0].length <= args[1])) fail('插值曲线次数应为 1、3 或 5，点数须大于次数。');
    if (key === 'Brep.CreatePipe' && (args[1] <= 0 || args[5] < 1e-7 || args[6] < 1e-7)) fail('检查管半径、绝对公差和角度公差。');
    if (key === 'Torus' && !(args[1] > args[2] && args[2] > 0)) fail('圆环大半径须大于小半径且均为正数。');
    const ref = steps.length;
    steps.push({ key, args });
    return { ref, type };
  }
  function parameters(end) {
    const args = [];
    while (tokens[index] !== end) {
      args.push(expression());
      if (!take(',')) break;
    }
    need(end);
    return args;
  }
  function primary() {
    if (take('(')) { const value = expression(); need(')'); return value; }
    if (take('[')) {
      const first = expression();
      if (take('for')) {
        const name = variable();
        need('in'); need('range'); need('(');
        const bounds = parameters(')');
        need(']');
        return scope => {
          const range = bounds.map(fn => fn(scope));
          const [start, end, step = 1] = range.length === 1 ? [0, range[0]] : range;
          const count = Math.ceil((end - start) / step);
          if (scope || range.length < 1 || range.length > 3 || !range.every(Number.isSafeInteger)
            || !Number.isInteger(count) || count < 1 || count > 256) fail('只支持单层 1 到 256 项的 range 推导式。');
          return Array.from({ length: count }, (_, i) => first({ name, value: start + i * step }));
        };
      }
      const rest = [];
      if (take(',')) rest.push(...parameters(']'));
      else need(']');
      return scope => [first(scope), ...rest.map(fn => fn(scope))];
    }
    const token = tokens[index++];
    if (token === 'True' || token === 'False') return () => token === 'True';
    if (token && /^[\d.]/u.test(token)) return () => numeric(Number(token));
    if (token === 'rg' || token === 'math') {
      need('.');
      let key = variable();
      if (take('.')) key += '.' + variable();
      const args = take('(') ? parameters(')') : undefined;
      if (token === 'rg') return scope => geometry(key, args?.map(fn => fn(scope)));
      if (!args && (key === 'pi' || key === 'tau')) return () => key === 'pi' ? Math.PI : 2 * Math.PI;
      if (!math.has(key) || args?.length !== math.get(key).length) fail('请使用支持的 math 函数及正确参数。');
      return scope => numeric(math.get(key)(...args.map(fn => numeric(fn(scope)))));
    }
    if (!token || reserved.has(token)) fail('仅支持已声明的局部变量。');
    return scope => {
      if (scope?.name === token) return scope.value;
      if (!vars.has(token)) fail('表达式含有未声明的变量或不支持的调用。');
      return vars.get(token);
    };
  }
  function expression(min = 1) {
    let lhs;
    if (take('-') || take('+')) {
      const sign = tokens[index - 1] === '-' ? -1 : 1, arg = expression(3);
      lhs = scope => numeric(arg(scope)) * sign;
    } else lhs = primary();
    if (take('[')) {
      need('0'); need(']');
      const source = lhs;
      lhs = scope => {
        const item = source(scope);
        if (item?.type !== 'pipe') fail('仅允许取 CreatePipe 结果的 [0]。');
        return { ref: item.ref, type: 'solid' };
      };
    }
    while (precedence.get(tokens[index]) >= min) {
      const op = tokens[index++], left = lhs, right = expression(precedence.get(op) + (op === '**' ? 0 : 1));
      lhs = scope => {
        const a = numeric(left(scope)), b = numeric(right(scope));
        return numeric(op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : op === '/' ? a / b : a ** b);
      };
    }
    return scope => {
      if (--budget < 0) fail('表达式计算量过大。');
      return lhs(scope);
    };
  }
  while (index < tokens.length) {
    if (take('\n')) continue;
    if (take('add_part')) {
      need('(');
      const result = expression()();
      need(',');
      const literal = tokens[index++];
      if (!literal || !/^["']/u.test(literal) || result?.type !== 'solid') fail('add_part 需要闭合 Brep 和新名称。');
      const name = literal.slice(1, -1).trim();
      if (!/^[\p{L}\p{N}_ .-]{1,80}$/u.test(name) || parts.length >= 16
        || parts.some(part => part.ref === result.ref || part.name.toLowerCase() === name.toLowerCase())) fail('最多补做 16 个不同零件，名称限 1 到 80 个字符且不能重复。');
      need(')');
      parts.push({ name, ref: result.ref });
    } else {
      const key = variable();
      need('=');
      vars.set(key, expression()());
    }
    if (index < tokens.length) need('\n');
  }
  if (!parts.length) fail('缺少 add_part(geometry, "新名称")。');
  return { steps, parts };
}

export function inspectRhinoRepairScript(script) {
  try { buildRhinoRepairPlan(script); }
  catch (error) { return error.message; }
}
