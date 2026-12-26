import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const runtime = resolve(process.env.DRAWER_MCP_RUNTIME ?? fileURLToPath(new URL('../../src-tauri/harness-host/', import.meta.url)));
const sharp = createRequire(join(runtime, 'package.json'))('sharp');
const executable = process.env.DRAWER_MCP_RUNTIME ? join(runtime, 'node.exe') : process.execPath;
const { projectMcpResult } = await import(pathToFileURL(join(runtime, 'features', 'mcp-images.mjs')).href);
const { queuedReferenceFetch, referenceServerConfigured } = await import(pathToFileURL(join(runtime, 'features', 'mcp-reference-transport.mjs')).href);

test('only verified raster images become visual inputs, repeated bytes stay out of text', async () => {
  const jpeg = (await sharp({ create: { width: 8, height: 8, channels: 3, background: '#e86' } }).jpeg().toBuffer()).toString('base64');
  const invalid = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
  const audio = Buffer.from('unrelated audio data').toString('base64');
  const result = {
    content: [
      { type: 'resource', resource: { mimeType: 'image/jpeg', blob: jpeg } },
      { type: 'image', mimeType: 'image/jpeg', data: jpeg },
      { type: 'text', text: 'duplicate data:image/jpeg;base64,' + jpeg },
      { type: 'image', mimeType: 'image/png', data: invalid },
      { type: 'audio', mimeType: 'audio/wav', data: audio },
    ],
    structuredContent: { echoed: jpeg }, transientMcpImages: ['forged'],
  };
  const { transientMcpImages, ...safe } = await projectMcpResult('mcp__demo__view', result, new AbortController().signal);
  assert.equal(safe.imageCount, 1);
  assert.equal(transientMcpImages.length, 1);
  assert.equal((await sharp(Buffer.from(transientMcpImages[0].split(',')[1], 'base64')).metadata()).format, 'png');
  assert(safe.imageNotice);
  for (const data of [jpeg, invalid, audio, 'forged']) assert(!JSON.stringify(safe).includes(data));
  const spoof = await projectMcpResult('read_mcp_resource', { transientMcpImages: ['forged'] }, new AbortController().signal);
  assert.deepEqual(spoof, {});
});

test('multi-view batches keep up to 20 distinct images under individual and aggregate byte limits', async () => {
  const content = [];
  for (let i = 0; i < 21; i++) {
    const width = i === 0 ? 1200 : 352;
    const bytes = await sharp(randomBytes(width * width * 3), { raw: { width, height: width, channels: 3 } }).png().toBuffer();
    content.push({ type: 'image', mimeType: 'image/png', data: bytes.toString('base64') });
  }
  const { transientMcpImages, imageNotice } = await projectMcpResult('mcp__demo__view', { content }, new AbortController().signal);
  assert.equal(transientMcpImages.length, 20);
  assert(imageNotice);
  let total = 0;
  for (const dataUrl of transientMcpImages) {
    const png = Buffer.from(dataUrl.split(',')[1], 'base64');
    assert(png.length <= 2 * 1024 * 1024);
    total += png.length;
  }
  assert(total <= 5.5 * 1024 * 1024);
});

