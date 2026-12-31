import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { access, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve, toNamespacedPath } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { strFromU8, unzipSync } from 'fflate';

const win = process.platform === 'win32' && process.arch === 'x64';
const runtime = resolve(process.env.DRAWER_OFFICE_RUNTIME ?? 'src-tauri/harness-host');
const primaryRuntime = resolve(process.env.DRAWER_PRIMARY_RUNTIME ?? 'src-tauri/target/harness-primary-v3/primary-runtime');
const { handleOfficeProduct } = await import(pathToFileURL(join(runtime, 'dsh-office-product.mjs')));

test('noninteractive PowerShell is hidden on Windows before sandboxing without rewriting commands or spawning a process', async () => {
  const requireHost = createRequire(join(runtime, 'package.json'));
  const { Context } = await import(pathToFileURL(requireHost.resolve('@deepseek-ai/cordis')));
  const { SandboxPwshExecutor } = await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-pwsh-sandbox')));
  const { default: BackgroundPwshExecutor } = await import(pathToFileURL(join(runtime, 'features/background-pwsh.mjs')));
  for (const mode of ['workspace-write', 'danger-full-access']) {
    const ctx = new Context();
    const policy = { mode, workspaceRoot: runtime };
    const requests = [], confined = [];
    ctx.provide('sandboxPolicy', { defaultMode: mode, resolve: () => policy });
    ctx.provide('sandbox', { confine(argv, policy) {
      confined.push({ argv, policy });
      return { argv: ['fixture-sandbox', ...argv] };
    } });
    ctx.provide('subprocess', { spawn(spec) {
      requests.push(spec);
      throw new Error('fixture blocks all subprocesses');
    } });
    try {
      await ctx.plugin(BackgroundPwshExecutor, { cwd: runtime });
      const command = '& $env:DSH_NODE_EXECUTABLE --check ".dice-check.js"';
      const spec = ctx.shell.resolve({ command });
      const original = SandboxPwshExecutor.prototype.argv.call(ctx.shell, spec);
      const expected = [...original];
      if (process.platform === 'win32') expected.splice(1, 0, '-WindowStyle', 'Hidden');
      const execution = await ctx.shell.execute(spec);
      await assert.rejects(execution.result(), /fixture blocks all subprocesses/);
      const restricted = mode === 'workspace-write';
      assert.deepEqual(confined, restricted ? [{ argv: expected, policy }] : []);
      assert.equal(requests.length, 1);
      assert.deepEqual(requests[0].argv, restricted ? ['fixture-sandbox', ...expected] : expected);
      assert.ok(expected[expected.length - 1].endsWith(command));
    } finally { await ctx.fiber.dispose(); }
  }
});
const parent = resolve(process.env.DRAWER_AUTHORING_TEST_ROOT ?? 'src-tauri/target/authoring-tests');

async function setup(t) {
  await mkdir(parent, { recursive: true });
  const home = await mkdtemp(join(parent, 'native-'));
  const root = join(home, 'workspace');
  const temp = join(home, 'private-temp');
  await mkdir(root); await mkdir(temp);
  // E: build fixtures may inherit Modify but not WRITE_OWNER under a filtered admin token.
  // Simulate the current-user FullControl inheritance of the application's AppData workspace.
  // Modify only these freshly created private fixtures, never a user project or global TEMP.
  for (const path of [root, temp]) execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$p='${path.replaceAll("'", "''")}';$i=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name;$a=Get-Acl -LiteralPath $p;$a.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($i,'FullControl','ContainerInherit,ObjectInherit','None','Allow'));Set-Acl -LiteralPath $p -AclObject $a`], { windowsHide: true });
  const previous = { TEMP: process.env.TEMP, TMP: process.env.TMP };
  process.env.TEMP = temp; process.env.TMP = temp;
  t.after(async () => {
    Object.assign(process.env, previous);
    if (process.env.DRAWER_AUTHORING_KEEP_OUTPUT === '1') console.error(`Retained native authoring fixture: ${home}`);
    else await rm(home, { recursive: true, force: true });
  });
  const base = { root, accountId: 'a'.repeat(64), sandboxMode: 'workspace-write', primaryRuntime };
  const context = { directory: join(home, 'state'), delivery: join(home, 'delivery'), conversationKey: 'b'.repeat(64) };
  let id = 0;
  const execute = (name, args, extra = {}) => handleOfficeProduct({ ...base, operation: 'product_office_execute',
    name, args, callId: `native-${++id}`, round: 1, supportsImages: true, ...extra }, context);
  return { root, home, execute, base, context };
}

