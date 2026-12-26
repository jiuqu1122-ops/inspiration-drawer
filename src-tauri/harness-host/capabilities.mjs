import { AsyncLocalStorage } from 'node:async_hooks';
import { readJsonLines } from './features/json-lines.mjs';
import { hasLocalKeyshotScript, installKeyshotScripts, isPresetKeyshot, keyshotEntry, probePresetKeyshot, seedKeyshot } from './features/keyshot.mjs';
import { newMcpConnection } from './features/mcp-connect.mjs';
import { createFigmaConnector } from './features/figma-connector.mjs';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { isSeq, parseDocument } from 'yaml';
import { assertBundlePlatform, boot, composeEntries, createRuntimeResolution, evaluatePluginCompatibility, loadProfileDirectory, PluginPackages, readProfilePatches } from '@deepseek-ai/dsh-app-boot';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import { McpClientConfig, referenceServerConfigured } from './features/mcp-reference-client.mjs';
import { callMcp, mcpError, mcpErrorPayload, mcpStatus, probeMcp } from './features/mcp-diagnostics.mjs';
import { blenderEndpoint, ensureBlenderConnection } from './features/blender-connection.mjs';
import { resolvePwshPath } from '@deepseek-ai/dsh-pwsh-local';
import Tools, { projectToolSchema } from '@deepseek-ai/dsh-tools';
import { buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session';
import { ArraySessionData } from '@deepseek-ai/dsh-session-data';
import { createPluginPanels, pluginPanelEntryIds, pluginWebServer } from './plugin-panels.mjs';
import { createDesktopChatBridge } from './features/desktop-chat-bridge.mjs';
import { createWorkbenchModuleApi, moduleServices } from './features/workbench-module-api.mjs';
import { createProjectServices } from './features/project-services.mjs';
import { createProjectGit } from './features/project-git.mjs';
import { installPluginSpec, localUpgradeResult, normalizePluginInstallSpec } from './features/plugin-install-spec.mjs';
import { createDrawerExtensions, manifestDrawerExtension, runDrawerCallbacks, summarizeDrawerExtension } from './features/drawer-extensions.mjs';
import { createMarketReadQueue, marketDefaults, upgradeMarketTimeout } from './features/plugin-market-reads.mjs';

const runtime = dirname(fileURLToPath(import.meta.url));
const directory = resolve(process.argv[2]);
const profileDir = join(directory, 'profile');
const projectServices = createProjectServices();
const projectGit = createProjectGit(directory);
const drawerExtensions = createDrawerExtensions(profileDir);
const packageJson = join(profileDir, 'package.json');
const configFile = join(profileDir, 'cordis.yml');
const coreOverlay = join(profileDir, 'drawer-core.patch.yml');
const mcpOverlay = join(profileDir, 'mcp.patch.yml');
const marketOverlay = join(profileDir, 'drawer-market.patch.yml');
const pluginPanelsOverlay = join(profileDir, 'drawer-plugin-panels.patch.yml');
const pluginPanels = createPluginPanels(pluginPanelsOverlay);
const canvasLinksFile = join(profileDir, 'drawer-canvas-plugins.json');
const anchor = join(runtime, 'package.json');
const imagePlugin = '@kadaliao/dsh-images';
const bundledPlugins = [imagePlugin, '@philomelcc/dsh-ui-design'];
// DSH base registries for plugin-owned skills and slash commands. Deliberately
// do not mount a filesystem provider or publish a second model-facing skill tool.
const pluginRegistries = [
  { id: 'drawer-plugin-skill', name: '@deepseek-ai/dsh-skill' },
  { id: 'drawer-plugin-commands', name: '@deepseek-ai/dsh-commands' },
];
const core = [
  pluginWebServer,
  { id: 'session-store', name: '@deepseek-ai/dsh-session-store' },
  { id: 'session-data', name: '@deepseek-ai/dsh-session-data-persisted' },
  { id: 'session-projection', name: '@deepseek-ai/dsh-session-projection' },
  { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt', config: { includeHarnessIdentity: false, includeRuntimeContext: false } },
  { id: 'timer', name: '@deepseek-ai/cordis-plugin-timer' },
  { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
  { id: 'hmr', name: '@deepseek-ai/dsh-hmr', config: { root: [] } },
  { id: 'plugin-manager', name: '@deepseek-ai/dsh-plugin-manager' },
  { id: 'mcp-resources', name: '@deepseek-ai/dsh-mcp-resources' },
  { id: 'mcp-manager', name: '@deepseek-ai/dsh-mcp-manager' },
  { id: 'config-editor', name: '@deepseek-ai/dsh-config-editor' },
  { id: 'settings', name: '@deepseek-ai/dsh-settings' },
  { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'read-only' } },
  { id: 'sandbox-local', name: '@deepseek-ai/dsh-sandbox-local' },
  { id: 'terminal-agent', name: '@deepseek-ai/dsh-agent' },
  { id: 'terminal-agent-llm', name: '@deepseek-ai/dsh-llm' },
  { id: 'terminal-agent-loop', name: '@deepseek-ai/dsh-agent-loop', config: { agents: [] } },
  { id: 'terminal-fs', name: '@deepseek-ai/dsh-fs-local' },
  { id: 'terminal-directory', name: '@deepseek-ai/dsh-working-directory' },
  { id: 'terminal-service', name: '@deepseek-ai/dsh-terminal' },
  { id: 'terminal-powershell', name: '@deepseek-ai/dsh-terminal-bash', config: { shellDialect: 'pwsh' } },
  { id: 'approval', name: '@deepseek-ai/dsh-user-approval', config: { policy: 'ask' } },
  { id: 'native-tool-executor', name: '@deepseek-ai/dsh-tool-registry-native' },
  { id: 'tool-plugin-manager', name: '@deepseek-ai/dsh-plugin-manager/tools' },
];
const marketRows = [
  { id: 'drawer-discover', name: '@deepseek-ai/dsh-plugin-market', disabled: true, config: marketDefaults },
  { id: 'drawer-discover-model', name: '@deepseek-ai/dsh-plugin-market/tools', disabled: true },
];
const protectedEntries = new Set([...core.map(row => row.id), ...marketRows.map(row => row.id), ...pluginPanelEntryIds]);
const registrations = new WeakMap();
const figmaConnector = createFigmaConnector(directory, registrations, pluginInventory);
const pendingPlugins = new Map();
const executingPlugins = new Map();
const nativeApprovalOwners = new WeakMap();

class ProfileTools extends Tools {
  register(definition, options) {
    // Alpha.4 uses scoped registries. Dropping an old condition would widen authority.
    if (options !== undefined) throw new Error('Harness alpha.4 requires a scoped registry instead of tool registration options');
    const unregister = super.register(definition);
    let fiber = this.ctx.fiber;
    while (!fiber.entry && fiber.parent.fiber !== fiber) fiber = fiber.parent.fiber;
    registrations.set(definition, { entry: fiber.entry, offer: randomUUID() });
    return unregister;
  }
}
let desktopChatHost;
async function resolveExtensionOwner(caller) {
  if (!desktopChatHost || !caller?.fiber) return null;
  let fiber = caller.fiber;
  while (!fiber.entry && fiber.parent.fiber !== fiber) fiber = fiber.parent.fiber;
  const entry = fiber.entry;
  if (!entry || protectedEntries.has(entry.options?.id)) return null;
  const [extensions, bundles] = await Promise.all([
    drawerExtensions.installed(desktopChatHost), desktopChatHost.pluginManager.listBundles(),
  ]);
  const activeOwners = bundles.filter(bundle => bundle.installed && bundle.enabled
    && bundle.rows?.some(row => row.entryId === entry.id));
  if (activeOwners.length !== 1) return null;
  const owners = extensions.filter(row => row.name === activeOwners[0].name
    && row.activeEntries.some(candidate => candidate.id === entry.id && candidate.module === entry.options?.name));
  return owners.length === 1 && walletCompatible(owners[0].name) ? owners[0] : null;
}
const desktopChat = createDesktopChatBridge(async caller => {
  const owner = await resolveExtensionOwner(caller);
  if (!owner?.desktopChatEnabled) return null;
  return { name: owner.name, version: owner.version, shareContext: owner.desktopChatContextEnabled };
});
const workbenchApi = createWorkbenchModuleApi(resolveExtensionOwner);
const privateFile = { mode: 0o600, dirMode: 0o700 };
const terminals = new Map();
const calls = new Map();
const pluginWebScope = new AsyncLocalStorage();
const pageReplies = new Map();
const input = readJsonLines(process.stdin);
const reply = (id, payload) => process.stdout.write(`${JSON.stringify({ id, ...payload })}\n`);
// Plug-in diagnostics and child output must never be parsed as RPC frames.
console.log = (...args) => console.error(...args);

async function fetchPluginPage({ url } = {}, signal) {
  const scope = pluginWebScope.getStore();
  if (!scope) throw new Error('仅在已确认的插件调用中读取公开网页');
  if (typeof url !== 'string' || !url.trim() || Buffer.byteLength(url) > 8192) throw new Error('无效的网页地址');
  const deadline = AbortSignal.timeout(25_000);
  const pending = AbortSignal.any([scope.signal, deadline, ...(signal ? [signal] : [])]);
  pending.throwIfAborted();
  if (pageReplies.size >= 4) throw new Error('网页读取请求过多，请稍后再试');
  const fetchId = randomUUID().replaceAll('-', '');
  try {
    return await new Promise((resolve, reject) => {
      const abort = () => reject(pending.reason);
      pending.addEventListener('abort', abort, { once: true });
      const close = result => {
        pending.removeEventListener('abort', abort);
        if (typeof result.error === 'string') reject(new Error(result.error));
        else resolve(result.result);
      };
      pageReplies.set(fetchId, close);
      reply(scope.id, { type: 'public_page_request', parentId: scope.id, fetchId, url });
    });
  } catch (error) {
    if (!scope.signal.aborted) scope.failure = error.message;
    throw error;
  } finally {
    pageReplies.delete(fetchId);
  }
}

async function createIfAbsent(path, value) {
  await writeFile(path, JSON.stringify(value), { flag: 'wx' }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
}

async function start() {
  await mkdir(profileDir, { recursive: true });
  await createIfAbsent(packageJson, { name: 'inspiration-drawer-profile', version: '0.0.0', private: true, dsh: { profile: { bundles: [] } } });
  const manifest = JSON.parse(await readFile(packageJson, 'utf8'));
  manifest.dsh ??= {};
  manifest.dsh.profile ??= {};
  const settings = manifest.dsh.profile;
  if (settings.drawerBundledPlugins !== 1) {
    const bundles = new Set(settings.bundles ?? []);
    for (const name of bundledPlugins) {
      // A profile dependency already carries the user's activation selection.
      if (!Object.hasOwn(manifest.dependencies ?? {}, name)) bundles.add(name);
    }
    settings.bundles = [...bundles];
    settings.drawerBundledPlugins = 1;
    await writeFileAtomic(packageJson, JSON.stringify(manifest, null, 2) + '\n', privateFile);
  }
  await writeFileAtomic(configFile, '[]', privateFile);
  await createIfAbsent(mcpOverlay, []);
  await seedKeyshot(runtime, profileDir, mcpOverlay).catch(() => console.warn('KeyShot MCP 预置失败，保留已有配置。'));
  await createIfAbsent(marketOverlay, []);
  // A previous process's loopback port and admission tickets are never restored.
  await writeFileAtomic(pluginPanelsOverlay, '[]', privateFile);
  await createIfAbsent(canvasLinksFile, []);
  const profile = loadProfileDirectory('灵感抽屉', profileDir, anchor);
  const profileContext = {
    name: 'inspiration-drawer', dir: profileDir, home: directory, cwd: profileDir,
    patchPath: profile.patchPath, installAnchor: anchor,
    startedBundles: profile.layers.map(layer => layer.packageName), overlayPaths: [coreOverlay, mcpOverlay, marketOverlay, pluginPanelsOverlay], telemetryDisabledEnv: '1',
    packageManager: {
      command: process.execPath,
      args: [join(runtime, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')],
      env: { npm_config_ignore_scripts: 'true' },
    },
  };
  // Older profiles may already have a manual service row with a different ID.
  // Use the same bundle + profile + home composition as the Loader. Do not
  // overwrite the user's patches or count the previous generated overlay.
  const existing = composeEntries([readProfilePatches('灵感抽屉', { ...profileContext, overlayPaths: [] }, profile)]);
  const registries = pluginRegistries.filter(row => !existing.some(entry => entry.name === row.name));
  for (const row of registries) protectedEntries.add(row.id);
  await writeFileAtomic(coreOverlay, JSON.stringify([{ insert: [...core, ...registries] }]), privateFile);
  const readiness = new Set();
  let appReady = false;
  const resolution = await createRuntimeResolution({ installAnchor: anchor, profile });
  const ctx = await boot('灵感抽屉', configFile, readProfilePatches('灵感抽屉', profileContext, profile), async host => {
    pluginPanels.register(host);
    figmaConnector.register(host);
    desktopChatHost = host;
    host.provide('drawerDesktopChat', { send: desktopChat.send, getContext: desktopChat.getContext });
    for (const [scope, service] of Object.entries(moduleServices)) host.provide(service, workbenchApi.service(scope));
    host.provide('drawerSchedule', workbenchApi.service('calendar'));
    host.provide('web', { fetch: fetchPluginPage });
    host.provide('profileContext', profileContext);
    host.provide('appReady', { onReady(listener) {
      if (appReady) {
        let active = true;
        queueMicrotask(() => { if (active) listener(); });
        return () => { active = false; };
      }
      readiness.add(listener);
      return () => readiness.delete(listener);
    } });
    await host.plugin(PluginPackages, { resolution });
    host.inject(['systemPrompt'], scope => { void scope.plugin(ProfileTools); });
    host.on('approval/request', (request, next) => (
      request.toolName === 'plugin_manager' && nativeApprovalOwners.get(request.agent) === request.callId
        ? Promise.resolve('allowed-once') : next()
    ));
  });
  appReady = true;
  for (const listener of readiness) listener();
  readiness.clear();
  if (!ctx.get('pluginManager') || !ctx.get('hmr') || !ctx.get('mcpManager') || !ctx.get('tools')
    || !ctx.get('approval') || !ctx.tools.get('plugin_manager')) {
    await ctx.fiber.dispose();
    throw new Error('Harness 扩展服务初始化失败');
  }
  try { await upgradeMarketTimeout(ctx); }
  catch (error) { await ctx.fiber.dispose(); throw error; }
  return ctx;
}

let started;
const context = () => started ??= start();
const size = (value, fallback, max) => Number.isInteger(value) && value > 0 && value <= max ? value : fallback;
const hasAsciiControl = value => Array.from(value).some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);
const validId = value => typeof value === 'string' && value.trim() && value.length <= 300 && !hasAsciiControl(value);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const callKey = req => JSON.stringify([req.conversationId, req.messageId, req.callId]);
const coreModelTools = new Map([['plugin_manager', core.find(row => row.id === 'tool-plugin-manager')], ['plugin_market', marketRows[1]]]);
const modelManagerActions = ['list_plugins', 'list_bundles', 'set_plugin', 'set_bundle', 'install_bundle', 'remove_bundle'];
const externalAccountBundles = ['@deepseek-ai/dsh-subagent-codex', '@deepseek-ai/dsh-subagent-claude-code',
  '@deepseek-ai/dsh-deepseek-chat-import', '@deepseek-ai/dsh-llm-deepseek-account', '@deepseek-ai/dsh-llm-deepseek-api-key'];
function walletCompatible(name) {
  if (typeof name !== 'string') return true;
  const spec = name.trim().replace(/^npm:/, '');
  return !externalAccountBundles.some(bundle => spec === bundle || spec.startsWith(`${bundle}@`) || spec.startsWith(`${bundle}/`));
}

function requireWalletCompatible(name) {
  if (!walletCompatible(name)) throw new Error('此插件使用独立的模型账户，灵感抽屉仅支持钱包模型。');
}

const runPackageManager = promisify(execFile);

async function readLocalPluginManifest(local) {
  const info = await lstat(local);
  if (info.isDirectory() || info.isSymbolicLink() && !/\.(?:tgz|tar\.gz)$/iu.test(local)) {
    const path = join(local, 'package.json');
    if ((await lstat(path)).size <= 256_000) return JSON.parse(await readFile(path, 'utf8'));
  }
  if (!info.isFile() || !/\.(?:tgz|tar\.gz)$/iu.test(local) || info.size > 8_000_000) return;
  // Read the standard npm tarball entry without extracting files or evaluating package code.
  const archive = gunzipSync(await readFile(local), { maxOutputLength: 32_000_000 });
  const field = (offset, bytes) => archive.subarray(offset, offset + bytes).toString('utf8').split('\0', 1)[0];
  for (let offset = 0; offset + 512 <= archive.length;) {
    if (archive[offset] === 0) break;
    const length = field(offset + 124, 12).trim();
    if (!/^[0-7]+$/u.test(length)) return;
    const bytes = Number.parseInt(length, 8);
    const body = offset + 512;
    if (body + bytes > archive.length) return;
    if (field(offset, 100) === 'package/package.json' && !field(offset + 345, 155)
      && (archive[offset + 156] === 0 || archive[offset + 156] === 48) && bytes <= 256_000) {
      return JSON.parse(archive.subarray(body, body + bytes).toString('utf8'));
    }
    offset = body + Math.ceil(bytes / 512) * 512;
  }
}

async function readPluginManifest(ctx, spec, registry) {
  const local = spec.startsWith('file://') ? fileURLToPath(spec) : spec.replace(/^(file|link):/u, '');
  if (isAbsolute(local)) return readLocalPluginManifest(local);

  // Read GitHub's package manifest as data. The marketplace pins the commit and may specify a subdirectory.
  const git = /^(?:github:|(?:git\+)?https:\/\/github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:#([\w./-]+)(?:&path:([^?#&]+))?)?$/u.exec(spec);
  if (git) {
    const [, owner, repo, ref = 'HEAD', path = ''] = git;
    const parts = [owner, repo, ...ref.split('/'), ...path.split('/').filter(Boolean), 'package.json'];
    if (parts.some(part => part === '.' || part === '..')) return;
    const response = await fetch('https://raw.githubusercontent.com/' + parts.map(encodeURIComponent).join('/'), {
      signal: AbortSignal.timeout(8000), redirect: 'error',
    });
    if (!response.ok || !response.body) return;
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 256_000) return;
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  const registrySpec = spec.replace(/^npm:/u, '');
  if (!/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_][a-z0-9_.-]*(?:@[a-z0-9~^=<>*+. -]+)?$/iu.test(registrySpec)) return;
  const { command, args, env } = ctx.profileContext.packageManager;
  const { stdout } = await runPackageManager(command, [...args, 'view', registrySpec,
    'name', 'version', 'dsh', 'engines', 'peerDependencies', '--json', ...(registry ? ['--registry', registry] : [])], {
    cwd: profileDir, env: { ...process.env, ...env }, windowsHide: true, timeout: 12_000, maxBuffer: 256_000,
  });
  const manifest = JSON.parse(stdout);
  return Array.isArray(manifest) ? manifest.at(-1) : manifest;
}

function compatibilityReasons(compatibility) {
  return Object.entries(compatibility.requirements ?? {}).map(([dependency, range]) =>
    `${dependency} 要求 ${/^[\w. <>^~*+|=-]{1,120}$/u.test(String(range)) ? range : '有效的版本范围'}，当前 Harness 为 ${compatibility.runtimeVersion}`);
}

function bundleLimitation(bundle) {
  if (bundle.name === 'dsh-figma-mcp' && bundle.version === '1.0.0') {
    return '插件 active 仅表示已启动。请到「插件 → DSH 设置」完成 Figma OAuth 授权，在完全权限会话中检查可用工具。MCP 服务器中已有同名 figma 时优先使用该配置，包括 Figma 桌面版。';
  }
}

async function checkPluginInstall(ctx, { spec, registry, name, version }, listedCompatibility) {
  if (typeof spec !== 'string' || spec.length > 2048 || hasAsciiControl(spec) || !spec.trim()) {
    throw new Error('无效的插件安装来源。');
  }
  const reasons = listedCompatibility?.compatible === false ? compatibilityReasons(listedCompatibility) : [];
  if (!walletCompatible(name) || !walletCompatible(spec)) reasons.push('插件需要独立的模型账户，灵感抽屉使用钱包模型。');
  let manifest;
  try { manifest = await readPluginManifest(ctx, spec, registry); } catch { /* Unavailable manifests are reported as unverified. */ }
  if (!manifest?.name || !manifest?.version || (name && name !== manifest.name) || (version && version !== manifest.version)) {
    return { status: reasons.length ? 'adapt' : 'unverified', reasons, name, version };
  }
  if (walletCompatible(name) && walletCompatible(spec) && !walletCompatible(manifest.name)) {
    reasons.push('插件需要独立的模型账户，灵感抽屉使用钱包模型。');
  }
  if (!manifest.dsh?.bundle) reasons.push('此版本没有声明 DSH 插件包。');
  try {
    const issue = evaluatePluginCompatibility(manifest);
    if (issue && !issue.exempted) reasons.push(...compatibilityReasons(issue));
    assertBundlePlatform(manifest.dsh?.bundle?.platforms, process.platform);
  } catch {
    reasons.push('插件未声明对当前操作系统的支持，或版本配置无效。');
  }

  const client = manifest.dsh?.client;
  let drawer;
  try { drawer = manifestDrawerExtension(manifest); }
  catch (error) { reasons.push(error.message); }
  if (client?.platform && client.platform !== 'web') reasons.push('此插件声明的界面平台与当前 Web 插件窗口不兼容。');
  if (Array.isArray(client?.inject)) {
    const visibleModules = new Set(ctx.get('clientModules')?.graph().entries.map(entry => entry.id) ?? []);
    for (const id of pluginPanelEntryIds) visibleModules.add(id.replace(/^drawer-plugin-/u, '@deepseek-ai/dsh-'));
    for (const dependency of client.inject) {
      if (typeof dependency === 'string' && /^@deepseek-ai\/dsh-client-[\w-]{1,100}$/u.test(dependency)
        && !visibleModules.has(dependency)) reasons.push(`当前插件窗口缺少 ${dependency}。`);
    }
  }
  const summary = summarizeDrawerExtension(drawer, client);
  const limitation = bundleLimitation(manifest);
  if (limitation) summary.clientLocation = limitation;
  return { status: reasons.length ? 'adapt' : 'compatible', reasons: [...new Set(reasons)], name: manifest.name, version: manifest.version,
    drawer: summary };
}

function pluginSchema(tool) {
  const schema = { ...projectToolSchema(tool.definition, false), name: tool.name, offer: tool.offer };
  if (tool.bundle) return { ...schema, bundle: tool.bundle, originalName: tool.definition.name,
    description: `Installed plugin ${tool.bundle} · ${tool.definition.name}. ${schema.description}` };
  if (tool.name !== 'plugin_manager') return schema;
  const native = schema.parameters.properties;
  return { ...schema, description: 'List or manage plugins in the local Drawer profile. The native session scope controls authorization. Profile changes persist across sessions and installed plugins can run local code. For ordinary Figma MCP use the Figma desktop server in MCP settings. Only install dsh-figma-mcp if the user explicitly requests the third-party DSH plugin. For an installed Figma connector use 插件 → DSH 设置 for OAuth. An active plugin does not verify OAuth or chat tools. Report drawerDiagnostic without reinstalling or patching the profile.',
    parameters: { ...schema.parameters, additionalProperties: false, properties: {
      action: { ...native.action, enum: modelManagerActions },
      target: native.target, enabled: native.enabled, registry: native.registry, offset: native.offset, limit: native.limit,
    } },
  };
}

async function pluginInventory(ctx) {
  const [plugins, bundles] = await Promise.all([ctx.pluginManager.listPlugins(), ctx.pluginManager.listBundles()]);
  return { plugins, bundles };
}

function diagnoseInventory(ctx, { plugins, bundles }) {
  const fibers = new Map(Array.from(ctx.loader.entries(), entry => [entry.id, entry.fiber]));
  const issues = new Map();
  for (const plugin of plugins) {
    if (!plugin.enabled || plugin.fiberPhase !== 'pending') continue;
    // Match dsh-app-boot's pending diagnostic. Report service identifiers
    // only, never the values injected into a third-party plugin.
    const fiber = fibers.get(plugin.entryId);
    const missing = Object.keys(fiber?.inject ?? {}).filter(name =>
      /^[\w.:-]{1,64}$/u.test(name) && fiber.ctx.get(name) === undefined).slice(0, 8);
    issues.set(plugin.entryId, missing.length
      ? `插件正在等待宿主服务（${missing.join('、')}），相关功能尚不可用。`
      : '插件仍在等待宿主加载，相关功能尚不可用。');
  }
  const rows = bundles.map(bundle => {
    const limitation = bundleLimitation(bundle);
    const warnings = new Set();
    for (const row of bundle.rows ?? []) {
      if (issues.has(row.entryId)) warnings.add(issues.get(row.entryId));
      else if (row.entryId && limitation) issues.set(row.entryId, limitation);
    }
    if (limitation) warnings.add(limitation);
    return warnings.size ? { ...bundle, drawerDiagnostic: [...warnings].join(' ') } : bundle;
  });
  return { bundles: rows, plugins: plugins.map(row => issues.has(row.entryId)
    ? { ...row, drawerDiagnostic: issues.get(row.entryId) } : row) };
}

async function managerReply(ctx, args, result) {
  if (args.action === 'list_plugins' || args.action === 'list_bundles') {
    // Only annotate the requested page. Keep DSH's field redactions intact.
    const listing = args.action === 'list_plugins';
    const { plugins, bundles } = diagnoseInventory(ctx, {
      plugins: listing ? result.entries : await ctx.pluginManager.listPlugins(),
      bundles: listing ? await ctx.pluginManager.listBundles() : result.entries,
    });
    return { ...result, entries: listing ? plugins : bundles };
  }
  if (result.application !== 'applied' || args.enabled === false || args.action === 'remove_bundle') return result;
  // Do not turn a completed mutation into a retryable failure if a follow-up
  // inventory read fails. "applied" describes the profile change only.
  try {
    const { plugins, bundles } = diagnoseInventory(ctx, await pluginInventory(ctx));
    const changed = args.action === 'set_plugin' ? plugins.find(row => row.entryId === args.target)
      : bundles.find(bundle => bundle.name === (result.bundle ?? args.target));
    if (changed?.drawerDiagnostic) return { ...result, drawerDiagnostic: changed.drawerDiagnostic,
      nextStep: '仅插件配置已应用。请说明当前限制，不要重装插件或修改用户配置文件。' };
  } catch {
    return { ...result, nextStep: '插件配置已应用，暂时无法核实运行状态。请先查看插件列表，无需重装。' };
  }
  return result;
}

function registeredPluginTools(ctx, { plugins, bundles }, { includeShippedImages = false } = {}) {
  const active = new Set(plugins.filter(plugin => plugin.enabled && plugin.fiberPhase === 'active').map(plugin => plugin.entryId));
  const owners = new Map();
  for (const bundle of bundles) {
    const profileInstalled = bundle.installed && bundle.availability === 'profile';
    // For installation-owned bundles, DSH's installed flag only reports a profile dependency.
    const shippedImages = includeShippedImages && bundle.name === imagePlugin && bundle.availability === 'installation';
    if ((!profileInstalled && !shippedImages) || !bundle.enabled || !bundle.version || bundle.error
      || !walletCompatible(bundle.name)) continue;
    for (const row of bundle.rows) {
      if (!active.has(row.entryId) || protectedEntries.has(row.rowId)) continue;
      // Multiple declared owners can refer to one merged loader entry. Its provenance is ambiguous.
      owners.set(row.entryId, owners.has(row.entryId) ? null : { bundle, moduleName: row.moduleName });
    }
  }
  return ctx.tools.getAll().flatMap(definition => {
    const registration = registrations.get(definition);
    const entry = registration?.entry;
    if (!entry || definition.deferLoading || ctx.tools.get(definition.name) !== definition) return [];
    const owner = owners.get(entry.id);
    if (!owner || owner.moduleName !== entry.options.name || !walletCompatible(owner.moduleName) || !/^[\w-]{1,64}$/.test(definition.name)
      || definition.name.startsWith('mcp__') || definition.name.startsWith('rhino_native_')) return [];
    const bundle = owner.bundle.name;
    // The Drawer image generator is funded and configured by the wallet.
    if (bundle === imagePlugin && definition.name === 'generate_image') return [];
    const name = `dsh_plugin__${createHash('sha256').update(`${bundle}\0${definition.name}`).digest('hex').slice(0, 16)}_${definition.name.slice(0, 32)}`;
    return [{ name, definition, bundle, version: owner.bundle.version, offer: registration.offer }];
  });
}

async function installedTools(ctx) {
  return registeredPluginTools(ctx, await pluginInventory(ctx));
}

async function readImageRecipe(ctx, ref) {
  if (typeof ref !== 'string' || !/^(?:builtin|mine|community|image|s[a-f0-9]{8}):[A-Za-z0-9-]{1,60}$/.test(ref)) {
    throw new Error('无效的图片玩法编号');
  }
  const inventory = await pluginInventory(ctx);
  const tool = registeredPluginTools(ctx, inventory, { includeShippedImages: true }).find(candidate =>
    candidate.bundle === imagePlugin && candidate.definition.name === 'image_recipes');
  if (!tool) {
    const bundle = inventory.bundles.find(bundle => bundle.name === imagePlugin);
    const entries = inventory.plugins.filter(plugin => plugin.moduleName === imagePlugin
      && bundle?.rows.some(row => row.entryId === plugin.entryId));
    if (bundle?.enabled === false || (entries.length > 0 && entries.every(entry => entry.enabled === false))) {
      throw new Error('图片插件已停用，请在插件管理中检查图片插件。');
    }
    throw new Error('图片插件的玩法工具当前不可用，请检查图片插件的工具状态。');
  }
  const value = await executePlugin(ctx, tool, randomUUID(), JSON.stringify({ action: 'get', ref }), AbortSignal.timeout(5_000));
  const receipt = typeof value === 'string' ? JSON.parse(value) : value;
  if (receipt?.ok === false && receipt.action === 'get' && receipt.reason === `no recipe "${ref}"`) {
    throw new Error('图片插件找不到这个玩法：' + ref);
  }
  if (receipt?.ok !== true || receipt.recipe?.ref !== ref || typeof receipt.recipe.prompt !== 'string') {
    throw new Error('图片插件未返回可用的玩法。');
  }
  return receipt.recipe;
}

async function readCanvasLinks() {
  const value = JSON.parse(await readFile(canvasLinksFile, 'utf8'));
  if (!Array.isArray(value)) throw new Error('无效的画布插件配置');
  return value;
}

async function canvasPlugins(ctx, request) {
  const { canvasId, pluginId, enabled } = request;
  if (!validId(canvasId)) throw new Error('无效的插件画布');
  const available = new Map((await installedTools(ctx)).map(tool => [tool.bundle, tool.version]));
  let links = await readCanvasLinks();
  if (request.operation === 'plugin_canvas_set') {
    if (!validId(pluginId) || typeof enabled !== 'boolean' || (enabled && !available.has(pluginId))) {
      throw new Error('该插件没有可在画布使用的运行工具');
    }
    links = links.filter(link => link.canvasId !== canvasId || link.id !== pluginId);
    if (enabled) links.push({ canvasId, id: pluginId, version: available.get(pluginId) });
    await writeFileAtomic(canvasLinksFile, JSON.stringify(links), privateFile);
  }
  return [...available].map(([id, version]) => ({ id, name: id, version, needsProjectFolder: false,
    enabled: links.some(link => link.canvasId === canvasId && link.id === id && link.version === version) }));
}

async function offeredPlugins(ctx, request) {
  const { conversationId, canvasId } = request;
  if (!validId(conversationId) || conversationId.startsWith('rhino-chat-conversation-')
    || (conversationId.startsWith('canvas-chat-conversation-') !== (canvasId !== undefined))
    || (canvasId !== undefined && !validId(canvasId))) throw new Error('无效的插件会话范围');
  const installed = await installedTools(ctx);
  if (canvasId !== undefined) {
    const links = await readCanvasLinks();
    return installed.filter(tool => links.some(link => link.canvasId === canvasId && link.id === tool.bundle && link.version === tool.version));
  }
  const builtIns = [];
  for (const [name, row] of coreModelTools) {
    const definition = ctx.tools.get(name);
    const registration = definition && registrations.get(definition);
    if (registration?.entry?.options.id === row.id && registration.entry.options.name === row.name
      && (name !== 'plugin_market' || ctx.get('pluginMarket'))) {
      builtIns.push({ name, definition, offer: registration.offer });
    }
  }
  return [...builtIns, ...installed];
}

function cleanPendingPlugins() {
  const now = Date.now();
  for (const [key, pending] of pendingPlugins) if (pending.expiresAt <= now) pendingPlugins.delete(key);
}

async function bridgePlugins(ctx, request) {
  const { operation, name, offer, args } = request;
  if (operation === 'plugin_tools') {
    const offered = (await offeredPlugins(ctx, request)).filter(tool => !request.workspacePluginToolsOnly || tool.bundle);
    const extensions = request.canvasId === undefined ? await drawerExtensions.installed(ctx) : [];
    return offered.map(tool => {
      const extension = extensions.find(row => row.name === tool.bundle && row.version === tool.version);
      if (!extension) return pluginSchema(tool);
      const name = tool.definition.name;
      const observe = name === extension.observeTool, review = name === extension.reviewTool;
      return { ...pluginSchema(tool), ...((observe || review) && { drawerCallback: {
        observe, review, enabled: extension.callbackEnabled,
      } }) };
    });
  }
  if (![request.conversationId, request.messageId, request.callId].every(validId)) throw new Error('无效的插件调用标识');
  const key = callKey(request);
  cleanPendingPlugins();
  const pending = pendingPlugins.get(key);
  if (operation === 'plugin_decide') {
    if (pending?.name !== name || pending.approved) return { recorded: false };
    if (request.outcome === 'allowed-once') pending.approved = true;
    else pendingPlugins.delete(key);
    return { recorded: true };
  }
  if (!isRecord(args)) throw new Error('无效的插件参数');
  const serialized = JSON.stringify(args);
  const candidate = (await offeredPlugins(ctx, request)).find(tool => tool.name === name && tool.offer === offer);
  if (!candidate) throw new Error('插件工具已更新或停用，请重新发起');
  if (operation === 'plugin_prepare') {
    if (name === 'plugin_manager') await guardManager(ctx, args);
    if (pendingPlugins.size >= 256 || pendingPlugins.has(key) || executingPlugins.has(key)) throw new Error('插件调用已存在或等待确认的调用过多');
    pendingPlugins.set(key, { name, offer, serialized, canvasId: request.canvasId, approved: false, expiresAt: Date.now() + 600_000 });
    return { prepared: true, ...(candidate.bundle ? { bundle: candidate.bundle, tool: candidate.definition.name } : {}) };
  }
  const current = pendingPlugins.get(key);
  const direct = (request.directInstalledTool === true && !!candidate.bundle)
    || (request.permissionMode === 'full' && (name === 'plugin_manager' || name === 'plugin_market'));
  if (!current || (!current.approved && !direct) || current.name !== name || current.offer !== offer || current.serialized !== serialized
    || current.canvasId !== request.canvasId || executingPlugins.has(key)) throw new Error('插件调用需要匹配的一次性批准');
  pendingPlugins.delete(key);
  const cancel = new AbortController();
  executingPlugins.set(key, cancel);
  try {
    if (name === 'plugin_manager') await guardManager(ctx, args);
    const result = await executePlugin(ctx, candidate, request.callId, serialized, cancel.signal, request.id);
    return name === 'plugin_manager' ? await managerReply(ctx, args, result) : result;
  } finally { executingPlugins.delete(key); }
}

async function guardManager(ctx, args) {
  if (!modelManagerActions.includes(args.action)
    || Object.keys(args).some(key => !['action', 'target', 'enabled', 'registry', 'offset', 'limit'].includes(key))) {
    throw new Error('此会话不能更改兼容性豁免或授予安装脚本权限');
  }
  if (args.action === 'install_bundle' || (args.action === 'set_bundle' && args.enabled)) requireWalletCompatible(args.target);
  if (args.action === 'set_plugin') {
    const plugin = (await ctx.pluginManager.listPlugins()).find(row => row.entryId === args.target);
    if (protectedEntries.has(plugin?.patchId)) throw new Error('此插件是灵感抽屉运行组件');
    if (args.enabled) requireWalletCompatible(plugin?.moduleName);
  }
}

const resourceTools = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']);

// The SDK's resource tools are shared, unlike mcp__server__name tools. Restrict
// both the schema and execution to this profile's connected, managed servers.
function resourceServers(ctx) {
  const configured = ctx.mcpManager.config.servers.get();
  return ctx.mcpManager.list().filter(item => item.configured && item.status.state === 'connected'
    && Object.hasOwn(configured, item.name)).map(item => item.name).sort();
}

function configuredMcpTool(ctx, name) {
  if (!resourceTools.has(name) && !/^mcp__[a-zA-Z0-9_-]{1,59}$/.test(name)) return;
  const definition = ctx.tools.get(name);
  const origin = definition && registrations.get(definition)?.entry?.options;
  if (resourceTools.has(name)) {
    if (origin?.id === 'mcp-resources' && origin.name === '@deepseek-ai/dsh-mcp-resources') return definition;
    return;
  }
  if (origin?.id !== 'mcp-manager' || origin.name !== '@deepseek-ai/dsh-mcp-manager') return;
  const server = ctx.mcpManager.list().filter(item => name.startsWith(`mcp__${item.name}__`))
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (server && Object.hasOwn(ctx.mcpManager.config.servers.get(), server.name)) return definition;
}

const referenceMcp = {
  colorkit: { tools: ['list_libraries', 'nearest_colors', 'nearest_colors_batch', 'get_color',
    'search_colors', 'convert_color', 'compare_colors', 'color_harmonies'] },
  'cmf-kb': { tools: ['cmf_list_types', 'cmf_search', 'cmf_get_entry'] },
};

function referenceMcpAllowed(ctx, name) {
  const servers = ctx.mcpManager.config.servers.get();
  return Object.entries(referenceMcp).some(([source, { tools }]) =>
    Object.hasOwn(servers, source) && referenceServerConfigured(servers[source], source)
    && tools.some(tool => name === `mcp__${source}__${tool}`));
}

async function executePlugin(ctx, tool, callId, args, cancellation, requestId) {
  const manager = tool.name === 'plugin_manager';
  const signal = manager ? cancellation : AbortSignal.any([cancellation, AbortSignal.timeout(45_000)]);
  // Approval ownership is transient even if a profile plugin mounts persistence.
  const sessionId = manager ? randomUUID() : undefined;
  const data = manager ? new ArraySessionData(checkSessionLog(sessionId, buildSessionHeader(sessionId), undefined, undefined, 'snapshot')) : undefined;
  const session = manager ? ctx.sessions.prepare(data, { mode: 'create' }) : undefined;
  const agent = session ? { session } : undefined;
  const detach = session && ctx.sessions.enter(session);
  const webLifetime = new AbortController();
  const webScope = requestId && tool.bundle ? { id: requestId, signal: AbortSignal.any([signal, webLifetime.signal]), failure: '' } : undefined;
  try {
    if (agent) {
      ctx.sessions.announce(session);
      session.append('turn/start', { turn: 1 });
      nativeApprovalOwners.set(agent, callId);
    }
    signal.throwIfAborted();
    if (ctx.tools.get(tool.definition.name) !== tool.definition) throw new Error('插件工具已更新或停用，请重新发起');
    const call = { type: 'tool-call', id: callId, name: tool.definition.name, arguments: args };
    const { results } = await pluginWebScope.run(webScope, () => ctx.tools.execute({ calls: [call], signal, ...(agent ? { agent } : {}) }));
    const result = results[0]?.result;
    if (webScope?.failure && (result?.isError || typeof result?.value?.error === 'string')) {
      throw new Error(`读取公开网页失败：${webScope.failure}`);
    }
    if (!result || result.isError) throw new Error(result?.error?.message || '插件工具执行失败');
    return manager || tool.name === 'plugin_market' ? JSON.parse(result.value) : result.value;
  } finally {
    webLifetime.abort();
    try {
      if (agent && nativeApprovalOwners.delete(agent)) session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    } finally { detach?.(); }
  }
}

function marketAvailable() {
  try { import.meta.resolve('@deepseek-ai/dsh-plugin-market'); return true; }
  catch { return false; }
}

const marketStatus = ctx => ({ available: marketAvailable(), enabled: !!ctx.get('pluginMarket'), indexes: ctx.get('pluginMarket')?.listIndexes() ?? [] });

async function ensureMarketRows(path) {
  const previous = await readFile(path, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '[]\n';
  });
  const document = parseDocument(previous, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }],
  });
  if (document.errors[0]) throw document.errors[0];
  if (!isSeq(document.contents)) throw new Error('无效的插件配置');
  const ids = new Set(document.toJS().flatMap(patch => patch?.insert || []).map(row => row.id));
  const missing = marketRows.filter(row => !ids.has(row.id));
  if (!missing.length) return;
  document.contents.flow = false;
  document.contents.items.unshift(document.createNode({ insert: missing }));
  await writeFileAtomic(path, String(document), privateFile);
}