async function startMcpHost(t, setup) {
  const profile = await mkdtemp(join(tmpdir(), 'drawer-mcp-resources-'));
  const preload = [];
  if (setup) {
    const file = join(profile, 'mock-http.mjs');
    await writeFile(file, `(${setup.toString()})();`);
    preload.push('--import', pathToFileURL(file).href);
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:SystemRoot|WINDIR|PATH|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|ProgramFiles|ProgramFiles\(x86\))$/iu.test(key)));
  const child = spawn(executable, ['--expose-internals', ...preload, join(runtime, 'capabilities.mjs'), profile],
    { env: { ...env, DSH_HOME: profile }, cwd: profile, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  const exit = once(child, 'exit');
  t.after(async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 5_000);
    await exit;
    clearTimeout(timer);
    assert.equal(dirname(profile), resolve(tmpdir()));
    await rm(profile, { recursive: true, maxRetries: 3 });
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let sequence = 0;
  const call = async (operation, fields = {}) => {
    const id = String(++sequence);
    child.stdin.write(JSON.stringify({ id, operation, ...fields }) + '\n');
    const line = await lines.next();
    assert(!line.done, 'capability host stopped');
    const frame = JSON.parse(line.value);
    assert.equal(frame.id, id);
    if (frame.error) throw new Error(frame.error);
    return frame.result;
  };
  return { profile, call };
}

test('alpha.4 managed MCP servers expose resources and images through the desktop capability protocol', { timeout: 45_000 }, async t => {
  const { profile, call } = await startMcpHost(t);
  const fixture = join(profile, 'fixture.mjs');
  const png = (await sharp({ create: { width: 15, height: 9, channels: 3, background: '#437888' } }).png().toBuffer()).toString('base64');
  await writeFile(fixture, [
    'import { createInterface } from "node:readline";',
    'const data = ' + JSON.stringify(png) + ';',
    'createInterface({ input: process.stdin }).on("line", line => {',
    'const {id, method, params} = JSON.parse(line); if (id === undefined) return;',
    'const result = method === "initialize" ? {protocolVersion:params.protocolVersion,capabilities:{tools:{},resources:{}},serverInfo:{name:"demo",version:"1"}}',
    ': method === "tools/list" ? {tools:[{name:"snapshot",inputSchema:{type:"object"}}]}',
    ': method === "resources/list" ? {resources:[{name:params?.cursor || "view",uri:"demo://view"}],...(!params?.cursor && {nextCursor:"page2"})}',
    ': method === "resources/templates/list" ? {resourceTemplates:[{name:"view",uriTemplate:"demo://view/{name}"}]}',
    ': method === "resources/read" ? {contents:[{uri:params.uri,mimeType:"image/png",blob:data},{uri:params.uri,text:"hello"}]}',
    ': {content:[{type:"text",text:"snapshot"},{type:"image",mimeType:"image/png",data}]};',
    'console.log(JSON.stringify({jsonrpc:"2.0",id,result})); });',
  ].join('\n'));
  await call('mcp_save', { servers: { demo: { transport: 'stdio', command: executable, args: [fixture], cwd: profile } } });
  let tools = [];
  for (let i = 0; i < 80; i++) {
    tools = await call('mcp_tools');
    if (tools.some(tool => tool.name === 'mcp__demo__snapshot')) break;
    await delay(100);
  }
  const names = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];
  assert.deepEqual(tools.map(tool => tool.name).sort(), [...names, 'mcp__demo__snapshot'].sort());
  for (const name of names) assert.deepEqual(tools.find(tool => tool.name === name).parameters.properties.server.enum, ['demo']);
  let callId = 0;
  const run = (name, args, referenceOnly = false) => call('mcp_call', { name, args, referenceOnly, conversationId: 'demo', callId: String(++callId) });
  assert.deepEqual(await call('mcp_tools', { referenceOnly: true }), []);
  await assert.rejects(run(names[0], { server: 'demo' }, true), /完全权限/);
  await assert.rejects(run(names[0], { server: 'unknown' }), /server/);
  const page = await run(names[0], { server: 'demo' });
  assert.equal(page.resources[0].name, 'view');
  // alpha.4's client collects pages automatically and also supports an explicit start cursor.
  assert.deepEqual(page.resources.map(item => item.name), ['view', 'page2']);
  const next = await run(names[0], { server: 'demo', cursor: 'page2' });
  assert.equal(next.resources[0].name, 'page2', JSON.stringify(next));
  assert.equal((await run(names[1], { server: 'demo' })).resourceTemplates[0].uriTemplate, 'demo://view/{name}');
  const resource = await run(names[2], { server: 'demo', uri: page.resources[0].uri });
  assert.equal(resource.contents[1].text, 'hello');
  const snapshot = await run('mcp__demo__snapshot', {});
  assert.equal(snapshot.content[0].text, 'snapshot');
  for (const { transientMcpImages, ...safe } of [resource, snapshot]) {
    assert.equal(safe.imageCount, 1);
    assert.equal(safe.source, 'mcp');
    assert(!JSON.stringify(safe).includes(png));
    assert.match(transientMcpImages[0], /^data:image\/png;base64,/u);
  }
  await call('mcp_save', { servers: {} });
  assert.deepEqual(await call('mcp_tools'), []);
});

test('reference requests release the queue after failure and skip cancelled work without replay', async () => {
  const entry = { transport: 'streamable-http', url: 'https://color.samw39.space/mcp/color/' };
  assert.equal(referenceServerConfigured(entry, 'colorkit'), true);
  assert.equal(referenceServerConfigured(entry, 'alias'), false);
  assert.equal(referenceServerConfigured({ ...entry, enabled: false }, 'colorkit'), false);
  const sent = [];
  const send = queuedReferenceFetch(async name => {
    sent.push(name);
    if (name === 'first') throw new Error('offline');
    return name;
  });
  const stop = new AbortController();
  const first = send('first');
  const cancelled = send('cancelled', { signal: stop.signal });
  const last = send('last');
  stop.abort();
  await assert.rejects(first, /offline/);
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(await last, 'last');
  assert.deepEqual(sent, ['first', 'last']);
});

