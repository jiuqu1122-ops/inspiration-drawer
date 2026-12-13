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

const broken = "Write-Output ('repair-ok'";
const fixed = broken + ')';
const checkSyntax = { operation: 'run', path: '.', command: [
  '$tokens = $null; $issues = $null',
  "[void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $PWD.Path 'repair.ps1'), [ref]$tokens, [ref]$issues)",
  'if ($issues.Count -gt 0) {',
  '  $issue = $issues[0]',
  "  [Console]::Error.WriteLine(('repair.ps1:{0}:{1}: {2}: {3}' -f $issue.Extent.StartLineNumber, $issue.Extent.StartColumnNumber, $issue.ErrorId, $issue.Message))",
  '  exit 23',
  '}',
  "Write-Output 'repair-syntax-ok'",
].join('\n') };

// Supply a second model callback only to the test fixture. Keep its real DSH
// transport, ChatView, permission policy, tool router and worker unmodified.
const repairModel = {
  name: 'project-script-repair-model', enforce: 'pre',
  resolveId(source, importer) {
    if (importer?.endsWith('/fixtures/dsh-project-script-ui.jsx') && source.endsWith('/testSupport/dshTestTransport')) {
      return '\0project-script-model';
    }
  },
  load(id) {
    if (id !== '\0project-script-model') return;
    return [
      "import { createDshTestTransport as create, DshTestChannel } from '/src/features/chat/runtime/testSupport/dshTestTransport.ts';",
      'export { DshTestChannel };',
      'export function createDshTestTransport(options) {',
      "  if (location.search !== '?repair') return create(options);",
      '  return create({ ...options, forward(request, round) {',
      "    const project = request.tools.find(t => t.function.name === 'local_project');",
      '    const last = request.messages.at(-1);',
      '    return window.repairModelRound(round, project?.function.parameters.properties.operation.enum,',
      "      last?.role === 'tool' ? { id: last.tool_call_id, content: last.content } : null);",
      '  } });',
      '}',
    ].join('\n');
  },
};

