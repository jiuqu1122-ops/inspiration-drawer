import assert from 'node:assert/strict';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

// Two isolated Edge pages share the real storage quota. Only the Tauri IPC and
// asset protocol are simulated. No desktop clipboard, network or user data.
const repo = fileURLToPath(new URL('../../', import.meta.url));
const origin = 'https://floating-note.test';
const entry = join(repo, '__floating_note_ui__.js').replaceAll('\\', '/');
const fixture = `
  import { createElement as h } from 'react';
  import { createRoot } from 'react-dom/client';
  import { runWindowSnipEffect06 } from '/src/features/snip/windowSnipEffects.ts';
  import { FloatingNoteHost } from '/src/features/FloatingNoteHost.tsx';
  import { createFloatingNoteImpl } from '/src/app/controllers/appLifecycleActions.ts';
  const noop = () => {};
  if (location.pathname === '/note') {
    createRoot(document.getElementById('root')).render(h(FloatingNoteHost, { getStoredDrawerSize: noop }));
  } else {
    runWindowSnipEffect06({
      isTextEntryActive: () => false, createAssetId: () => 'paste', setActiveTab: noop,
      enqueueAutoAiTaggingForItems: noop, pushDrawerUndoSnapshot: noop,
      invalidateDrawerAssetQueryForImport: noop, setIsOpen: noop,
      prependAssetsAndPersist: async items => { window.item = items[0]; },
    });
    window.pin = async () => {
      const result = await createFloatingNoteImpl({
        FLOATING_NOTE_CREATE_LOCK_STORAGE_PREFIX: 'drawer_floating_note_create_lock_',
        refreshNoteManager: noop, showToast: noop, emitFloatingNoteUpdated: async () => {},
      }, window.item, { topmost: true });
      return result?.noteLabel;
    };
  }
`;

test('pasted image exceeds the Edge quota but the note renders, unpins, reopens and falls back to a thumbnail', {
  skip: process.platform !== 'win32', timeout: 90_000,
}, async t => {
  const runtime = process.env.DRAWER_HARNESS_RUNTIME || join(repo, 'src-tauri/resources/chat-harness/runtime');
  const core = process.env.PLAYWRIGHT_CORE_PATH || join(runtime, 'node_modules/playwright-core/index.mjs');
  const { chromium } = await import(pathToFileURL(core).href);
  const result = await build({
    root: repo, configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    plugins: [{
      name: 'floating-note-ui',
      resolveId(id) { if (id.replaceAll('\\', '/') === entry) return entry; },
      load(id) { if (id === entry) return fixture; },
    }],
    build: { write: false, minify: false, lib: { entry, formats: ['es'] },
      rollupOptions: { output: { inlineDynamicImports: true } } },
  });
  const script = (Array.isArray(result) ? result[0] : result).output.find(file => file.isEntry).code;
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block' });
  context.setDefaultTimeout(8_000);
  const errors = [];
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  let png;
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/ui.js') return route.fulfill({ contentType: 'application/javascript', body: script });
    if (url.pathname === '/saved.png' && png) return route.fulfill({ contentType: 'image/png', body: png });
    if (!['/drawer', '/note'].includes(url.pathname)) return route.abort();
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/ui.js"></script>' });
  });
  await context.exposeFunction('saveBytes', data => { png = Buffer.from(data.split(',')[1], 'base64'); });
  await context.addInitScript(() => {
    globalThis.calls = [];
    globalThis.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: location.pathname === '/note' ? 'note_1' : 'main' } },
      transformCallback: () => 1,
      convertFileSrc: path => location.origin + '/' + path,
      async invoke(command, args) {
        if (command === 'save_dropped_file') {
          await globalThis.saveBytes(args.dataUrl);
          return 'saved.png';
        }
        if (command === 'set_topmost' || command === 'show_note_window') globalThis.calls.push([command, args.topmost]);
      },
    };
  });
  const drawer = await context.newPage();
  const note = await context.newPage();
  await Promise.all([drawer.goto(origin + '/drawer'), note.goto(origin + '/note')]);
  await drawer.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1536;
    canvas.height = 1024;
    const ctx = canvas.getContext('2d');
    const data = ctx.createImageData(canvas.width, canvas.height);
    for (let i = 0; i < data.data.length; i += 65536) crypto.getRandomValues(data.data.subarray(i, i + 65536));
    ctx.putImageData(data, 0, 0);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([blob], 'clipboard.png', { type: 'image/png' }));
    window.dispatchEvent(new ClipboardEvent('paste', { clipboardData }));
  });
  await drawer.waitForFunction(() => globalThis.item?.url);
  const legacyError = await drawer.evaluate(() => {
    try { localStorage.setItem('previous', JSON.stringify(globalThis.item)); }
    catch (error) { return error.name; }
  });
  assert.equal(legacyError, 'QuotaExceededError');
  assert.equal(await drawer.evaluate(() => globalThis.pin()), 'note_1');
  await note.waitForFunction(() => document.querySelector('img')?.naturalWidth === 1536);
  const key = 'drawer_floating_note_note_1';
  assert.ok(await note.evaluate(key => localStorage.getItem(key).length < 1024, key));
  await note.locator('[title="取消置顶"]').click();
  await drawer.waitForFunction(key => JSON.parse(localStorage.getItem(key)).topmost === false, key);
  assert.deepEqual(await note.evaluate(() => globalThis.calls), [['set_topmost', false]]);
  await drawer.evaluate(() => new Promise(resolve => setTimeout(resolve, 400)));
  assert.equal(await drawer.evaluate(() => globalThis.pin()), 'note_1');
  await note.locator('[title="取消置顶"]').waitFor();
  assert.deepEqual(await drawer.evaluate(() => globalThis.calls), [['show_note_window', true], ['show_note_window', true]]);
  await drawer.evaluate(key => {
    const saved = JSON.parse(localStorage.getItem(key));
    const canvas = document.createElement('canvas');
    canvas.width = 55;
    localStorage.setItem(key, JSON.stringify({ ...saved, path: 'missing.png', url: '', thumbnail: canvas.toDataURL() }));
  }, key);
  await note.waitForFunction(() => document.querySelector('img')?.naturalWidth === 55);
  assert.deepEqual(errors, []);
});
