import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const runtime = process.env.DRAWER_HARNESS_RUNTIME ? pathToFileURL(join(process.env.DRAWER_HARNESS_RUNTIME, '/')) : new URL('../../src-tauri/resources/chat-harness/runtime/', import.meta.url);
const supported = process.platform === 'win32' && process.arch === 'x64';

// Exercise the packaged local host, not the source tree. An older sidecar can
// start successfully but reject the private frame even in an empty session.
test('release profile accepts idle workspace and permission changes only for valid owners',
  { skip: !supported, timeout: 25_000 }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'harness-rebind-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const frame = { operation: 'revoke_authoring_jobs', accountId: 'a'.repeat(64), conversationId: 'idle' };
    const input = [{ ...frame, id: 'initial' }, { ...frame, id: 'invalid', accountId: '' },
      { ...frame, id: 'repeat' }].map(value => JSON.stringify(value) + '\n').join('');
    const output = execFileSync(fileURLToPath(new URL('node.exe', runtime)),
      [fileURLToPath(new URL('features-host.mjs', runtime)), home],
      { cwd: home, input, encoding: 'utf8', windowsHide: true, timeout: 15_000 });
    const replies = output.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(replies.length, 3);
    const byId = new Map(replies.map(reply => [reply.id, reply]));
    for (const id of ['initial', 'repeat']) {
      assert.equal(byId.get(id)?.result?.revoked, true, 'Packaged host cannot revoke the previous command scope');
      assert.equal(Object.hasOwn(byId.get(id), 'error'), false);
    }
    assert.ok(byId.get('invalid')?.error);
    assert.notEqual(byId.get('invalid')?.result?.revoked, true);
  });

function launch(requestId, context, sessionId) {
  const executable = fileURLToPath(new URL('node.exe', runtime));
  const script = fileURLToPath(new URL('worker.mjs', runtime));
  const worker = spawn(executable, [script], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let errors = '';
  worker.stderr.on('data', chunk => { errors += chunk; });
  context.after(() => worker.kill());
  const lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
  const send = frame => worker.stdin.write(`${JSON.stringify({ ...frame, requestId })}\n`);
  const receive = async () => {
    const line = await lines.next();
    assert.equal(line.done, false, errors || 'Worker closed before its reply');
    return JSON.parse(line.value);
  };
  send({
    type: 'start', sessionId,
    messages: [{ role: 'system', content: '保留参考图。' }, { role: 'user', content: '继续调整。' }],
    tools: [{ type: 'function', function: { name: 'generate_image', description: '生成图片', parameters: { type: 'object' } } }],
  });
  return { send, receive };
}

test('Harness accepts existing conversations, preserves provider results, and isolates cancellation', {
  skip: !supported,
  timeout: 15_000,
}, async context => {
  const stopped = launch('harness-test-stop', context, 'chat-conversation-existing');
  const finished = launch('harness-test-finish', context, 'harness-chat-conversation-existing');
  assert.deepEqual(await stopped.receive(), { type: 'provider', requestId: 'harness-test-stop' });
  assert.deepEqual(await finished.receive(), { type: 'provider', requestId: 'harness-test-finish' });
  stopped.send({ type: 'cancel' });
  assert.deepEqual(await stopped.receive(), { type: 'done', requestId: 'harness-test-stop', cancelled: true });
  const result = {
    requestId: 'harness-test-finish',
    content: '可继续查看设计方案。',
    reasoning: '保持参考图。',
    toolCalls: [{ id: 'image-call', name: 'generate_image', arguments: '{"prompt":"参考图"}' }],
    finishReason: 'tool_calls',
    usage: { total_tokens: 25 },
  };
  finished.send({ type: 'result', result });
  assert.deepEqual(await finished.receive(), { type: 'done', requestId: 'harness-test-finish', cancelled: false, result });
});

function localTool(tool, args, root, sandboxMode = 'danger-full-access') {
  const executable = fileURLToPath(new URL('node.exe', runtime));
  const script = fileURLToPath(new URL('local-tools.mjs', runtime));
  return new Promise((resolve, reject) => {
    const worker = spawn(executable, [script], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { worker.kill(); reject(new Error('Tool did not return')); }, 20_000);
    let errors = '';
    worker.stderr.on('data', chunk => { errors += chunk; });
    worker.on('error', error => { clearTimeout(timer); reject(error); });
    worker.on('exit', code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(errors || `Tool exited with code ${code}`));
    });
    const lines = createInterface({ input: worker.stdout });
    lines.once('line', line => {
      try { resolve(JSON.parse(line)); } catch (error) { reject(error); }
      worker.stdin.end();
    });
    worker.stdin.write(`${JSON.stringify({ type: 'start', tool, root, sandboxMode, args })}\n`);
  });
}

