import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDrawerExtensions, parseDrawerExtension, runDrawerCallbacks, summarizeDrawerExtension } from './features/drawer-extensions.mjs';

test('installed extension exposes only declared draft slots and grants callbacks to the installed version', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'drawer-native-extension-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const name = 'drawer-project-fixture', version = '0.1.0';
  const location = join(profile, 'node_modules', name);
  await mkdir(location, { recursive: true });
  const drawer = { version: 1, observeTool: 'fixture_result', reviewTool: 'fixture_finish',
    entries: ['sidebar', 'composer', 'menu'].map(placement => ({ placement, id: placement, label: '检查测试', prompt: '检查当前项目测试。' })) };
  await writeFile(join(location, 'package.json'), JSON.stringify({ name, version, dsh: { drawer } }));
  const bundle = { name, version, installed: true, enabled: true, availability: 'profile', rows: [{ entryId: 'owned' }] };
  const ctx = { pluginManager: { listBundles: async () => [bundle], listPlugins: async () => [{ entryId: 'owned', enabled: true, fiberPhase: 'active' }] } };
  const registry = createDrawerExtensions(profile);
  assert.equal((await registry.installed(ctx))[0].callbackEnabled, false);
  assert.deepEqual(summarizeDrawerExtension(parseDrawerExtension(drawer), true).nativeEntries.map(row => row.location), ['工作区右栏', '聊天输入区', '添加与命令菜单']);
  assert.throws(() => parseDrawerExtension({ ...drawer, entries: [{ ...drawer.entries[0], code: 'script' }] }), /原生界面入口/);
  assert.throws(() => parseDrawerExtension({ ...drawer, entries: [drawer.entries[0], drawer.entries[0]] }), /原生界面入口/);
  for (const file of ['../outside.gif', 'assets/../../outside.gif', 'C:/outside.gif', 'https://outside.test/idle.gif', '/idle.gif', 'asset.svg']) {
    assert.throws(() => parseDrawerExtension({ version: 1, desktopPet: { label: '桌宠', idle: { file } } }), /桌宠/);
  }
  assert.throws(() => parseDrawerExtension({ version: 1, workbenchModules: [
    { module: 'canvas', panel: 'panel-a' }, { module: 'canvas', panel: 'panel-b' },
  ] }), /工作区模块/);
  await assert.rejects(registry.setGrant(ctx, { name, version: '0.2.0', enabled: true }), /已更新/);
  await registry.setGrant(ctx, { name, version, enabled: true });
  const callbacks = await registry.installed(ctx);
  const tools = ['fixture_result', 'fixture_finish'].map(nameOfTool => ({ bundle: name, version, definition: { name: nameOfTool } }));
  const base = { conversationId: 'conversation-a', requestId: 'dsh-turn-fixture', workspace: profile, receipts: [{ exitCode: 1, stdout: 'test failed' }] };
  const run = (phase, receipts, execute) => runDrawerCallbacks(callbacks, tools, { ...base, phase, receipts }, execute);
  assert.deepEqual(await run('observe', base.receipts, (tool, input) => {
    assert.equal(tool.definition.name, 'fixture_result');
    assert.equal(JSON.parse(input).receipts[0].stdout, 'test failed');
    return { feedback: 'Check the failed assertion', needsReview: true };
  }), [{ plugin: name, status: 'checked', feedback: 'Check the failed assertion' }]);
  assert.deepEqual(await run('review', base.receipts, (_tool, input) => ({ feedback: 'Check again', needsReview: JSON.parse(input).receipts.at(-1).exitCode !== 0 })),
    [{ plugin: name, status: 'checked', feedback: 'Check again', needsReview: true }]);
  assert.deepEqual(await run('review', [{ exitCode: 0 }], () => ({})), [{ plugin: name, status: 'checked' }]);
  assert.deepEqual(await run('review', base.receipts, (_tool, _input, signal) => new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('too late')), 3000);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  })), [{ plugin: name, status: 'timed-out' }]);
  bundle.version = '0.2.0';
  await writeFile(join(location, 'package.json'), JSON.stringify({ name, version: bundle.version, dsh: { drawer } }));
  assert.equal((await registry.installed(ctx))[0].callbackEnabled, false);
});
