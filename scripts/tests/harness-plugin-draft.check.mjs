import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { dispatchLocalFeature } from '../../src-tauri/harness-host/features/dispatch.mjs';

const npm = fileURLToPath(new URL('../../src-tauri/harness-host/node_modules/pnpm/bin/pnpm.cjs', import.meta.url));
const capabilities = fileURLToPath(new URL('../../src-tauri/harness-host/capabilities.mjs', import.meta.url));
const localTest = (name, run) => test(name, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'drawer-plugin-authoring-'));
  const root = await realpath(dir);
  t.after(() => rm(root, { recursive: true, force: true }));
  const request = { operation: 'plugin_draft_create', conversationId: `chat-conversation-draft-${randomUUID()}`,
    callId: 'fixture-call', messageId: 'fixture-message', root, expectedRoot: root,
    draft: {
      name: 'fixture-format-text',
      description: 'Format an inline text input.',
      source: [
        'export const inject = ["tools"];',
        'export function apply(ctx) {',
        '  ctx.tools.register({ name: "fixture_format_text", description: "Format text",',
        '    parameters: { text: { type: "string", required: true } },',
        '    output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },',
        '    execute: ({ text }) => text.trim().toUpperCase() });',
        '}',
      ].join('\n'),
    },
  };
  const send = message => dispatchLocalFeature(message, root, new AbortController().signal);
  const dispatch = (patch = {}) => send({ ...request, ...patch });
  const prepare = patch => dispatch({ ...patch, operation: 'plugin_draft_prepare' });
  const approve = (patch = {}, allowOnce = true) => {
    const { callId, messageId, conversationId } = { ...request, ...patch };
    return send({ operation: 'approval_review', toolName: 'create_dsh_plugin', callId, messageId, conversationId, allowOnce });
  };
  const save = async patch => {
    assert.deepEqual(await prepare(patch), { prepared: true });
    assert.equal((await approve(patch)).outcome, 'allowed-once');
    return dispatch(patch);
  };
  return run({ request, dispatch, prepare, approve, save, root, timers: t.mock.timers });
});

localTest('full access still binds one validated draft to the same call, root and live permission', async ({ request, prepare, dispatch }) => {
  const full = { directDraftWrite: true };
  await assert.rejects(dispatch(full), /一次性确认/);
  assert.deepEqual(await prepare(), { prepared: true });
  await assert.rejects(dispatch(full), /一次性确认/);
  const attempt = { ...full, callId: 'full-write' };
  assert.deepEqual(await prepare(attempt), { prepared: true });
  await assert.rejects(dispatch({ callId: attempt.callId }), /一次性确认/);
  await assert.rejects(dispatch({ ...attempt, expectedRoot: 'another-workspace' }), /工作区/);
  await assert.rejects(dispatch({ ...attempt, draft: { ...request.draft, description: 'changed' } }), /一次性确认/);
  await assert.rejects(dispatch({ ...attempt, messageId: 'another-message' }), /一次性确认/);
  assert.equal((await dispatch(attempt)).saved, true);
  await assert.rejects(dispatch(attempt), /一次性确认/);
  const broken = { ...full, callId: 'bad-script', draft: { ...request.draft, source: 'export function apply( {' } };
  assert.equal((await prepare(broken)).prepared, false);
  await assert.rejects(dispatch(broken), /一次性确认/);
});

localTest('writes a reproducible DSH bundle that installs as an npm archive', async ({ request, dispatch, save, root }) => {
  const receipt = await save();
  const [{ path, name, format, size }] = receipt.files;
  assert.equal(name, 'fixture-format-text-0.1.0.tgz');
  assert.equal(format, 'tgz');
  assert.equal(receipt.installSpec, `file:${path}`);
  assert.equal(size, (await readFile(path)).length);
  await assert.rejects(dispatch(), /一次性确认/);
  assert.deepEqual(await save(), receipt);
  assert.deepEqual(await readdir(dirname(path)), [name]);
  await assert.rejects(save({ draft: { ...request.draft, description: 'Changed content' } }), /已有不同内容/);
  const profile = join(root, 'fixture-profile');
  await mkdir(profile);
  // Give pnpm a real private project; otherwise it can select an unrelated ancestor package.json.
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name:'fixture-plugin-profile',private:true }));
  await promisify(execFile)(process.execPath, [npm, 'add', receipt.installSpec, '--ignore-scripts', '--offline'], { cwd: profile });
  const installed = join(profile, 'node_modules', request.draft.name);
  const read = name => readFile(join(installed, name), 'utf8');
  const manifest = JSON.parse(await read('package.json'));
  assert.deepEqual(manifest.dsh, { bundle: { patch: './cordis.patch.yml' } });
  assert(!manifest.scripts);
  assert.deepEqual(JSON.parse(await read('cordis.patch.yml')), [{ insert: [{ id: 'drawer-authored-fixture-format-text', name: manifest.name }] }]);
  assert.equal(await read('index.mjs'), request.draft.source);
});