test('file discovery carries only the admitted tool’s static alpha.4 guidance', { skip: !win }, async t => {
  const { base, context } = await setup(t);
  const expected = {
    read: 'Read a UTF-8 text file and return line-numbered content. Use the read tool — not shell commands like cat, sed, head, or tail — to inspect text files. Use offset and limit to read a line range or continue a large file.',
    write: 'Create or fully replace a UTF-8 text file. Read an existing file before overwriting it with write and prefer edit for targeted changes.',
    edit: 'Edit an existing UTF-8 text file by replacing literal text. Read a file before editing it unless you just created or edited it in this session.',
  };
  for (const sandboxMode of ['read-only', 'workspace-write', 'danger-full-access']) {
    const { tools } = await handleOfficeProduct({ ...base, operation: 'product_office_catalog', sandboxMode }, context);
    const commands = tools.filter(tool => ['run_command', 'job_list', 'job_output', 'job_kill'].includes(tool.name));
    assert.equal(commands.length, sandboxMode === 'read-only' ? 0 : 4);
    if (commands.length) {
      const properties = commands.find(tool => tool.name === 'run_command').parameters.properties;
      assert.equal(properties.run_in_background.type, 'boolean');
      assert.equal(properties.sandbox_permissions, undefined);
      assert.ok(commands.every(tool => tool.requiredLevel === 'write'));
    }
    const fileTools = tools.filter(tool => Object.hasOwn(expected, tool.name));
    assert.deepEqual(fileTools.map(tool => tool.name).sort(), sandboxMode === 'read-only' ? ['read'] : ['edit', 'read', 'write']);
    for (const tool of fileTools) {
      assert.equal(tool.description, expected[tool.name]);
      assert.ok(tool.description.length <= 240);
      assert.equal(tool.requiredLevel, tool.name === 'read' ? 'read' : 'write');
      assert.equal(Object.hasOwn(tool, 'guidance'), false);
    }
    for (const tool of tools.filter(tool => !Object.hasOwn(expected, tool.name))) {
      assert.doesNotMatch(tool.description, /Use the read tool|Read an existing file before overwriting|Read a file before editing/);
    }
  }
});

test('bad workdir is rejected before launch, then the same workspace can run and deliver a verified copy', { skip: !win }, async t => {
  const { root, execute } = await setup(t);
  const file = '原稿 [1].html';
  await execute('write', { file_path: file, content: '<p>first</p>' });
  for (const workdir of ['C:"} invalid directory', 'C:relative', 'missing', file, ' ', null]) {
    const result = await execute('run_command', { command: 'Set-Content -LiteralPath "should-not-exist" -Value bad',
      description: 'Test invalid cwd', workdir });
    assert.equal(result.dispatched, false);
    assert.equal(result.code, 'INVALID_COMMAND_WORKDIR');
    assert.match(result.error, /省略 workdir/);
  }
  await assert.rejects(access(join(root, 'should-not-exist')), { code: 'ENOENT' });
  await assert.rejects(execute('run_command', { command: 'Get-Location', description: 'Scope check', workdir: '..' }), /outside/);
  await mkdir(join(root, '校验 [2]'));
  for (const cwd of [{}, { workdir: '校验 [2]' }]) {
    const ok = await execute('run_command', { command: '(Get-Location).Path', description: 'Read cwd', ...cwd });
    assert.equal(ok.exitCode, 0, JSON.stringify(ok).slice(0, 350));
    assert.equal(ok.cwd, join(root, cwd.workdir || ''));
  }
  const verbatim = toNamespacedPath(root);
  const checked = await execute('run_command', {
    workdir: verbatim, command: 'Get-Content -LiteralPath "原稿 [1].html" -Raw', description: 'Inspect imported file',
  }, { root: verbatim });
  assert.equal(checked.cwd, root);
  assert.equal(checked.exitCode, 0);
  assert.equal(checked.stdout.text.trim(), '<p>first</p>');
  await assert.rejects(execute('run_command', {
    workdir: toNamespacedPath(join(root, '..')), command: 'Get-Location', description: 'Scope check',
  }), /outside/);
  const copy = await execute('write', { file_path: 'revised.html', content: '<p>second</p>' });
  const delivered = await execute('present', { files: [{ path: copy.path }] });
  assert.equal(delivered.files.length, 1);
  assert.equal(await readFile(join(root, file), 'utf8'), '<p>first</p>');
});

