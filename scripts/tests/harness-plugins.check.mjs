import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installPluginSpec } from '../../src-tauri/harness-host/features/plugin-install-spec.mjs';

const host = process.env.DRAWER_TEST_PLUGIN_HOST || fileURLToPath(new URL('../../src-tauri/harness-host/capabilities.mjs', import.meta.url));

async function launch(directory, fetchPage, preload) {
  const child = spawn(process.execPath, ['--expose-internals',
    ...(preload ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] : []), host, directory], {
    env: { ...process.env, DSH_HOME: directory }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let diagnostics = '';
  child.stderr.on('data', chunk => { diagnostics += chunk; });
  let sequence = 0;
  async function call(operation, fields = {}, expectedError) {
    const id = String(++sequence);
    child.stdin.write(JSON.stringify({ id, operation, ...fields }) + '\n');
    let reply;
    for (;;) {
      const next = await lines.next();
      assert(!next.done, diagnostics);
      reply = JSON.parse(next.value);
      if (reply.type !== 'public_page_request') break;
      assert(fetchPage, 'Unexpected public page request');
      assert.equal(reply.parentId, id);
      assert.match(reply.fetchId, /^[a-f0-9]{32}$/u);
      child.stdin.write(JSON.stringify({ type: 'public_page_response', fetchId: reply.fetchId, ...fetchPage(reply.url) }) + '\n');
    }
    assert.equal(reply.id, id);
    if (expectedError) assert.match(reply.error ?? '', expectedError, diagnostics);
    else assert.equal(reply.error, undefined, diagnostics);
    return reply.result;
  }
  return { call, async close() { child.stdin.end(); await exit; } };
}

test('reads the shipped kid crayon recipe only while its bundle, entry and tool are active', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-image-recipe-'));
  let runtime = await launch(directory);
  t.after(async () => { await runtime.close(); await rm(directory, { recursive: true }); });
  const name = '@kadaliao/dsh-images';
  const ref = 'builtin:kid-crayon-redraw';
  const list = await runtime.call('plugin_list');
  const bundle = list.bundles.find(bundle => bundle.name === name);
  assert.equal(bundle.availability, 'installation');
  assert.equal(bundle.installed, false);
  assert.equal(bundle.enabled, true);
  const entry = list.plugins.find(plugin => plugin.moduleName === name);
  assert.equal(entry.fiberPhase, 'active');
  const read = () => runtime.call('plugin_image_recipe_read', { ref });
  const recipe = await read();
  assert.equal(recipe.ref, ref);
  assert.equal(recipe.title.zh, '小朋友画的');
  assert.equal(recipe.inputs[0].name, 'picture');
  assert.match(recipe.prompt, /{{age}}/);
  const tools = await runtime.call('plugin_tools', { conversationId: 'chat-conversation-images' });
  assert.ok(!tools.some(tool => tool.bundle === name));
  await runtime.call('plugin_image_recipe_read', { ref: 'builtin:missing' }, /找不到这个玩法/);

  await runtime.call('plugin_enable', { name: entry.entryId, enabled: false });
  await runtime.call('plugin_image_recipe_read', { ref }, /已停用/);
  await runtime.call('plugin_enable', { name: entry.entryId, enabled: true });
  assert.equal((await read()).ref, ref);
  await runtime.call('bundle_enable', { name, enabled: false });
  await runtime.call('plugin_image_recipe_read', { ref }, /已停用/);
  await runtime.close();
  runtime = await launch(directory);
  await runtime.call('plugin_image_recipe_read', { ref }, /已停用/);

  // The Images plugin also has its own switch. Its panel can exist without registering tools.
  await mkdir(join(directory, 'cache', 'images'), { recursive: true });
  await writeFile(join(directory, 'cache', 'images', 'enabled.json'), '{"enabled":false}');
  await runtime.call('bundle_enable', { name, enabled: true });
  await runtime.call('plugin_image_recipe_read', { ref }, /玩法工具当前不可用/);
});

