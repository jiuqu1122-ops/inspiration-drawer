/* global process, URL, setImmediate, EventTarget, URLSearchParams, AbortController, setTimeout, clearTimeout, queueMicrotask, console, CustomEvent */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const host = process.env.DRAWER_TEST_PLUGIN_HOST || fileURLToPath(new URL('../../src-tauri/harness-host/capabilities.mjs', import.meta.url));
const runtime = dirname(host);
const requireHost = createRequire(host);
const require = createRequire(import.meta.url);
const { Context } = requireHost('@deepseek-ai/cordis');

const { createPluginPanels } = await import(pathToFileURL(join(runtime, 'plugin-panels.mjs')));
const tick = () => new Promise(resolve => setImmediate(resolve));

// Load the packaged DSH browser factories and the actual adapter without a browser
// profile, accounts, network, or installed third-party plugins. Only the environment
// is simulated. Cordis owns the registrations and DSH renders each selected slot.
function fixture(t, withFactory = false) {
  let definition;
  const window = Object.assign(new EventTarget(), { __ModuleLoader__: { load(row) { definition = row; } } });
  const document = {
    head: { append() {} }, createElement: () => ({ remove() {}, getContext() { return null; } }),
    querySelector() {}, querySelectorAll: () => [], getElementById() {},
  };
  const requests = [];
  const sandbox = vm.createContext({
    window, document, location: { search: '?drawerPlugin=1' }, localStorage: { setItem() {} },
    URLSearchParams, AbortController, setTimeout, clearTimeout, queueMicrotask, console,
    setInterval() { return 0; }, clearInterval() {}, MutationObserver: class { observe() {} disconnect() {} },
    fetch(url, request) {
      assert.equal(url, '/drawer-plugin-catalog');
      requests.push(JSON.parse(request.body));
      return Promise.resolve({ ok: true });
    },
  });
  const modules = new Map([
    ['@deepseek-ai/cordis', requireHost('@deepseek-ai/cordis')],
    // Use the same React instance as the SSR renderer and expose the current snapshot to it.
    ['react', { ...React, useSyncExternalStore: (subscribe, read) => React.useSyncExternalStore(subscribe, read, read) }],
  ]);
  function load(file) {
    vm.runInContext(readFileSync(join(runtime, file), 'utf8'), sandbox, { timeout: 5000 });
    return definition.factory(id => modules.get(id) ?? require(id));
  }
  const packages = 'node_modules/@deepseek-ai/';
  modules.set('@deepseek-ai/dsh-client-ui-slots/client', load(packages + 'dsh-client-ui-slots/lib/client.js'));
  const renderer = load(packages + 'dsh-client-ui-renderer/lib/client.js');
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  renderer.apply(ctx);
  const slots = ctx.slots;
  const absent = { key: undefined, hooks: {}, keyedHooks: {}, props: {} };
  slots.installScope('session', { current: { getSnapshot: () => absent, subscribe: () => () => {} } });
  let activePanelId = null;
  const change = new Set();
  const layout = {
    selectPanel(id) {
      assert(id === null || slots.entries('main').some(entry => entry.options.key === id));
      activePanelId = id;
      for (const notify of change) notify();
    },
    panelInfo: { getSnapshot: () => ({ activePanelId }), subscribe(fn) { change.add(fn); return () => change.delete(fn); } },
  };
  slots.register({ name: 'root', children: {
    main: { kind: 'keyed', scope: 'root' }, 'sidebar.panellist': { kind: 'list', scope: 'root' },
  } }, ({ renderSlot }) => renderSlot('main', {}, { entryKey: activePanelId }));
  if (withFactory) {
    slots.registerFactory({ name: 'settings.section.view', scope: 'root',
      children: { 'settings.section': { kind: 'list', scope: 'root' } },
    }, ({ id, close, renderSlot }) => React.createElement('aside', null, renderSlot('settings.section', { close }, { only: id })));
  }
  const panel = load('plugin-panel-client/client.js');
  panel.apply({ slots, layout, inject() {}, on: () => () => {}, locale: { subscribe: () => () => {} },
    effect: fn => ctx.effect(fn), theme: { getTheme: () => ({ themes: [] }) } });
  return { ctx, slots, requests, select: id => window.dispatchEvent(new CustomEvent('drawer-plugin-select', { detail: id })),
    html: () => renderToStaticMarkup(slots.renderSlot('root', {})) };
}