async function operateMarket(ctx, request) {
  if (request.operation === 'plugin_market_status') return marketStatus(ctx);
  if (request.operation === 'plugin_market_enable') {
    if (typeof request.enabled !== 'boolean') throw new Error('无效的发现设置');
    if (request.enabled === marketStatus(ctx).enabled) return marketStatus(ctx);
    if (request.enabled && !marketAvailable()) throw new Error('当前运行包不提供插件发现');
    await ctx.hmr.runExclusive(async () => {
      const prior = await readFile(marketOverlay, 'utf8');
      try {
        if (request.enabled) await ensureMarketRows(ctx.profileContext.patchPath);
        await writeFileAtomic(marketOverlay, JSON.stringify(request.enabled ? marketRows.map(({ id }) => ({ id, disabled: false })) : []), privateFile);
        await ctx.hmr.reconcileProfile();
        if (request.enabled !== marketStatus(ctx).enabled) throw new Error('未能切换插件发现服务');
      } catch (error) {
        await writeFileAtomic(marketOverlay, prior, privateFile);
        await ctx.hmr.reconcileProfile();
        throw error;
      }
    });
    if (request.enabled) await upgradeMarketTimeout(ctx);
    return marketStatus(ctx);
  }
  const market = ctx.get('pluginMarket');
  if (!market) throw new Error('请先启用插件发现');
  if (request.operation === 'plugin_market_sources') {
    if (!Array.isArray(request.urls) || request.urls.length > 32
      || request.urls.some(url => typeof url !== 'string' || url.length > 2048)) {
      throw new Error('请输入有效的插件索引地址');
    }
    await market.setIndexes(request.urls);
    return marketStatus(ctx);
  }
  if (request.operation === 'plugin_market_search') {
    const page = await market.search(request.url, { sort: { kind: 'relevance' }, offset: request.offset ?? 0, limit: 20,
      text: typeof request.text === 'string' ? request.text.slice(0, 200) : undefined,
      category: typeof request.category === 'string' && request.category ? request.category.slice(0, 128) : undefined,
      fetchedAt: request.fetchedAt, refresh: request.refresh === true });
    return { ...page, entries: page.entries.map(entry => ({ ...entry, walletCompatible: walletCompatible(entry.name) })) };
  }
  if (request.operation === 'plugin_market_detail') {
    if (!validId(request.name) || !validId(request.version)) throw new Error('无效的插件版本。');
    const detail = await market.readEntryDetail(request.url, request.name, request.version, 'zh-CN');
    return detail.status === 'found' ? detail.markdown.slice(0, 120_000) : '';
  }
  const entry = await market.entry(request.url, request.name);
  const version = entry?.versions.find(version => version.version === request.version);
  if (!version || version.install.spec !== request.spec || version.install.registry !== request.registry) {
    throw new Error('索引中的安装来源或兼容性已变化，请重新确认');
  }
  if (request.operation === 'plugin_market_install_check') return checkPluginInstall(ctx, request, version.compatibility);
  requireWalletCompatible(request.name);
  if (!version.compatibility.compatible) throw new Error('索引中的安装来源或兼容性已变化，请重新确认');
  if (entry.installation.status !== 'not-installed') throw new Error('请在已安装插件中管理这个插件');
  return ctx.pluginManager.installBundle(version.install.spec, {
    expected: { name: entry.name, version: version.version }, saveExact: true,
    ...(version.install.registry ? { registry: version.install.registry } : {}),
  });
}

