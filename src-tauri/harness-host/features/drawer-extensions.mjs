import { open, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import { moduleServices } from './workbench-module-api.mjs';

import { holoViews, parseThemeViews, renderThemeDocument } from './theme-components.mjs';

const packageName = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_][a-z0-9_.-]*$/i;
const identifier = /^[a-z][\w-]{0,63}$/i;
const plain = (value, limit) => typeof value === 'string' && Boolean(value.trim()) && value.length <= limit && !value.includes('\0');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const moduleSlots = ['canvas', 'drawer', 'calendar', 'notes'];
const moduleApiScopes = Object.keys(moduleServices);
const maxPetBytes = 4 * 1024 * 1024;
const panelId = /^[\w@./:-]{1,128}$/u;
const places = ['sidebar', 'composer', 'menu', 'rail'];

function parsePetMotion(motion) {
  if (!object(motion) || Object.keys(motion).some(key => !['file', 'frames', 'columns', 'fps'].includes(key))) {
    throw new Error('桌宠动画格式无效。');
  }
  const { file, frames = 1, columns = frames, fps = 12 } = motion;
  const parts = typeof file === 'string' ? file.split('/') : [];
  if (!parts.length || file.length > 200 || parts.some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/u.test(part))
    || !/\.(png|gif|webp|webm)$/i.test(file)
    || !Number.isInteger(frames) || frames < 1 || frames > 1024
    || !Number.isInteger(columns) || columns < 1 || columns > frames || !Number.isInteger(fps) || fps < 1 || fps > 60
    || (frames > 1 && !/\.png$/i.test(file))) throw new Error('桌宠只接受包内 PNG、GIF、WebP、WebM 和有效的 PNG 帧参数。');
  return { file, frames, columns, fps };
}

function parseDesktopPet(pet) {
  if (pet === undefined) return undefined;
  if (!object(pet) || Object.keys(pet).some(key => !['label', 'width', 'height', 'idle', 'active'].includes(key))
    || !plain(pet.label, 50)) throw new Error('桌宠声明无效。');
  const { width = 128, height = 128 } = pet;
  if (![width, height].every(size => Number.isInteger(size) && size >= 48 && size <= 320)) {
    throw new Error('桌宠窗口宽高须在 48 到 320 之间。');
  }
  return { label: pet.label.trim(), width, height, idle: parsePetMotion(pet.idle),
    ...(pet.active !== undefined && { active: parsePetMotion(pet.active) }) };
}

async function readPetMotion(root, motion) {
  const path = await realpath(join(root, motion.file));
  const within = relative(root, path);
  if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) {
    throw new Error('桌宠动画必须位于插件目录内。');
  }
  if (!(await stat(path)).isFile()) throw new Error('桌宠动画必须是普通文件。');
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    const { size } = info;
    if (!info.isFile() || size <= 0 || size > maxPetBytes) throw new Error('桌宠单个动画最大支持 4 MB。');
    const buffer = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error('桌宠动画文件正在更新，请重试。');
    const bytes = buffer.subarray(0, offset);
    const webm = bytes.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex'))
      && bytes.subarray(4, 256).includes(Buffer.from('4282847765626d', 'hex'));
    const mime = webm ? 'webm' : bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'png'
      : ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)) ? 'gif'
        : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : '';
    if (!mime || mime !== motion.file.split('.').at(-1).toLowerCase()) throw new Error('桌宠动画文件的实际格式与扩展名不符。');
    return { url: ('data:' + (webm ? 'video/' : 'image/')) + mime + ';base64,' + bytes.toString('base64'),
      frames: motion.frames, columns: motion.columns, fps: motion.fps };
  } finally { await file.close(); }
}