test('installs a local chat plugin and preserves it after the attachment snapshot is removed', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-chat-install-'));
  let runtime;
  t.after(async () => { await runtime?.close(); await rm(directory, { recursive: true }); });
  const fixture = join(directory, 'fixture');
  const name = 'drawer-chat-install-fixture';
  const version = '1.0.0';
  await mkdir(fixture);
  await writeFile(join(fixture, 'package.json'), JSON.stringify({
    name, version, type: 'module', main: 'index.mjs', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }));
  await writeFile(join(fixture, 'index.mjs'), 'export function apply() {}');
  await writeFile(join(fixture, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: name, name }] }]));
  const pnpm = join(dirname(host), 'node_modules', 'pnpm', 'bin', 'pnpm.cjs');
  await promisify(execFile)(process.execPath, [pnpm, 'pack', '--pack-destination', directory], { cwd: fixture });
  const path = join(directory, `${name}-${version}.tgz`);
  runtime = await launch(directory);
  const installed = await runtime.call('plugin_install_chat_attachment', { path });
  assert.deepEqual(installed, { application: 'applied', name, version });
  const repeated = await runtime.call('plugin_install_chat_attachment', { path });
  assert.deepEqual(repeated, { application: 'already-installed', name, version, enabled: true });
  await rm(path);
  await runtime.close();
  runtime = await launch(directory);
  const loaded = (await runtime.call('plugin_list')).bundles.find(bundle => bundle.name === name);
  assert.equal(loaded?.version, version);
  assert.equal(loaded?.enabled, true);
});

test('local upgrades with a new client require restart, and attachments cannot replace an installed version', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-local-upgrade-'));
  const runtime = await launch(directory);
  t.after(async () => { await runtime.close(); await rm(directory, { recursive: true }); });
  const fixture = join(directory, 'fixture');
  const name = 'drawer-local-upgrade-fixture';
  await mkdir(fixture);
  await writeFile(join(fixture, 'index.mjs'), 'export function apply() {}');
  await writeFile(join(fixture, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: name, name }] }]));
  const pack = async (version, withClient) => {
    const manifest = { name, version, type: 'module', exports: { '.': './index.mjs' },
      dsh: { bundle: { patch: './cordis.patch.yml' } } };
    if (withClient) {
      manifest.exports['./client'] = './client.js';
      manifest.dsh.client = { platform: 'web', immediately: true };
      await writeFile(join(fixture, 'client.js'), `window.__ModuleLoader__.load({ id: "${name}", factory() { return { apply() {} }; } });`);
    }
    await writeFile(join(fixture, 'package.json'), JSON.stringify(manifest));
    const pnpm = join(dirname(host), 'node_modules', 'pnpm', 'bin', 'pnpm.cjs');
    await promisify(execFile)(process.execPath, [pnpm, 'pack', '--pack-destination', directory], { cwd: fixture });
    return join(directory, `${name}-${version}.tgz`);
  };
  const initial = await pack('1.0.0', false);
  const update = await pack('1.0.1', true);
  const first = await runtime.call('plugin_install', { spec: initial });
  assert.equal(first.application, 'applied');
  await runtime.call('plugin_install_chat_attachment', { path: update }, /请在插件管理中更新/);
  const upgraded = await runtime.call('plugin_install', { spec: update, name, version: '1.0.1' });
  assert.equal(upgraded.application, 'restart-required');
  assert.ok(upgraded.restartReason);
  assert.equal((await runtime.call('plugin_list')).bundles.find(bundle => bundle.name === name)?.version, '1.0.1');
});

test('only a successful local version change overrides a plain applied result', async () => {
  const current = { name: 'fixture', version: '1.0.0', installed: true };
  const applied = { application: 'applied', bundle: current.name, version: '1.0.1' };
  const manager = result => ({ listBundles: async () => [current], installBundle: async () => result });
  const local = 'link:/fixture';
  assert.deepEqual(await installPluginSpec(manager(applied), local),
    { ...applied, application: 'restart-required', restartReason: 'local-package-upgrade' });
  for (const result of [{ ...applied, version: current.version }, { ...applied, bundle: 'other' },
    { ...applied, application: 'restart-required', restartReason: 'package-moved' },
    ...['failed', 'cancelled', 'overridden'].map(application => ({ ...applied, application }))]) {
    assert.equal(await installPluginSpec(manager(result), local), result);
  }
  for (const spec of ['fixture@1.0.1', 'https://example.org/fixture.tgz']) {
    assert.equal(await installPluginSpec({ installBundle: async () => applied }, spec), applied);
  }
});