async function terminal(ctx, request) {
  const { operation, conversationId, terminalId } = request;
  const key = `${conversationId}/${terminalId}`;
  if (operation === 'terminal_open') {
    if (terminals.has(key)) return { open: true };
    if (terminals.size >= 8) {
      for (const [stale, state] of terminals) {
        if (state.closed && state.outputEnded) terminals.delete(stale);
        if (terminals.size < 8) break;
      }
    }
    if (terminals.size >= 8) throw new Error('终端已达到 8 个会话的上限');
    const root = await realpath(request.root);
    const cwd = await realpath(resolve(root, request.directory || '.'));
    const location = relative(root, cwd);
    if (isAbsolute(location) || location === '..' || location.startsWith(`..${sep}`)) throw new Error('终端目录超出项目文件夹');
    const handle = await ctx.subprocess.spawnTerminal({
      argv: [resolvePwshPath(), '-NoLogo', '-NoProfile'], cwd, terminalType: 'xterm-256color',
      rows: size(request.rows, 24, 300), cols: size(request.cols, 80, 500), graceMs: 1500,
    });
    const session = { handle, root, text: '', closed: false, error: '', outputEnded: false };
    terminals.set(key, session);
    const decoder = new StringDecoder('utf8');
    const append = data => {
      session.text = (session.text + data).slice(-256_000);
    };
    handle.output.on('data', data => append(typeof data === 'string' ? data : decoder.write(data)));
    handle.output.on('end', () => { append(decoder.end()); session.outputEnded = true; });
    handle.output.on('error', error => { session.error = error.message; session.outputEnded = true; });
    void handle.done.then(() => { session.closed = true; }, error => { session.error = error.message; session.closed = true; });
    return { open: true };
  }
  const session = terminals.get(key);
  if (operation === 'terminal_close') {
    if (session) {
      await session.handle.terminate();
      terminals.delete(key);
    }
    return null;
  }
  if (!session) throw new Error('请先打开项目终端');
  if (operation === 'terminal_poll') {
    const result = { text: session.text, closed: session.closed && session.outputEnded, error: session.error };
    session.text = '';
    if (result.closed) terminals.delete(key);
    return result;
  }
  if (operation === 'terminal_write' && typeof request.text === 'string' && request.text.length <= 32_000) return session.handle.write(request.text);
  if (operation === 'terminal_resize') return session.handle.resize(size(request.cols, 80, 500), size(request.rows, 24, 300));
  throw new Error('无效的终端操作');
}

