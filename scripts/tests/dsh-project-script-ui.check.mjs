import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { build } from 'vite';

// Run on Windows with the built local worker, Edge and playwright-core.
// PLAYWRIGHT_CORE_PATH can point at an existing Playwright installation's index.mjs.
const repo = fileURLToPath(new URL('../../', import.meta.url));
const runtime = process.env.DRAWER_HARNESS_RUNTIME || join(repo, 'src-tauri/resources/chat-harness/runtime');
const html = '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/chat.css"><div id="root"></div><script type="module" src="/chat.js"></script>';
const source = [
  "Set-Content -LiteralPath (Join-Path $PSScriptRoot 'proof.txt') -Value 'approved project script' -NoNewline",
  "Write-Output 'project-script-ok'",
].join('\n');
const write = { operation: 'write', path: 'report.ps1', content: source };
const run = { operation: 'run', path: '.', command: "& '.\\report.ps1'" };

test('Chat creates a reviewable project script, refuses a declined run, and runs it once after approval', {
  skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 90_000,
}, async t => {
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE_PATH ? pathToFileURL(process.env.PLAYWRIGHT_CORE_PATH).href : 'playwright-core');
  const { dispatchLocalFeature } = await import('../../src-tauri/harness-host/features/dispatch.mjs');
  const root = await mkdtemp(join(tmpdir(), 'drawer-project-script-'));
  t.after(async () => {
    for (const name of await readdir(root)) await unlink(join(root, name));
    await rmdir(root);
  });
  const bundle = await build({ root: repo, configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: { write: false, minify: false, lib: {
      entry: join(repo, 'scripts/tests/fixtures/dsh-project-script-ui.jsx'), formats: ['es'],
    }, rollupOptions: { output: { inlineDynamicImports: true } } },
  });
  const outputs = (Array.isArray(bundle) ? bundle[0] : bundle).output;
  const js = outputs.find(o => o.type === 'chunk' && o.isEntry).code;
  const css = outputs.find(o => o.type === 'asset' && o.fileName.endsWith('.css')).source;
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.setDefaultTimeout(10_000);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'https://project-script.test') return route.abort();
    const asset = { '/': ['text/html', html], '/chat.js': ['application/javascript', js], '/chat.css': ['text/css', css] }[url.pathname];
    return asset ? route.fulfill({ contentType: asset[0], body: asset[1] }) : route.abort();
  });
  await page.addInitScript(fixture => { globalThis.projectFixture = fixture; }, { root, write, run });
  const reviews = [], executions = [];
  await page.exposeFunction('projectFixtureHost', async (command, args) => {
    if (command === 'desktop_harness_capability') {
      assert.equal(args.request.operation, 'approval_review');
      const receipt = await dispatchLocalFeature({ ...args.request, conversationId: args.conversationId }, root, new globalThis.AbortController().signal);
      reviews.push(receipt);
      return receipt;
    }
    // This isolated page may only invoke these two fixed, harmless payloads in its own temporary directory.
    assert.equal(command, 'desktop_harness_local_tool');
    assert.equal(args.tool, 'local_project');
    assert.deepEqual(args.args, args.args.operation === 'write' ? write : run);
    executions.push({ callId: args.requestId, conversationId: args.conversationId });
    const stdout = execFileSync(join(runtime, 'node.exe'), [join(runtime, 'local-tools.mjs')], {
      input: JSON.stringify({ type: 'start', tool: args.tool, root, sandboxMode: 'danger-full-access', args: args.args }) + '\n',
      encoding: 'utf8', timeout: 20_000, windowsHide: true,
    });
    const response = JSON.parse(stdout);
    assert.ok(!response.error, response.error);
    return response.result;
  });
  await page.goto('https://project-script.test');
  const editor = page.getByRole('textbox', { name: '聊天消息' });
  const approve = page.getByRole('button', { name: '允许一次', exact: true });
  const preview = page.locator('.chat-approval__command');
  const send = async text => { await editor.fill(text); await editor.press('Enter'); };
  try {
    await send('Create report.ps1 in this project and run it.');
    await approve.waitFor();
    assert.deepEqual(await readdir(root), []);
    assert.ok((await page.locator('.chat-approval__details pre').textContent()).includes('project-script-ok'));
    await approve.click();
    await preview.waitFor();
    assert.equal(await preview.textContent(), run.command);
    assert.equal(await readFile(join(root, 'report.ps1'), 'utf8'), source);
    await page.getByRole('button', { name: '拒绝', exact: true }).click();
    await preview.waitFor({ state: 'detached' });
    assert.deepEqual(await readdir(root), ['report.ps1']);
    assert.equal(executions.length, 1);
    await send('Run the existing report.ps1.');
    await preview.waitFor();
    assert.equal(await preview.textContent(), run.command);
    assert.deepEqual(await readdir(root), ['report.ps1']);
    await approve.click();
    await page.getByText('Verified project-script-ok.', { exact: true }).first().waitFor();
    assert.equal(await readFile(join(root, 'proof.txt'), 'utf8'), 'approved project script');
    assert.equal(executions.length, 2);
    assert.deepEqual(reviews.map(r => r.outcome), ['allowed-once', 'rejected', 'allowed-once']);
    assert.deepEqual(executions, [reviews[0], reviews[2]].map(({ callId, conversationId }) => ({ callId, conversationId })));
    assert.notEqual(reviews[1].callId, reviews[2].callId);
    assert.deepEqual(pageErrors, []);
  } catch (error) {
    throw new Error(`${error.message}\n${pageErrors.join('\n')}\n${(await page.locator('body').innerText()).slice(-2000)}`, { cause: error });
  }
});