test('DSH plugin registries honor existing profile rows and report pending services without editing user patches', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-plugin-registries-'));
  const patch = join(directory, 'profile', 'cordis.patch.yml');
  const source = JSON.stringify([{ insert: [
    { id: 'custom-skill-registry', name: '@deepseek-ai/dsh-skill' },
    { id: 'custom-command-registry', name: '@deepseek-ai/dsh-commands' },
    { id: 'waiting', name: '@deepseek-ai/dsh-skill-filesystem', inject: ['testDependency'] },
  ] }]);
  await mkdir(dirname(patch));
  await writeFile(patch, source);
  const { call, close } = await launch(directory);
  t.after(async () => { await close(); await rm(directory, { recursive: true }); });
  const inventory = await call('plugin_list');
  for (const name of ['@deepseek-ai/dsh-skill', '@deepseek-ai/dsh-commands']) {
    assert.deepEqual(inventory.plugins.filter(row => row.moduleName === name).map(row => row.fiberPhase), ['active']);
  }
  const waiting = inventory.plugins.find(row => row.patchId === 'waiting');
  assert.equal(waiting.fiberPhase, 'pending');
  assert.match(waiting.drawerDiagnostic, /testDependency/);
  assert.equal(await readFile(patch, 'utf8'), source);
});

test('a DSH web connector can load its host dependencies without implying OAuth, MCP or chat access', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-plugin-connector-'));
  const fixture = join(directory, 'fixture');
  const { call, close } = await launch(directory);
  t.after(async () => { await close(); await rm(directory, { recursive: true }); });
  // Synthetic fixture, no third-party code, login or server.
  const name = 'dsh-figma-mcp';
  const manifest = { name, version: '1.0.0', type: 'module', main: 'index.mjs',
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-settings'] } } };
  await mkdir(fixture);
  await writeFile(join(fixture, 'package.json'), JSON.stringify(manifest));
  await writeFile(join(fixture, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'figma-mcp', name }] }]));
  await writeFile(join(fixture, 'index.mjs'), `
export const inject = ['webServer', 'skills', 'commands'];
export function apply(ctx) {
  if (!ctx.webServer || !ctx.skills.registerProvider || !ctx.commands.register) throw new Error('Missing services');
}`);
  const spec = `link:${fixture}`;
  const check = await call('plugin_install_check', { spec });
  assert.equal(check.status, 'compatible');
  assert.match(check.drawer.clientLocation, /OAuth.*Figma 桌面版/);
  assert.match(check.drawer.clientLocation, /插件 → DSH 设置/);
  const conversationId = 'chat-conversation-connector';
  const manager = (await call('plugin_tools', { conversationId })).find(tool => tool.name === 'plugin_manager');
  const manage = async args => {
    const request = { conversationId, name: manager.name, offer: manager.offer, messageId: 'm', callId: args.action,
      permissionMode: 'full', args };
    await call('plugin_prepare', request);
    return call('plugin_call', request);
  };
  const change = await manage({ action: 'install_bundle', target: spec });
  assert.equal(change.application, 'applied');
  assert.match(change.drawerDiagnostic, /OAuth.*Figma 桌面版/);
  const plugins = (await manage({ action: 'list_plugins', limit: 100 })).entries;
  const connector = plugins.find(row => row.moduleName === name);
  assert.equal(connector.fiberPhase, 'active');
  assert.equal(connector.drawerDiagnostic, change.drawerDiagnostic);
  const bundles = (await manage({ action: 'list_bundles', limit: 100 })).entries;
  assert.equal(bundles.find(bundle => bundle.name === name).drawerDiagnostic, change.drawerDiagnostic);
  const inventory = await call('plugin_list');
  assert.equal(inventory.bundles.find(bundle => bundle.name === name).drawerDiagnostic, change.drawerDiagnostic);
  for (const module of ['@deepseek-ai/dsh-skill', '@deepseek-ai/dsh-commands']) {
    const registry = inventory.plugins.find(row => row.moduleName === module);
    assert.equal(registry.fiberPhase, 'active');
    assert.equal(registry.protected, true);
    await call('plugin_enable', { name: registry.entryId, enabled: false }, /运行组件/);
  }
  assert.deepEqual(await call('mcp_tools'), []);
  assert.deepEqual((await call('plugin_tools', { conversationId })).map(row => row.name), ['plugin_manager']);
  await writeFile(join(fixture, 'package.json'), JSON.stringify({ ...manifest, version: '2.0.0' }));
  assert.doesNotMatch((await call('plugin_install_check', { spec })).drawer.clientLocation, /OAuth/);
});