export function parseDrawerExtension(value) {
  if (value === undefined) return null;
  if (!object(value) || value.version !== 1 || Object.keys(value).some(key => !['version', 'observeTool', 'reviewTool', 'entries', 'chatStatus', 'workbenchModules', 'desktopPet', 'desktopChat', 'moduleApi', 'themeViews'].includes(key))) {
    throw new Error('插件的 dsh.drawer 扩展声明版本或字段无效。');
  }
  for (const tool of [value.observeTool, value.reviewTool]) {
    if (tool !== undefined && (typeof tool !== 'string' || !identifier.test(tool))) throw new Error('插件回调工具名称无效。');
  }
  const rows = value.entries ?? [];
  const ids = new Set();
  if (!Array.isArray(rows) || rows.length > 8 || rows.some(row => {
    if (!object(row) || Object.keys(row).some(key => !['id', 'label', 'placement', 'prompt', 'panel'].includes(key))
      || typeof row.id !== 'string' || !identifier.test(row.id) || ids.has(row.id) || !plain(row.label, 50)
      || !places.includes(row.placement)) return true;
    if (row.panel === undefined ? !plain(row.prompt, 1200)
      : row.placement !== 'rail' || typeof row.panel !== 'string' || !panelId.test(row.panel) || row.prompt !== undefined) return true;
    ids.add(row.id);
    return false;
  })) throw new Error('原生界面入口需指定位置和名称，以及聊天草稿或本插件页面。');
  const { chatStatus } = value;
  if (chatStatus !== undefined && (!object(chatStatus) || Object.keys(chatStatus).some(key => !['label', 'phrases'].includes(key))
    || !plain(chatStatus.label, 50) || !Array.isArray(chatStatus.phrases) || !chatStatus.phrases.length || chatStatus.phrases.length > 24
    || chatStatus.phrases.some(phrase => !plain(phrase, 80) || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(phrase)))) {
    throw new Error('聊天状态只接受名称和 1 到 24 条简短文案。');
  }
  const modules = value.workbenchModules ?? [];
  if (!Array.isArray(modules) || modules.length > moduleSlots.length
    || modules.some(row => !object(row) || Object.keys(row).some(key => !['module', 'panel'].includes(key))
      || !moduleSlots.includes(row.module) || typeof row.panel !== 'string' || !panelId.test(row.panel))
    || new Set(modules.map(row => row.module)).size !== modules.length) throw new Error('工作区模块声明无效。');
  if (value.desktopChat !== undefined && value.desktopChat !== true) throw new Error('桌宠聊天声明必须为 true。');
  const moduleApi = value.moduleApi ?? [];
  if (!Array.isArray(moduleApi) || moduleApi.some(scope => !moduleApiScopes.includes(scope))
    || new Set(moduleApi).size !== moduleApi.length) throw new Error('原生接口申请包含未知或重复模块。');
  const themeViews = parseThemeViews(value.themeViews);
  const desktopPet = parseDesktopPet(value.desktopPet);
  return { version: 1, ...(themeViews && { themeViews }), observeTool: value.observeTool, reviewTool: value.reviewTool,
    entries: rows.map(row => ({ id: row.id, label: row.label.trim(), placement: row.placement,
      ...(row.panel ? { panel: row.panel } : { prompt: row.prompt.trim() }) })),
    ...(modules.length > 0 && { workbenchModules: modules.map(({ module, panel }) => ({ module, panel })) }),
    ...(desktopPet && { desktopPet }),
    ...(value.desktopChat && { desktopChat: true }),
    ...(moduleApi.length > 0 && { moduleApi }),
    ...(chatStatus && { chatStatus: { label: chatStatus.label.trim(), phrases: chatStatus.phrases.map(phrase => phrase.trim()) } }) };
}

export function manifestDrawerExtension(manifest) {
  const fallback = manifest.name === 'dsh-theme-holo' && manifest.version === '1.0.10'
    ? { version: 1, themeViews: holoViews } : undefined;
  return parseDrawerExtension(manifest.dsh?.drawer ?? fallback);
}

export function summarizeDrawerExtension(extension, client) {
  const labels = { sidebar: '工作区右栏', composer: '聊天输入区', menu: '添加与命令菜单', rail: '主侧栏' };
  const nativeEntries = extension?.entries.map(row => ({ label: row.label, location: labels[row.placement] })) ?? [];
  const callbacks = [extension?.observeTool && '读取项目命令结果', extension?.reviewTool && '结束前检查'].filter(Boolean);
  return { nativeEntries, callbacks, ...(extension?.desktopPet && { desktopPet: extension.desktopPet.label }),
    ...(extension?.workbenchModules && { workbenchModules: extension.workbenchModules }),
    ...(extension?.moduleApi && { moduleApi: extension.moduleApi }),
    ...(extension?.desktopChat && { desktopChat: true }), ...(extension?.chatStatus && { chatStatus: extension.chatStatus.label }), ...(extension?.themeViews ? { clientLocation: '主窗口主题组件，可在设置 → 外观中选择。' } : client && { clientLocation: 'DSH 插件窗口。原生聊天的入口以此处声明为准。' }) };
}

async function readJson(path, bytes) {
  if ((await stat(path)).size > bytes) throw new Error('配置文件过大');
  return JSON.parse(await readFile(path, 'utf8'));
}

