import assert from 'node:assert/strict';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { build } from 'vite';

// Offline Windows test. Point DRAWER_HARNESS_RUNTIME at h/ for its Playwright.
// DSH_EFFORT_CAPTURE_DIR optionally saves the open menus to an existing folder.
const repo = fileURLToPath(new URL('../../', import.meta.url));
const origin = 'https://effort-picker.test';
const conversationId = 'picker-test';
const key = 'drawer_chat_reasoning_v1:' + conversationId;
const model = 'gpt-6-3-astra';
const plain = 'basic-chat';
const accountId = 'a'.repeat(64);
const canonical = name => 'catalog/' + name;
const supported = ['low', 'medium', 'high', 'xhigh'];

const fixture = `
  import { useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import '/src/index.css';
  import '/src/features/drawer/components/workbench.css';
  import '/src/features/chat/components/chat.css';
  import { ChatComposer } from '/src/features/chat/components/ChatComposer.tsx';
  import { ChatPermissionPicker } from '/src/features/chat/components/ChatWorkspaceControls.tsx';

  const noop = () => {};
  function Fixture() {
    const { modelOptions, conversationId } = window.fixture;
    const [model, setModel] = useState(modelOptions[0]);
    return <section data-drawer-shell="true" className="pointer-events-auto absolute inset-0">
      <section className="chat-shell chat-shell--workbench chat-shell--styled is-history-closed" data-chat-view="true">
        <main className="chat-main">
          <div /><div />
          <div className="chat-composer-wrap">
            <ChatComposer workbench value="" onChange={noop} busy={false} stoppable={false}
              attachments={[]} onAttachmentsChange={noop} onSend={noop} onStop={noop}
              permissionControl={<ChatPermissionPicker permission="full" planning={false} disabled={false}
                open={false} onChange={noop} onOpen={noop} />}
              model={model} reasoningConversationId={conversationId} modelOptions={modelOptions}
              onModelChange={setModel} onRefreshModelOptions={noop}
              imageModel="" imageModelOptions={[]} onImageModelChange={noop}
              imageAspectRatio="" imageAspectRatioOptions={[]} onImageAspectRatioChange={noop}
              imageResolution="" imageResolutionOptions={[]} onImageResolutionChange={noop} />
          </div>
        </main>
      </section>
    </section>;
  }
  createRoot(document.getElementById('root')).render(<Fixture />);
`;

async function assets() {
  const entry = join(repo, '__reasoning_picker_ui__.jsx').replaceAll('\\', '/');
  const bundle = await build({
    root: repo, configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    plugins: [{
      name: 'reasoning-picker-ui',
      resolveId(id) { if (id.replaceAll('\\', '/') === entry) return entry; },
      load(id) { if (id === entry) return fixture; },
    }],
    build: { write: false, minify: false, lib: { entry, formats: ['es'] },
      rollupOptions: { output: { inlineDynamicImports: true } } },
  });
  const output = (Array.isArray(bundle) ? bundle[0] : bundle).output;
  return {
    '/': ['text/html', '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/chat.css"><div class="drawer-theme" id="root"></div><script type="module" src="/chat.js"></script>'],
    '/chat.js': ['application/javascript', output.find(o => o.type === 'chunk' && o.isEntry).code],
    '/chat.css': ['text/css', output.find(o => o.type === 'asset' && o.fileName.endsWith('.css')).source],
  };
}