test('Windows PowerShell 5.1 starts in the literal workspace on repeated calls with bracketed ancestors', { skip: !win }, async t => {
  const { root, home, execute } = await setup(t);
  const ordinary = '中文 空格 (1)';
  const literal = "项目 [1] & user's files";
  const rel = 'imports/abcd/页面 [2] (示例).html';
  const content = '<p>中文 输入</p>';
  for (const dir of [ordinary, literal]) {
    await mkdir(join(root, dir, 'imports', 'abcd'), { recursive: true });
    await writeFile(join(root, dir, rel), content);
  }
  // Trigger DSH's Windows PowerShell fallback without changing the machine.
  const saved = { ProgramFiles: process.env.ProgramFiles, PATH: process.env.PATH };
  t.after(() => Object.assign(process.env, saved));
  process.env.ProgramFiles = home;
  process.env.PATH = join(process.env.SystemRoot, 'System32');
  for (const [base, workdir] of [[root, ordinary], [root, literal], [join(root, literal)], [root, ordinary]]) {
    const cwd = workdir ? join(base, workdir) : base;
    const file_path = join(workdir ?? '', rel);
    const read = await execute('read', { file_path }, { root: base });
    assert.equal(read.lines[0].text, content);
    const command = [
      '$ErrorActionPreference = "Stop"', '$PSVersionTable.PSVersion.Major', '$PWD.Path', '[Environment]::CurrentDirectory',
      `$p = [IO.Path]::GetFullPath('${rel}')`, 'Get-Content -LiteralPath $p -Encoding UTF8 -Raw',
      `[IO.File]::ReadAllText('${rel}')`,
      'Set-Content -LiteralPath ([IO.Path]::GetFullPath("回读 [3].txt")) -Value "写入成功" -Encoding UTF8',
    ].join('; ');
    const shell = await execute('run_command', { command, description: 'Read and write in the same workspace',
      ...(workdir && { workdir }) }, { root: base });
    assert.equal(shell.exitCode, 0, shell.stderr?.text);
    assert.equal(shell.sandbox.mode, 'workspace-write');
    assert.equal(shell.cwd, cwd);
    assert.deepEqual(shell.stdout.text.trim().split(/\r?\n/), ['5', cwd, cwd, content, content]);
    const output = await execute('read', { file_path: join(workdir ?? '', '回读 [3].txt') }, { root: base });
    assert.equal(output.lines[0].text, '写入成功');
  }
});

test('full access uses a separate local directory for file tools and command cwd without changing the session root', { skip: !win }, async t => {
  const { root, home, execute, context } = await setup(t);
  const outside = join(home, '外部项目 [2]');
  await mkdir(outside);
  const full = { sandboxMode: 'danger-full-access' };
  const file_path = join(outside, 'data.txt');
  await execute('write', { file_path, content: 'old' }, full);
  const original = await execute('read', { file_path: toNamespacedPath(file_path) }, full);
  assert.equal(original.lines[0].text, 'old');
  await execute('edit', { file_path, old_string: 'old', new_string: 'fresh' }, full);
  await writeFile(join(outside, 'snapshot.ps1'), 'Get-Content -LiteralPath ./data.txt -Raw');
  const job = { command: '& ./snapshot.ps1', description: 'Read fixture', workdir: toNamespacedPath(outside) };
  const result = await execute('run_command', job, full);
  assert.equal(result.exitCode, 0);
  assert.equal(result.cwd, outside);
  assert.equal(result.stdout.text.trim(), 'fresh');
  const local = await execute('write', { file_path: 'draft.txt', content: 'here' }, full);
  assert.equal(local.path, join(root, 'draft.txt'));
  await assert.rejects(execute('run_command', job), /outside/);
  for (const sandboxMode of ['workspace-write', 'read-only']) {
    await assert.rejects(execute('read', { file_path }, { sandboxMode }));
  }
  await assert.rejects(execute('write', { file_path, content: 'other' }), /outside/);
  await assert.rejects(execute('read', { file_path: join(context.directory, 'journal') }, full), /应用内部数据/);
  await assert.rejects(execute('read', { file_path: file_path + ':stream' }, full));
  await symlink(outside, join(root, 'redirect'), 'junction');
  await assert.rejects(execute('read', { file_path: 'redirect/data.txt' }, full));
  assert.equal(await readFile(file_path, 'utf8'), 'fresh');
});