test('alpha.4 publishes plugin settings alongside ordinary panels and renders only the selected card', async t => {
  const { ctx, slots, requests, select, html } = fixture(t);
  const id = 'dsh-settings:figma-mcp';
  // Emulate the Loader stamps on the synthetic plugin's registrations.
  ctx.fiber.entry = { options: { name: 'fixture/client' } };
  slots.register({ name: 'main', key: 'normal' }, () => 'ordinary-panel');
  slots.register({ name: 'sidebar.panellist', id: 'normal', label: '普通面板' }, () => null);
  let close;
  const dispose = slots.inject('settings.section', () => slots.register({
    name: 'settings.section', id: 'figma-mcp', label: 'Figma MCP', inject: () => ({ title: 'fixture-card' }),
  }, props => {
    close = props.close;
    return React.createElement('article', null, props.title);
  }));
  slots.register({ name: 'settings.section', id: 'other', label: () => '另一个' }, () => 'other-card');
  slots.register({ name: 'settings.section', id: 'bad id' }, () => 'invalid');
  delete ctx.fiber.entry;
  await tick();
  assert.deepEqual(requests.at(-1), { entries: [
    { id: 'normal', title: '普通面板', module: 'fixture' },
    { id, title: 'Figma MCP · 设置', module: 'fixture' },
    { id: 'dsh-settings:other', title: '另一个 · 设置', module: 'fixture' },
  ], selected: null, themes: [] });
  select(id);
  await tick();
  assert.equal(requests.at(-1).selected, id);
  assert.match(html(), /data-slot-factory="settings.section.view".*<article>fixture-card<\/article>/u);
  assert.doesNotMatch(html(), /other-card|ordinary-panel/u);
  select('normal');
  close(); // An old card must not dismiss a different panel.
  await tick();
  assert.equal(requests.at(-1).selected, 'normal');
  assert.match(html(), /ordinary-panel/u);
  select(id);
  close();
  await tick();
  assert.equal(requests.at(-1).selected, null);
  select(id);
  await tick();
  dispose();
  await tick();
  assert.equal(requests.at(-1).selected, null);
  assert(!requests.at(-1).entries.some(row => row.id === id));
  assert(!slots.entries('main').some(row => row.options.key === id));
  select(id);
  await tick();
  assert.equal(requests.at(-1).selected, null);
});

test('a pre-existing DSH settings factory is reused and unavailable labels fall back to the section id', async t => {
  const { slots, requests, select, html } = fixture(t, true);
  slots.register({ name: 'settings.section', id: 'demo', label() { throw Error('Locale not ready'); } }, () => 'demo-card');
  await tick();
  assert.equal(requests.at(-1).entries[0].title, 'demo · 设置');
  select('dsh-settings:demo');
  assert.match(html(), /<aside>.*demo-card.*<\/aside>/u);
});

test('Figma settings writes require the guest cookie, same origin and POST', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'drawer-settings-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const origin = 'http://127.0.0.1:32101';
  const events = new Map();
  const panels = createPluginPanels(join(directory, 'overlay.json'));
  panels.register({ on: (event, handler) => events.set(event, handler), inject() {} });
  const { url } = await panels.open({
    get: () => true, webServer: { port: 32101, getOrigin: () => origin },
    hmr: { runExclusive: run => run(), reconcileProfile: () => {} },
  });
  const request = async (path, method, headers = {}) => {
    let admission;
    const response = { setHeader() {}, writeHead(status, data) { admission = { status, data }; return { end() {} }; } };
    await events.get('webserver/request')({ url: path, method, headers: { host: new URL(origin).host, ...headers } },
      response, () => { admission = { status: 200 }; });
    return admission;
  };
  const ticket = await request(url, 'GET');
  assert.equal(ticket.status, 303);
  const cookie = ticket.data['Set-Cookie'].split(';')[0];
  for (const action of ['login/start', 'refresh', 'disconnect', 'config']) {
    const path = '/api/figma/' + action;
    assert.equal((await request(path, 'POST', { origin })).status, 401);
    assert.equal((await request(path, 'GET', { cookie })).status, action === 'config' ? 200 : 403);
    assert.equal((await request(path, 'POST', { cookie })).status, 403);
    assert.equal((await request(path, 'POST', { cookie, origin: 'https://example.invalid' })).status, 403);
    assert.equal((await request(path, 'POST', { cookie, origin })).status, 200);
  }
  assert.equal((await request('/api/figma/status', 'GET', { cookie })).status, 200);
});
