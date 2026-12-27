/* global crypto, document, getComputedStyle, innerHeight, location */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { build } from 'vite';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const { version: bundledVersion } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
const entry = join(repo, '__update_ui__.jsx').replaceAll('\\', '/');
const origin = 'https://app-update.test';

const edge = { skip: process.platform !== 'win32', timeout: 90_000 };
async function renderWorkbench(t, screen) {
  const runtime = process.env.DRAWER_HARNESS_RUNTIME;
  const core = process.env.PLAYWRIGHT_CORE_PATH || (runtime && join(runtime, 'node_modules/playwright-core/index.mjs'));
  const { chromium } = await import(core ? pathToFileURL(core).href : 'playwright-core');
  const bundle = await build({
    root: repo, configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
    define: { 'process.env.NODE_ENV': JSON.stringify('production'), 'import.meta.env.VITE_DISABLE_APP_UPDATES': 'false' },
    plugins: [{
      name: 'update-ui',
      resolveId(id) { if (id.replaceAll('\\', '/') === entry) return entry; },
      load(id) {
        if (id !== entry) return;
        return `
          import { createRoot } from 'react-dom/client';
          import { useState } from 'react';
          import '/src/index.css';
          import { WorkbenchRail } from '/src/features/drawer/components/WorkbenchRail.tsx';
          import { EnterpriseDialog } from '/src/features/drawer/components/EnterpriseDialog.tsx';
          import { AppUpdatePanel } from '/src/components/AppUpdatePanel.tsx';
          import { useAppUpdate } from '/src/hooks/useAppUpdate.ts';
          const noop = () => {};
          function Fixture() {
            const update = useAppUpdate({ isMainDrawerWindow: true, showToast: noop });
            window.check = () => update.checkAndInstallAppUpdate({ silent: true });
            const start = () => update.checkAndInstallAppUpdate();
            return <>
              <AppUpdatePanel store={update.updateStore} onUpdate={start} onDownload={update.confirmUpdateDownload} onDismiss={update.dismissUpdate}
                onRestart={() => update.restartToUpdate(async () => window.calls.push('save'))} />
              <div data-drawer-shell="true" style={{display:'flex', height:'100%', pointerEvents:'auto'}}>
                <WorkbenchRail page="chat" panel={null} docked={false} onPanelChange={noop}
                  account={{ name:'User', initial:'U', actions:[] }} quotaAccount={null}
                  onUpdate={start} checkingUpdate={update.isCheckingAppUpdate} updateAction={update.updateAction} />
              </div>
            </>;
          }
          function EnterpriseFixture() {
            const [enterprise, setEnterprise] = useState({
              userId: 'owner', owner: { name: '创意工作室' }, selectedMemberId: null,
              memberships: [{ id: 'other', name: '设计组', joined: true, availableCredits: '75.120000' }]
            });
            return <EnterpriseDialog enterprise={enterprise} personal="1000.000000" close={noop}
              refresh={async () => {
                const updated = { ...enterprise, selectedMemberId: window.selected ?? null };
                setEnterprise(updated);
                return { enterprise: updated };
              }} />;
          }
          createRoot(document.getElementById('root')).render(location.hash.startsWith('#enterprise') ? <EnterpriseFixture /> : <Fixture />);
        `;
      },
    }],
    build: { write: false, minify: false, lib: { entry, formats: ['es'] },
      rollupOptions: { output: { inlineDynamicImports: true } } },
  });
  const output = (Array.isArray(bundle) ? bundle[0] : bundle).output;
  const files = {
    '/': ['text/html', '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/main.css"><div id="root" class="drawer-theme" style="pointer-events:none;position:relative"></div><script type="module" src="/main.js"></script>'],
    '/main.js': ['application/javascript', output.find(o => o.type === 'chunk' && o.isEntry).code],
    '/main.css': ['text/css', output.find(o => o.type === 'asset' && o.fileName.endsWith('.css')).source],
  };
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', offline: true, viewport: { width: 620, height: 640 }, deviceScaleFactor: 1.5 });
  page.setDefaultTimeout(6_000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const asset = url.origin === origin && files[url.pathname];
    return asset ? route.fulfill({ contentType: asset[0], body: asset[1] }) : route.abort();
  });
  await page.addInitScript(({ notes, currentVersion }) => {
    const w = globalThis;
    w.notes = notes;
    w.calls = [];
    w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    w.__TAURI_INTERNALS__ = {
      transformCallback: fn => fn,
      async invoke(command, args) {
        if (command === 'plugin:app|version') return currentVersion ?? '11.1.13';
        if (command === 'plugin:event|listen') { w.progress = args.handler; return 1; }
        if (command === 'plugin:event|unlisten') return;
        if (command === 'prepare_app_update') {
          if (currentVersion) {
            w.calls.push(args.checkOnly ? 'check' : 'download');
            return { available: false, version: currentVersion, prepared: false, notes: null };
          }
          const release = { available: true, version: '11.1.14', notes: w.notes };
          if (args.checkOnly) { w.calls.push('check'); return { ...release, prepared: false }; }
          if (args.expectedVersion !== release.version) throw Error('Unexpected version');
          w.calls.push('download');
          w.emit = stage => w.progress({ payload: { stage, progressId: args.progressId, version: release.version, loaded: 51, total: 100 } });
          w.emit('downloading');
          return new Promise(resolve => { w.finish = () => resolve({ ...release, prepared: true }); });
        }
        if (command === 'install_prepared_app_update') { w.calls.push('install ' + args.version); return; }
        if (command === 'plugin:process|restart') { w.calls.push('relaunch'); return; }
        if (command === 'enterprise_account') {
          const action = args.action;
          const creating = location.hash === '#enterprise-create';
          if (!action) return { name: '创意工作室', availableCredits: '1234.500000', seatLimit: creating ? 6 : 2,
            members: [
              { id: 'one', email: 'member@example.test', displayName: '小林', joined: true,
                allocatedCredits: '200', consumedCredits: '20.110000', availableCredits: '169.89', reservedCredits: '10' },
              { id: 'two', email: 'invite@example.test', joined: false },
              ...(creating ? ['平面设计', '工业设计', '产品摄影'].map((displayName, i) => ({
                id: 'team' + i, username: 'studio.' + (i+1), email: null, displayName, joined: true,
                allocatedCredits: '100', consumedCredits: '0', availableCredits: '100', reservedCredits: '0',
              })) : []),
              ...(w.created ? [w.created] : []),
            ] };
          if (action.action === 'create') {
            const { password, ...safeAction } = action;
            w.calls.push({ userId: args.userId, action: safeAction, passwordPreserved: password === ' ' + w.testValue + ' ' });
            if (action.username === 'taken') throw Error('enterprise_error: 该企业账号名已被使用，请更换账号名');
            if (action.username === 'full') throw Error('enterprise_error: 子账号名额已满，请联系平台调整上限');
            w.created = { id: 'new', username: action.username, email: null, displayName: action.displayName, joined: true,
              allocatedCredits: '0', consumedCredits: '0', availableCredits: '0', reservedCredits: '0' };
            return { ok: true };
          }
          w.calls.push(args);
          if (action.action === 'ledger') return { items: [{ id: 'one', createdAt: '2026-12-25T02:00:00Z',
            model: '图像模型', type: 'CHARGE', amount: '-20.110000', balanceAfter: '169.89' }], nextCursor: null };
          if (action.action === 'select') w.selected = action.memberId;
          return { ok: true };
        }
        throw Error(command);
      },
    };
  }, screen === 'update-current'
    ? { currentVersion: bundledVersion, notes: null }
    : { notes: readFileSync(join(repo, 'docs/releases/11.1.14.md'), 'utf8') });
  const capture = async name => {
    if (process.env.TEST_LOG_DIR) await page.screenshot({ path: join(process.env.TEST_LOG_DIR, name + '.png') });
  };
  await page.goto(origin + '/#' + screen);
  return { page, errors, capture };
}