export function createDrawerExtensions(profileDir) {
  const grantsFile = join(profileDir, 'drawer-extension-grants.json');
  const chatGrantsFile = join(profileDir, 'drawer-desktop-chat-grants.json');
  const moduleGrantsFile = join(profileDir, 'drawer-module-grants.json');
  let grantWrites = Promise.resolve();
  let chatWrites = Promise.resolve();
  let moduleWrites = Promise.resolve();
  const listGrants = () => readJson(grantsFile, 65_536).then(rows => Array.isArray(rows) ? rows : [], () => []);

  const listChatGrants = () => readJson(chatGrantsFile, 65_536).then(rows => Array.isArray(rows) ? rows : [], () => []);
  const listModuleGrants = () => readJson(moduleGrantsFile, 65_536).then(rows => Array.isArray(rows) ? rows : [], () => []);

  async function installed(ctx) {
    const [bundles, plugins, grants, chatGrants, moduleGrants] = await Promise.all([
      ctx.pluginManager.listBundles(), ctx.pluginManager.listPlugins(), listGrants(), listChatGrants(), listModuleGrants(),
    ]);
    const active = new Set(plugins.filter(row => row.enabled && row.fiberPhase === 'active').map(row => row.entryId));
    const rows = bundles.filter(bundle => bundle.installed && bundle.enabled && bundle.availability === 'profile'
      && typeof bundle.name === 'string' && packageName.test(bundle.name) && typeof bundle.version === 'string'
      && !bundle.error && bundle.rows.some(row => active.has(row.entryId))).slice(0, 200);
    const found = await Promise.all(rows.map(async ({ name, version, rows: entries }) => {
      try {
        const manifest = await readJson(join(profileDir, 'node_modules', name, 'package.json'), 256_000);
        if (manifest.name !== name || manifest.version !== version) return null;
        const extension = manifestDrawerExtension(manifest);
        if (!extension) return null;
        const callbackEnabled = grants.some(row => row?.name === name && row.version === version);
        return { ...extension, name, version, callbackEnabled,
          desktopChatEnabled: extension.desktopChat === true && chatGrants.some(row => row?.name === name && row.version === version),
          desktopChatContextEnabled: extension.desktopChat === true && chatGrants.some(row => row?.name === name && row.version === version && row.shareContext === true),
          moduleGrants: (extension.moduleApi ?? []).filter(scope => moduleGrants.some(row => row?.name === name && row.version === version && row.scope === scope)),
          activeEntries: entries.filter(row => active.has(row.entryId)).map(row => ({ id: row.entryId, module: row.moduleName })),
          modules: entries.flatMap(row => [row.moduleName, row.rowId]).filter(Boolean) };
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

  async function readDesktopPet(ctx, name) {
    const row = (await installed(ctx)).find(bundle => bundle.name === name && bundle.desktopPet);
    if (!row) throw new Error('请先启用有桌宠声明的插件。');
    const root = await realpath(join(profileDir, 'node_modules', row.name));
    const { idle, active, ...pet } = row.desktopPet;
    return { ...pet, provider: row.name, idle: await readPetMotion(root, idle),
      ...(active && { active: await readPetMotion(root, active) }) };
  }

  async function setDesktopChatGrant(ctx, { name, version, enabled, shareContext = false }) {
    if (typeof enabled !== 'boolean' || typeof shareContext !== 'boolean') throw new Error('请选择桌宠聊天权限。');
    const extension = (await installed(ctx)).find(row => row.name === name && row.version === version && row.desktopChat);
    if (!extension) throw new Error('插件已更新、停用或没有声明桌宠聊天。');
    const save = chatWrites.then(async () => {
      const rows = (await listChatGrants()).filter(row => row?.name !== name);
      if (enabled) rows.push({ name, version, ...(shareContext && { shareContext }) });
      await writeFileAtomic(chatGrantsFile, JSON.stringify(rows), { mode: 0o600 });
    });
    chatWrites = save.catch(() => {});
    await save;
    return { enabled, shareContext: enabled && shareContext };
  }

  async function setModuleGrant(ctx, { name, version, scope, enabled }) {
    if (typeof enabled !== 'boolean' || !moduleApiScopes.includes(scope)) throw new Error('原生模块授权无效。');
    if (!(await installed(ctx)).some(row => row.name === name && row.version === version && row.moduleApi?.includes(scope))) {
      throw new Error('插件未启用或未声明此原生模块。');
    }
    const save = moduleWrites.then(async () => {
      const rows = (await listModuleGrants()).filter(row => row?.name !== name || row.scope !== scope);
      if (enabled) rows.push({ name, version, scope });
      await writeFileAtomic(moduleGrantsFile, JSON.stringify(rows), { mode: 0o600 });
    });
    moduleWrites = save.catch(() => {});
    await save;
    return { enabled };
  }

  async function themeDocument(ctx, { name, version, slot }) {
    const row = (await installed(ctx)).find(item => item.name === name && item.version === version);
    if (!row?.themeViews || !Object.hasOwn(row.themeViews, slot)) throw new Error('该主题组件未启用。');
    const root = await realpath(join(profileDir, 'node_modules', row.name));
    return renderThemeDocument(root, row.themeViews[slot], name === 'dsh-theme-holo' && version === '1.0.10');
  }

  return { installed, themeDocument, setGrant, readDesktopPet, setDesktopChatGrant, setModuleGrant };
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
