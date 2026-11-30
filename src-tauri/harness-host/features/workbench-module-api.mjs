import { randomUUID } from 'node:crypto';

export const moduleServices = {
  canvas: 'drawerCanvas', drawer: 'drawerLibrary', notes: 'drawerNotes', calendar: 'drawerCalendar', cmf: 'drawerCmf',
  sessions: 'drawerSessions', workspaces: 'drawerWorkspaces', workspaceFiles: 'drawerWorkspaceFiles',
  settings: 'drawerSettings', jobs: 'drawerJobs', terminal: 'drawerTerminal',
  tools: 'drawerTools', models: 'drawerModels', ui: 'drawerUi',
};

const dateKey = /^\d{4}-\d{2}-\d{2}$/;
const identifier = value => typeof value === 'string' && /^[\w:.-]{1,180}$/u.test(value);
const string = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit && !value.includes('\0');
const optional = check => value => value === undefined || check(value);
const oneOf = (...values) => value => values.includes(value);
const boundedInteger = (min, max) => value => Number.isInteger(value) && value >= min && value <= max;
const session = optional(identifier);
const path = value => string(value, 800);
const nativeMethods = {
  sessions: {
    list: { query: optional(value => string(value, 160)), offset: optional(boundedInteger(0, 1_000_000)) }, current: {},
    create: { title: optional(value => string(value, 80)) }, open: { id: identifier },
    rename: { id: identifier, title: value => string(value, 80) }, archive: { id: identifier },
    listArchived: { offset: optional(boundedInteger(0, 1_000_000)) }, restore: { id: identifier },
    history: { id: identifier, beforeCreatedAt: optional(boundedInteger(0, Number.MAX_SAFE_INTEGER)), beforeId: optional(identifier) },
    prompt: { id: session, text: value => string(value, 12_000) }, stop: { id: session },
  },
  workspaces: {
    list: {}, current: { id: session }, bind: { id: session, name: value => string(value, 160) }, unbind: { id: session },
  },
  workspaceFiles: {
    list: { id: session, path: optional(path) }, read: { id: session, path },
    search: { id: session, path: optional(path), mode: oneOf('files', 'text'), query: value => string(value, 240) },
  },
  settings: {
    getAppearance: {}, selectTheme: { id: value => value === '' || identifier(value) },
    applyTheme: { theme: value => value && typeof value === 'object' && !Array.isArray(value) },
    getModuleLayout: {},
    setModuleOrder: { order: value => Array.isArray(value) && value.length === 4 && new Set(value).size === 4
      && value.every(oneOf('canvas', 'drawer', 'notes', 'calendar')) },
    getPermission: { id: identifier },
  },
  jobs: { list: {}, run: { id: identifier }, pause: { id: identifier }, resume: { id: identifier } },
  terminal: {
    list: { id: session }, start: { id: session, command: value => string(value, 4096) && !/[\r\n]/u.test(value) },
    read: { id: session, terminalId: identifier, offset: optional(boundedInteger(0, 10_000)), count: optional(boundedInteger(1, 100)) },
    send: { id: session, terminalId: identifier, text: value => string(value, 8192) || value === '\r' || value === '\n' },
    stop: { id: session, terminalId: identifier },
  },
  tools: { list: {}, listMcpServers: {} },
  models: { list: {}, current: { id: session }, select: { id: session, model: value => string(value, 160) } },
  ui: { current: {}, open: { page: oneOf('chat', 'canvas', 'drawer', 'notes', 'calendar', 'cmf', 'automation', 'tools', 'plugins') } },
};

function nativeArguments(input, fields) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !Object.hasOwn(fields, key))) {
    throw new Error('原生接口参数无效。');
  }
  for (const [key, validate] of Object.entries(fields)) {
    if (!validate(input[key])) throw new Error(`原生接口参数无效（${key}）。`);
  }
  if (Buffer.byteLength(JSON.stringify(input)) > 64 * 1024) throw new Error('原生接口参数过大。');
  return input;
}

