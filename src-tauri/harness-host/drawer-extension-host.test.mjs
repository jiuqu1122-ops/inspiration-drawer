import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  const trigger = join(temporary, 'desktop-chat-trigger');
  const petResult = join(temporary, 'desktop-chat-result');
  const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const webmHeader = Buffer.from('1a45dfa3874282847765626d', 'hex');
  await writeFile(join(plugin, 'active.webm'), webmHeader);
  await writeFile(join(plugin, 'idle.gif'), Buffer.from(gif, 'base64'));
  await writeFile(join(plugin, 'package.json'), JSON.stringify({ name, version, type: 'module', main: 'index.mjs', dsh: {
    bundle: { patch: './cordis.patch.yml' },
    drawer: { version: 1, observeTool: 'fixture_project_check', reviewTool: 'fixture_project_check',
      themeViews: { sidebar: '<img src="{{asset:idle.gif}}">' },
      desktopChat: true, moduleApi: ['canvas', 'calendar', 'cmf', 'sessions', 'workspaceFiles'],
      chatStatus: { label: '测试状态', phrases: ['正在整理结果', '正在准备回答'] },
      workbenchModules: [{ module: 'calendar', panel: 'fixture-calendar' }],
      desktopPet: { label: '桌宠测试', width: 70, height: 96, idle: { file: 'idle.gif' }, active: { file: 'active.webm' } },
      entries: [{ id: 'check-project', label: '检查测试', placement: 'sidebar', prompt: '运行当前项目测试。' }] },
  } }));
  await writeFile(join(plugin, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: name, name }] }]));
  await writeFile(join(plugin, 'index.mjs'), `
    import { readFileSync, writeFileSync } from 'node:fs';
    export const inject = ['tools', 'drawerDesktopChat', 'drawerCanvas', 'drawerCalendar', 'drawerSessions', 'drawerWorkspaceFiles'];
    export function apply(ctx) {
      let previous;
      ctx.effect(() => {
        const timer = setInterval(() => {
          let text;
          try { text = readFileSync(__TRIGGER__, 'utf8'); } catch { return; }
          if (!text || text === previous) return;
          previous = text;
          const request = text.startsWith('canvas:') ? ctx.drawerCanvas.list(ctx, { limit: 3 }).then(value => ({ status: 'canvas', value }))
            : text.startsWith('calendar:') ? ctx.drawerCalendar.open(ctx, '2026-11-30').then(value => ({ status: 'calendar', value }))
            : text.startsWith('sessions:') ? ctx.drawerSessions.history(ctx, { id: 'chat-conversation-fixture' }).then(value => ({ status: 'sessions', value }))
            : text.startsWith('files:') ? ctx.drawerWorkspaceFiles.read(ctx, { path: 'README.md' }).then(value => ({ status: 'files', value }))
            : text.startsWith('context:')
            ? ctx.drawerDesktopChat.getContext(ctx).then(value => ({ status: 'context', value }))
            : ctx.drawerDesktopChat.send(ctx, text);
          void request.then(reply => {
            writeFileSync(__RESULT__, JSON.stringify(reply));
          }, error => {
            writeFileSync(__RESULT__, JSON.stringify({ status: 'denied', text: error.message }));
          });
        }, 40);
        return () => clearInterval(timer);
      });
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
  `.replaceAll('__TRIGGER__', JSON.stringify(trigger)).replaceAll('__RESULT__', JSON.stringify(petResult)));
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
  assert.deepEqual(extension.chatStatus, { label: '测试状态', phrases: ['正在整理结果', '正在准备回答'] });
  assert.deepEqual(extension.workbenchModules, [{ module: 'calendar', panel: 'fixture-calendar' }]);
  assert.deepEqual(extension.desktopPet, { label: '桌宠测试' });
  assert.deepEqual(extension.themeSlots, ['sidebar']);
  const view = { operation: 'plugin_theme_document', name, version, slot: 'sidebar' };
  assert.equal(await rpc(view), '<img src="data:image/gif;base64,' + gif + '">');
  await assert.rejects(rpc({ ...view, version: '0.2.0' }), /未启用/);
  assert.equal(extension.desktopChat, true);
  assert.equal(extension.desktopChatEnabled, false);
  async function waitFor(check) {
    for (let index = 0; index < 100; index++) {
      const result = await check();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 35));
    }
    throw new Error('Desktop chat fixture timed out');
  }
  const readResult = () => readFile(petResult, 'utf8').then(JSON.parse).catch(() => null);
  await writeFile(trigger, 'before grant');
  assert.match((await waitFor(readResult)).text, /允许桌宠/);
  assert.equal(await rpc({ operation: 'plugin_desktop_chat_claim' }), null);
  await rpc({ operation: 'plugin_desktop_chat_enable', name, version, enabled: true });
  await writeFile(trigger, 'hi');
  const handoff = await waitFor(() => rpc({ operation: 'plugin_desktop_chat_claim' }));
  assert.equal(handoff.text, 'hi');
  assert.equal(await rpc({ operation: 'plugin_desktop_chat_claim' }), null);
  assert.equal(await rpc({ operation: 'plugin_desktop_chat_result', turnId: handoff.id, status: 'completed', text: 'Hi from the current conversation' }), true);
  assert.deepEqual(await waitFor(async () => {
    const result = await readResult();
    return result?.status === 'completed' ? result : null;
  }), { status: 'completed', text: 'Hi from the current conversation' });
  const context = { conversationId: 'chat-conversation-fixture', model: 'fixture-model', workspace: temporary,
    permission: 'workspace', busy: false };
  await rpc({ operation: 'plugin_desktop_chat_context', context: { ...context, hidden: 'excluded' } });
  await writeFile(trigger, 'context:before');
  const contextDenied = () => waitFor(async () => {
    const result = await readResult();
    return result?.status === 'denied' ? result : null;
  });
  assert.match((await contextDenied()).text, /允许读取/);
  assert.deepEqual(extension.moduleApi, ['canvas', 'calendar', 'cmf', 'sessions', 'workspaceFiles']);
  assert.deepEqual(extension.moduleGrants, []);
  await writeFile(trigger, 'canvas:before-grant');
  assert.match((await waitFor(async () => {
    const result = await readResult();
    return result?.text?.includes('原生模块') ? result : null;
  })).text, /允许访问/);
  await rpc({ operation: 'plugin_workbench_grant', name, version, scope: 'canvas', enabled: true });
  await writeFile(trigger, 'canvas:granted');
  const moduleRequest = await waitFor(() => rpc({ operation: 'plugin_workbench_claim' }));
  assert.deepEqual(moduleRequest, { id: moduleRequest.id, scope: 'canvas', action: 'list', args: { limit: 3, offset: 0 } });
  const resultPage = { items: [{ id: 'fixture-canvas', name: 'Test board' }], nextOffset: null };
  assert.equal(await rpc({ operation: 'plugin_workbench_result', callId: moduleRequest.id, result: resultPage }), true);
  assert.deepEqual(await waitFor(async () => {
    const result = await readResult();
    return result?.status === 'canvas' ? result : null;
  }), { status: 'canvas', value: resultPage });
  await writeFile(trigger, 'sessions:before-grant');
  assert.match((await contextDenied()).text, /允许访问此原生模块/);
  await rpc({ operation: 'plugin_workbench_grant', name, version, scope: 'sessions', enabled: true });
  await writeFile(trigger, 'sessions:granted');
  const claim = scopes => rpc({ operation: 'plugin_workbench_claim', scopes });
  assert.equal(await claim(['canvas', 'calendar']), null);
  const sessionRequest = await waitFor(() => claim(['sessions']));
  assert.deepEqual(sessionRequest, { id: sessionRequest.id, scope: 'sessions', action: 'history', args: { id: 'chat-conversation-fixture' } });
  const history = { messages: [{ content: 'Existing native session message' }], hasMore: false };
  assert.equal(await rpc({ operation: 'plugin_workbench_result', callId: sessionRequest.id, result: history }), true);
  assert.deepEqual(await waitFor(async () => {
    const result = await readResult();
    return result?.status === 'sessions' ? result : null;
  }), { status: 'sessions', value: history });
  await rpc({ operation: 'plugin_workbench_grant', name, version, scope: 'workspaceFiles', enabled: true });
  await writeFile(trigger, 'files:granted');
  const fileRequest = await waitFor(() => claim(['workspaceFiles']));
  assert.deepEqual(fileRequest.args, { path: 'README.md' });
  await rpc({ operation: 'plugin_workbench_grant', name, version, scope: 'workspaceFiles', enabled: false });
  assert.equal(await rpc({ operation: 'plugin_workbench_result', callId: fileRequest.id, result: { content: 'private' } }), true);
  assert.match((await contextDenied()).text, /授权已失效/);
  await writeFile(trigger, 'calendar:not-granted');
  assert.match((await waitFor(async () => {
    const result = await readResult();
    return result?.text?.includes('允许访问此原生模块') ? result : null;
  })).text, /允许访问此原生模块/);
  await rpc({ operation: 'plugin_desktop_chat_enable', name, version, enabled: true, shareContext: true });
  await writeFile(trigger, 'context:granted');
  assert.deepEqual(await waitFor(async () => {
    const result = await readResult();
    return result?.status === 'context' ? result : null;
  }), { status: 'context', value: context });
  await rpc({ operation: 'plugin_desktop_chat_enable', name, version, enabled: true });
  await writeFile(trigger, 'context:revoked');
  assert.match((await contextDenied()).text, /允许读取/);
  const pet = await rpc({ operation: 'plugin_desktop_pet', name });
  assert.deepEqual(pet, { provider: name, label: '桌宠测试', width: 70, height: 96,
    idle: { url: 'data:image/gif;base64,' + gif, frames: 1, columns: 1, fps: 12 },
    active: { url: 'data:video/webm;base64,' + webmHeader.toString('base64'), frames: 1, columns: 1, fps: 12 } });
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
  await rpc({ operation: 'bundle_enable', name, enabled: false });
  await assert.rejects(rpc(view), /未启用/);
  await assert.rejects(rpc({ operation: 'plugin_desktop_pet', name }), /先启用/);
});