test('Edge keeps checks silent, requires confirmation after release notes, then offers restart or later', edge, async t => {
  const { page, errors, capture } = await renderWorkbench(t, 'update');
  const button = page.locator('[data-update-available]');
  const dialog = page.getByRole('dialog', { name: '更新已就绪' });
  await page.getByRole('button', { name: '检查更新' }).waitFor();
  assert.equal(await button.locator('circle').evaluate(el => getComputedStyle(el).fill), 'none');
  await page.evaluate(() => globalThis.check());
  await page.getByRole('button', { name: '查看更新内容' }).waitFor();
  assert.equal(await button.locator('circle').evaluate(el => getComputedStyle(el).fill), 'rgb(37, 99, 235)');
  assert.equal(await button.locator('path').first().evaluate(el => getComputedStyle(el).stroke), 'rgb(255, 255, 255)');
  assert.equal(await page.locator('dialog, .app-update-panel').count(), 0);
  assert.deepEqual(await page.evaluate(() => globalThis.calls), ['check']);
  await button.click();
  const review = page.getByRole('dialog', { name: 'v11.1.14 更新内容' });
  await review.waitFor();
  assert.equal(await review.evaluate(el => el.matches(':modal')), true);
  const notes = review.getByRole('region', { name: '更新内容' });
  assert.equal(await notes.locator('strong').first().innerText(), '共用电脑请先确认登录账号。');
  assert.equal(await notes.locator('h2').count(), 0);
  assert.equal(await notes.evaluate(el => el.scrollHeight > el.clientHeight), true);
  await capture('update-notes-light');
  await page.keyboard.press('Escape');
  await review.waitFor({ state: 'detached' });
  assert.equal(await button.getAttribute('data-update-available'), 'true');
  await page.evaluate(() => globalThis.document.querySelector('#root').classList.add('dark'));
  await button.click();
  await review.waitFor();
  await capture('update-notes-dark');
  await review.getByText('稍后再说').click();
  await review.waitFor({ state: 'detached' });
  await page.evaluate(() => globalThis.document.querySelector('#root').classList.remove('dark'));
  await button.click();
  await review.waitFor();
  assert.deepEqual(await page.evaluate(() => globalThis.calls), ['check']);
  await review.getByText('确认下载').press('Enter');
  const progress = page.getByRole('progressbar', { name: '正在下载更新' });
  assert.equal(await progress.getAttribute('aria-valuenow'), '51');
  await capture('update-download');
  await page.getByRole('button', { name: '收起更新提示' }).click();
  await button.click();
  await progress.waitFor();
  await page.evaluate(() => globalThis.emit('download-finished'));
  await page.getByRole('progressbar', { name: '正在校验更新包' }).waitFor();
  assert.equal(await dialog.count(), 0);
  await page.evaluate(() => globalThis.finish());
  await dialog.waitFor();
  assert.equal(await dialog.evaluate(el => el.matches(':modal')), true);
  assert.equal(await page.evaluate(() => globalThis.document.activeElement.textContent), '稍后重启');
  await capture('update-light');
  await dialog.getByText('稍后重启').click();
  assert.equal(await dialog.count(), 0);
  assert.equal(await button.getAttribute('data-update-available'), 'true');
  await page.evaluate(() => globalThis.document.querySelector('#root').classList.add('dark'));
  await button.click();
  await dialog.waitFor();
  await capture('update-dark');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await button.click();
  assert.deepEqual(await page.evaluate(() => globalThis.calls), ['check', 'download']);
  await dialog.getByText('重启并更新').click();
  await page.waitForFunction(() => globalThis.calls.includes('relaunch'));
  assert.deepEqual(await page.evaluate(() => globalThis.calls), ['check', 'download', 'save', 'install 11.1.14', 'relaunch']);
  assert.deepEqual(errors, []);
});