test('official file definitions execute real writes/reads/edits and reject scope and permission escapes', { skip: !win }, async t => {
  const { root, home, execute } = await setup(t);
  const first = await execute('write', { file_path: 'draft.html', content: '<h1>Original</h1>' });
  assert.equal(first.path, join(root, 'draft.html')); assert.equal(first.operation, 'create');
  const window = await execute('read', { file_path: 'draft.html' });
  assert.equal(window.lines[0].text, '<h1>Original</h1>');
  await execute('edit', { file_path: 'draft.html', old_string: 'Original', new_string: 'Revised' });
  assert.equal(await readFile(first.path, 'utf8'), '<h1>Revised</h1>');
  await link(first.path, join(root, 'hard.html'));
  await symlink(home, join(root, 'jump'), 'junction');
  for (const file_path of ['../private.txt', 'hard.html', 'jump/private.txt']) {
    await assert.rejects(execute('read', { file_path }));
    await assert.rejects(execute('write', { file_path, content: 'escape' }));
  }
  await assert.rejects(execute('write', { file_path: 'denied.txt', content: 'x' }, { sandboxMode: 'read-only' }), /read-only/);
  await assert.rejects(execute('run_command', { command: 'echo x', description: 'Escalate', sandbox_permissions: 'danger-full-access' }), /cannot be overridden/);
  await assert.rejects(execute('read', { file_path: 'draft.html' }, { accountId: undefined }), /account binding/);
});

test('authoring jobs can invoke bundled interpreters independently of system PATH', { skip: !win }, async t => {
  const { execute } = await setup(t);
  const { disposeAuthoringJobs } = await import(pathToFileURL(join(runtime, 'features/authoring-jobs.mjs')));
  const before = process.env.PATH;
  try {
    const shell = await execute('run_command', { description: 'Inspect bundled interpreters',
      command: '$env:PATH = ""; & $env:DSH_PYTHON_EXECUTABLE -I -B -c "import PIL; print(12345)"; & $env:DSH_NODE_EXECUTABLE -p "100+23"' });
    assert.equal(shell.exitCode, 0, JSON.stringify(shell));
    assert.deepEqual(shell.stdout.text.trim().split(/\r?\n/), ['12345', '123']);
    assert.equal(process.env.PATH, before);
  } finally { await disposeAuthoringJobs(); }
});

