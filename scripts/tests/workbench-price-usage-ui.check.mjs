import assert from 'node:assert/strict';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { build } from 'vite';

// Edge and playwright-core only. No real Tauri session, price server or ledger data.
// Set DRAWER_UI_SCREENSHOT_DIR to an existing directory to capture the test states.
const repo = fileURLToPath(new URL('../../', import.meta.url));
const origin = 'https://workbench-prices.test';

async function assets() {
  const entry = join(repo, '__workbench_prices_ui__.tsx').replaceAll('\\', '/');
  const bundle = await build({
    root: repo, configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    plugins: [{
      name: 'workbench-price-usage-ui',
      resolveId(id) { if (id.replaceAll('\\', '/') === entry) return entry; },
      load(id) {
        if (id !== entry) return;
        return `
          import '/src/index.css';
          import '/src/features/drawer/components/workbench.css';
          import { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { CloudAccountProvider } from '/src/features/cloudAccountContext';
          import { WorkbenchSettings, resolveWorkbenchSettingsSection } from '/src/features/drawer/components/WorkbenchSettings';
          import { CloudCreditUsageRow } from '/src/app/components/CloudCreditUsageRow';
          import { modelPriceList } from '/src/features/settings/modelPriceList';

          const time = '2026-12-17T08:50:00Z';
          const usage = { input: '14520', cacheRead: '4000', cacheWrite: '300', output: '670' };
          const calls = [
            { id: 'a', amount: '-2.13', createdAt: time, description: 'Chat Token 结算 · Chat Pro · 输入 14,500 · 输出 665' },
            { id: 'b', amount: '-0.0005', createdAt: time, description: 'Chat Token 结算 · Chat Mini · 输入 20 · 输出 5' },
          ];
          const entries = [
            { id: 'turn', amount: '-2.1305', balanceAfter: '70.50', turn: { count: 2, usage, calls } },
            { id: 'img', amount: '-6', balanceAfter: '72.63', description: '图片生成 · Image Pro' },
            { id: 'vid', amount: '-35', balanceAfter: '78.63', description: '视频生成 · Video Pro' },
          ];
          function Fixture() {
            const [tab, change] = useState('license');
            return <CloudAccountProvider value={{account: {id:'fixture'}, loading:false, scheduleQuotaRefresh() {}}}>
              <div data-drawer-shell="true" style={{position:'absolute', inset:0}}>
                <div className="workbench-settings-layer" data-drawer-settings-panel="true">
                  <WorkbenchSettings active={resolveWorkbenchSettingsSection(tab)} onChange={change} onClose={()=>{}}>
                    {tab === 'license' && <div className="grid gap-1.5">
                      {entries.map(item => <CloudCreditUsageRow key={item.id} entry={{createdAt:time, ...item}} />)}
                    </div>}
                  </WorkbenchSettings>
                </div>
              </div>
            </CloudAccountProvider>;
          }
          window.ready = Promise.all([modelPriceList.start(), modelPriceList.start()]);
          createRoot(document.getElementById('root')).render(<Fixture/>);
        `;
      },
    }],
    build: { write: false, lib: { entry, formats: ['es'] },
      rollupOptions: { output: { inlineDynamicImports: true } } },
  });
  const output = (Array.isArray(bundle) ? bundle[0] : bundle).output;
  return {
    '/': ['text/html', '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/ui.css"><div class="drawer-theme" id="root"></div><script type="module" src="/ui.js"></script>'],
    '/ui.js': ['application/javascript', output.find(o => o.type === 'chunk' && o.isEntry).code],
    '/ui.css': ['text/css', output.find(o => o.type === 'asset' && o.fileName.endsWith('.css')).source],
  };
}