function normalizeList(scope, options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('查询选项应为对象。');
  const { limit = 30, offset = 0, query, from, to, ...extra } = options;
  if (Object.keys(extra).length || !Number.isInteger(limit) || limit < 1 || limit > 100
    || !Number.isInteger(offset) || offset < 0 || offset > 1_000_000
    || (query !== undefined && (typeof query !== 'string' || query.length > 240 || query.includes('\0')))
    || ((from !== undefined || to !== undefined) && scope !== 'calendar')
    || [from, to].some(date => date !== undefined && (typeof date !== 'string' || !dateKey.test(date)))
    || (from && to && from > to)) throw new Error('模块查询参数无效。');
  return { limit, offset, query: query?.trim(), from, to };
}

export function createWorkbenchModuleApi(resolveOwner) {
  const pending = new Map();

  function settle(entry, error, value) {
    if (!pending.delete(entry.id)) return false;
    clearTimeout(entry.timer);
    if (error) entry.reject(new Error(error));
    else entry.resolve(value);
    return true;
  }

  async function submit(scope, action, args, caller) {
    const owner = await resolveOwner(caller);
    if (!owner?.moduleGrants.includes(scope)) throw new Error('请先在插件设置中允许访问此原生模块。');
    if (pending.size >= 12 || [...pending.values()].filter(entry => entry.owner.name === owner.name).length >= 3) {
      throw new Error('插件正在处理其他模块请求。');
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const entry = { id, scope, action, args, owner, resolve, reject, claimed: false };
      entry.timer = setTimeout(() => settle(entry, '等待原生工作台响应超时。'), 20_000);
      entry.timer.unref();
      pending.set(id, entry);
    });
  }

  const matches = (entry, scopes) => !entry.claimed && (scopes === undefined || scopes.includes(entry.scope));
  const hasPending = scopes => [...pending.values()].some(entry => matches(entry, scopes));
  const permitted = async (check, entry) => {
    try { return await check(entry.owner, entry.scope); } catch { return false; }
  };

  async function claim(check, scopes) {
    for (const entry of pending.values()) {
      if (!matches(entry, scopes)) continue;
      entry.claimed = true;
      const allowed = await permitted(check, entry);
      if (pending.get(entry.id) !== entry) continue;
      if (!allowed) { settle(entry, '原生模块授权已失效。'); continue; }
      const { id, scope, action, args } = entry;
      return { id, scope, action, args };
    }
    return null;
  }

  async function complete(id, error, result, check) {
    const entry = pending.get(id);
    if (!entry?.claimed) return false;
    const allowed = await permitted(check, entry);
    return settle(entry, allowed ? (typeof error === 'string' ? error.slice(0, 200) : null) : '原生模块授权已失效。', result);
  }

  function service(scope) {
    if (Object.hasOwn(nativeMethods, scope)) {
      const methods = Object.entries(nativeMethods[scope]).map(([action, fields]) =>
        [action, (caller, input = {}) => submit(scope, action, nativeArguments(input, fields), caller)]);
      return { version: 1, ...Object.fromEntries(methods) };
    }
    return {
      version: 1,
      list: (caller, options = {}) => submit(scope, 'list', normalizeList(scope, options), caller),
      get(caller, id) {
        if (!identifier(id)) throw new Error('模块记录编号无效。');
        return submit(scope, 'get', { id }, caller);
      },
      open(caller, target) {
        if (target !== undefined && (scope === 'canvas' ? !identifier(target)
          : scope !== 'calendar' || typeof target !== 'string' || !dateKey.test(target))) throw new Error('模块目标无效。');
        return submit(scope, 'open', { target }, caller);
      },
      ...(['canvas', 'cmf'].includes(scope) && { current: caller => submit(scope, 'current', {}, caller) }),
    };
  }

  return { service, hasPending, claim, complete };
}