test('Chat delegates ordinary project scripts to alpha.4 without secondary artifact probes', {
  skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 120_000,
}, async t => {
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE_PATH ? pathToFileURL(process.env.PLAYWRIGHT_CORE_PATH).href : 'playwright-core');
  const root = await mkdtemp(join(tmpdir(), 'drawer-project-script-'));
  t.after(async () => {
    for (const name of await readdir(root)) await unlink(join(root, name));
    await rmdir(root);
  });
  const bundle = await build({ root: repo, configFile: false, logLevel: 'error', plugins: [repairModel], esbuild: { jsx: 'automatic' },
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
  const page = await browser.newPage({ serviceWorkers: 'block', offline: true });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.setDefaultTimeout(35_000);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'https://project-script.test') return route.abort();
    const asset = { '/': ['text/html', html], '/chat.js': ['application/javascript', js], '/chat.css': ['text/css', css] }[url.pathname];
    return asset ? route.fulfill({ contentType: asset[0], body: asset[1] }) : route.abort();
  });
  await page.addInitScript(fixture => { globalThis.projectFixture = fixture; }, { root, write, run });
  const artifactProbes = [], executions = [], repairReceipts = [], modelChecks = [];
  const edit = { operation: 'replace', path: 'repair.ps1', oldText: broken, newText: fixed };
  const versionedEdit = { ...edit };
  const repairSteps = [
    ['create-broken', { operation: 'write', path: 'repair.ps1', content: broken }],
    ['diagnose', checkSyntax],
    ['missing-version', edit],
    ['read-broken', { operation: 'read', path: 'repair.ps1' }],
    ['repair', versionedEdit],
    ['recheck', checkSyntax],
  ];
  const hostSteps = repairSteps.filter(([id]) => id !== 'missing-version');
  await page.exposeFunction('repairModelRound', (round, operations, last) => {
    assert.equal(new URL(page.url()).search, '?repair');
    assert.ok(['read', 'write', 'replace', 'run'].every(op => operations.includes(op)));
    const sent = repairSteps.slice(0, round - 1).filter(([id]) => id !== 'missing-version').length;
    assert.equal(repairReceipts.length, sent);
    if (round > 1) {
      const [previousId, payload] = repairSteps[round - 2];
      assert.equal(last.id, previousId);
      const message = JSON.parse(last.content);
      const receipt = message.isError === true ? message.output : message;
      const host = repairReceipts.at(-1);
      if (previousId === 'missing-version') {
        // The UI must return this rejection to the model without dispatching any edit.
        assert.equal(message.isError, true);
        assert.equal(receipt.dispatched, false);
        assert.match(receipt.error, /版本|version/i);
        assert.match(receipt.nextStep, /read.*version/);
        modelChecks.push('edit-not-dispatched');
      } else if (payload.operation === 'run') {
        // Inspect what actually reached the model, not just the worker's raw reply.
        assert.equal(receipt.exitCode, host.exitCode);
        assert.equal(receipt.timedOut, false);
        if (previousId === 'diagnose') {
          assert.equal(receipt.exitCode, 23);
          assert.equal(receipt.stderr, host.stderr);
          assert.match(receipt.stderr, /repair\.ps1:1:\d+: MissingEndParenthesisInExpression: \S+/);
        } else {
          assert.notEqual(message.isError, true);
          assert.equal(receipt.exitCode, 0);
          assert.equal(receipt.stdout.trim(), 'repair-syntax-ok');
          assert.equal(receipt.stderr.trim(), '');
        }
        modelChecks.push(receipt.exitCode);
      } else {
        assert.equal(receipt.path, payload.path);
        assert.ok(receipt.version && receipt.version === host.version);
        if (previousId === 'read-broken') {
          assert.equal(receipt.content, broken);
          versionedEdit.version = receipt.version;
        } else if (previousId === 'repair') {
          assert.equal(receipt.operation, 'update');
          assert.notEqual(receipt.version, versionedEdit.version);
        }
      }
    }
    if (round === repairSteps.length + 1) return { content: 'Repair passed syntax check.', toolCalls: [] };
    const [id, payload] = repairSteps[round - 1];
    return { content: '', toolCalls: [{ id, name: 'local_project', arguments: JSON.stringify(payload) }] };
  });
  await page.exposeFunction('projectFixtureHost', async (command, args) => {
    if (command === 'desktop_runtime_verify_artifact') {
      artifactProbes.push(args.reference);
      throw new Error('Ordinary scripts must not trigger a secondary artifact probe');
    }
    // Reject every payload outside the ordered fixture, before starting the worker.
    const query = new URL(page.url()).search;
    assert.ok(query === '' || query === '?repair');
    const repairing = query === '?repair';
    assert.equal(command, 'desktop_harness_local_tool');
    assert.equal(args.tool, 'local_project');
    const expected = repairing ? hostSteps[repairReceipts.length]?.[1] : [write, run][executions.length];
    executions.push({ operation: args.args.operation, callId: args.requestId, conversationId: args.conversationId });
    assert.ok(expected);
    assert.deepEqual(args.args, expected);
    const stdout = execFileSync(join(runtime, 'node.exe'), [join(runtime, 'local-tools.mjs')], {
      input: JSON.stringify({ type: 'start', tool: args.tool, root, sandboxMode: 'danger-full-access', args: args.args }) + '\n',
      encoding: 'utf8', timeout: 20_000, windowsHide: true,
    });
    const response = JSON.parse(stdout);
    assert.ok(!response.error, response.error);
    if (repairing) repairReceipts.push(response.result);
    return response.result;
  });
  await page.goto('https://project-script.test/?readonly');
  const editor = page.getByRole('textbox', { name: '聊天消息' });
  const send = async () => { await editor.fill('Create report.ps1 in this project and run it.'); await editor.press('Enter'); };
  try {
    await send();
    await page.getByText('Read-only project.', { exact: true }).first().waitFor();
    assert.deepEqual(await readdir(root), []);
    assert.deepEqual(executions, []);
    await page.goto('https://project-script.test/');
    await send();
    await page.getByText('Verified project-script-ok.', { exact: true }).first().waitFor();
    assert.equal(await readFile(join(root, write.path), 'utf8'), source);
    assert.equal(await readFile(join(root, 'proof.txt'), 'utf8'), 'approved project script');
    assert.deepEqual(executions.map(item => item.operation), ['write', 'run']);
    assert.equal(executions[0].conversationId, executions[1].conversationId);
    assert.notEqual(executions[0].callId, executions[1].callId);
    assert.deepEqual(artifactProbes, []);

    await t.test('the model recovers from a parser failure and a missing edit version, then rechecks the file in the same turn', async () => {
      await page.goto('https://project-script.test/?repair');
      await editor.fill('Write repair.ps1 and syntax-check it. Fix any syntax errors and check it again without executing it.');
      await editor.press('Enter');
      await page.getByText('Repair passed syntax check.', { exact: true }).first().waitFor();
      assert.deepEqual(modelChecks, [23, 'edit-not-dispatched', 0]);
      assert.deepEqual(executions.slice(2).map(item => item.operation), ['write', 'run', 'read', 'replace', 'run']);
      assert.equal(new Set(executions.slice(2).map(item => item.callId)).size, 5);
      assert.equal(new Set(executions.slice(2).map(item => item.conversationId)).size, 1);
      assert.equal(await readFile(join(root, 'repair.ps1'), 'utf8'), fixed);
      assert.deepEqual(artifactProbes, []);
    });
    assert.deepEqual(pageErrors, []);
  } catch (error) {
    throw new Error(`${error.message}\n${pageErrors.join('\n')}\n${(await page.locator('body').innerText()).slice(-2000)}`, { cause: error });
  }
});
