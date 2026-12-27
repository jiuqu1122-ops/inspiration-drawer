/* global TextDecoder */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { build } from 'vite';

const root = fileURLToPath(new URL('../../', import.meta.url));
const entry = join(root, '__cmf_workbench__.jsx').replaceAll('\\', '/');
const origin = 'https://cmf.test';

async function buildWorkbench() {
  const bundle = await build({
    root, configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' }, worker: { format: 'es' },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    plugins: [{
      name: 'cmf-workbench',
      resolveId(id) { if (id.replaceAll('\\', '/') === entry) return entry; },
      load(id) {
        if (id === entry) return [
          "import { createRoot } from 'react-dom/client';",
          "import { CmfWorkbench } from '/src/features/cmf/CmfWorkbench.tsx';",
          "createRoot(document.getElementById('root')).render(<CmfWorkbench />);",
        ].join('\n');
      },
    }],
    build: { write: false, minify: false, lib: { entry, formats: ['es'] },
      rollupOptions: { output: { inlineDynamicImports: true } } },
  });
  const output = (Array.isArray(bundle) ? bundle[0] : bundle).output;
  return {
    '/': ['text/html', '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/main.css"><div id="root" style="height:96vh"></div><script type="module" src="/main.js"></script>'],
    '/main.js': ['application/javascript', output.find(o => o.type === 'chunk' && o.isEntry).code],
    '/main.css': ['text/css', output.find(o => o.type === 'asset' && o.fileName.endsWith('.css')).source],
  };
}

function fixture(name) {
  const color = 'PANTONE 186 C', hex = '#C8102E';
  return {
    version: 1, name, views: [],
    parts: [{ id: 'p', code: 'P1', name: '上盖', materialId: 'm', note: 'old note' },
      { id: 'q', code: 'P2', name: '后盖', materialId: 'm' }],
    materials: [{ id: 'm', color, hex, material: 'ABS', finish: '磨砂', name: 'ABS · PANTONE 186 C · 磨砂',
      pantone: { section: 'C', code: color, sourceHex: hex, swatchHex: hex, deltaE: 0 } }],
  };
}

async function open(page, name, data = fixture(name)) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '打开工程', exact: true }).first().click();
  await (await chooser).setFiles({ name: name + '.drawercmf', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data)) });
}