test('a local deadline with a terminal DSH exit receipt preserves output and reports a stopped process', { skip: !supported }, async context => {
  const root = await mkdtemp(join(tmpdir(), 'harness-timeout-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const { result } = await localTool('local_project', {
    operation: 'run', command: "Write-Output 'started'; Start-Sleep -Seconds 12", timeoutMs: 3000,
  }, root);
  assert.equal(result.timedOut, true);
  assert.equal(result.executionConfirmedStopped, true);
  assert(Number.isInteger(result.exitCode));
  assert.match(result.stdout, /started/);
});

test('Harness creates a local project folder, writes and reads code and executes a local command', { skip: !supported, timeout: 35_000 }, async context => {
  const root = await mkdtemp(join(tmpdir(), 'inspiration-harness-test-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const run = args => localTool('local_project', args, root);
  const folder = await run({ operation: 'mkdir', path: 'demo' });
  assert.deepEqual(folder, { result: { path: 'demo', created: true } });
  const source = { operation: 'write', path: 'demo/hello.ps1', content: "Write-Output 'Harness project test'" };
  assert.equal((await run(source)).result?.operation, 'create');
  const read = await run({ operation: 'read', path: source.path });
  assert.equal(read.result?.content, source.content);
  assert.equal((await run({ ...source, version: read.result.version, content: "Write-Output 'Updated project test'" })).result?.operation, 'update');
  const largePath = join(root, 'large.txt');
  const content = 'a'.repeat(127_999) + '参考图'.repeat(10_000);
  const written = await run({ operation: 'write', path: largePath, content });
  assert.equal(written.result?.operation, 'create', JSON.stringify(written));
  const first = (await run({ operation: 'read', path: largePath })).result;
  const second = (await run({ operation: 'read', path: largePath, offset: first.nextOffset, version: first.version })).result;
  assert.equal(first.content + second.content, content);
  const replaced = await run({ operation: 'replace', path: largePath, version: first.version, oldText: 'a参考图', newText: 'b参考图' });
  assert.equal(replaced.result?.operation, 'update', JSON.stringify(replaced));
  const blocked = await localTool('local_project', { operation: 'write', path: join(root, 'readonly.txt'), content: 'not written' }, root, 'read-only');
  assert.match(blocked.error, /read-only/);
  const shell = await run({ operation: 'run', path: 'demo', command: '. .\\hello.ps1' });
  assert.equal(shell.result?.exitCode, 0, JSON.stringify(shell));
  assert.match(shell.result.stdout, /Updated project test/);
});

test('Harness discovers applications through the bundled DeepSeek Windows provider', { skip: !supported, timeout: 25_000 }, async context => {
  const helper = new URL('cua/dsh-cua-windows.exe', runtime);
  if (!await access(helper).then(() => true, () => false)) return context.skip('The Windows computer helper was not built');
  const response = await localTool('desktop_control', { operation: 'list_apps' });
  assert(Array.isArray(response.result?.apps), JSON.stringify(response));
});

async function launchCapabilities(context, directory, scratch) {
  const executable = fileURLToPath(new URL('node.exe', runtime));
  const entry = fileURLToPath(new URL('capabilities.mjs', runtime));
  const child = spawn(executable, ['--expose-internals', entry, directory], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, DSH_HOME: directory,
      ...(scratch && { TEMP: scratch, TMP: scratch, TMPDIR: scratch }) },
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  context.after(async () => {
    child.stdin.end();
    if (child.exitCode === null) {
      const forceStop = setTimeout(() => child.kill(), 5000);
      await new Promise(resolve => child.once('exit', resolve));
      clearTimeout(forceStop);
    }
    await rm(directory, { recursive: true, force: true });
  });
  const messages = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let index = 0;
  return {
    executable,
    call: async (operation, fields = {}) => {
      const id = String(++index);
      child.stdin.write(`${JSON.stringify({ id, operation, ...fields })}\n`);
      const line = await messages.next();
      assert(!line.done, errors);
      const reply = JSON.parse(line.value);
      assert.equal(reply.id, id);
      assert(!reply.error, `${reply.error || ''}\n${errors}`);
      return reply.result;
    },
  };
}

test('bundled KeyShot can be discovered, removed and restored without any global Python setup', { skip: !supported, timeout: 75_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-keyshot-'));
  const { call } = await launchCapabilities(context, directory);
  assert.equal(await call('mcp_keyshot_status'), true);
  const { keyshot } = await call('mcp_config');
  assert.equal(keyshot.transport, 'stdio');
  assert.equal(keyshot.command, fileURLToPath(new URL('primary-runtime/dependencies/python/python.exe', runtime)));
  const scripts = join(directory, 'Scripts');
  await mkdir(scripts);
  const localName = 'MCP Files.py';
  const local = await readFile(new URL('ks/keyshotmcp/addin/' + localName, runtime))
    .catch(error => { if (error.code !== 'ENOENT') throw error; });
  const installed = await call('mcp_keyshot_scripts', { directory: scripts });
  assert.equal(installed.copied, local ? 3 : 2);
  assert.equal(installed.localScript, local ? true : undefined);
  if (local) assert.deepEqual(await readFile(join(scripts, localName)), local);
  const probe = await call('mcp_probe', { name: 'keyshot' });
  assert.equal(probe.ok, true);
  assert(probe.toolNames.includes('keyshot_status') && probe.toolNames.includes('get_scene_info'));
  assert(!(await call('mcp_tools', { referenceOnly: true })).some(tool => tool.name.startsWith('mcp__keyshot__')));
  // IPC object key order can change on the trip through Rust.
  await call('mcp_entry', { name: 'keyshot', expected: Object.fromEntries(Object.entries(keyshot).reverse()), entry: null });
  assert.equal((await call('mcp_config')).keyshot, undefined);
  const args = { name: 'keyshot', preset: 'keyshot' };
  const restored = await call('mcp_connect', { args });
  assert.equal(restored.added, true);
  assert.equal(restored.connected, true);
  assert.equal(restored.toolCount, probe.toolNames.length);
  assert.equal((await call('mcp_connect', { args })).added, false);
  assert.deepEqual((await call('mcp_config')).keyshot, keyshot);
});

test('official Harness opens a persistent Windows terminal and applies MCP changes to the live tool catalog', { skip: !supported, timeout: 45_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-harness-extensions-'));
  const { executable, call } = await launchCapabilities(context, directory);
  const server = join(directory, 'fixture.mjs');
  await writeFile(server, `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  const result = req.method === 'initialize' ? { protocolVersion: req.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : req.method === 'tools/list' ? { tools: [{ name: 'greet', description: 'Greet the fixture', inputSchema: { type: 'object' } }] }
    : { content: [{ type: 'text', text: 'hello from MCP' }] };
  console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
});`);
  const plugins = await call('plugin_list');
  assert(plugins.plugins.some(plugin => plugin.entryId.endsWith(':hmr') && plugin.fiberPhase === 'active'));
  await call('mcp_save', { servers: { fixture: { transport: 'stdio', command: executable, args: [server], cwd: directory } } });
  let tool;
  for (let step = 0; step < 20 && !tool; step++) {
    tool = (await call('mcp_tools')).find(item => item.name === 'mcp__fixture__greet');
    if (!tool) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert(tool, JSON.stringify(await call('mcp_list')));
  const result = await call('mcp_call', { conversationId: 'fixture', callId: 'hello', name: tool.name, args: {} });
  assert.equal(result.content[0].text, 'hello from MCP');
  await call('mcp_save', { servers: {} });
  assert.deepEqual(await call('mcp_tools'), []);

  const http = createServer(async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(405).end(); return; }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks));
    if (rpc.id === undefined) { response.writeHead(202).end(); return; }
    const result = rpc.method === 'initialize' ? { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'http-fixture', version: '1' } }
      : rpc.method === 'tools/list' ? { tools: [{ name: 'status', inputSchema: { type: 'object' } }] }
      : { content: [{ type: 'text', text: 'HTTP connected' }] };
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  context.after(() => http.close());
  await call('mcp_save', { servers: { network: { transport: 'streamable-http', url: `http://127.0.0.1:${http.address().port}/mcp` } } });
  let httpTool;
  for (let step = 0; step < 20 && !httpTool; step++) {
    httpTool = (await call('mcp_tools')).find(item => item.name === 'mcp__network__status');
    if (!httpTool) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert(httpTool, JSON.stringify(await call('mcp_list')));
  const httpResult = await call('mcp_call', { conversationId: 'fixture', callId: 'http', name: httpTool.name, args: {} });
  assert.equal(httpResult.content[0].text, 'HTTP connected');
  await call('mcp_save', { servers: {} });

  const terminal = { conversationId: 'fixture', terminalId: 'f61d55ef-2260-4f29-be3b-725f3bdc4e67' };
  await call('terminal_open', { ...terminal, root: directory });
  let output = '';
  async function collect(until) {
    for (let step = 0; step < 45 && !until.test(output); step++) {
      const chunk = (await call('terminal_poll', terminal)).text;
      output += chunk;
      if (chunk.includes('\u001b[c')) await call('terminal_write', { ...terminal, text: '\u001b[?1;2c' });
      if (chunk.includes('\u001b[6n')) await call('terminal_write', { ...terminal, text: '\u001b[1;1R' });
      if (!until.test(output)) await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  await collect(/PS [^>]+>/);
  await call('terminal_write', { ...terminal, text: "$drawerFixture = 'kept'\r" });
  await call('terminal_write', { ...terminal, text: "Write-Output ('STATE-' + $drawerFixture)\r" });
  await collect(/STATE-kept/);
  await call('terminal_close', terminal);
  assert.match(output, /STATE-kept/);
});

test('model terminal retains state and uses the DSH workspace boundary', { skip: !supported, timeout: 60_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-model-terminal-'));
  const root = join(directory, 'project');
  const scratch = join(directory, 'private-temp');
  // Like the desktop's PrivateScratch, give the current user explicit control only
  // of these new test folders. A redirected TEMP may inherit Modify access only.
  await mkdir(root);
  await mkdir(scratch);
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference='Stop'
    $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
    foreach ($p in $env:TEST_PROJECT, $env:TEST_SCRATCH) {
      $folder=[System.IO.DirectoryInfo]::new($p)
      $acl=$folder.GetAccessControl()
      $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
      $folder.SetAccessControl($acl)
    }`], { windowsHide: true, env: { ...process.env, TEST_PROJECT: root, TEST_SCRATCH: scratch } });
  const { call } = await launchCapabilities(context, directory, scratch);
  const terminal = { conversationId: 'fixture-model-terminal', terminalId: 'f61d55ef-2260-4f29-be3b-725f3bdc4e67',
    root, sandboxMode: 'workspace-write' };
  const outside = join(directory, 'outside-scope.txt').replaceAll("'", "''");
  const startup = "$drawerFixture = 'kept'; Write-Output ('READY-' + $drawerFixture)";
  await call('model_terminal_start', { ...terminal, command: startup });
  let output = '';
  const collect = async until => {
    for (let step = 0; step < 80 && !until.test(output); step++) {
      const receipt = await call('model_terminal_read', terminal);
      output = receipt.text || '';
      if (receipt.busy && until.test(output)) output = '';
      if (!until.test(output) && receipt.closed) break;
      if (!until.test(output)) await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  try {
    await collect(/READY-kept/);
    assert.match(output, /READY-kept/);
    await call('model_terminal_send', { ...terminal, text: "Set-Content -LiteralPath 'in-scope.txt' -Value 'ok' -ErrorAction Stop; Write-Output ('STATE-' + $drawerFixture)\r" });
    await collect(/STATE-kept/);
    assert.match(output, /STATE-kept/);
    await access(join(root, 'in-scope.txt'));
    await call('model_terminal_send', { ...terminal, text: `try { [IO.File]::WriteAllText('${outside}','unexpected'); Write-Output ('OUTSIDE-'+'WRITTEN') } catch { Write-Output ('OUTSIDE-'+'DENIED') }\r` });
    await collect(/OUTSIDE-(DENIED|WRITTEN)/);
    assert.match(output, /OUTSIDE-DENIED/);
    await assert.rejects(access(join(directory, 'outside-scope.txt')), { code: 'ENOENT' });
  } finally {
    await call('model_terminal_stop', terminal);
  }
});

test('the official plugin manager loads and disables a local bundle without restarting', { skip: !supported, timeout: 60_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-harness-plugin-'));
  const { call } = await launchCapabilities(context, directory);
  const fixture = join(directory, 'fixture');
  await mkdir(fixture);
  await writeFile(join(fixture, 'package.json'), JSON.stringify({ name: 'drawer-test-bundle', version: '1.0.0', type: 'module', main: 'index.mjs', dsh: { bundle: { patch: './cordis.patch.yml' } } }));
  await writeFile(join(fixture, 'index.mjs'), 'export function apply() {}');
  await writeFile(join(fixture, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'drawer-test-plugin', name: 'drawer-test-bundle' }] }]));
  const result = await call('plugin_install', { spec: `link:${fixture}` });
  assert.equal(result.application, 'applied', JSON.stringify(result));
  const enabled = await call('plugin_list');
  assert(enabled.plugins.some(plugin => plugin.entryId.endsWith(':drawer-test-plugin') && plugin.fiberPhase === 'active'), JSON.stringify({ entries: enabled.plugins.map(({ entryId, fiberPhase }) => ({ entryId, fiberPhase })), bundle: enabled.bundles.find(bundle => bundle.name === 'drawer-test-bundle') }));
  await call('bundle_enable', { name: 'drawer-test-bundle', enabled: false });
  const disabled = await call('plugin_list');
  assert(!disabled.plugins.some(plugin => plugin.entryId.endsWith(':drawer-test-plugin') && plugin.fiberPhase === 'active'));
});

test('the release profile enables both bundled plugins from its local runtime', { skip: !supported, timeout: 30_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-bundled-plugins-'));
  const { call } = await launchCapabilities(context, directory);
  const { bundles, plugins } = await call('plugin_list');
  for (const [name, version, entry] of [
    ['@kadaliao/dsh-images', '0.9.1', 'images'],
    ['@philomelcc/dsh-ui-design', '0.3.8', 'ui-design'],
  ]) {
    const bundle = bundles.find(bundle => bundle.name === name);
    assert.equal(bundle?.availability, 'installation', name);
    assert.equal(bundle?.version, version);
    assert.equal(bundle?.enabled, true);
    assert(plugins.some(plugin => plugin.entryId.endsWith(':' + entry) && plugin.fiberPhase === 'active'),
      name);
  }
});