test('Edge manual checks display a safe, scrollable release preview and handle missing notes', edge, async t => {
  const { page, errors, capture } = await renderWorkbench(t, 'update');
  await page.setViewportSize({ width: 340, height: 390 });
  const button = page.locator('[data-update-available]');
  const notes = page.getByRole('region', { name: '更新内容' });
  await page.evaluate(() => { globalThis.notes = null; });
  await button.click();
  await notes.getByText('此版本暂未提供更新说明。').waitFor();
  await capture('update-notes-fallback');
  await page.keyboard.press('Escape');
  await notes.waitFor({ state: 'detached' });
  await page.evaluate(() => {
    globalThis.notes = [
      '[说明](https://example.test) ![图片](https://example.test/p.png)',
      '<img src="https://example.test/unsafe.png" onerror="throw Error(1)">',
      '- 更新内容\n'.repeat(18),
    ].join('\n\n');
    return globalThis.check();
  });
  await button.click();
  await notes.getByText('说明').waitFor();
  assert.equal(await notes.locator('img, a').count(), 0);
  assert.equal(await notes.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight > el.clientHeight), true);
  await notes.focus();
  await page.keyboard.press('End');
  await page.waitForFunction(() => document.activeElement.scrollTop > 0);
  assert.equal(await page.getByRole('button', { name: '确认下载' }).evaluate(el => el.getBoundingClientRect().bottom < innerHeight), true);
  assert.deepEqual(await page.evaluate(() => globalThis.calls), ['check', 'check']);
  assert.deepEqual(errors, []);
});

