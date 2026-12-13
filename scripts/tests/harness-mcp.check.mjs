import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const runtime = process.env.DRAWER_MCP_RUNTIME;
const official = process.env.DRAWER_MCP_FILESYSTEM_SERVER;

test('actual alpha.4 MCP pipeline: immediate probe, official readback, missing executable, SDK timeout and disconnect',
  { timeout: 100_000, skip: !runtime || !official ? 'requires staged runtime and preinstalled official filesystem fixture' : false }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'drawer-mcp-pipeline-'));
    const allowed = join(root, 'allowed'); await mkdir(allowed);
    await writeFile(join(allowed, 'marker.txt'), 'alpha4-official-mcp-readback-marker');
    const executable = join(resolve(runtime), 'node.exe');
    const profile = join(root, 'profile'); await mkdir(profile);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(?:SystemRoot|WINDIR|PATH|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|ProgramFiles|ProgramFiles\(x86\))$/iu.test(key)));
    env.DSH_HOME = profile;
    const child = spawn(executable, ['--expose-internals', join(resolve(runtime), 'capabilities.mjs'), profile],
      { env, cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const exited = once(child, 'exit');
    child.stderr.resume(); // Never print configured child output or environment values.
    let sequence = 0;
    const pending = new Map();
    createInterface({ input: child.stdout }).on('line', line => {
      let frame; try { frame = JSON.parse(line); } catch { return; }
      const entry = pending.get(frame.id); if (!entry) return;
      pending.delete(frame.id); clearTimeout(entry.timer); entry.resolve(frame);
    });
    const rpc = (operation, fields = {}) => new Promise((resolve, reject) => {
      const id = String(++sequence);
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP fixture RPC timeout: ${operation}`)); }, 35_000);
      pending.set(id, { timer, resolve });
      child.stdin.write(JSON.stringify({ id, operation, ...fields }) + '\n');
    });
    const call = async (operation, fields) => {
      const frame = await rpc(operation, fields); assert.equal(frame.error, undefined); return frame.result;
    };
    t.after(async () => {
      child.stdin.end();
      const kill = setTimeout(() => child.kill(), 8_000);
      await exited; clearTimeout(kill);
      for (const entry of pending.values()) clearTimeout(entry.timer);
      assert.equal(dirname(root), resolve(tmpdir())); assert.match(root, /drawer-mcp-pipeline-/u);
      await rm(root, { recursive: true });
    });
    const toolsFor = async name => {
      for (let count = 0; count < 80; count++) {
        const tools = (await call('mcp_tools')).filter(tool => tool.name.startsWith(`mcp__${name}__`));
        if (tools.length) return tools;
        await delay(100);
      }
      assert.fail(`MCP fixture ${name} failed to register tools`);
    };
    await call('mcp_entry', { name: 'official', expected: null,
      entry: { transport: 'stdio', command: executable, args: [resolve(official), '--read-only', '--confine-roots', allowed], cwd: root } });
    const probe = await call('mcp_probe', { name: 'official' });
    assert.equal(probe.ok, true, JSON.stringify(probe));
    const tools = await toolsFor('official');
    assert(!tools.some(tool => /__(?:write_file|edit_file|delete_file)$/u.test(tool.name)));
    const reader = tools.find(tool => /__(?:read_text_file|read_file)$/u.test(tool.name)); assert(reader);
    assert(JSON.stringify(await call('mcp_call', { name: reader.name, conversationId: 'mcp-fixture', callId: 'official-read', args: { path: join(allowed, 'marker.txt') } }))
      .includes('alpha4-official-mcp-readback-marker'));
    const immediate = { conversationId: 'mcp-fixture', callId: 'cancel-before-dispatch' };
    child.stdin.cork();
    const queued = rpc('mcp_call', { ...immediate, name: reader.name, args: { path: join(allowed, 'marker.txt') } });
    const stop = rpc('mcp_cancel', immediate);
    child.stdin.uncork();
    const [stopped, acknowledged] = await Promise.all([queued, stop]);
    assert.equal(acknowledged.error, undefined);
    assert.equal(stopped.code, 'MCP_CANCELLED');
    assert.equal(stopped.outcome, 'not_dispatched');
    const discovery = await call('mcp_tools', { referenceOnly: true, includeDiagnostics: true });
    assert(discovery.restrictedToolCount > 0); assert(!discovery.tools.some(tool => tool.name.startsWith('mcp__official__')));
    await call('mcp_entry', { name: 'missing', expected: null,
      entry: { transport: 'stdio', command: join(root, 'missing-executable.exe'), cwd: root, args: ['private-token-argument'], env: { TOKEN: 'private-env-value' } } });
    const failed = await call('mcp_probe', { name: 'missing' });
    assert.equal(failed.ok, false); assert.equal(failed.code, 'MCP_COMMAND_NOT_FOUND');
    assert(!JSON.stringify(failed).includes('private-'));
    assert.equal((await call('mcp_list')).find(server => server.name === 'missing').diagnostic.code, 'MCP_COMMAND_NOT_FOUND');

    const fixture = join(root, 'server.mjs');
    await writeFile(fixture, `import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const reply=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line); appendFileSync(process.argv[2]+'.wire',String(r.method)+'\\n'); if(r.id===undefined)return;
if(r.method==='server/discover')reply(r.id,{supportedVersions:['2026-07-28'],capabilities:{tools:{}},_meta:{'io.modelcontextprotocol/serverInfo':{name:'isolated-diagnostic-fixture',version:'1'}}});
else if(r.method==='initialize')reply(r.id,{protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'isolated-diagnostic-fixture',version:'1'}});
else if(r.method==='tools/list')reply(r.id,{resultType:'complete',ttlMs:0,cacheScope:'private',tools:['slow','disconnect'].map(name=>({name,inputSchema:{type:'object'}}))});
else if(r.method==='tools/call'){appendFileSync(process.argv[2],r.params.name+'\\n');
if(r.params.name==='disconnect')process.exit(0);else setTimeout(()=>reply(r.id,{resultType:'complete',content:[{type:'text',text:'late receipt'}]}),1500);}
else if(r.method==='ping')reply(r.id,{});});`);
    const counter = join(root, 'counter.txt');
    await call('mcp_entry', { name: 'slow', expected: null,
      entry: { transport: 'stdio', command: executable, args: [fixture, counter], cwd: root, toolCallTimeoutMs: 80 } });
    const slowProbe = await call('mcp_probe', { name: 'slow' });
    assert.equal(slowProbe.ok, true, JSON.stringify({ ...slowProbe, methods: await readFile(counter + '.wire', 'utf8').catch(() => 'none') }));
    await toolsFor('slow');
    const timed = await rpc('mcp_call', { name: 'mcp__slow__slow', conversationId: 'mcp-fixture', callId: 'slow-once', args: {} });
    assert.equal(timed.code, 'MCP_TIMEOUT'); assert.equal(timed.outcome, 'unknown');
    assert.match(timed.error, /^NATIVE_EXECUTION_OUTCOME_UNKNOWN:/u);
    assert.equal((await readFile(counter, 'utf8')).trim(), 'slow');
    const running = rpc('mcp_call', { name: 'mcp__slow__slow', conversationId: 'mcp-fixture', callId: 'cancel-once', args: {} });
    for (let attempt = 0; attempt < 40; attempt++) {
      if ((await readFile(counter, 'utf8')).trim() === 'slow\nslow') break;
      await delay(5);
    }
    await call('mcp_cancel', { conversationId: 'mcp-fixture', callId: 'cancel-once' });
    const cancelled = await running;
    assert.equal(cancelled.outcome, 'unknown'); assert.equal(cancelled.code, 'MCP_CANCELLED');
    assert.equal((await readFile(counter, 'utf8')).trim(), 'slow\nslow');
    const closed = await rpc('mcp_call', { name: 'mcp__slow__disconnect', conversationId: 'mcp-fixture', callId: 'disconnect-once', args: {} });
    assert.equal(closed.code, 'MCP_CONNECTION_CLOSED');
    assert.equal(closed.outcome, 'unknown'); assert.match(closed.error, /^NATIVE_EXECUTION_OUTCOME_UNKNOWN:/u);
    assert.equal((await readFile(counter, 'utf8')).trim(), 'slow\nslow\ndisconnect');
    const unsent = await rpc('mcp_call', { name: 'mcp__absent__missing', conversationId: 'mcp-fixture', callId: 'not-sent', args: {} });
    assert.equal(unsent.code, 'MCP_SERVER_UNAVAILABLE'); assert.equal(unsent.outcome, 'not_dispatched');
  });