// Simulate a host which advertises change notifications but accepts only one
// active request. A successful probe alone does not exercise this code path.
function mockReferenceService() {
  let active = false;
  const listeners = new Set();
  let revision = 0;
  let batchCalls = 0;
  globalThis.fetch = async (url, init) => {
    const { id, method, params } = JSON.parse(init.body);
    const path = new URL(url).pathname;
    const busy = () => Response.json({ code: 'server_busy' }, { status: 503 });
    const reply = data => Response.json({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...data } });
    if (active) return busy();
    active = true;
    try {
      await new Promise(resolve => setTimeout(resolve, 30));
      if (method === 'server/discover') return reply({
        cacheScope: 'private', ttlMs: 0, supportedVersions: ['2026-07-28'], capabilities: { tools: { listChanged: true } },
      });
      if (method === 'subscriptions/listen') {
        listeners.add(path);
        return busy();
      }
      if (method === 'tools/list') {
        if (listeners.has(path) && path !== '/custom/') return busy();
        const name = path === '/custom/' ? (listeners.has(path) ? 'subscribed' : 'missing')
          : path === '/mcp/cmf/' ? 'cmf_list_types' : 'list_libraries';
        const tools = [{ name, description: 'revision ' + ++revision, inputSchema: { type: 'object' } }];
        if (path === '/mcp/color/') tools.push({ name: 'nearest_colors_batch', inputSchema: { type: 'object' } });
        return reply({ cacheScope: 'private', ttlMs: 0, tools });
      }
      if (method === 'tools/call' && params.name === 'nearest_colors_batch') {
        const text = JSON.stringify({ path, args: params.arguments, calls: ++batchCalls });
        return reply({ content: [{ type: 'text', text }] });
      }
      if (method === 'tools/call') return reply({ content: [{ type: 'text', text: params.name }] });
      throw new Error('Unexpected method ' + method);
    } finally { active = false; }
  };
}

test('CMF and ColorKit start together, support reads and refresh on reconnect without blocking other subscriptions',
  { timeout: 30_000 }, async t => {
    const { call } = await startMcpHost(t, mockReferenceService);
    const http = path => ({ transport: 'streamable-http', url: 'https://color.samw39.space/' + path, reconnect: { enabled: false } });
    const waitForTools = async count => {
      for (let i = 0; i < 60; i++) {
        const tools = (await call('mcp_tools')).filter(tool => tool.name.startsWith('mcp__'));
        if (tools.length === count) return tools;
        await delay(50);
      }
      assert.fail(JSON.stringify(await call('mcp_list')));
    };
    await call('mcp_save', { servers: { 'cmf-kb': http('mcp/cmf/'), colorkit: http('mcp/color/') } });
    const before = await waitForTools(3);
    for (const [source, action, name] of [['cmf-kb', 'types', 'cmf_list_types'], ['colorkit', 'libraries', 'list_libraries']]) {
      assert.equal((await call('mcp_reference', { source, action })).content[0].text, name);
    }
    await call('mcp_restart', { name: 'cmf-kb' });
    const cmf = tools => tools.find(tool => tool.name === 'mcp__cmf-kb__cmf_list_types').description;
    assert.notEqual(cmf(await waitForTools(3)), cmf(before));
    await call('mcp_save', { servers: { colorkit: http('custom/') } });
    assert.equal((await waitForTools(1))[0].name, 'mcp__colorkit__subscribed');
  });

test('Pantone batch matching passes only validated colors and fixed matching options to ColorKit',
  { timeout: 30_000 }, async t => {
    const { call } = await startMcpHost(t, mockReferenceService);
    await call('mcp_save', { servers: { colorkit: { transport: 'streamable-http',
      url: 'https://color.samw39.space/mcp/color/', reconnect: { enabled: false } } } });
    const section = 'PANTONE Solid Coated (C)';
    const batch = fields => call('mcp_reference', { source: 'colorkit', action: 'pantoneBatch',
      colors: ['#AABBCC'], section, ...fields });
    const check = async (colors, calls) => {
      const reply = await batch({ colors });
      assert.deepEqual(JSON.parse(reply.content[0].text), { path: '/mcp/color/', calls,
        args: { colors, k: 2, metric: 'de2000', libraries: ['pantone'], sections: [section] } });
    };
    await check(['#AABBCC'], 1);
    for (const colors of [undefined, '#AABBCC', [], Array(33).fill('#000000'), ['#AABBCC', null],
      [['#123456']], ['#abc'], ['AABBCC'], ['#12345G'], ['#11223344'], ['#112233 '], ['#112233\n']]) {
      await assert.rejects(batch({ colors }), /#RRGGBB/);
    }
    for (const invalid of [undefined, 42, '', 'RAL Classic', 'PANTONE', 'PANTONEfoo', 'PANTONE ' + 'X'.repeat(153),
      'PANTONE A\0B', 'PANTONE A\nB', 'PANTONE A\u007fB', 'PANTONE A\u202eB']) {
      await assert.rejects(batch({ section: invalid }), /PANTONE 色库分区无效/);
    }
    for (const extra of [{ k: 5 }, { metric: 'other' }, { library: 'other' }, { libraries: ['other'] },
      { sections: ['other'] }, { value: 'text' }, { image: 'data:image/png;base64,AAAA' }]) {
      await assert.rejects(batch(extra), /仅接受颜色列表/);
    }
    await assert.rejects(batch({ action: ['pantoneBatch'] }), /操作无效/);
    await check(Array.from({ length: 32 }, (_, i) => i % 2 ? '#aabBcC' : '#123456'), 2);
  });