test('alpha.4 shell jobs survive handoff, promote on timeout without replay, and remain private to one binding',
  { skip: !win, timeout: 50_000 }, async t => {
    const { root, base, context, execute } = await setup(t);
    const { disposeAuthoringJobs } = await import(pathToFileURL(join(runtime, 'features/authoring-jobs.mjs')));
    try {
      const bg = await execute('run_command', { description: 'Check native background execution', run_in_background: true,
        command: "Start-Sleep -Milliseconds 800; Write-Output 'job feedback'" });
      assert.equal(bg.kind, 'background');
      assert.equal(bg.exitCode, undefined);
      assert.equal((await execute('job_list', {})).jobs[0].id, bg.jobId);
      const job = { job_id: bg.jobId };
      for (const override of [{ accountId: 'd'.repeat(64) }, { sandboxMode: 'danger-full-access' }, { projectRevision: 'other' }]) {
        assert.deepEqual((await execute('job_list', {}, override)).jobs, []);
        await assert.rejects(execute('job_output', job, override));
      }
      await assert.rejects(handleOfficeProduct({ ...base, operation: 'product_office_execute', name: 'job_kill', args: job,
        round: 1, callId: 'other-chat' }, { ...context, conversationKey: 'f'.repeat(64) }));
      await assert.rejects(execute('job_output', job, { sandboxMode: 'read-only' }), /read-only/);
      const done = await execute('job_output', { ...job, wait: true });
      assert.equal(done.job.status, 'completed', JSON.stringify(done));
      assert.equal(done.job.exitCode, 0);
      assert.match(done.text, /job feedback/);
      const exits = await execute('run_command', { command: 'exit 15', description: 'Check nonzero exit reporting', run_in_background: true });
      const failed = await execute('job_output', { job_id: exits.jobId, wait: true });
      assert.equal(failed.job.exitCode, 15);
      assert.equal((await execute('job_list', {})).jobs.find(item => item.id === exits.jobId).exitCode, 15);
      const promoted = await execute('run_command', { command: "Add-Content runs.txt once; Start-Sleep -Seconds 3; Write-Output 'promoted feedback'",
        timeoutMs: 1500, description: 'Check automatic promotion to background' });
      assert.equal(promoted.kind, 'promoted', JSON.stringify(promoted));
      assert.equal(promoted.exitCode, undefined);
      const output = await execute('job_output', { job_id: promoted.jobId, wait: true });
      assert.equal(output.job.status, 'completed', JSON.stringify(output));
      assert.match(output.text, /promoted feedback/);
      assert.equal((await readFile(join(root, 'runs.txt'), 'utf8')).trim(), 'once');
      const slow = await execute('run_command', { command: 'Start-Sleep -Seconds 25', description: 'Stop this test job', run_in_background: true });
      const stop = await execute('job_kill', { job_id: slow.jobId });
      assert.equal(stop.outcome, 'cancellation-requested');
      const stopped = await execute('job_output', { job_id: slow.jobId, wait: true });
      assert.equal(stopped.job.status, 'killed', JSON.stringify(stopped));
    } finally { await disposeAuthoringJobs(); }
  });

test('unverified optional bundles cannot block primary Office dependencies or expose their executables', { skip: !win }, async t => {
  const { handleFileProduct } = await import(pathToFileURL(join(runtime, 'dsh-file-product.mjs')));
  const { base, home, context } = await setup(t);
  for (const name of ['cad-runtime', 'media-runtime']) {
    await mkdir(join(home, name));
    await writeFile(join(home, name, name + '.json'), '{}');
  }
  const request = { ...base, operation: 'product_office_execute', name: 'load_workspace_dependencies',
    args: {}, round: 1, callId: 'office-deps', nativeRuntime: toNamespacedPath(home), primaryRuntime: toNamespacedPath(primaryRuntime) };
  const result = await handleFileProduct(request, context);
  assert.equal(result.pythonDistributions['python-pptx'], '1.0.2');
  assert.equal(result.cadRuntimeAvailable, false);
  assert.equal(result.mediaRuntimeAvailable, false);
  for (const key of ['cadPython', 'cadUsage', 'ffmpeg', 'ffprobe']) assert.ok(!Object.hasOwn(result, key));
  await assert.rejects(handleFileProduct({ ...request, primaryRuntime: home }, context), /runtime.json/);
});