test('workbench model picker uses only the current account and catalog reasoning levels', {
  skip: process.platform !== 'win32', timeout: 90_000,
}, async t => {
  const runtime = process.env.DRAWER_HARNESS_RUNTIME;
  const core = process.env.PLAYWRIGHT_CORE_PATH || (runtime && join(runtime, 'node_modules/playwright-core/index.mjs'));
  const { chromium } = await import(core ? pathToFileURL(core).href : 'playwright-core');
  const files = await assets();
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', offline: true, viewport: { width: 900, height: 600 } });
  page.setDefaultTimeout(6_000);
  const errors = [];
  const requests = [];
  let levels = supported;
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const asset = url.origin === origin && files[url.pathname];
    return asset ? route.fulfill({ contentType: asset[0], body: asset[1] }) : route.abort();
  });
  await page.exposeFunction('readBudget', (command, args) => {
    if (command !== 'desktop_runtime_context_budget' || args.conversationId !== conversationId
      || ![model, plain].includes(args.model)) {
      errors.push('Unexpected IPC: ' + command);
      throw Error('Unexpected IPC');
    }
    requests.push(args);
    return {
      accountId, model: args.model, canonicalModelId: canonical(args.model),
      maxContextTokens: 128_000, effectiveOutputReserveTokens: 4_096,
      capacitySource: 'catalog', capacityRevision: 'fixture-v1',
      ...(args.model === model && levels.length ? {
        supportedReasoningEfforts: levels, defaultReasoningEffort: 'medium',
      } : {}),
    };
  });
  await page.addInitScript(config => {
    globalThis.fixture = config;
    globalThis.__TAURI_INTERNALS__ = { invoke: (...args) => globalThis.readBudget(...args) };
  }, { conversationId, modelOptions: [model, plain] });
  const trigger = page.locator('.chat-model-trigger');
  const panel = page.locator('.chat-effort-panel');
  const slider = panel.locator('input[type="range"][aria-label="推理强度"]');
  const checkTrack = async () => {
    // The native control overlays the CSS progress track. Drawer input themes
    // must leave it transparent, including when keyboard focus is visible.
    const background = await slider.evaluate(el => globalThis.getComputedStyle(el).backgroundColor);
    assert.equal(background, 'rgba(0, 0, 0, 0)');
  };
  const list = page.locator('.chat-model-menu');
  const saved = () => page.evaluate(k => JSON.parse(globalThis.localStorage.getItem(k)), key);
  const capture = async name => {
    const dir = process.env.DSH_EFFORT_CAPTURE_DIR;
    if (dir) await page.screenshot({ path: join(dir, 'p15effort-' + name + '.png'), animations: 'disabled' });
  };
  const checkSelection = async (value, level) => {
    assert.equal(await slider.inputValue(), String(value));
    const label = ({ low: '低', high: '高', xhigh: '极高' })[level] ?? '自动';
    assert.equal((await trigger.innerText()).replace(/\s+/g, ''), 'GPT-6.3Astra' + label);
    assert.equal(await panel.locator('.chat-effort-panel__value').innerText(), label);
    assert.deepEqual(await saved(), level ? { accountId, model, canonicalModelId: canonical(model), effort: level } : null);
  };
  const checkLayout = async locator => {
    const result = await locator.evaluate(element => {
      const box = element.getBoundingClientRect();
      const { innerWidth, innerHeight } = globalThis;
      return {
        inside: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
        overflow: element.scrollWidth > element.clientWidth + 1,
        color: globalThis.getComputedStyle(element).backgroundColor,
        bounds: [box.left, box.top, box.right, box.bottom],
      };
    });
    assert.ok(result.inside && !result.overflow, JSON.stringify(result));
    return result.color;
  };
  await page.goto(origin);
  await trigger.waitFor();
  assert.deepEqual(errors, []);
  await trigger.click();
  await slider.waitFor();
  assert.equal(await list.count(), 0);
  assert.equal(await panel.locator('button').count(), 1);
  assert.equal(await panel.locator('button.chat-effort-panel__model').count(), 1);
  assert.equal(await panel.locator('.chat-effort-panel__reset, .lucide-zap').count(), 0);
  assert.equal(await slider.getAttribute('min'), '0');
  assert.equal(await slider.getAttribute('max'), String(supported.length));
  await checkSelection(0);
  await checkTrack();
  assert.match(await slider.getAttribute('aria-valuetext'), /自动.*模型默认.*medium/);
  await capture('default');
  const light = await checkLayout(panel);
  await slider.press('ArrowRight');
  await checkSelection(1, 'low');
  await slider.press('Home');
  await checkSelection(0);
  await slider.press('End');
  await checkSelection(4, 'xhigh');
  await slider.click({ position: { x: 6, y: 14 } });
  await checkSelection(0);
  const box = await slider.boundingBox();
  await page.mouse.move(box.x + 6, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 5, box.y + box.height / 2, { steps: 14 });
  await page.mouse.up();
  await checkSelection(4, 'xhigh');
  await capture('xhigh');
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden' });
  levels = [...supported, 'max', 'ultra'];
  await page.reload();
  await trigger.click();
  await checkSelection(4, 'xhigh');
  assert.equal(await slider.getAttribute('max'), '6');
  await page.locator('#root').evaluate(root => root.classList.add('dark'));
  await checkTrack();
  await capture('dark-xhigh');
  assert.notEqual(await checkLayout(panel), light);
  await slider.press('ArrowLeft');
  await checkSelection(3, 'high');
  await page.setViewportSize({ width: 320, height: 540 });
  await checkTrack();
  await capture('narrow-dark');
  assert.notEqual(await checkLayout(panel), light);
  await checkLayout(slider);
  await panel.locator('.chat-effort-panel__model').click();
  await list.waitFor();
  await capture('narrow-models');
  await checkLayout(list);
  await list.getByRole('menuitemradio', { name: plain }).click();
  await list.waitFor({ state: 'hidden' });
  assert.equal(await saved(), null);
  await trigger.click();
  await list.waitFor();
  assert.equal(await panel.count(), 0);
  assert.equal(await list.getByRole('menuitemradio', { name: plain }).getAttribute('aria-checked'), 'true');
  await list.getByRole('menuitemradio', { name: model }).click();
  await trigger.click();
  await checkSelection(0);
  await slider.press('End');
  await slider.press('ArrowLeft');
  await slider.press('ArrowLeft');
  await checkSelection(4, 'xhigh');
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden' });
  const before = requests.length;
  levels = ['medium', 'high'];
  await trigger.click();
  await panel.locator('input[type="range"][max="2"]').waitFor();
  assert.ok(requests.slice(before).some(args => args.model === model && args.refresh === true));
  assert.equal(await slider.getAttribute('max'), '2');
  await checkSelection(0);
  await slider.press('End');
  await checkSelection(2, 'high');
  await page.locator('.chat-main').click({ position: { x: 8, y: 12 } });
  await panel.waitFor({ state: 'hidden' });
  levels = [];
  await trigger.click();
  await list.waitFor();
  assert.equal(await panel.count(), 0);
  assert.equal(await saved(), null);
  assert.deepEqual(errors, []);
});
