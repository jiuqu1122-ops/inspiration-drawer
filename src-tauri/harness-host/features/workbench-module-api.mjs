import { randomUUID } from 'node:crypto';

export const moduleServices = {
  canvas: 'drawerCanvas', drawer: 'drawerLibrary', notes: 'drawerNotes', calendar: 'drawerCalendar', cmf: 'drawerCmf',
};

const dateKey = /^\d{4}-\d{2}-\d{2}$/;
const identifier = value => typeof value === 'string' && /^[\w:.-]{1,180}$/u.test(value);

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

  const hasPending = () => [...pending.values()].some(entry => !entry.claimed);
  const permitted = async (check, entry) => {
    try { return await check(entry.owner, entry.scope); } catch { return false; }
  };

  async function claim(check) {
    for (const entry of pending.values()) {
      if (entry.claimed) continue;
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
    return {
      version: 1,
      list: (caller, options = {}) => submit(scope, 'list', normalizeList(scope, options), caller),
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