localTest('installs the authored archive only on approval and invokes the registered DSH tool', async ({ request, save, root }) => {
  const home = join(root, 'harness-profile');
  await mkdir(home);
  const child = spawn(process.execPath, ['--expose-internals', capabilities, home], {
    env: { ...process.env, DSH_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let logs = '';
  child.stderr.on('data', chunk => { logs = (logs + chunk).slice(-20_000); });
  let sequence = 0;
  const rpc = async (operation, fields = {}, expectedError) => {
    const id = String(++sequence);
    child.stdin.write(JSON.stringify({ id, operation, conversationId: request.conversationId, ...fields }) + '\n');
    const line = await lines.next();
    assert(!line.done, logs);
    const result = JSON.parse(line.value);
    assert.equal(result.id, id);
    if (expectedError) assert.match(result.error ?? '', expectedError, logs);
    else assert.equal(result.error, undefined, logs);
    return result.result;
  };
  try {
    const draft = await save();
    assert(!(await rpc('plugin_list')).bundles.some(bundle => bundle.name === draft.name));
    assert.equal((await rpc('plugin_inspect', { spec: draft.installSpec })).status, 'accepted');
    const manager = (await rpc('plugin_tools')).find(tool => tool.name === 'plugin_manager');
    assert(manager);
    const install = { name: manager.name, offer: manager.offer, callId: 'install', messageId: 'test-message',
      args: { action: 'install_bundle', target: draft.installSpec } };
    await rpc('plugin_call', install, /一次性批准/);
    await rpc('plugin_prepare', install);
    await rpc('plugin_decide', { ...install, outcome: 'allowed-once' });
    const result = await rpc('plugin_call', install);
    assert.equal(result.application, 'applied', JSON.stringify(result));
    await rpc('plugin_call', install, /一次性批准/);
    const tool = (await rpc('plugin_tools')).find(tool => tool.bundle === draft.name);
    assert(tool);
    const run = { name: tool.name, offer: tool.offer, callId: 'run', messageId: 'test-message',
      args: { text: '  authored tool  ' } };
    await rpc('plugin_prepare', run);
    await rpc('plugin_decide', { ...run, outcome: 'allowed-once' });
    assert.equal(await rpc('plugin_call', run), 'AUTHORED TOOL');

    const direct = await save({ callId: 'direct-install', draft: { ...request.draft, name: 'fixture-direct-install',
      source: request.draft.source.replace('fixture_format_text', 'fixture_direct_install') } });
    const [archive] = direct.files;
    const target = { archiveId: archive.id.slice('plugin-draft-'.length), path: archive.path };
    await rpc('plugin_install_authored', { ...target, archiveId: 'a'.repeat(20) }, /无效的聊天插件包目录/);
    assert.equal((await rpc('plugin_install_authored', target)).application, 'applied');
    assert.deepEqual(await rpc('plugin_install_authored', target), { application: 'already-installed', enabled: true });
    const revisionDraft = { name: direct.name, description: 'A revised panel', panel: {
      title: 'Formatter', revisionOf: '0.1.0', source: 'function Panel({ React }) { return React.createElement("h1", null, "Updated"); }',
    } };
    const revision = await save({ callId: 'direct-revision', draft: revisionDraft });
    const updated = { archiveId: revision.files[0].id.slice('plugin-draft-'.length), path: revision.files[0].path };
    assert.equal(revision.version, '0.1.1');
    assert.equal((await rpc('plugin_install_authored', updated)).application, 'restart-required');
    assert.equal((await rpc('plugin_list')).bundles.find(item => item.name === direct.name)?.version, '0.1.1');
    await rpc('plugin_install_authored', target, /版本更新/);
    const conflict = await save({ callId: 'different-content', draft: { ...revisionDraft, description: 'Different release' } });
    await rpc('plugin_install_authored', { archiveId: conflict.files[0].id.slice('plugin-draft-'.length),
      path: conflict.files[0].path }, /同一版本/);
  } finally {
    child.stdin.end();
    await exited;
  }
});

localTest('checks syntax and workspace scope without evaluating source', async ({ request, prepare, save, root }) => {
  await assert.rejects(prepare({ expectedRoot: join(root, 'different-project') }), /工作区已切换/);
  await assert.rejects(prepare({ conversationId: 'canvas-chat-conversation-fixture' }), /有效的聊天调用/);
  await assert.rejects(prepare({ draft: { ...request.draft, name: '../unsafe' } }), /草稿参数无效/);
  const invalidSource = await prepare({ draft: { ...request.draft, source: 'export =' } });
  assert.equal(invalidSource.prepared, false);
  assert.equal(invalidSource.repair.section, 'source');
  assert.equal(invalidSource.repair.line, 1);
  assert.deepEqual(await readdir(root), []);
  const neverExecute = await save({ callId: 'syntax-check-only',
    draft: { ...request.draft, source: 'throw new Error("syntax checking must never evaluate"); export function apply() {}' } });
  assert(neverExecute.saved);
});

localTest('binds approval to the exact conversation, message, workspace and draft', async ({ request, dispatch, prepare, approve, root }) => {
  await assert.rejects(dispatch(), /一次性确认/);
  await prepare();
  await assert.rejects(approve({ messageId: 'different-message' }), /已过期/);
  await approve({}, false);
  await assert.rejects(dispatch(), /一次性确认/);
  await prepare();
  await approve();
  const changed = { draft: { ...request.draft, source: request.draft.source + '\n// changed' } };
  await assert.rejects(prepare(changed), /草稿已变更/);
  await assert.rejects(dispatch(changed), /一次性确认/);
  await assert.rejects(dispatch({ root: join(root, 'changed'), expectedRoot: join(root, 'changed') }), /一次性确认/);
  assert.deepEqual(await readdir(root), []);
  assert((await dispatch()).saved);
  await assert.rejects(dispatch(), /一次性确认/);
});

localTest('revalidates an expired draft on a new approval gesture without granting a save by itself', async ({ dispatch, prepare, approve, timers }) => {
  timers.enable({ apis: ['Date'] });
  await prepare();
  timers.tick(300_001);
  await assert.rejects(approve(), /已过期/);
  await prepare();
  await assert.rejects(dispatch(), /一次性确认/);
  assert.equal((await approve()).outcome, 'allowed-once');
  assert((await dispatch()).saved);
  await assert.rejects(dispatch(), /一次性确认/);
});

localTest('packages a browser-only panel and binds its exact source to the approval', async ({ request, prepare, approve, dispatch, root }) => {
  const { source, ...metadata } = request.draft;
  const title = 'Text formatter';
  const panel = { title, source: 'function Panel({ React }) { return React.createElement("h1", null, "Formatter"); };' };
  const draft = { ...metadata, panel };
  const invalidPanel = await prepare({ draft: { ...draft, panel: { title, source: 'function Panel() {\nreturn @\n}' } } });
  assert.equal(invalidPanel.prepared, false);
  assert.equal(invalidPanel.repair.section, 'panel');
  assert.equal(invalidPanel.repair.line, 2);
  await assert.rejects(approve(), /已过期/);
  await prepare({ draft });
  await approve();
  await assert.rejects(dispatch({ draft: { ...draft, panel: { ...panel, source: panel.source + '\n// changed' } } }), /一次性确认/);
  const receipt = await dispatch({ draft });
  assert.equal(receipt.panelTitle, title);
  const profile = join(root, 'fixture-panel-profile');
  await mkdir(profile);
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name:'fixture-panel-profile',private:true }));
  await promisify(execFile)(process.execPath, [npm, 'add', receipt.installSpec, '--ignore-scripts', '--offline'], { cwd: profile });
  const installed = join(profile, 'node_modules', draft.name);
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
  assert.equal(manifest.exports['./client'], './client.js');
  assert.equal(manifest.dsh.client.platform, 'web');
  const client = await readFile(join(installed, 'client.js'), 'utf8');
  assert.match(client, /sidebar\.panellist/);
  assert.match(client, /data-drawer-authored-panel/);
  assert.match(client, /--drawer-panel-bg: var\(--dsw-alias-bg-base, Canvas\)/);
  assert.match(client, /--drawer-panel-text: var\(--dsw-alias-label-primary, CanvasText\)/);
  assert.match(client, /focus-visible/);
  assert.equal(await readFile(join(installed, 'index.mjs'), 'utf8'), 'export function apply() {}\n');
});

localTest('refuses a pre-existing output junction', async ({ save, root }) => {
  const redirected = join(root, 'alternative');
  await mkdir(redirected);
  await symlink(redirected, join(root, 'dsh-plugins'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(save(), /输出目录不能是链接/);
  assert.deepEqual(await readdir(redirected), []);
});
