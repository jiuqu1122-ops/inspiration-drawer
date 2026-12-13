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

test('alpha.4 managed MCP servers expose resources and images through the desktop capability protocol', { timeout: 45_000 }, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'drawer-mcp-resources-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:SystemRoot|WINDIR|PATH|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|ProgramFiles|ProgramFiles\(x86\))$/iu.test(key)));
  const child = spawn(executable, ['--expose-internals', join(runtime, 'capabilities.mjs'), profile],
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
  const run = (name, args, referenceOnly = false) => call('mcp_call', { name, args, referenceOnly, conversationId: 'demo', callId: String(sequence) });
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