const modelTerminals = new Map();

async function modelTerminal(ctx, request) {
  const { operation, conversationId, terminalId, sandboxMode } = request;
  const key = `${conversationId}/${terminalId}`;
  const current = modelTerminals.get(key);
  const root = operation === 'model_terminal_stop' ? undefined : await realpath(request.root);
  const sameScope = row => row.root === root && row.sandboxMode === sandboxMode;
  if (operation === 'model_terminal_list') {
    const prefix = conversationId + '/';
    return [...modelTerminals].filter(([id, row]) => id.startsWith(prefix) && sameScope(row))
      .map(([id, row]) => ({
        terminalId: id.slice(prefix.length),
        closed: ctx.terminals.list(row.owner.agent).find(session => session.sessionId === row.nativeId)?.status.kind === 'exited',
      }));
  }
  if (operation === 'model_terminal_start') {
    if (current || !['workspace-write', 'danger-full-access'].includes(sandboxMode)) throw new Error('终端已存在或缺少执行范围');
    const command = request.command;
    if (typeof command !== 'string' || !command.trim() || /[\r\n\0]/u.test(command)) throw new Error('无效的启动命令');
    const cwd = await realpath(resolve(root, request.directory || '.'));
    const owner = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: root } });
    try {
      await ctx.workingDirectory.ensure(owner.agent);
      owner.agent.session.append('sandbox/mode', { mode: sandboxMode });
      const opened = await ctx.terminals.spawn(owner.agent, { type: 'shell', cwd });
      const send = ctx.terminals.startSend(owner.agent, opened.sessionId, { text: command, submit: true });
      const row = { owner, root, sandboxMode, nativeId: opened.sessionId, sending: true };
      void send.done.then(() => { row.sending = false; }, () => { row.sending = false; });
      modelTerminals.set(key, row);
      return { terminalId, started: true, text: opened.motd };
    } catch (error) {
      await owner.dispose();
      throw error;
    }
  }
  if (!current) {
    if (operation === 'model_terminal_stop') return { terminalId, stopped: true };
    throw new Error('找不到当前会话的终端。');
  }
  const { owner, nativeId } = current;
  if (operation === 'model_terminal_stop') {
    await ctx.terminals.kill(owner.agent, nativeId);
    modelTerminals.delete(key);
    await owner.dispose();
    return { terminalId, stopped: true };
  }
  if (!sameScope(current)) throw new Error('终端的工作目录或执行范围已变化，请重新打开。');
  if (operation === 'model_terminal_read' || operation === 'model_terminal_inspect') {
    const page = ctx.terminals.read(owner.agent, nativeId, { offset: request.offset, count: request.count });
    const closed = ctx.terminals.list(owner.agent).find(session => session.sessionId === nativeId)?.status.kind === 'exited';
    return { ...page, closed, busy: current.sending };
  }
  if (operation === 'model_terminal_send' && typeof request.text === 'string') {
    const submit = /[\r\n]$/u.test(request.text);
    const text = submit ? request.text.replace(/\r?\n$|\r$/u, '') : request.text;
    const send = ctx.terminals.startSend(owner.agent, nativeId, { text, submit });
    current.sending = true;
    try {
      const result = await send.done;
      return { text: result.viewport, waitReason: result.waitReason, closed: result.sessionStatus.kind === 'exited' };
    } finally { current.sending = false; }
  }
  throw new Error('未知的模型终端操作');
}