test('Edge shows daily cached prices and expandable Chat charges in Workbench settings', {
  skip: process.platform !== 'win32', timeout: 90_000,
}, async t => {
  const runtime = process.env.DRAWER_HARNESS_RUNTIME;
  const core = process.env.PLAYWRIGHT_CORE_PATH || (runtime && join(runtime, 'node_modules/playwright-core/index.mjs'));
  const { chromium } = await import(core ? pathToFileURL(core).href : 'playwright-core');
  const files = await assets();
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', offline: true,
    viewport: { width: 1080, height: 760 } });
  // The same-day reload test must also be stable when CI runs across midnight.
  await page.clock.setFixedTime(new Date(2026, 11, 17, 16, 50));
  page.setDefaultTimeout(5_000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const asset = url.origin === origin && files[url.pathname];
    return asset ? route.fulfill({ contentType: asset[0], body: asset[1] }) : route.abort();
  });
  await page.addInitScript(() => {
    globalThis.calls = [];
    globalThis.__TAURI_INTERNALS__ = {
      async invoke(command) {
        globalThis.calls.push(command);
        if (command !== 'get_cloud_price_list') throw new Error('Unexpected command ' + command);
        const price = globalThis.calls.length === 1 ? '120' : '160.25';
        if (globalThis.failNext) throw new Error('Offline');
        if (globalThis.hold) await new Promise(resolve => { globalThis.release = resolve; });
        const rate = (label, price, unit = '百万 Token') => ({ label, price, unit });
        return { models: [
          { id: 'chat-pro', displayName: 'Chat Pro', modality: 'chat', rates: [
            rate('输入', price), rate('缓存读取', '12'), rate('缓存写入', '150'), rate('输出', '600'),
          ] },
          { id: 'chat-mini', displayName: 'Chat Mini', modality: 'chat', rates: [rate('输入', '40'), rate('输出', '200')] },
          { id: 'image-pro', displayName: 'Image Pro', modality: 'image', rates: [rate('高清 2K', '6', '张')] },
          { id: 'image-beta', displayName: 'Image Beta', modality: 'image', rates: [] },
          { id: 'video-pro', displayName: 'Video Pro', modality: 'video', rates: [
            rate('720p', '1.2', '秒'), rate('1080p', '2.4', '秒'), rate('4K', '4.8', '秒'),
            rate('720p · 含音频', '1.5', '秒'), rate('1080p · 含音频', '3', '秒'), rate('参考视频附加费', '8', '条'),
          ] },
        ] };
      },
    };
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const calls = () => page.evaluate(() => globalThis.calls);
  const prices = page.locator('.workbench-prices');
  const modelNames = () => prices.locator('tbody th[scope="row"]').allTextContents();
  const capture = async name => {
    const width = await page.locator('.workbench-settings__view').evaluate(el => el.scrollWidth - el.clientWidth);
    assert.ok(width <= 1, name + ' horizontal overflow: ' + width);
    const dir = process.env.DRAWER_UI_SCREENSHOT_DIR;
    if (dir) await page.screenshot({ path: join(dir, 'workbench-' + name + '.png'), animations: 'disabled' });
  };
  await page.goto(origin);
  await page.evaluate(() => globalThis.ready);
  assert.deepEqual(await calls(), ['get_cloud_price_list']);
  await button('模型价格表').click();
  await page.getByRole('table', { name: 'Chat 模型价格表' }).waitFor();
  assert.deepEqual(await modelNames(), ['Chat Pro', 'Chat Mini']);
  assert.match(await prices.innerText(), /120\s*\/ 百万 Token/);
  await capture('prices-light');
  const search = page.getByRole('searchbox', { name: '搜索模型' });
  // IDs remain searchable without a second line under the display name.
  await search.fill('CHAT-mini');
  assert.deepEqual(await modelNames(), ['Chat Mini']);
  await search.fill('Chat Pro');
  assert.deepEqual(await modelNames(), ['Chat Pro']);
  await search.clear();
  await button('图片').click();
  assert.deepEqual(await modelNames(), ['Image Pro', 'Image Beta']);
  assert.match(await prices.innerText(), /6\s*\/ 张/);
  assert.match(await prices.innerText(), /暂无报价/);
  await capture('prices-light-image');
  await button('视频').click();
  assert.deepEqual(await modelNames(), ['Video Pro']);
  assert.equal(await prices.locator('dd').count(), 4);
  await button('查看全部 6 项').click();
  assert.equal(await prices.locator('dd').count(), 6);
  assert.match(await prices.innerText(), /8\s*\/ 条/);
  await page.locator('#root').evaluate(el => el.classList.add('dark'));
  await page.setViewportSize({ width: 610, height: 740 });
  assert.equal(await prices.locator('thead').isVisible(), false);
  await capture('prices-dark-narrow');
  await button('收起').click();
  assert.equal(await prices.locator('dd').count(), 4);

  await button('账户与额度').click();
  const summary = page.getByRole('button', { name: /Chat 对话汇总/ });
  const details = page.getByRole('list', { name: '逐次调用明细' });
  assert.match(await summary.innerText(), /2 次调用/);
  assert.equal(await details.count(), 0);
  await summary.click();
  assert.equal(await summary.getAttribute('aria-expanded'), 'true');
  assert.equal(await details.getByRole('listitem').count(), 2);
  assert.match(await details.innerText(), /Chat Pro/);
  assert.match(await details.innerText(), /Chat Mini/);
  assert.match(await details.innerText(), /-0.0005 积分/);
  assert.doesNotMatch(await details.innerText(), /图片生成|视频生成/);
  const usage = page.locator('.workbench-settings__content');
  assert.match(await usage.innerText(), /-2\.1305/);
  assert.match(await usage.innerText(), /输入 14,520/);
  assert.match(await usage.innerText(), /末次结算后可用积分 70.50/);
  await capture('usage-dark-narrow');
  await page.locator('#root').evaluate(el => el.classList.remove('dark'));
  await capture('usage-light-narrow');
  await page.locator('#root').evaluate(el => el.classList.add('dark'));
  await summary.click();
  assert.equal(await details.count(), 0);
  assert.match(await usage.innerText(), /图片生成 · Image Pro/);
  assert.match(await usage.innerText(), /视频生成 · Video Pro/);

  await button('模型价格表').click();
  assert.equal((await calls()).length, 1);
  await page.evaluate(() => { globalThis.hold = true; });
  await button('刷新').click();
  assert.equal(await button('刷新中…').isDisabled(), true);
  assert.match(await prices.innerText(), /120\s*\/ 百万 Token/);
  await page.evaluate(() => { globalThis.release(); globalThis.hold = false; });
  await prices.getByText('160.25', { exact: true }).waitFor();
  assert.equal((await calls()).length, 2);
  await page.evaluate(() => { globalThis.failNext = true; });
  await button('刷新').click();
  await page.getByRole('alert').waitFor();
  assert.match(await prices.innerText(), /当前显示上次保存的价格/);
  assert.match(await prices.innerText(), /160.25/);
  assert.equal((await calls()).length, 3);
  await capture('prices-failed-refresh');

  await page.reload();
  await page.evaluate(() => globalThis.ready);
  await button('模型价格表').click();
  await prices.getByText('160.25', { exact: true }).waitFor();
  assert.deepEqual(await calls(), []);
  await page.clock.setFixedTime(new Date(2026, 11, 18, 8, 0));
  await page.reload();
  await page.evaluate(() => globalThis.ready);
  assert.deepEqual(await calls(), ['get_cloud_price_list']);
  await button('模型价格表').click();
  await prices.getByText('120', { exact: true }).waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual(errors, []);
});