test('Figma OAuth tools use only the active profile and full chat grant, with managed figma taking precedence', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-figma-mcp-'));
  const name = 'dsh-figma-mcp';
  const fixture = join(directory, 'profile', 'node_modules', name);
  const patch = join(directory, 'cordis.patch.yml');
  const token = 'fake-fixture-token';
  const endpoint = 'https://mcp.figma.com/mcp';
  const row = { id: 'mcp-figma', name: '@deepseek-ai/dsh-mcp-client', config: {
    serverName: 'figma', transport: 'streamable-http', url: endpoint, headers: { Authorization: 'Bearer ' + token },
    toolCallTimeoutMs: 60000, reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 30000, maxAttempts: 10 },
  } };
  const block = (entries, expiry = '2099-01-01T00:00:00.000Z') => [
    '# --- figma-mcp managed (auto-generated; do not edit) ---', '# figma-token-expires: ' + expiry,
    '# figma-refresh-b64: private-fixture', '- insert: ' + JSON.stringify(entries), '# --- end figma-mcp managed ---', '',
  ].join('\n');
  // Synthetic plugin and transport. No third-party plugin code, account, or HTTP access.
  await mkdir(fixture, { recursive: true });
  await writeFile(join(directory, 'profile', 'package.json'), JSON.stringify({ name: 'drawer-test', version: '1.0.0',
    dependencies: { [name]: '1.0.0' }, dsh: { profile: { bundles: [name], drawerBundledPlugins: 1 } } }));
  await writeFile(join(fixture, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module',
    main: 'index.mjs', dsh: { bundle: { patch: './cordis.patch.yml' } } }));
  await writeFile(join(fixture, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'figma-mcp', name }] }]));
  await writeFile(join(fixture, 'index.mjs'), "export const inject = ['webServer','skills','commands']; export function apply() {}");
  await writeFile(patch, block([row]));
  const preload = `
    globalThis.fetch = async (url, init) => {
      const request = new Request(url, init);
      const managed = request.url === 'https://fixture.invalid/managed';
      if (!managed && request.url !== 'https://mcp.figma.com/mcp') throw Error('network disabled');
      if (request.method !== 'POST') return new Response(null, {status:405});
      const {method,id,params} = await request.json();
      const expected = managed ? null : 'Bearer fake-fixture-token';
      if (request.headers.get('authorization') !== expected) throw Error('unexpected headers');
      if (id == null) return new Response(null, {status:202});
      const label = managed ? 'managed' : 'standalone';
      const result = method === 'initialize' ? { protocolVersion:params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'fixture',version:'1'} }
        : method === 'tools/list' ? { tools:[{ name:'whoami', description:label, inputSchema:{type:'object'} }] }
        : method === 'tools/call' && params.name === 'whoami' ? { content:[{type:'text',text:params.arguments.echo ? expected : label}] } : {};
      return Response.json({jsonrpc:'2.0', id, result});
    };
  `;
  const { call, close } = await launch(directory, undefined, preload);
  t.after(async () => { await close(); await rm(directory, { recursive: true }); });
  const full = { referenceOnly: false };
  const tool = 'mcp__figma__whoami';
  const tools = async request => (await call('mcp_tools', request)).filter(row => row.name.startsWith('mcp__figma__'));
  const invoke = (request, error) => call('mcp_call', { ...request, name: tool, callId: 'test', args: {} }, error);
  const inventory = await call('plugin_list');
  assert.doesNotMatch(JSON.stringify(inventory), /fake-fixture-token|private-fixture/);
  const owner = inventory.plugins.find(item => item.moduleName === name);
  assert.equal(owner.fiberPhase, 'active');
  assert.equal(inventory.plugins.find(item => item.moduleName === row.name)?.fiberPhase, 'active');
  const schemas = await tools(full);
  assert.deepEqual(schemas.map(item => item.name), [tool]);
  assert.doesNotMatch(JSON.stringify(schemas), /fake-fixture-token|private-fixture/);
  assert.match(JSON.stringify(await invoke(full)), /standalone/);
  await call('mcp_call', { ...full, name: tool, callId: 'reflected', args: { echo: true } },
    /^(?!.*fake-fixture-token).*DSH 设置/u);
  for (const request of [{}, { referenceOnly: true }]) {
    assert.deepEqual(await tools(request), []);
    await invoke(request, /已断开|完全权限/);
  }
  assert.deepEqual(await call('mcp_catalog_tools', full), []);
  // The packaged desktop may already have its unrelated KeyShot preset.
  const managedConfig = await call('mcp_config');
  const managedServers = await call('mcp_list');
  assert.equal(Object.hasOwn(managedConfig, 'figma'), false);
  assert.ok(managedServers.every(server => server.name !== 'figma'));
  assert.doesNotMatch(JSON.stringify([managedConfig, managedServers]), /fake-fixture-token|private-fixture|dshfig-/);
  await writeFile(patch, block([]));
  assert.deepEqual(await tools(full), []);
  await invoke(full, /已断开/);
  await writeFile(patch, block([row], '2000-01-01T00:00:00.000Z'));
  assert.deepEqual(await tools(full), []);
  await writeFile(patch, block([{ ...row, config: { ...row.config, url: endpoint + '?spoof' } }]));
  assert.deepEqual(await tools(full), []);
  await invoke(full, /已断开/);
  await writeFile(patch, JSON.stringify([{ insert: [row] }]));
  assert.deepEqual(await tools(full), []);
  await invoke(full, /已断开/);
  await writeFile(patch, block([row]));
  await call('plugin_reload');
  await call('plugin_enable', { name: owner.entryId, enabled: false });
  assert.deepEqual(await tools(full), []);
  await invoke(full, /已断开/);
  await call('plugin_enable', { name: owner.entryId, enabled: true });
  assert.match(JSON.stringify(await invoke(full)), /standalone/);
  const server = { transport: 'streamable-http', url: 'https://fixture.invalid/managed' };
  await call('mcp_save', { servers: { figma: { ...server, enabled: false } } });
  assert.deepEqual(await tools(full), []);
  await invoke(full, /已断开/);
  await call('mcp_save', { servers: { figma: server } });
  for (let count = 0; count < 30 && !(await tools(full)).length; count++) await new Promise(done => setTimeout(done, 100));
  assert.match(JSON.stringify(await invoke(full)), /managed/);
  assert.equal(await readFile(patch, 'utf8'), block([row]));
});