async function operate(request, mcpSignal) {
  if (request.operation === 'web_fetch') {
    const { formatFetchOutput, fetchMetaFromValue, DEFAULT_FETCH_MAX_OUTPUT_CHARS } = await import('@deepseek-ai/dsh-tool-web');
    const { page } = request;
    return { ...fetchMetaFromValue(page, DEFAULT_FETCH_MAX_OUTPUT_CHARS), text: formatFetchOutput(page, DEFAULT_FETCH_MAX_OUTPUT_CHARS).toWellFormed() };
  }
  const ctx = await context();
  const { operation } = request;
  if (operation.startsWith('terminal_')) return terminal(ctx, request);
  if (operation.startsWith('model_terminal_')) return modelTerminal(ctx, request);
  if (operation.startsWith('worktree_') || operation === 'forge_list') return projectGit(request);
  if (operation.startsWith('service_')) {
    if (operation === 'service_start') {
      if (typeof request.command !== 'string' || !request.command.trim() || request.command.length > 4000) throw new Error('请输入项目服务启动命令。');
      request = { ...request, argv: [resolvePwshPath(), '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', request.command] };
    }
    return projectServices.operate(ctx, request);
  }
  if (operation.startsWith('plugin_market_')) return operateMarket(ctx, request);
  if (operation === 'plugin_canvas_list' || operation === 'plugin_canvas_set') return canvasPlugins(ctx, request);
  if (['plugin_tools', 'plugin_prepare', 'plugin_decide', 'plugin_call'].includes(operation)) return bridgePlugins(ctx, request);
  const plugins = ctx.pluginManager;
  const mcp = ctx.mcpManager;
  switch (operation) {
    case 'plugin_theme_document': return drawerExtensions.themeDocument(ctx, request);
    case 'plugin_native_extensions': return (await drawerExtensions.installed(ctx)).map(({ name, version, callbackEnabled, observeTool, reviewTool, entries, themeViews, chatStatus, desktopPet, workbenchModules, modules, desktopChat, desktopChatEnabled, desktopChatContextEnabled, moduleApi, moduleGrants }) =>
      ({ name, version, callbackEnabled, hasCallbacks: Boolean(observeTool || reviewTool), entries, chatStatus, ...(themeViews && { themeSlots: Object.keys(themeViews) }),
        workbenchModules, modules, desktopChat, desktopChatEnabled, desktopChatContextEnabled, moduleApi, moduleGrants, ...(desktopPet && { desktopPet: { label: desktopPet.label } }) }));
    case 'plugin_workbench_grant': return drawerExtensions.setModuleGrant(ctx, request);
    case 'plugin_workbench_claim': {
      const { scopes } = request;
      if (scopes !== undefined && (!Array.isArray(scopes) || scopes.some(scope => !Object.hasOwn(moduleServices, scope)))) {
        throw new Error('原生模块范围无效。');
      }
      if (!workbenchApi.hasPending(scopes)) return null;
      const extensions = await drawerExtensions.installed(ctx);
      return workbenchApi.claim((owner, scope) => extensions.some(row => row.name === owner.name && row.version === owner.version && row.moduleGrants.includes(scope)), scopes);
    }
    case 'plugin_workbench_result': return workbenchApi.complete(request.callId, request.error, request.result,
      async (owner, scope) => (await drawerExtensions.installed(ctx)).some(row => row.name === owner.name && row.version === owner.version && row.moduleGrants.includes(scope)));
    case 'plugin_desktop_chat_context': desktopChat.updateContext(request.context); return true;
    case 'plugin_desktop_chat_enable': {
      const result = await drawerExtensions.setDesktopChatGrant(ctx, request);
      if (!result.enabled) desktopChat.revoke(request.name);
      return result;
    }
    case 'plugin_desktop_chat_claim': {
      if (!desktopChat.hasPending()) return null;
      const enabled = (await drawerExtensions.installed(ctx)).filter(row => row.desktopChatEnabled);
      return desktopChat.claim(owner => enabled.some(row => row.name === owner.name && row.version === owner.version));
    }
    case 'plugin_desktop_chat_result': return desktopChat.complete(request.turnId, request.status, request.text,
      async owner => (await drawerExtensions.installed(ctx)).some(row =>
        row.name === owner.name && row.version === owner.version && row.desktopChatEnabled));
    case 'plugin_desktop_pet': return drawerExtensions.readDesktopPet(ctx, request.name);
    case 'plugin_native_callback_enable': return drawerExtensions.setGrant(ctx, request);
    case 'plugin_project_event': return runDrawerCallbacks(await drawerExtensions.installed(ctx), await installedTools(ctx), request,
      (tool, argumentsJson, signal) => executePlugin(ctx, tool, randomUUID(), argumentsJson, signal));
    case 'plugin_image_recipe_read': return readImageRecipe(ctx, request.ref);
    case 'plugin_ui_open': return pluginPanels.open(ctx);
    case 'plugin_ui_catalog': return pluginPanels.catalog();
    case 'plugin_ui_draft_ack': return pluginPanels.acknowledgeDraft(request.draftId);
    case 'plugin_list': {
      const inventory = diagnoseInventory(ctx, await pluginInventory(ctx));
      return {
        plugins: inventory.plugins.map(plugin => ({ ...plugin, protected: protectedEntries.has(plugin.patchId) })),
        bundles: inventory.bundles.map(bundle => ({ ...bundle, walletCompatible: walletCompatible(bundle.name) })),
      };
    }
    case 'plugin_inspect': return plugins.inspect(normalizePluginInstallSpec(request.spec));
    case 'plugin_install_check': return checkPluginInstall(ctx, { spec: normalizePluginInstallSpec(request.spec) });
    case 'plugin_install': {
      const spec = normalizePluginInstallSpec(request.spec);
      requireWalletCompatible(spec);
      const expected = validId(request.name) && validId(request.version) ? { name: request.name, version: request.version } : undefined;
      if (expected) requireWalletCompatible(expected.name);
      return installPluginSpec(plugins, spec, expected);
    }
    case 'plugin_install_chat_attachment': {
      const { path } = request;
      if (typeof path !== 'string' || !isAbsolute(path) || !/\.(?:tgz|tar\.gz)$/iu.test(path)) {
        throw new Error('无效的聊天插件包。');
      }
      const spec = `file:${path}`;
      const check = await checkPluginInstall(ctx, { spec });
      if (check.status !== 'compatible') {
        throw new Error(check.reasons.length ? check.reasons.join('；') : '未能核验此附件中的 DSH 插件清单。');
      }
      const existing = (await plugins.listBundles()).find(bundle => bundle.name === check.name && bundle.installed);
      if (existing?.version === check.version) return { application: 'already-installed', name: check.name, version: check.version, enabled: existing.enabled === true };
      if (existing) throw new Error('该插件已安装其他版本，请在插件管理中更新。');
      // Keep the package source available for future package-manager runs after the chat snapshot is released.
      const archive = await readFile(path);
      const hash = createHash('sha256').update(archive).digest('hex');
      const source = join(profileDir, 'chat-plugin-archives', `${hash}.tgz`);
      await writeFileAtomic(source, archive, privateFile);
      const result = await plugins.installBundle(`file:${source}`, { expected: { name: check.name, version: check.version } });
      if (result.application === 'failed' && result.error?.code === 'already-installed') {
        const installed = (await plugins.listBundles()).find(bundle => bundle.name === check.name && bundle.installed);
        if (installed?.version === check.version) return { application: 'already-installed', name: check.name, version: check.version, enabled: installed.enabled === true };
      }
      if (!['applied', 'restart-required', 'overridden'].includes(result.application)) {
        throw new Error(result.error?.diagnostic || result.error?.message || 'DSH 未能安装此插件。');
      }
      return { application: result.application, name: check.name, version: check.version, restartReason: result.restartReason };
    }
    case 'plugin_install_authored': {
      const { archiveId, path } = request;
      const fileName = typeof path === 'string' && basename(path);
      const match = fileName && /^([a-z0-9][a-z0-9-]{1,47})-(\d+\.\d+\.\d+)\.tgz$/u.exec(fileName);
      const [, packageName, version] = match || [];
      if (typeof archiveId !== 'string' || !/^[a-f0-9]{20}$/u.test(archiveId) || !packageName || !isAbsolute(path)) {
        throw new Error('无效的聊天插件包。');
      }
      const file = resolve(path);
      const parent = dirname(file);
      const output = dirname(parent);
      if (basename(parent) !== archiveId || basename(output) !== 'dsh-plugins') throw new Error('无效的聊天插件包目录。');
      const [folderInfo, parentInfo, fileInfo] = await Promise.all([lstat(output), lstat(parent), lstat(file)]);
      if (!folderInfo.isDirectory() || !parentInfo.isDirectory() || !fileInfo.isFile()) throw new Error('聊天插件包已移走或不是普通文件。');
      requireWalletCompatible(packageName);
      const installed = async () => (await plugins.listBundles()).find(bundle => bundle.name === packageName && bundle.installed);
      const alreadyInstalled = await installed();
      if (alreadyInstalled?.version === version) {
        const archived = alreadyInstalled.source?.replace(/^file:/u, '');
        if (!archived || !isAbsolute(archived) || (resolve(archived) !== file
          && !(await readFile(archived)).equals(await readFile(file)))) {
          throw new Error('该插件的同一版本已从另一份内容安装，无法确认此文件已生效。请生成更高版本。');
        }
        return { application: 'already-installed', enabled: alreadyInstalled.enabled === true };
      }
      const install = (archive, targetVersion, enabled) => plugins.installBundle('file:' + archive, {
        expected: { name: packageName, version: targetVersion }, enabled,
      });
      if (alreadyInstalled) {
        const previousVersion = alreadyInstalled.version;
        const prior = alreadyInstalled.source;
        const previousFile = prior?.startsWith('file://') ? fileURLToPath(prior) : prior?.replace(/^file:/u, '');
        const previousParts = previousVersion?.split('.') || [];
        const [major, minor, patch] = version.split('.');
        if (!alreadyInstalled.removable || !previousFile || !isAbsolute(previousFile)
          || basename(dirname(dirname(previousFile))) !== 'dsh-plugins' || !/^[a-f0-9]{20}$/u.test(basename(dirname(previousFile)))
          || basename(previousFile) !== packageName + '-' + previousVersion + '.tgz'
          || previousParts[0] !== major || previousParts[1] !== minor || Number(previousParts[2]) >= Number(patch)) {
          throw new Error('当前安装来自其他来源或版本更新，请在插件管理中处理。');
        }
        const [oldManifest, newManifest] = await Promise.all([readLocalPluginManifest(previousFile), readLocalPluginManifest(file)]);
        if (oldManifest?.name !== packageName || oldManifest.version !== previousVersion
          || newManifest?.name !== packageName || newManifest.version !== version) throw new Error('未能校验新旧插件包，无法更新。');
        const removed = await plugins.removeBundle(packageName);
        if (['failed', 'cancelled'].includes(removed.application)) return removed;
        try {
          const upgrade = await install(file, version, true);
          if (!['failed', 'cancelled'].includes(upgrade.application)) return localUpgradeResult(upgrade);
          if (upgrade.stage === 'enable') await plugins.removeBundle(packageName);
          throw new Error(upgrade.error?.diagnostic || upgrade.error?.message || '插件更新未成功。');
        } catch (error) {
          const restored = await install(previousFile, previousVersion, alreadyInstalled.enabled).catch(() => null);
          const recovered = ['applied','overridden','restart-required'].includes(restored?.application);
          throw new Error(String(error?.message || error) + (recovered ? ' 已恢复原版本。' : ' 原版本恢复失败，原始聊天文件卡仍可用于安装。'));
        }
      }
      const result = await install(file, version, true);
      if (result.application === 'failed' && result.error?.code === 'already-installed') {
        const existing = await installed();
        if (existing?.version === version) return { application: 'already-installed', enabled: existing.enabled === true };
      }
      return result;
    }
    case 'plugin_versions': return plugins.listVersions(request.name);
    case 'plugin_update': {
      requireWalletCompatible(request.name);
      return plugins.updateBundle(request.name, request.version);
    }
    case 'plugin_enable': {
      await guardManager(ctx, { action: 'set_plugin', target: request.name, enabled: request.enabled === true });
      return plugins.setPluginEnabled(request.name, request.enabled === true);
    }
    case 'bundle_enable': {
      if (request.enabled === true) requireWalletCompatible(request.name);
      return plugins.setBundleEnabled(request.name, request.enabled === true);
    }
    case 'bundle_remove': return plugins.removeBundle(request.name);
    case 'plugin_reload': return ctx.hmr.runExclusive(() => ctx.hmr.reconcileProfile());
    case 'mcp_list': return mcpStatus(mcp);
    case 'mcp_keyshot_status': {
      const available = Boolean(await keyshotEntry(runtime));
      if (request.describePreset !== true) return available;
      const preset = available && await isPresetKeyshot(runtime, mcpOverlay, mcp, { allowDisabled: true }).catch(() => false);
      const localScript = preset && await hasLocalKeyshotScript(runtime).catch(() => false);
      return { available, preset, ...(localScript && { localScript }) };
    }
    case 'mcp_keyshot_scripts': return installKeyshotScripts(runtime, request.directory);
    case 'mcp_config': return JSON.parse(await readFile(mcpOverlay, 'utf8'))[0]?.config?.servers || {};
    case 'mcp_save': case 'mcp_entry': case 'mcp_connect': {
      const connect = request.operation === 'mcp_connect';
      const result = await ctx.hmr.runExclusive(async () => {
        const previous = await readFile(mcpOverlay, 'utf8');
        const current = JSON.parse(previous)[0]?.config?.servers || {};
        let servers = request.servers;
        if (request.operation !== 'mcp_save') {
          const { name, expected } = connect ? { name: request.args?.name, expected: null } : request;
          if (connect && typeof name === 'string' && /^[\w-]{1,32}$/.test(name) && Object.hasOwn(current, name)) {
            if (current[name].enabled === false) throw new Error('此服务已停用，请在 MCP 设置中启用。');
            return 'existing';
          }
          const entry = connect ? await newMcpConnection(request.args, runtime)
            : request.preset === 'keyshot' && name === 'keyshot' ? await keyshotEntry(runtime) : request.entry;
          if (typeof name !== 'string' || !/^[\w-]{1,32}$/.test(name) || (!isRecord(entry) && entry !== null)) throw new Error('无效的 MCP 服务器。');
          const existing = Object.hasOwn(current, name) ? current[name] : null;
          if (!isDeepStrictEqual(existing, expected)) throw new Error('这台服务器的配置已修改，请刷新后重试。');
          servers = { ...current };
          if (entry === null) delete servers[name];
          else Object.defineProperty(servers, name, { value: entry, configurable: true, enumerable: true });
        } else if (request.expectedServers !== undefined && !isDeepStrictEqual(request.expectedServers, current)) {
          throw new Error('服务器配置已修改，请刷新后重试。');
        }
        if (!isRecord(servers) || Object.keys(servers).length > 32) throw new Error('请输入有效的 MCP 服务器配置');
        for (const [serverName, server] of Object.entries(servers)) {
          if (!/^[\w-]{1,32}$/.test(serverName) || !isRecord(server) || !['stdio', 'streamable-http'].includes(server.transport)) throw new Error(`${serverName} 的服务器配置无效`);
          McpClientConfig({ ...server, serverName });
        }
        try {
          await writeFileAtomic(mcpOverlay, JSON.stringify([{ id: 'mcp-manager', config: { servers } }], null, 2), privateFile);
          return await ctx.hmr.reconcileProfile(['mcp-manager']);
        } catch (error) {
          await writeFileAtomic(mcpOverlay, previous, privateFile);
          await ctx.hmr.reconcileProfile(['mcp-manager']);
          throw error;
        }
      });
      if (!connect) return result;
      const name = request.args.name;
      const probe = await probeMcp({ getManager: () => ctx.mcpManager,
        settled: () => ctx.hmr.runExclusive(async () => {}), name, entry: ctx.mcpManager.config.servers.get()[name] });
      const cleanupPending = !!probe.cleanupError || probe.closeConfirmed === false;
      return { name, added: result !== 'existing', connected: probe.ok === true, toolCount: probe.toolNames?.length ?? 0,
        stage: probe.stage, code: probe.code, cleanupPending,
        message: cleanupPending ? '测试连接尚未确认关闭，请查看服务器状态，勿重复启动。'
          : probe.ok ? '工具列表已读取，尚未验证业务操作。新增工具会在下一轮对话加载。' : '连接未通过，请在 MCP 服务器页核对状态。' };
    }
    case 'mcp_probe': {
      if (Object.hasOwn(request, 'verifyApplication')) {
        return ctx.hmr.runExclusive(() => probePresetKeyshot(request, runtime, mcpOverlay, ctx.mcpManager,
          name => configuredMcpTool(ctx, name)));
      }
      return probeMcp({ getManager: () => ctx.mcpManager,
        settled: () => ctx.hmr.runExclusive(async () => {}), name: request.name,
        entry: mcp.config.servers.get()[request.name] });
    }
    case 'mcp_restart': return mcp.restart(request.name);
    case 'mcp_reference': {
      const { source, action, value, library, section, category } = request;
      const isColor = source === 'colorkit';
      if (!isColor && source !== 'cmf-kb') throw new Error('参考资料来源无效。');
      const config = (JSON.parse(await readFile(mcpOverlay, 'utf8'))[0]?.config?.servers ?? {})[source];
      if (!referenceServerConfigured(config, source)) throw new Error('请先到「设置 → MCP 服务器」添加并启用此服务。');
      const tools = isColor ? { libraries: 'list_libraries', nearest: 'nearest_colors', colorSearch: 'search_colors',
        pantoneBatch: 'nearest_colors_batch' }
        : { types: 'cmf_list_types', search: 'cmf_search', entry: 'cmf_get_entry' };
      if (typeof action !== 'string' || !Object.hasOwn(tools, action)) throw new Error('参考资料操作无效。');
      let args = {};
      if (action === 'pantoneBatch') {
        if (Object.keys(request).some(key => !['id', 'operation', 'source', 'action', 'colors', 'section'].includes(key))) {
          throw new Error('批量匹配仅接受颜色列表和 PANTONE 色库分区。');
        }
        const { colors } = request;
        if (!Array.isArray(colors) || colors.length < 1 || colors.length > 32
          || !colors.every(color => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color))) {
          throw new Error('请提供 1 至 32 个 #RRGGBB 格式的颜色。');
        }
        if (typeof section !== 'string' || section.length > 160 || !/^PANTONE \S/u.test(section)
          || section !== section.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(section)) {
          throw new Error('PANTONE 色库分区无效。');
        }
        args = { colors, k: 2, metric: 'de2000', libraries: ['pantone'], sections: [section] };
      } else if (isColor && action !== 'libraries') {
        if (library !== undefined && (typeof library !== 'string' || !/^[\w-]{1,48}$/u.test(library))) throw new Error('色库无效。');
      }
      if (action === 'colorSearch') {
        if (typeof value !== 'string' || !value.trim() || value.length > 120 || value.includes('\0')) throw new Error('请输入色号或色名。');
        args = { query: value.trim(), limit: 24, ...(library && { library }) };
      }
      if (action === 'nearest') {
        if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error('请输入 6 位 HEX 颜色。');
        if (section !== undefined && (!library || typeof section !== 'string' || !section.trim() || section.length > 160 || section.includes('\0'))) {
          throw new Error('色库分区无效。');
        }
        args = { color: value, k: 8, ...(library && { libraries: [library] }), ...(section && { sections: [section] }) };
      }
      if (action === 'search') {
        if (category !== undefined && !['material', 'process', 'finishing', 'color', 'method', 'case', 'industry'].includes(category)) {
          throw new Error('知识库分类无效。');
        }
        if (typeof value !== 'string' || (!value.trim() && !category) || value.length > 240) throw new Error('请输入材质或工艺关键词。');
        args = { query: value.trim(), top: 50, ...(category && { type: category }) };
      }
      if (action === 'entry') {
        if (typeof value !== 'string' || !/^[\w-]{1,80}$/.test(value)) throw new Error('词条编号无效。');
        args = { id: value };
      }
      // The connection probe and the managed client finish independently on startup.
      const name = `mcp__${source}__${tools[action]}`;
      const signal = AbortSignal.timeout(25_000);
      let tool = configuredMcpTool(ctx, name);
      for (let i = 0; !tool && i < 70; i++) {
        const state = mcp.list().find(server => server.name === source)?.status.state;
        if (state !== 'connecting' && state !== 'connected') break;
        await delay(100, undefined, { signal });
        tool = configuredMcpTool(ctx, name);
      }
      if (!tool || !referenceMcpAllowed(ctx, name)) throw new Error('服务尚未连接，请在设置里测试连接。');
      return await tool.execute(args, { signal });
    }
    case 'mcp_catalog_tools':
    case 'mcp_tools': {
      const figma = await figmaConnector.tools(ctx, request);
      const servers = resourceServers(ctx);
      const all = ctx.tools.getAll().filter(tool => configuredMcpTool(ctx, tool.name) === tool
        && (!resourceTools.has(tool.name) || servers.length > 0));
      const selected = all.filter(tool => request.referenceOnly !== true || referenceMcpAllowed(ctx, tool.name));
      const waitName = 'mcp__keyshot__wait_for_render';
      const managedWait = selected.some(tool => tool.name === waitName)
        && await isPresetKeyshot(runtime, mcpOverlay, ctx.mcpManager).catch(() => false);
      const tools = selected.map(tool => {
        const schema = projectToolSchema(tool, true);
        if (tool.name === waitName && schema.parameters?.properties?.timeout_s && schema.parameters.properties.job_id) {
          // A custom launcher keeps its original behavior. Advise short reads only,
          // without granting it the trusted preset's automatic polling privileges.
          const guide = managedWait ? '软件会自动分段等待，可省略 timeout_s。'
            : '自定义连接请用 timeout_s=15 短时查询，以免单次请求超时。';
          return { ...schema, description: [schema.description, guide
            + '若返回 en_cours，渲染仍在进行。继续等待同一个 job_id，完成后核实文件，不要重复提交 render_image。'].join('\n') };
        }
        if (!resourceTools.has(tool.name)) return schema;
        const { parameters } = schema;
        return { ...schema, parameters: { ...parameters, properties: { ...parameters.properties,
          server: { ...parameters.properties.server, enum: servers } } } };
      });
      tools.push(...figma.map(item => item.schema));
      return request.includeDiagnostics === true
        ? { tools, servers: (await mcpStatus(ctx.mcpManager)).map(({ name, status, diagnostic }) => ({ name, status, ...(diagnostic && { diagnostic }) })),
          restrictedToolCount: all.length - selected.length }
        : tools;
    }
    case 'mcp_call': {
      const resource = resourceTools.has(request.name);
      if (typeof request.name !== 'string' || (!resource && !/^mcp__[a-zA-Z0-9_-]{1,59}$/.test(request.name))) throw new Error('无效的 MCP 工具名称');
      if (request.referenceOnly === true && !referenceMcpAllowed(ctx, request.name)) throw new Error('此工具需要会话的完全权限。');
      const tool = configuredMcpTool(ctx, request.name);
      if (!tool && request.name.startsWith('mcp__figma__')) {
        const figma = (await figmaConnector.tools(ctx, request)).find(item => item.schema.name === request.name);
        if (figma) return figma.call(request.args || {}, mcpSignal);
      }
      if (!tool) throw mcpError(Object.assign(new Error('MCP 工具已断开，尚未派发；请检查连接状态。'), { code: 'MCP_SERVER_UNAVAILABLE' }));
      if (resource) {
        const args = request.args;
        if (!isRecord(args) || !resourceServers(ctx).includes(args.server)) throw new Error('请从工具的 server 参数中选择已连接的 MCP 服务。');
        const read = request.name === 'read_mcp_resource';
        const field = read ? 'uri' : 'cursor';
        if (Object.keys(args).some(key => key !== 'server' && key !== field)
          || ((read || args[field] !== undefined) && (typeof args[field] !== 'string' || (read && !args.uri.trim())))) {
          throw new Error('读取 MCP 资源需要 server 和 uri，列举资源只接受 server 和可选的 cursor。');
        }
      }
      if (mcpSignal.aborted) throw Object.assign(new Error('MCP 调用已在派发前停止'), {
        code: 'MCP_CANCELLED', outcome: 'not_dispatched',
      });
      if (process.platform === 'win32' && !request.referenceOnly && request.name.startsWith('mcp__blender__')) {
        const entry = ctx.mcpManager.config.servers.get().blender;
        const endpoint = blenderEndpoint(entry);
        if (endpoint) {
          await ensureBlenderConnection(endpoint, mcpSignal);
          if (configuredMcpTool(ctx, request.name) !== tool) {
            throw mcpError(Object.assign(new Error('等待 Blender 时工具配置发生了变化，尚未派发。'), { code: 'MCP_SERVER_UNAVAILABLE' }));
          }
        }
      }
      const presetKeyshot = request.name.startsWith('mcp__keyshot__')
        && await isPresetKeyshot(runtime, mcpOverlay, ctx.mcpManager).catch(() => false);
      if (request.name.startsWith('mcp__keyshot__') && configuredMcpTool(ctx, request.name) !== tool) {
        throw mcpError(Object.assign(new Error('KeyShot 配置已变化，请重新核对连接。'), { code: 'MCP_SERVER_UNAVAILABLE' }));
      }
      return await callMcp(tool, request.args || {}, mcpSignal, { presetKeyshot,
        stillPreset: async () => await isPresetKeyshot(runtime, mcpOverlay, ctx.mcpManager).catch(() => false)
          && configuredMcpTool(ctx, request.name) === tool,
      });
    }
    default: throw new Error('无效的 Harness 操作');
  }
}