async function download(page, action) {
  const received = page.waitForEvent('download');
  await action();
  const chunks = [];
  for await (const chunk of await (await received).createReadStream()) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

test('offline CMF workbench', { skip: process.platform !== 'win32', timeout: 90_000 }, async t => {
  const runtime = process.env.DRAWER_HARNESS_RUNTIME;
  const core = process.env.PLAYWRIGHT_CORE_PATH || (runtime && join(runtime, 'node_modules/playwright-core/index.mjs'));
  const { chromium } = await import(core ? pathToFileURL(core).href : 'playwright-core');
  const files = await buildWorkbench();
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  async function start(sub) {
    const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 1540, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    sub.after(async () => { await page.close(); assert.deepEqual(errors, []); });
    page.setDefaultTimeout(5_000);
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const asset = url.origin === origin && files[url.pathname];
      return asset ? route.fulfill({ contentType: asset[0], body: asset[1] }) : route.abort();
    });
    await page.goto(origin);
    await open(page, 'A');
    await page.waitForFunction(() => globalThis.document.querySelector('[aria-label="工程名称"]').value === 'A');
    return page;
  }

  for (const keyboard of [true, false]) {
    await t.test((keyboard ? 'Ctrl+S' : 'save button') + ' commits multiline and single-line edits, rejects invalid HEX', async sub => {
      const page = await start(sub);
      const save = () => keyboard ? page.keyboard.press('Control+s') : page.getByRole('button', { name: '保存工程' }).click();
      await page.getByRole('button', { name: /数据表/ }).click();
      await page.getByLabel('P1 备注').fill('第一行\n第二行');
      const first = await download(page, save);
      assert.equal(first.parts[0].note, '第一行\n第二行');
      await page.getByLabel('P1 部件名称').fill('新面板');
      const second = await download(page, save);
      assert.equal(second.parts[0].name, '新面板');
      const hex = page.getByLabel('P1 #RRGGBB');
      let downloads = 0;
      page.on('download', () => downloads++);
      await hex.fill('#zzzzzz');
      await save();
      await page.getByRole('alert').filter({ hasText: '六位 HEX' }).waitFor();
      assert.equal(await hex.inputValue(), '#zzzzzz');
      assert.equal(await hex.evaluate(input => input.validity.valid), false);
      await hex.fill('#00FF00');
      const fixed = await download(page, save);
      assert.equal(downloads, 1);
      const edited = fixed.materials.find(item => item.id === fixed.parts[0].materialId);
      assert.equal(edited.hex, '#00FF00');
      assert.equal(edited.color, '');
      assert.equal(edited.pantone, undefined);
      assert.equal(fixed.materials.find(item => item.id === fixed.parts[1].materialId).color, 'PANTONE 186 C');
    });
  }

  await t.test('inspector updates all linked parts, preserves and flags handwritten numbers', async sub => {
    const page = await start(sub);
    const hex = page.getByLabel('十六进制色值');
    await hex.fill('#00FF00');
    const changed = await download(page, () => page.keyboard.press('Control+s'));
    assert.equal(changed.materials.length, 1);
    assert.equal(changed.materials[0].name, 'ABS · #00FF00 · 磨砂');
    assert.equal(changed.materials[0].color, '');
    assert.equal(changed.materials[0].pantone, undefined);
    await page.locator('#cmf-spec-color').fill('PANTONE 123 C');
    await hex.fill('#010203');
    await hex.press('Enter');
    await page.getByText('HEX 已更改', { exact: false }).waitFor();
    assert.equal(await page.locator('#cmf-spec-color').inputValue(), 'PANTONE 123 C');
    await page.getByRole('button', { name: '已复核' }).click();
    assert.equal(await page.getByText('HEX 已更改', { exact: false }).count(), 0);
  });

  await t.test('invalid file, cancel, native save cancellation and write errors preserve A and undo', async sub => {
    const page = await start(sub);
    const title = page.getByLabel('工程名称');
    const undo = page.getByRole('button', { name: '撤销', exact: true });
    await page.evaluate(() => {
      const w = globalThis;
      w.isTauri = true;
      w.writes = [];
      w.__TAURI_INTERNALS__ = {
        async invoke(command, args) {
          if (command === 'get_result_directory') return null;
          if (command === 'plugin:dialog|save') return w.cancelSave ? null : 'test.drawercmf';
          if (command === 'plugin:fs|write_file') {
            if (w.failSave) throw new Error('磁盘空间不足');
            w.writes.push(JSON.parse(new TextDecoder().decode(args)));
            return;
          }
          throw new Error(command);
        },
      };
    });
    await title.fill('A edited');
    const verifyA = async () => {
      assert.equal(await title.inputValue(), 'A edited');
      assert.equal(await undo.isEnabled(), true);
      assert.equal(await page.getByRole('dialog').count(), 0);
    };
    await open(page, 'broken', { version: 2 });
    await page.getByRole('alert').filter({ hasText: '无法读取' }).waitFor();
    await verifyA();
    await open(page, 'B');
    await page.getByRole('dialog').getByRole('button', { name: '取消' }).click();
    await verifyA();
    await open(page, 'B');
    await page.evaluate(() => { globalThis.cancelSave = true; });
    await page.getByRole('button', { name: '保存并打开' }).click();
    await verifyA();
    await open(page, 'B');
    await page.evaluate(() => { globalThis.cancelSave = false; globalThis.failSave = true; });
    await page.getByRole('button', { name: '保存并打开' }).click();
    await page.getByRole('alert').filter({ hasText: '磁盘空间不足' }).waitFor();
    await verifyA();
    await undo.click();
    assert.equal(await title.inputValue(), 'A');
    await page.getByRole('button', { name: '重做', exact: true }).click();
    await verifyA();
    await open(page, 'B');
    await page.evaluate(() => { globalThis.failSave = false; });
    await page.getByRole('button', { name: '保存并打开' }).click();
    assert.deepEqual(await page.evaluate(() => globalThis.writes.map(p => p.name)), ['A edited']);
    assert.equal(await title.inputValue(), 'B');
    assert.equal(await undo.isEnabled(), false);
    await title.fill('B edited');
    await open(page, 'C');
    await page.getByRole('button', { name: '放弃更改' }).click();
    assert.equal(await title.inputValue(), 'C');
    assert.equal(await page.evaluate(() => globalThis.writes.length), 1);
    assert.equal(await undo.isEnabled(), false);
  });

  await t.test('undo back to the last saved snapshot opens a valid project without prompting', async sub => {
    const page = await start(sub);
    const title = page.getByLabel('工程名称');
    await title.fill('saved A');
    await download(page, () => page.keyboard.press('Control+s'));
    await title.fill('new edit');
    await page.getByRole('button', { name: '撤销', exact: true }).click();
    assert.equal(await title.inputValue(), 'saved A');
    await open(page, 'B');
    await page.waitForFunction(() => globalThis.document.querySelector('[aria-label="工程名称"]').value === 'B');
    assert.equal(await page.getByRole('dialog').count(), 0);
  });
});
