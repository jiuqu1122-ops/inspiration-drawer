import assert from 'node:assert/strict';
import { join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

// Real Workbench components and styles. All Tauri calls, including the native
// file chooser and MCP probes, are simulated inside an offline browser context.
const repo = fileURLToPath(new URL('../../', import.meta.url));
const origin = 'https://drawer-connections.test';
const fixture = {
  executable: 'C:\\Program Files\\KeyShot MCP\\Scripts\\keyshot-mcp.exe',
  directory: 'D:\\模型资料\\Product Design\\KeyShot Projects',
  scripts: 'D:\\模型资料\\KeyShot Studio\\Scripts',
  argument: 'D:\\素材库\\Render Settings\\默认 模板.json',
  proxy: 'http://127.0.0.1:7897',
};

async function buildUi() {
  const entry = join(repo, '__workbench_connections_ui__.tsx').replaceAll('\\', '/');
  const bundle = await build({
    root: repo, configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    plugins: [{
      name: 'workbench-connections-ui',
      resolveId(id) { if (id.replaceAll('\\', '/') === entry) return entry; },
      load(id) {
        if (id !== entry) return;
        return `
          import '/src/index.css';
          import '/src/features/drawer/components/workbench.css';
          import { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { AppConfirmationHost } from '/src/app/components/AppConfirmation';
          import { WorkbenchSettings, resolveWorkbenchSettingsSection } from '/src/features/drawer/components/WorkbenchSettings';
          import { WorkbenchNetworkSettings } from '/src/features/drawer/components/WorkbenchNetworkSettings';
          function Fixture() {
            const [tab, change] = useState('harness-mcp');
            return <div data-drawer-shell="true" style={{position:'absolute', inset:0}}>
              <div className="workbench-settings-layer" data-drawer-settings-panel="true">
                <WorkbenchSettings active={resolveWorkbenchSettingsSection(tab)} onChange={change} onClose={()=>{}}>
                  <div data-settings-key="network"><WorkbenchNetworkSettings /></div>
                </WorkbenchSettings>
              </div>
              <AppConfirmationHost/>
            </div>;
          }
          createRoot(document.getElementById('root')).render(<Fixture/>);
        `;
      },
    }],
    build: { write: false, lib: { entry, formats: ['es'] }, rollupOptions: { output: { inlineDynamicImports: true } } },
  });
  const { output } = Array.isArray(bundle) ? bundle[0] : bundle;
  return {
    '/': ['text/html', '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/ui.css"><div class="drawer-theme" id="root"></div><script type="module" src="/ui.js"></script>'],
    '/ui.js': ['application/javascript', output.find(o => o.type === 'chunk' && o.isEntry).code],
    '/ui.css': ['text/css', output.find(o => o.type === 'asset' && o.fileName.endsWith('.css')).source],
  };
}

function mockTauri(paths) {
  const servers = { existing: { transport: 'streamable-http', url: 'https://existing.test/mcp', enabled: false } };
  let direct = false;
  const network = message => ({ direct, route: direct ? '直连' : '手动代理', message });
  const calls = window.calls = [];
  window.unexpected = [];
  window.__TAURI_INTERNALS__ = {
    async invoke(command, args) {
      const request = command === 'desktop_harness_capability' ? args.request : { operation: command, ...args };
      calls.push(structuredClone(request));
      switch (request.operation) {
        case 'mcp_config': return structuredClone(servers);
        case 'mcp_list': return Object.keys(servers).map(name => ({ name, status: { state: 'disconnected' } }));
        case 'mcp_keyshot_status': return window.bundled === true;
        case 'mcp_keyshot_scripts': return { copied: 2 };
        case 'mcp_entry': {
          const { name, expected, entry, preset } = request;
          if (JSON.stringify(servers[name] ?? null) !== JSON.stringify(expected)) throw new Error('Stale configuration');
          if (entry === null) delete servers[name];
          else servers[name] = preset === 'keyshot' ? {
            transport: 'stdio', command: 'C:\\Program Files\\Drawer\\python.exe',
            args: ['-I', '-B', '-S', 'C:\\Program Files\\Drawer\\ks\\launch.py'],
          } : entry;
          return;
        }
        case 'mcp_probe': return request.name === 'figma' ? { ok: true, toolNames: ['read', 'inspect'] }
          : { ok: false, stage: 'connect', message: '请打开 KeyShot 并运行 MCP start。' };
        case 'plugin:dialog|open':
          return request.options.directory ? (window.bundled ? paths.scripts : paths.directory) : paths.executable;
        case 'get_network_proxy': return direct ? '' : paths.proxy;
        case 'network_repair_status': return network('');
        case 'repair_network':
          await new Promise(resolve => { window.completeRepair = resolve; });
          direct = true;
          return network('已切换为应用直连。');
        case 'restore_network':
          if (window.failRestore) throw new Error('Simulated network config write failure');
          direct = false;
          return network('已恢复修复前的代理设置。');
        default:
          window.unexpected.push(request.operation);
          throw new Error('Unexpected IPC ' + request.operation);
      }
    },
  };
}

test('offline Edge exercises MCP setup, paths containing spaces and reversible app-only network repair', {
  skip: process.platform !== 'win32', timeout: 90_000,
}, async t => {
  const runtime = process.env.DRAWER_HARNESS_RUNTIME;
  const core = process.env.PLAYWRIGHT_CORE_PATH || (runtime && join(runtime, 'node_modules/playwright-core/index.mjs'));
  const { chromium } = await import(core ? pathToFileURL(core).href : 'playwright-core');
  const files = await buildUi();
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', offline: true, viewport: { width: 1080, height: 760 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const asset = url.origin === origin && files[url.pathname];
    return asset ? route.fulfill({ contentType: asset[0], body: asset[1] }) : route.abort();
  });
  await page.addInitScript(mockTauri, fixture);
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const calls = op => page.evaluate(op => window.calls.filter(r => r.operation === op), op);
  const server = name => page.locator('.workbench-mcp__servers .workbench-settings__row')
    .filter({ has: page.getByRole('heading', { name, exact: true }) });
  const checkWidth = async name => {
    const { overflow, clipped } = await page.locator('.workbench-settings__view').evaluate(el => {
      const frame = el.getBoundingClientRect();
      const clipped = [...el.querySelectorAll('button, input, select, textarea')].filter(control => {
        const rect = control.getBoundingClientRect();
        return rect.width && (rect.left < Math.max(frame.left, 0) - 1 || rect.right > Math.min(frame.right, innerWidth) + 1);
      }).map(control => control.getAttribute('aria-label') || control.textContent || control.placeholder);
      return { overflow: el.scrollWidth - el.clientWidth, clipped };
    });
    assert.ok(overflow <= 1, name + ' horizontal overflow ' + overflow);
    assert.deepEqual(clipped, [], name + ' contains clipped controls');
    if (process.env.DRAWER_UI_SCREENSHOT_DIR) await page.screenshot({
      path: join(process.env.DRAWER_UI_SCREENSHOT_DIR, 'workbench-' + name + '.png'), animations: 'disabled',
    });
  };
  await page.goto(origin);
  await server('existing').waitFor();
  await button('添加服务器').click();
  await button('Figma 桌面版').click();
  assert.equal(await page.getByLabel('名称', { exact: true }).inputValue(), 'figma');
  const figmaUrl = 'http://127.0.0.1:3845/mcp';
  assert.equal(await page.getByLabel('服务器地址').inputValue(), figmaUrl);
  assert.match(await page.locator('.workbench-mcp__editor').innerText(), /启用桌面 MCP/);
  await checkWidth('figma');
  await button('保存服务器').click();
  await server('figma').waitFor();
  assert.deepEqual(await calls('mcp_entry'), [{ operation: 'mcp_entry', name: 'figma',
    expected: null, entry: { transport: 'streamable-http', url: figmaUrl } }]);
  assert.equal((await calls('mcp_probe')).length, 0);
  await button('测试连接', server('figma')).click();
  await server('figma').getByText(/测试通过.*2 个工具/).waitFor();

  await page.setViewportSize({ width: 610, height: 740 });
  await page.locator('#root').evaluate(el => el.classList.add('dark'));
  await button('添加服务器').click();
  await button('KeyShot').click();
  await button('选择程序').click();
  await button('选择文件夹').click();
  assert.equal(await page.getByLabel('启动程序').inputValue(), fixture.executable);
  assert.equal(await page.getByLabel(/工作目录/).inputValue(), fixture.directory);
  for (const [i, value] of ['--input', fixture.argument].entries()) {
    await button('＋ 添加参数').click();
    await page.getByLabel('启动参数 ' + (i + 1)).fill(value);
  }
  await checkWidth('keyshot-narrow');
  await button('保存并启动').click();
  await server('keyshot').waitFor();
  const entry = { transport: 'stdio', command: fixture.executable, args: ['--input', fixture.argument], cwd: fixture.directory };
  assert.deepEqual((await calls('mcp_entry'))[1], { operation: 'mcp_entry', name: 'keyshot', expected: null, entry });
  await button('编辑', server('keyshot')).click();
  assert.equal(await page.getByLabel('启动参数 2').inputValue(), fixture.argument);
  await button('取消').click();
  assert.deepEqual((await calls('mcp_probe')).map(r => r.name), ['figma']);
  await button('测试连接', server('keyshot')).click();
  await server('keyshot').getByText(/连接握手.*MCP start/).waitFor();
  assert.deepEqual((await calls('mcp_probe')).map(r => r.name), ['figma', 'keyshot']);
  assert.equal(await server('existing').isVisible(), true);
  await checkWidth('mcp-narrow');

  // Removing an explicitly configured server must not auto-install a preset.
  // Simulate an updated package that now contains the bundled runtime.
  const dialog = page.getByRole('dialog', { name: '移除 MCP 服务器' });
  await button('移除', server('keyshot')).click();
  await button('取消', dialog).click();
  assert.equal((await calls('mcp_entry')).length, 2);
  await page.evaluate(() => { window.bundled = true; });
  await button('移除', server('keyshot')).click();
  await button('确认', dialog).click();
  await server('keyshot').waitFor({ state: 'detached' });
  assert.deepEqual((await calls('mcp_entry'))[2], { operation: 'mcp_entry', name: 'keyshot', expected: entry, entry: null });
  await button('添加服务器').click();
  await button('恢复预置 KeyShot').click();
  const builtin = server('KeyShot MCP · 预置');
  await builtin.waitFor();
  assert.deepEqual((await calls('mcp_entry'))[3], { operation: 'mcp_entry', name: 'keyshot', expected: null, preset: 'keyshot' });
  assert.equal((await calls('mcp_keyshot_scripts')).length, 0);
  await button('安装连接脚本', builtin).click();
  await builtin.getByText(/已安装连接脚本.*MCP start/).waitFor();
  assert.deepEqual(await calls('mcp_keyshot_scripts'), [{ operation: 'mcp_keyshot_scripts', directory: fixture.scripts }]);
  await checkWidth('keyshot-bundled');

  await button('网络代理与修复').click();
  const proxy = page.getByLabel('代理地址');
  assert.equal(await proxy.inputValue(), fixture.proxy);
  const restore = button('恢复原设置');
  assert.equal(await restore.count(), 0);
  await button('一键修复').click();
  assert.equal(await button('正在检测…').isDisabled(), true);
  assert.equal(await button('保存').isDisabled(), true);
  await page.evaluate(() => window.completeRepair());
  await restore.waitFor();
  assert.equal(await proxy.inputValue(), '');
  await page.getByText(/当前连接.*直连.*修复后/).waitFor();
  await checkWidth('direct-narrow');
  await page.evaluate(() => { window.failRestore = true; });
  await restore.click();
  await page.getByRole('alert').filter({ hasText: /重新打开此页/ }).waitFor();
  assert.equal(await restore.isVisible(), true);
  await page.evaluate(() => { window.failRestore = false; });
  await restore.click();
  await page.getByText(/已恢复修复前/).waitFor();
  assert.equal(await restore.count(), 0);
  assert.equal(await proxy.inputValue(), fixture.proxy);
  assert.equal((await calls('repair_network')).length, 1);
  assert.equal((await calls('restore_network')).length, 2);
  assert.deepEqual(await page.evaluate(() => window.unexpected), []);
  assert.deepEqual(errors, []);
});