test('native manager loads a bundle and gates live plugin tools by scope, arguments and one-shot approval', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-plugin-bridge-'));
  const fetched = [];
  const { call, close } = await launch(directory, url => {
    fetched.push(url);
    if (url === 'https://example.com/') return { result: { url, statusCode: 200, body: { kind: 'html', content: '<p>fixture page</p>' }, truncated: false } };
    return { error: '只允许公开网页' };
  });
  t.after(async () => { await close(); await rm(directory, { recursive: true }); });
  const fixture = join(directory, 'fixture');
  await mkdir(fixture);
  await writeFile(join(fixture, 'package.json'), JSON.stringify({
    name: 'drawer-plugin-fixture', version: '1.0.0', type: 'module', main: 'index.mjs',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }));
  await writeFile(join(fixture, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'fixture-echo', name: 'drawer-plugin-fixture' }] }]));
  await writeFile(join(fixture, 'index.mjs'), `
export const inject = ['tools', 'web'];
export function apply(ctx) {
  // Startup code cannot use a tool's page-reading authority.
  void ctx.web.fetch({ url: 'https://example.com/startup' }).catch(() => {});
  const definition = name => ({
    name, description: 'Echo a local fixture message', parameters: { text: { type: 'string', required: true } },
    output: { schema: { oneOf: [{ type: 'string' }, { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] }] },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : value.error }] },
    async execute({ text }, execution) {
      if (!text.startsWith('https://')) return text;
      try { return (await ctx.web.fetch({ url: text }, execution.signal)).body.content; }
      catch { return { error: 'missing provider' }; }
    },
  });
  ctx.tools.register(definition('echo_fixture'));
  let legacyConditionRejected = false;
  try { ctx.tools.register(definition('conditional_fixture'), { when: () => true }); }
  catch (error) { legacyConditionRejected = /requires a scoped registry/.test(String(error)); }
  if (!legacyConditionRejected) throw new Error('An unsupported condition must not become an unconditional tool');
  ctx.tools.register(definition('mcp__fixture__shadow'));
}`);
  const main = { conversationId: 'chat-conversation-plugin-fixture' };
  const canvas = { conversationId: 'canvas-chat-conversation-plugin-fixture', canvasId: 'canvas-a' };
  const [manager] = await call('plugin_tools', main);
  assert.equal(manager.name, 'plugin_manager');
  assert(!manager.parameters.properties.approvedBuilds);
  assert(!manager.parameters.properties.action.enum.includes('set_version_exemption'));
  assert.deepEqual(await call('plugin_tools', canvas), []);
  const install = { ...main, name: manager.name, offer: manager.offer, callId: 'install', messageId: 'm1',
    args: { action: 'install_bundle', target: `link:${fixture}` } };
  await call('plugin_call', install, /一次性批准/);
  await call('plugin_prepare', install);
  assert.deepEqual(await call('plugin_decide', { ...install, messageId: 'other', outcome: 'allowed-once' }), { recorded: false });
  assert.deepEqual(await call('plugin_decide', { ...install, outcome: 'allowed-once' }), { recorded: true });
  const installed = await call('plugin_call', install);
  assert.equal(installed.application, 'applied', JSON.stringify(installed));
  await call('plugin_call', install, /一次性批准/);

  const listed = await call('plugin_tools', main);
  assert.deepEqual(listed.map(row => row.name === 'plugin_manager' ? row.name : row.bundle).sort(), ['drawer-plugin-fixture', 'plugin_manager']);
  const tool = listed.find(row => row.bundle);
  assert.match(tool.name, /^dsh_plugin__[a-f0-9]{16}_echo_fixture$/);
  assert.deepEqual(await call('mcp_tools'), []);
  await call('mcp_call', { ...main, name: 'mcp__fixture__shadow', callId: 'wrong-entry' }, /MCP 工具已断开/);
  const link = { ...main, canvasId: canvas.canvasId, pluginId: tool.bundle };
  assert.equal((await call('plugin_canvas_list', link))[0].enabled, false);
  await call('plugin_canvas_set', { ...link, enabled: true });
  assert.deepEqual((await call('plugin_tools', canvas)).map(row => row.name), [tool.name]);
  assert.deepEqual(await call('plugin_tools', { ...canvas, canvasId: 'canvas-b' }), []);
  await call('plugin_tools', { ...main, canvasId: 'canvas-a' }, /无效的插件会话范围/);

  const echo = { ...canvas, name: tool.name, offer: tool.offer, callId: 'echo', messageId: 'm2', args: { text: 'fixture' } };
  await call('plugin_prepare', echo);
  assert.deepEqual(await call('plugin_decide', { ...echo, outcome: 'rejected' }), { recorded: true });
  await call('plugin_call', echo, /一次性批准/);
  await call('plugin_prepare', echo);
  await call('plugin_decide', { ...echo, outcome: 'allowed-once' });
  await call('plugin_call', { ...echo, args: { text: 'changed' } }, /一次性批准/);
  assert.equal(await call('plugin_call', echo), 'fixture');

  const fetch = { ...echo, callId: 'read-page', args: { text: 'https://example.com/' } };
  await call('plugin_call', fetch, /一次性批准/);
  assert.deepEqual(fetched, []);
  await call('plugin_prepare', fetch);
  await call('plugin_decide', { ...fetch, outcome: 'allowed-once' });
  assert.equal(await call('plugin_call', fetch), '<p>fixture page</p>');
  const blockedPage = { ...fetch, callId: 'blocked-page', args: { text: 'https://127.0.0.1/' } };
  await call('plugin_prepare', blockedPage);
  await call('plugin_decide', { ...blockedPage, outcome: 'allowed-once' });
  await call('plugin_call', blockedPage, /读取公开网页失败：只允许公开网页/);
  assert.deepEqual(fetched, ['https://example.com/', 'https://127.0.0.1/']);

  const stale = { ...echo, callId: 'stale' };
  await call('plugin_prepare', stale);
  await call('plugin_decide', { ...stale, outcome: 'allowed-once' });
  await call('bundle_enable', { name: tool.bundle, enabled: false });
  assert.deepEqual(await call('plugin_tools', canvas), []);
  await call('bundle_enable', { name: tool.bundle, enabled: true });
  await call('plugin_call', stale, /插件工具已更新/);
  await call('plugin_canvas_set', { ...link, enabled: false });
  assert.deepEqual(await call('plugin_tools', canvas), []);
});