test('Edge manual checks show the installed release notes without offering an update', edge, async t => {
  const { page, errors, capture } = await renderWorkbench(t, 'update-current');
  const markdown = readFileSync(join(repo, 'docs/releases', bundledVersion + '.md'), 'utf8');
  const release = unified().use(remarkParse).parse(markdown);
  const text = node => node.children ? node.children.map(text).join('')
    : ['text', 'inlineCode', 'code'].includes(node.type) ? node.value : '';
  const heading = release.children[0];
  if (heading?.type === 'heading' && text(heading).endsWith(bundledVersion)) release.children.shift();
  const body = text(release).replace(/\s+/g, '');
  assert.ok(body, 'The installed release needs a non-empty announcement');

  const check = page.getByRole('button', { name: '检查更新', exact: true });
  const dialog = page.getByRole('dialog');
  const notes = dialog.getByRole('region', { name: '更新内容' });
  const indicator = page.locator('[data-update-available]');
  for (let attempt = 1; attempt <= 2; attempt++) {
    await check.click();
    await dialog.getByText('当前已是最新版本').waitFor();
    assert.equal(await dialog.evaluate(el => el.matches(':modal')), true);
    assert.ok((await dialog.getByRole('heading').first().innerText()).includes(bundledVersion));
    assert.equal((await notes.innerText()).replace(/\s+/g, ''), body);
    assert.deepEqual(await dialog.getByRole('button').allInnerTexts(), ['知道了']);
    assert.equal(await indicator.getAttribute('data-update-available'), 'false');
    if (attempt === 1) {
      await capture('update-current-notes');
      await page.setViewportSize({ width: 340, height: 300 });
      assert.match(await notes.evaluate(el => getComputedStyle(el).overflowY), /^(auto|scroll)$/);
      // A short release may still fit the narrow window without scrolling.
      if (await notes.evaluate(el => el.scrollHeight > el.clientHeight)) {
        await notes.focus();
        await page.keyboard.press('End');
        await page.waitForFunction(() => document.activeElement.scrollTop > 0);
      }
    }
    await dialog.getByRole('button', { name: '知道了', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await check.waitFor();
    assert.equal(await indicator.locator('circle').evaluate(el => getComputedStyle(el).fill), 'none');
    assert.deepEqual(await page.evaluate(() => globalThis.calls), Array(attempt).fill('check'));
  }
  assert.deepEqual(errors, []);
});

test('Enterprise controls enforce seat limits and confirm transfers and device selection', edge, async t => {
  const { page, errors, capture } = await renderWorkbench(t, 'enterprise');
  await page.setViewportSize({ width: 960, height: 680 });
  const dialog = page.getByRole('dialog');
  const click = name => dialog.getByRole('button', { name, exact: true }).click();
  await dialog.getByText('1,234.5').waitFor();
  await page.getByLabel('子账号邮箱').fill('third@example.test');
  assert.equal(await dialog.getByText('邀请成员').isDisabled(), true);
  assert.equal(await dialog.getByRole('button', { name: '创建子账号' }).isDisabled(), true);
  await page.getByLabel('子账号邮箱').fill('');
  await capture('enterprise-owner');
  await click('分配');
  await dialog.getByLabel('积分数量').fill('30.000001');
  await click('下一步');
  assert.deepEqual(await page.evaluate(() => globalThis.calls), []);
  await click('确认分配');
  await dialog.getByText('已分配额度').waitFor();
  const [transfer] = await page.evaluate(() => globalThis.calls);
  assert.equal(transfer.userId, 'owner');
  assert.match(transfer.action.operationId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(transfer.action, { action: 'transfer', direction: 'allocate', memberId: 'one',
    amount: '30.000001', operationId: transfer.action.operationId });
  await click('明细');
  await dialog.getByRole('cell', { name: '实际消费' }).waitFor();
  await dialog.getByText('-20.11').waitFor();
  await click('返回');
  await click('切换额度');
  await click('使用此额度');
  await dialog.getByText('本设备已切换至设计组').waitFor();
  await page.evaluate(() => globalThis.document.querySelector('#root').classList.add('dark'));
  await capture('enterprise-billing');
  await click('使用此额度');
  await dialog.getByText('本设备已切换至个人额度').waitFor();
  const actions = await page.evaluate(() => globalThis.calls.map(c => c.action));
  assert.deepEqual(actions.slice(-2), [{ action: 'select', memberId: 'other' }, { action: 'select', memberId: null }]);
  assert.deepEqual(errors, []);
});

test('Enterprise owners can provision a member without email and manage the new seat', edge, async t => {
  const { page, errors, capture } = await renderWorkbench(t, 'enterprise-create');
  await page.setViewportSize({ width: 960, height: 680 });
  const dialog = page.getByRole('dialog');
  const click = name => dialog.getByRole('button', { name, exact: true }).click();
  await dialog.getByText('5 / 6').waitFor();
  await capture('enterprise-team');
  await click('创建子账号');
  const username = dialog.getByLabel('账号', { exact: true });
  const pass = dialog.getByLabel('密码', { exact: true });
  const confirm = dialog.getByLabel('确认密码');
  assert.equal(await dialog.locator('[type="email"]').count(), 0);
  assert.equal(await pass.getAttribute('type'), 'password');
  assert.equal(await confirm.getAttribute('type'), 'password');
  assert.match(await dialog.innerText(), /子账号登录/);
  await username.fill('design.04');
  await dialog.getByLabel('显示名（选填）').fill('小周');
  await capture('enterprise-create');
  await page.evaluate(() => { document.querySelector('#root').classList.add('dark'); });
  await capture('enterprise-create-dark');
  await page.setViewportSize({ width: 340, height: 550 });
  assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await page.setViewportSize({ width: 960, height: 680 });
  const value = await page.evaluate(() => { globalThis.testValue = crypto.randomUUID(); return ' ' + globalThis.testValue + ' '; });
  await username.fill('_bad');
  await pass.fill(value);
  await confirm.fill(value);
  await click('确认创建');
  await dialog.getByRole('alert').getByText(/字母或数字开头/).waitFor();
  await username.fill('taken');
  await pass.fill('        ');
  await click('确认创建');
  await dialog.getByText(/不能全为空格/).waitFor();
  await pass.fill(value);
  await confirm.fill(value.trim());
  await click('确认创建');
  await dialog.getByText('两次输入的密码不一致。').waitFor();
  assert.equal(await page.evaluate(() => globalThis.calls.length), 0);
  await confirm.fill(value);
  await click('确认创建');
  await dialog.getByText(/账号名已被使用/).waitFor();
  assert.equal((await pass.inputValue()).length + (await confirm.inputValue()).length, 0);
  await username.fill('full');
  await pass.fill(value);
  await confirm.fill(value);
  await click('确认创建');
  await dialog.getByText(/名额已满/).waitFor();
  await click('返回');
  await click('创建子账号');
  assert.equal((await pass.inputValue()).length + (await confirm.inputValue()).length, 0);
  await username.fill('Design.04');
  await dialog.getByLabel('显示名（选填）').fill('小周');
  await pass.fill(value);
  await confirm.fill(value);
  await click('确认创建');
  await dialog.getByText('6 / 6').waitFor();
  assert.deepEqual(await page.evaluate(() => globalThis.calls.at(-1)), {
    userId: 'owner', action: { action: 'create', username: 'design.04', displayName: '小周' }, passwordPreserved: true,
  });
  assert.equal(await dialog.getByRole('button', { name: '创建子账号' }).isDisabled(), true);
  assert.equal(await page.evaluate(() => document.body.innerText.includes(globalThis.testValue)), false);
  const member = dialog.getByRole('row', { name: /小周.*design\.04/ });
  const status = await dialog.getByRole('status').boundingBox();
  assert.ok(status && status.y + status.height <= 680);
  assert.ok(await member.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const table = el.closest('.enterprise-dialog__scroll').getBoundingClientRect();
    return rect.top >= table.top && rect.bottom <= table.bottom + 1;
  }));
  await capture('enterprise-created');
  await dialog.getByRole('searchbox').fill('DESIGN.04');
  assert.equal(await dialog.locator('tbody tr').count(), 1);
  assert.equal(await member.getByText('收回').isDisabled(), true);
  await member.getByText('分配').click();
  await dialog.getByText('design.04').waitFor();
  await click('取消');
  await member.getByText('明细').click();
  await dialog.getByText(/design\.04 · 仅显示企业积分/).waitFor();
  assert.deepEqual(await page.evaluate(() => globalThis.calls.at(-1).action.memberId), 'new');
  assert.deepEqual(errors, []);
});