test('bundled Python and actual SDK shell author DOCX/PPTX/XLSX, render/convert/recalculate and present HTML',
  { skip: !win, timeout: 120_000 }, async t => {
    const { root, execute } = await setup(t);
    const deps = await execute('load_workspace_dependencies', {});
    assert.equal(deps.pythonDistributions['python-docx'], '1.2.0');
    assert.equal(deps.pythonDistributions['python-pptx'], '1.0.2');
    assert.equal(deps.pythonDistributions.openpyxl, '3.1.5');
    assert.ok(deps.python.startsWith(primaryRuntime));
    await execute('write', { file_path: 'author.py', content: `from docx import Document
from pptx import Presentation
from openpyxl import Workbook
from PIL import Image
from pathlib import Path
Image.new('RGB',(640,480),(43,101,159)).save('diagram.png')
d=Document();d.add_heading('Native authored document',0);d.add_paragraph('No legacy document template.');d.add_picture('diagram.png');d.save('native.docx')
p=Presentation();s=p.slides.add_slide(p.slide_layouts[5]);s.shapes.title.text='Native authored presentation';p.save('native.pptx')
w=Workbook();w.active['A1']=20;w.active['B1']='=A1+22';w.save('native.xlsx')
Path('native.html').write_text('<!doctype html><title>Native</title><h1>Real HTML</h1>',encoding='utf-8')
print('AUTHORED:docx,pptx,xlsx,html')
` });
    const q = value => "'" + value.replaceAll("'", "''") + "'";
    const run = await execute('run_command', { command: `& ${q(deps.python)} -I -B ${q(join(root, 'author.py'))}`,
      description: 'Author documents with bundled Python' });
    assert.equal(run.exitCode, 0, run.stderr.text);
    assert.equal(run.sandbox.mode, 'workspace-write'); assert.equal(run.sandbox.denied, false);
    assert.match(run.stdout.text, /AUTHORED/);
    for (const [file, part] of [['native.docx', 'word/document.xml'], ['native.pptx', 'ppt/presentation.xml'], ['native.xlsx', 'xl/workbook.xml']]) {
      assert.ok(unzipSync(await readFile(join(root, file)))[part]);
    }
    const pdf = await execute('document_convert', { input: 'native.docx', format: 'pdf' });
    assert.equal((await readFile(pdf.file)).subarray(0, 5).toString(), '%PDF-');
    const render = await execute('document_render', { input: 'native.pptx', pages: [1], dpi: 72 });
    assert.equal(render.sourceInput, 'native.pptx'); assert.equal(render.operation, 'render'); assert.equal(render.imageCount, render.images.length);
    assert.ok(render.images.length > 0); assert.equal(render.images[0].attachmentId, render.files[0].attachmentId);
    assert.equal((await readFile(render.files[0].path)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const recalc = await execute('document_recalculate', { input: 'native.xlsx', format: 'xlsx' });
    assert.match(strFromU8(unzipSync(await readFile(recalc.file))['xl/worksheets/sheet1.xml']), /<v>42<\/v>/);
    const presented = await execute('present', { files: [{ path: 'native.html', description: 'Native HTML deliverable' }, { path: 'native.docx' }] });
    assert.equal(await readFile(presented.files[0].path, 'utf8'), await readFile(join(root, 'native.html'), 'utf8'));
    assert.equal(presented.files[0].htmlSource, await readFile(presented.files[0].path, 'utf8'));
    assert.equal(presented.delivery.type, 'deliverables/presented');
    assert.equal(presented.files[1].embeddedImageCount, 1);
    const odt = await execute('document_convert', { input: 'native.docx', format: 'odt' });
    const rewritten = await execute('document_convert', { input: odt.file, format: 'docx' });
    assert.equal(rewritten.files[0].embeddedImageCount, 1);
    await assert.rejects(execute('present', { files: [{ path: presented.files[0].path }] }, { accountId: 'c'.repeat(64) }));
    const sha = createHash('sha256').update(await readFile(pdf.file)).digest('hex'); assert.equal(sha.length, 64);
  });

test('Native private cancellation stops only the matching live authoring request and joins its process',
  { skip: !win, timeout: 30_000 }, async t => {
    const { root, home, base } = await setup(t);
    const child = spawn(process.execPath, [join(runtime, 'features-host.mjs'), join(home, 'features')],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const pending = new Map();
    const lines = createInterface({ input: child.stdout });
    let errors = '';
    child.stderr.on('data', data => { errors = (errors + data.toString()).slice(-8000); });
    lines.on('line', line => { const frame = JSON.parse(line); pending.get(frame.id)?.(frame); pending.delete(frame.id); });
    const send = frame => new Promise(resolve => { pending.set(frame.id, resolve); child.stdin.write(`${JSON.stringify(frame)}\n`); });
    t.after(async () => { child.stdin.end(); await new Promise(resolve => child.once('exit', resolve)); lines.close(); });
    const running = send({ ...base, id: 'long-write', operation: 'product_office_execute', conversationId: 'cancellation-proof',
      name: 'run_command', args: { command: "Set-Content -LiteralPath started.txt -Value ready; Start-Sleep -Seconds 20; Set-Content -LiteralPath forbidden-after-cancel.txt -Value failed",
        description: 'Check cancellation stops pending writes' }, round: 1, callId: 'cancel-proof' });
    let started = false;
    for (let i = 0; i < 160; i++) {
      if (await access(join(root, 'started.txt')).then(() => true, () => false)) { started = true; break; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(started, true, errors);
    const cancel = await send({ id: 'control-cancel', operation: 'cancel_office_request', targetId: 'long-write' });
    assert.equal(cancel.result.cancelled, true);
    const result = await running;
    assert.equal(typeof result.error, 'string');
    const read = await send({ ...base, id: 'after-cancel', operation: 'product_office_execute', conversationId: 'cancellation-proof',
      name: 'read', args: { file_path: 'started.txt' }, round: 1, callId: 'post-cancel-read' });
    assert.match(read.result.lines[0].text, /ready/);
    const background = await send({ ...base, id: 'detached-write', operation: 'product_office_execute', conversationId: 'cancellation-proof',
      name: 'run_command', args: { command: 'Start-Sleep -Seconds 20; Set-Content forbidden-after-cancel.txt failed',
        description: 'Stop an already detached process', run_in_background: true }, round: 1, callId: 'detached' });
    assert.equal(background.result?.kind, 'background', JSON.stringify(background));
    const cancelDetached = await send({ id: 'cancel-detached', operation: 'cancel_office_request', targetId: 'detached-write' });
    assert.equal(cancelDetached.result.cancelled, true);
    const stopped = await send({ ...base, id: 'stopped-job', operation: 'product_office_execute', conversationId: 'cancellation-proof',
      name: 'job_output', args: { job_id: background.result.jobId, wait: true }, round: 1, callId: 'check-stop' });
    assert.equal(stopped.result.job.status, 'killed', JSON.stringify(stopped));
    assert.equal(await access(join(root, 'forbidden-after-cancel.txt')).then(() => true, () => false), false);
  });

test('a user supplement releases foreground and job waits without replaying or killing the command',
  { skip: !win, timeout: 35_000 }, async t => {
    const { root, home, base } = await setup(t);
    const child = spawn(process.execPath, [join(runtime, 'features-host.mjs'), join(home, 'features')],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
    const pending = new Map();
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      const frame = JSON.parse(line);
      pending.get(frame.id)?.(frame);
      pending.delete(frame.id);
    });
    t.after(async () => {
      const stopped = child.exitCode === null && new Promise(resolve => child.once('exit', resolve));
      child.stdin.end();
      await stopped;
      lines.close();
    });
    const send = frame => new Promise(resolve => {
      pending.set(frame.id, resolve);
      child.stdin.write(JSON.stringify(frame) + '\n');
    });
    const execute = (id, name, args) => send({ ...base, conversationId: 'steer-test', round: 1,
      operation: 'product_office_execute', sandboxMode: 'danger-full-access', name, args, id, callId: id });
    const release = targetId => send({ id: 'release-' + targetId, operation: 'release_office_wait', targetId });
    // Send the wake before the first process has finished preparing. It must
    // still return a real SDK id, with its original output cursor intact.
    const running = execute('initial', 'run_command', { description: 'Keep a single process running until released',
      command: "Add-Content runs.txt once; Write-Output 'started'; for ($i=0; $i -lt 160 -and !(Test-Path go.txt); $i++) { Start-Sleep -Milliseconds 100 }; if (!(Test-Path go.txt)) { exit 2 }; Write-Output 'finished'" });
    assert.equal((await release('wrong')).result.released, false);
    assert.equal((await release('initial')).result.released, true);
    const initial = await running;
    assert.equal(initial.result?.kind, 'promoted', JSON.stringify(initial));
    assert.equal(initial.result.releasedForInput, true);
    const args = { job_id: initial.result.jobId, wait: true };
    const waiting = execute('wait', 'job_output', args);
    for (let i = 0; i < 100; i++) {
      if (await access(join(root, 'runs.txt')).then(() => true, () => false)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal((await release('initial')).result.released, false);
    assert.equal((await release('wait')).result.released, true);
    const partial = await waiting;
    assert.equal(partial.result?.job.status, 'running', JSON.stringify(partial));
    assert.equal(partial.result.releasedForInput, true);
    await writeFile(join(root, 'go.txt'), 'go');
    const end = await execute('finish', 'job_output', args);
    assert.equal(end.result.job.status, 'completed');
    assert.equal(end.result.job.exitCode, 0);
    assert.equal(end.result.releasedForInput, undefined);
    assert.equal((await readFile(join(root, 'runs.txt'), 'utf8')).trim(), 'once');
    const outputs = initial.result.output + partial.result.text + end.result.text;
    for (const word of ['started', 'finished']) assert.equal(outputs.split(word).length, 2, outputs);
  });

test('private command revocation drains waiting and detached calls without leaking output across a rebind',
  { skip: !win, timeout: 45_000 }, async t => {
    const { root, home, base } = await setup(t);
    const child = spawn(process.execPath, [join(runtime, 'features-host.mjs'), join(home, 'features')],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const pending = new Map();
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => { const frame = JSON.parse(line); pending.get(frame.id)?.(frame); pending.delete(frame.id); });
    let n = 0;
    const send = frame => new Promise(resolve => {
      const id = 'scope-' + ++n;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ ...frame, id, callId: id }) + '\n');
    });
    t.after(async () => {
      const stopped = child.exitCode === null && new Promise(resolve => child.once('exit', resolve));
      child.stdin.end();
      await stopped;
      lines.close();
    });
    const owner = { accountId: base.accountId, conversationId: 'owner' };
    const execute = (name, args, extra) => send({ ...base, ...owner, round: 1, operation: 'product_office_execute',
      name, args, sandboxMode: 'danger-full-access', ...extra });
    const revoke = extra => send({ ...owner, operation: 'revoke_authoring_jobs', ...extra });
    const background = await execute('run_command', { run_in_background: true, description: 'Write after a controlled delay',
      command: 'Set-Content started.txt ready; Start-Sleep -Seconds 4; Set-Content stale.txt late' });
    assert.equal(background.result?.kind, 'background', JSON.stringify(background));
    const args = { job_id: background.result.jobId, wait: true };
    const other = await execute('run_command', { run_in_background: true, description: 'Independent task in a second conversation',
      command: 'Start-Sleep -Seconds 1; Write-Output unaffected' }, { conversationId: 'other' });
    for (let i = 0; i < 100; i++) {
      if (await access(join(root, 'started.txt')).then(() => true, () => false)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await access(join(root, 'started.txt'));
    assert.equal((await revoke({ accountId: 'c'.repeat(64) })).result.revoked, true);
    assert.equal((await execute('job_list', {})).result.jobs[0].status, 'running');
    const waiting = execute('job_output', args);
    const stopped = await revoke();
    assert.equal(stopped.result.revoked, true);
    assert.ok((await waiting).error);
    assert.match((await execute('job_output', args, { sandboxMode: 'read-only' })).error, /read-only/);
    assert.deepEqual((await execute('job_list', {})).result.jobs, []);
    assert.match((await execute('job_output', args)).error, /unknown job/);
    const otherOutput = await execute('job_output', { job_id: other.result.jobId, wait: true }, { conversationId: 'other' });
    assert.match(otherOutput.result.text, /unaffected/);
    const racing = execute('run_command', { run_in_background: true, description: 'Race a second rebind',
      command: 'Start-Sleep -Seconds 2; Set-Content raced.txt late' });
    assert.equal((await revoke()).result.revoked, true);
    await racing;
    assert.deepEqual((await execute('job_list', {})).result.jobs, []);
    await new Promise(resolve => setTimeout(resolve, 4100));
    for (const name of ['stale.txt', 'raced.txt']) await assert.rejects(access(join(root, name)), { code: 'ENOENT' });
  });

test('HTML previews use complete real UTF-8 snapshots and the encoded IPC budget', { skip: !win }, async t => {
  const { root, execute } = await setup(t);
  const names = ['one.html', 'two.html', 'three.html', 'four.html'];
  for (const name of names) await writeFile(join(root, name), '<!doctype html>' + '\u0001'.repeat(100_000));
  const value = await execute('present', { files: names.map(path => ({ path })) });
  assert.equal(value.files.filter(file => typeof file.htmlSource === 'string').length, 1);
  assert.equal(value.files[0].htmlSource, await readFile(value.files[0].path, 'utf8'));
  assert.ok(Buffer.byteLength(JSON.stringify(value)) < 1024 * 1024);
  await writeFile(join(root, 'large.html'), 'x'.repeat(150 * 1024 + 1));
  await writeFile(join(root, 'binary.html'), Buffer.from([0xff, 0xfe, 0xff]));
  const omitted = await execute('present', { files: [{ path: 'large.html' }, { path: 'binary.html' }] });
  assert.ok(omitted.files.every(file => !Object.hasOwn(file, 'htmlSource')));
  assert.equal(omitted.files[0].sha256, createHash('sha256').update(await readFile(omitted.files[0].path)).digest('hex'));
});
