import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('DSH host installs a real local project callback plugin and exposes its native entry', { timeout: 35_000 }, async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'drawer-host-extension-'));
  const runtime = process.env.DSH_TEST_RUNTIME ? resolve(process.env.DSH_TEST_RUNTIME) : fileURLToPath(new URL('.', import.meta.url));
  const profile = join(temporary, 'harness');
  const plugin = join(temporary, 'plugin');
  const name = 'drawer-project-check-fixture';
  const version = '0.1.0';
  await mkdir(plugin);
  await writeFile(join(plugin, 'package.json'), JSON.stringify({ name, version, type: 'module', main: 'index.mjs', dsh: {
    bundle: { patch: './cordis.patch.yml' },
    drawer: { version: 1, observeTool: 'fixture_project_check', reviewTool: 'fixture_project_check',
      entries: [{ id: 'check-project', label: '检查测试', placement: 'sidebar', prompt: '运行当前项目测试。' }] },
  } }));
  await writeFile(join(plugin, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: name, name }] }]));
  await writeFile(join(plugin, 'index.mjs'), `
    export const inject = ['tools'];
    export function apply(ctx) {
      ctx.tools.register({name: 'fixture_project_check', description: 'Fixture diagnostic tool',
        parameters: {
          phase: {type:'string',required:true}, workspace: {type:'string',required:true},
          conversationId: {type:'string',required:true}, requestId: {type:'string',required:true},
          receipts: {type:'array',required:true,items:{type:'object', properties:{exitCode:{type:'integer'},stdout:{type:'string'}}}},
        },
        output: {schema: {type:'object'}, render(_args, value) { return [{type:'text',text:JSON.stringify(value)}]; }},
        execute({phase, receipts}) {
          const last = receipts.at(-1);
          return {feedback: last.stdout, needsReview: phase === 'review' && last.exitCode !== 0};
        },
      });
    }
  `);
  const proc = spawn(process.execPath, [join(runtime, 'capabilities.mjs'), profile], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const exited = once(proc, 'exit');
  let errors = '';
  proc.stderr.on('data', chunk => { errors = (errors + chunk).slice(-6000); });
  const responses = createInterface({ input: proc.stdout });
  const lines = responses[Symbol.asyncIterator]();
  t.after(async () => {
    responses.close();
    proc.stdin.end();
    const timer = setTimeout(() => proc.kill(), 3000);
    try { await exited; } finally { clearTimeout(timer); await rm(temporary, { recursive: true, force: true }); }
  });
  let counter = 0;
  async function rpc(request) {
    const id = String(++counter);
    proc.stdin.write(JSON.stringify({ ...request, id }) + '\n');
    for (;;) {
      const { value, done } = await lines.next();
      if (done) throw new Error(`Host closed during ${request.operation}: ${errors}`);
      let row;
      try { row = JSON.parse(value); } catch { continue; }
      if (row.id !== id) continue;
      if (row.error) throw new Error(row.error);
      return row.result;
    }
  }
  const result = await rpc({ operation: 'plugin_install', spec: `link:${plugin}` });
  assert.equal(result.application, 'applied', JSON.stringify(result));
  const [extension] = await rpc({ operation: 'plugin_native_extensions' });
  assert.equal(extension.name, name);
  assert.equal(extension.callbackEnabled, false);
  assert.equal(extension.entries[0].placement, 'sidebar');
  const event = { operation: 'plugin_project_event', phase: 'review', conversationId: 'chat-conversation-fixture',
    requestId: 'dsh-turn-fixture', workspace: temporary, receipts: [{ exitCode: 1, stdout: 'fixture failed' }] };
  assert.deepEqual(await rpc(event), []);
  await rpc({ operation: 'plugin_native_callback_enable', name, version, enabled: true });
  const tools = await rpc({ operation: 'plugin_tools', conversationId: event.conversationId });
  assert.deepEqual(tools.find(tool => tool.bundle === name).drawerCallback, { observe: true, review: true, enabled: true });
  assert.deepEqual(await rpc(event), [{ plugin: name, status: 'checked', feedback: 'fixture failed', needsReview: true }]);
  assert.deepEqual(await rpc({ ...event, receipts: [{ exitCode: 0, stdout: 'fixture passed' }] }),
    [{ plugin: name, status: 'checked', feedback: 'fixture passed' }]);
  await rpc({ operation: 'plugin_native_callback_enable', name, version, enabled: false });
  assert.deepEqual(await rpc(event), []);
});