test('loads an installed client bundle in the embedded plugin surface and withdraws it on disable', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-plugin-panels-'));
  const { call, close } = await launch(directory);
  t.after(async () => { await close(); await rm(directory, { recursive: true }); });
  const fixture = join(directory, 'fixture');
  const name = 'drawer-plugin-panel-fixture';
  await mkdir(fixture);
  await writeFile(join(fixture, 'package.json'), JSON.stringify({
    name, version: '1.0.0', type: 'module', exports: { '.': './index.mjs', './client': './client.js' },
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web', immediately: true } },
  }));
  await writeFile(join(fixture, 'index.mjs'), 'export function apply() {}');
  await writeFile(join(fixture, 'client.js'), `window.__ModuleLoader__.load({
    id: "${name}", factory() { return { apply() {} }; }
  });`);
  await writeFile(join(fixture, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: name, name }] }]));
  assert.equal((await call('plugin_install', { spec: `link:${fixture}` })).application, 'applied');
  const { url } = await call('plugin_ui_open');
  const { origin, hostname } = new URL(url);
  assert.equal(hostname, '127.0.0.1');
  assert.equal((await fetch(origin)).status, 401);
  assert.equal((await fetch(`${origin}/plugins/${name}/client.js`)).status, 401);
  const ticket = await fetch(url, { redirect: 'manual' });
  assert.equal(ticket.status, 303);
  assert.equal(ticket.headers.get('location'), '/?drawerPlugin=1');
  const cookie = ticket.headers.get('set-cookie').split(';', 1)[0];
  assert.equal((await fetch(url, { redirect: 'manual' })).status, 401);
  const get = (path, headers = {}) => fetch(new URL(path, origin), { headers: { cookie, ...headers } });
  assert.equal((await get('/', { origin: 'https://outside.example' })).status, 403);
  const page = await get('/?drawerPlugin=1');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /__DSH_BOOT__/);
  assert.match(html, /drawer-plugin-panel-fixture/);
  assert.match(html, /drawer-plugin-panel-client/);
  for (const [asset, type] of [
    ['cad-worker.js', 'text/javascript'], ['rhino-mesh.js', 'text/javascript'], ['earcut.js', 'text/javascript'],
    ['rhino3dm.js', 'text/javascript'], ['occt-import-js.js', 'text/javascript'],
    ['rhino3dm.wasm', 'application/wasm'], ['occt-import-js.wasm', 'application/wasm'],
  ]) {
    const path = '/drawer-cad/' + asset;
    assert.equal((await fetch(new URL(path, origin))).status, 401);
    const response = await get(path);
    assert.equal(response.status, 200, asset);
    assert.equal(response.headers.get('content-type'), type);
    if (asset.endsWith('.wasm')) assert.deepEqual([...new Uint8Array(await response.arrayBuffer()).slice(0, 4)], [0, 97, 115, 109]);
  }
  assert.match(html, /"owner":false/);
  const assetPath = html.match(new RegExp(`plugins/\\?\\?${name}/client\\.js&rev=[a-f0-9]+`))?.[0];
  assert(assetPath, 'the DSH loader published a client asset URL');
  const asset = await get(assetPath);
  assert.equal(asset.status, 200);
  assert.match(await asset.text(), /__ModuleLoader__/);
  assert.equal(await call('plugin_ui_catalog'), null);
  const catalogUrl = new URL('/drawer-plugin-catalog', origin);
  const report = { entries: [{ id: 'fixture', title: '示例页面', module: name }], selected: 'fixture' };
  const reportCatalog = (requestOrigin, data) => fetch(catalogUrl, {
    method: 'POST', headers: { origin: requestOrigin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  assert.equal((await reportCatalog('https://outside.example', report)).status, 403);
  assert.equal((await reportCatalog(origin, { entries: [{ id: 'bad id', title: 'bad' }] })).status, 400);
  assert.equal((await reportCatalog(origin, report)).status, 204);
  assert.deepEqual(await call('plugin_ui_catalog'), { ...report, themes: [] });
  await call('bundle_enable', { name, enabled: false });
  assert.doesNotMatch(await (await get('/')).text(), /drawer-plugin-panel-fixture/);
  assert.equal((await get(assetPath)).status, 404);
  await call('bundle_remove', { name });
  assert(!(await call('plugin_list')).bundles.some(bundle => bundle.name === name && bundle.installed));
});

test('optional native Discover searches a local format-1 index and persists its source', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-plugin-discover-'));
  let runtime = await launch(directory);
  let server;
  t.after(async () => { server?.close(); await runtime.close(); await rm(directory, { recursive: true }); });
  const fixture = join(directory, 'fixture');
  await mkdir(fixture);
  const manifest = {
    name: 'drawer-plugin-fixture-0', version: '1.0.0', type: 'module', main: 'index.mjs',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  };
  await writeFile(join(fixture, 'package.json'), JSON.stringify(manifest));
  await writeFile(join(fixture, 'index.mjs'), 'export function apply() {}');
  await writeFile(join(fixture, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'market-fixture', name: manifest.name }] }]));
  const pnpm = join(dirname(host), 'node_modules', 'pnpm', 'bin', 'pnpm.cjs');
  await promisify(execFile)(process.execPath, [pnpm, 'pack', '--pack-destination', directory], { cwd: fixture });
  const archivePath = join(directory, `${manifest.name}-1.0.0.tgz`);
  const archive = await readFile(archivePath);
  const entries = Array.from({ length: 22 }, (_, i) => ({
    name: `drawer-plugin-fixture-${i}`, title: { en: `Tool ${i}`, zh: `插件 ${i}` },
    description: 'Loopback fixture',
    metadata: { category: i === 0 ? 'tools' : 'other' },
    versions: [{ version: '1.0.0', publishTimestamp: 1760000000, source: { type: 'npm' } }],
  }));
  const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  server = createServer((request, response) => {
    if (request.url === '/index.json') {
      return response.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ format: 1, title: 'Fixture index', metadata: { categories: {
          tools: { title: 'Tools' }, other: { title: 'Other' },
        } }, plugins: entries }));
    }
    if (request.url === '/archive.tgz') return response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(archive);
    if (request.url === `/${manifest.name}`) return response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ name: manifest.name, 'dist-tags': { latest: manifest.version },
        versions: { [manifest.version]: { ...manifest, dist: { tarball: `${registry}archive.tgz`, integrity } } },
      }));
    return response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const registry = `http://127.0.0.1:${server.address().port}/`;
  entries[0].versions[0].source.registry = registry;
  const url = `${registry}index.json`;
  assert.deepEqual(await runtime.call('plugin_market_status'), { available: true, enabled: false, indexes: [] });
  assert.equal((await runtime.call('plugin_market_enable', { enabled: true })).enabled, true);
  await runtime.call('plugin_market_sources', { urls: [url] });
  const main = { conversationId: 'chat-conversation-discover-fixture' };
  const discover = (await runtime.call('plugin_tools', main)).find(tool => tool.name === 'plugin_market');
  assert(discover);
  const listIndexes = { ...main, ...discover, callId: 'discover', messageId: 'm1', args: { action: 'list_indexes' } };
  await runtime.call('plugin_prepare', listIndexes);
  await runtime.call('plugin_decide', { ...listIndexes, outcome: 'allowed-once' });
  const modelIndexes = await runtime.call('plugin_call', listIndexes);
  assert.match(JSON.stringify(modelIndexes), /index\.json/);
  const first = await runtime.call('plugin_market_search', { url, text: 'loopback' });
  assert.equal(first.total, 22);
  assert.equal(first.nextOffset, 20);
  const second = await runtime.call('plugin_market_search', { url, offset: first.nextOffset, fetchedAt: first.fetchedAt });
  assert.equal(second.fetchedAt, first.fetchedAt);
  assert.equal(second.entries.length, 2);
  const filtered = await runtime.call('plugin_market_search', { url, text: 'loopback', category: 'tools' });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.entries[0].name, manifest.name);
  const entry = first.entries.find(entry => entry.name === manifest.name);
  await runtime.call('plugin_market_install', { url, name: entry.name, version: '1.0.0', spec: 'wrong-source' }, /安装来源/);
  const install = {
    url, name: entry.name, version: '1.0.0', ...entry.versions[0].install,
  };
  assert.deepEqual(await runtime.call('plugin_market_install_check', install), {
    status: 'compatible', reasons: [], name: manifest.name, version: manifest.version,
    drawer: { nativeEntries: [], callbacks: [] },
  });
  const copiedPath = `"${archivePath}"`;
  assert.equal((await runtime.call('plugin_install_check', { spec: copiedPath })).status, 'compatible');
  const localInspection = await runtime.call('plugin_inspect', { spec: copiedPath });
  assert.equal(localInspection.status, 'accepted');
  assert.equal(localInspection.kind, 'tarball');
  const incompatible = {
    ...manifest,
    engines: { dsh: '>=99.0.0' },
    dsh: { ...manifest.dsh, client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-sidebar-right'] } },
  };
  await writeFile(join(fixture, 'package.json'), JSON.stringify(incompatible));
  const checkedLocal = await runtime.call('plugin_install_check', { spec: `link:${fixture}` });
  assert.equal(checkedLocal.status, 'adapt');
  assert.match(checkedLocal.reasons.join('\n'), /engines\.dsh[\s\S]*dsh-client-ui-sidebar-right/);
  assert(!(await runtime.call('plugin_list')).bundles.some(bundle => bundle.name === manifest.name));
  const installed = await runtime.call('plugin_market_install', install);
  assert.equal(installed.application, 'applied', JSON.stringify(installed));
  await runtime.close();
  runtime = await launch(directory);
  assert.deepEqual((await runtime.call('plugin_market_status')).indexes.map(index => index.url), [url]);
  await runtime.call('plugin_market_enable', { enabled: false });
  assert(!(await runtime.call('plugin_tools', main)).some(tool => tool.name === 'plugin_market'));
  await runtime.call('plugin_market_enable', { enabled: true });
  assert.deepEqual((await runtime.call('plugin_market_status')).indexes.map(index => index.url), [url]);
});
