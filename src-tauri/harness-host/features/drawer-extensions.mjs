import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';

const packageName = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_][a-z0-9_.-]*$/i;
const identifier = /^[a-z][\w-]{0,63}$/i;
const plain = (value, limit) => typeof value === 'string' && Boolean(value.trim()) && value.length <= limit && !value.includes('\0');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const places = ['sidebar', 'composer', 'menu'];

export function parseDrawerExtension(value) {
  if (value === undefined) return null;
  if (!object(value) || value.version !== 1 || Object.keys(value).some(key => !['version', 'observeTool', 'reviewTool', 'entries'].includes(key))) {
    throw new Error('插件的 dsh.drawer 扩展声明版本或字段无效。');
  }
  for (const tool of [value.observeTool, value.reviewTool]) {
    if (tool !== undefined && (typeof tool !== 'string' || !identifier.test(tool))) throw new Error('插件回调工具名称无效。');
  }
  const rows = value.entries ?? [];
  const ids = new Set();
  if (!Array.isArray(rows) || rows.length > 8 || rows.some(row => {
    if (!object(row) || Object.keys(row).some(key => !['id', 'label', 'placement', 'prompt'].includes(key))
      || typeof row.id !== 'string' || !identifier.test(row.id) || ids.has(row.id) || !plain(row.label, 50)
      || !places.includes(row.placement) || !plain(row.prompt, 1200)) return true;
    ids.add(row.id);
    return false;
  })) throw new Error('原生界面入口只接受位置、名称和对话草稿。');
  return { version: 1, observeTool: value.observeTool, reviewTool: value.reviewTool,
    entries: rows.map(row => ({ id: row.id, label: row.label.trim(), placement: row.placement, prompt: row.prompt.trim() })) };
}

export function summarizeDrawerExtension(extension, client) {
  const labels = { sidebar: '工作区右栏', composer: '聊天输入区', menu: '添加与命令菜单' };
  const nativeEntries = extension?.entries.map(row => ({ label: row.label, location: labels[row.placement] })) ?? [];
  const callbacks = [extension?.observeTool && '读取项目命令结果', extension?.reviewTool && '结束前检查'].filter(Boolean);
  return { nativeEntries, callbacks, ...(client && { clientLocation: 'DSH 插件窗口。原生聊天的入口以此处声明为准。' }) };
}

async function readJson(path, bytes) {
  if ((await stat(path)).size > bytes) throw new Error('配置文件过大');
  return JSON.parse(await readFile(path, 'utf8'));
}

export function createDrawerExtensions(profileDir) {
  const grantsFile = join(profileDir, 'drawer-extension-grants.json');
  let grantWrites = Promise.resolve();
  const listGrants = () => readJson(grantsFile, 65_536).then(rows => Array.isArray(rows) ? rows : [], () => []);

  async function installed(ctx) {
    const [bundles, plugins, grants] = await Promise.all([ctx.pluginManager.listBundles(), ctx.pluginManager.listPlugins(), listGrants()]);
    const active = new Set(plugins.filter(row => row.enabled && row.fiberPhase === 'active').map(row => row.entryId));
    const rows = bundles.filter(bundle => bundle.installed && bundle.enabled && bundle.availability === 'profile'
      && typeof bundle.name === 'string' && packageName.test(bundle.name) && typeof bundle.version === 'string'
      && !bundle.error && bundle.rows.some(row => active.has(row.entryId))).slice(0, 200);
    const found = await Promise.all(rows.map(async ({ name, version }) => {
      try {
        const manifest = await readJson(join(profileDir, 'node_modules', name, 'package.json'), 256_000);
        if (manifest.name !== name || manifest.version !== version) return null;
        const extension = parseDrawerExtension(manifest.dsh?.drawer);
        if (!extension) return null;
        const callbackEnabled = grants.some(row => row?.name === name && row.version === version);
        return { ...extension, name, version, callbackEnabled };
      } catch { return null; }
    }));
    return found.filter(Boolean);
  }

  async function setGrant(ctx, { name, version, enabled }) {
    if (typeof enabled !== 'boolean') throw new Error('请选择启用或停用插件回调。');
    const record = (await installed(ctx)).find(row => row.name === name && row.version === version);
    if (!record || !(record.observeTool || record.reviewTool)) throw new Error('插件已更新、停用或没有声明回调。');
    const save = grantWrites.then(async () => {
      const rows = (await listGrants()).filter(row => row?.name !== name);
      if (enabled) rows.push({ name, version });
      await writeFileAtomic(grantsFile, JSON.stringify(rows), { mode: 0o600 });
    });
    grantWrites = save.catch(() => {});
    await save;
    return { enabled };
  }

  return { installed, setGrant };
}

export async function runDrawerCallbacks(extensions, tools, request, execute) {
  const { phase, workspace, conversationId, requestId, receipts } = request;
  if (!['observe', 'review'].includes(phase) || typeof workspace !== 'string' || !Array.isArray(receipts)
    || receipts.length > 8 || (phase === 'observe' && receipts.length !== 1)) throw new Error('无效的项目回执。');
  const selected = extensions.filter(row => row.callbackEnabled).flatMap(row => {
    const name = phase === 'observe' ? row.observeTool : row.reviewTool;
    const tool = tools.find(tool => tool.bundle === row.name && tool.version === row.version && tool.definition.name === name);
    return tool ? [{ row, tool }] : [];
  }).slice(0, 8);
  const input = JSON.stringify({ phase, workspace, conversationId, requestId, receipts });
  return Promise.all(selected.map(async ({ row, tool }) => {
    const signal = AbortSignal.timeout(1500);
    let timedOut;
    const deadline = new Promise((_, reject) => {
      timedOut = () => reject(signal.reason);
      signal.addEventListener('abort', timedOut, { once: true });
    });
    try {
      const value = await Promise.race([execute(tool, input, signal), deadline]);
      const result = typeof value === 'string' ? JSON.parse(value.slice(0, 8000)) : value;
      return { plugin: row.name, status: 'checked',
        ...(plain(result?.feedback, 1800) && { feedback: result.feedback }),
        ...(phase === 'review' && result?.needsReview === true && plain(result.feedback, 1800) && { needsReview: true }) };
    } catch {
      return { plugin: row.name, status: signal.aborted ? 'timed-out' : 'unavailable' };
    } finally {
      signal.removeEventListener('abort', timedOut);
    }
  }));
}