let management = Promise.resolve();
let terminalInput = Promise.resolve();
const marketReads = createMarketReadQueue();
let inputClosed = false;
input.on('line', line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (!isRecord(request)) return;
  if (request.type === 'public_page_response') {
    pageReplies.get(request.fetchId)?.(request);
    return;
  }
  if (typeof request.id !== 'string' || typeof request.operation !== 'string') return;
  if (request.operation === 'mcp_cancel') {
    calls.get(`${request.conversationId}/${request.callId}`)?.abort(new Error('MCP 调用已停止'));
    reply(request.id, { result: null });
    return;
  }
  if (request.operation === 'plugin_cancel') {
    const key = callKey(request);
    pendingPlugins.delete(key);
    executingPlugins.get(key)?.abort(new Error('插件调用已停止'));
    reply(request.id, { result: null });
    return;
  }
  const respond = async () => {
    const key = `${request.conversationId}/${request.callId}`;
    let cancel;
    try {
      // Register before context() yields so a following cancel can find this call.
      if (request.operation === 'mcp_call') {
        if (calls.has(key)) throw new Error('该工具调用正在执行');
        cancel = new AbortController();
        calls.set(key, cancel);
      }
      reply(request.id, { result: await operate(request, cancel?.signal) ?? null });
    }
    catch (error) { reply(request.id, request.operation.startsWith('mcp_') ? mcpErrorPayload(error) : { error: String(error?.message || error) }); }
    finally { if (cancel) calls.delete(key); }
  };
  if (['plugin_market_search', 'plugin_market_detail'].includes(request.operation)) {
    void marketReads.run(respond).catch(error => { if (!inputClosed) reply(request.id, { error: error.message }); });
  } else if (['mcp_call', 'mcp_tools', 'mcp_reference', 'plugin_call', 'plugin_decide', 'plugin_tools', 'plugin_prepare', 'plugin_project_event', 'plugin_desktop_chat_claim', 'plugin_desktop_chat_result', 'plugin_desktop_chat_context', 'plugin_workbench_claim', 'plugin_workbench_result'].includes(request.operation)) void respond();
  else if (typeof request.operation === 'string' && /^(model_terminal|terminal|service)_/.test(request.operation)) terminalInput = terminalInput.then(respond);
  else management = management.then(respond);
});
input.on('close', () => {
  inputClosed = true;
  marketReads.close();
  void Promise.allSettled([management, terminalInput]).then(async () => {
    for (const cancel of calls.values()) cancel.abort();
    for (const cancel of executingPlugins.values()) cancel.abort();
    await Promise.allSettled([...terminals.values()].map(session => session.handle.terminate()));
    await projectServices.close();
    await started?.then(ctx => ctx.fiber.dispose(), () => {});
    await marketReads.drain();
  });
});
