// Offline Windows smoke: use the shipped Node executable, the actual feature
// dispatcher and the installed Harness/rg packages. No Tauri app or API key.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, toNamespacedPath } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleProjectSearch } from '../../src-tauri/harness-host/features/project-search.mjs';

const KiB = 1024;
const fileLimit = 128 * KiB;
const host = fileURLToPath(new URL('../../src-tauri/harness-host/features-host.mjs', import.meta.url));
async function fixture(t: TestContext) {
  const base = await realpath(tmpdir());
  const dir = await mkdtemp(join(base, 'drawer-c19-'));
  t.after(async () => {
    const abs = await realpath(dir);
    assert.equal(dirname(abs), base); assert.equal(abs, dir); assert.ok(basename(abs).startsWith('drawer-c19-'));
    await rm(abs, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const root = join(dir, 'project'), other = join(dir, 'project-neighbor'), directory = join(dir, 'profile');
  await mkdir(root); await mkdir(other);
  const cmd = (args: Record<string, unknown>, signal?: AbortSignal) => handleProjectSearch(
    { operation: 'project_search', root, ...args }, { directory, signal });
  return { root, other, directory, cmd };
}
async function files(count: number, make: (i: number) => Promise<unknown>) {
  for (let first = 0; first < count; first += 32) {
    await Promise.all(Array.from({ length: Math.min(32, count - first) }, (_, i) => make(first + i)));
  }
}

describe('C19 project_search (real Windows handles + packaged ripgrep)', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, () => {
  it('serves list → filename/content search → UTF-8 code over the real JSONL feature host', { timeout: 15000 }, async t => {
    const { root, other, directory } = await fixture(t);
    const sub = join(root, 'src', 'view'), text = '开头🙂\r\nneedle.*[字]\r最后 needle.*[字]\n';
    await mkdir(sub, { recursive: true }); await mkdir(join(root, 'node_modules'));
    await writeFile(join(sub, '例子.ts'), text); await writeFile(join(root, '.env'), 'needle.*[字]');
    await writeFile(join(root, 'node_modules', '例子.ts'), 'needle.*[字]');
    await writeFile(join(other, '例子.ts'), 'needle.*[字] not in this project');
    const proc = spawn(process.execPath, [host, directory], { cwd: dirname(host), windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'], env: { SystemRoot: process.env.SystemRoot } });
    const exit = once(proc, 'close');
    t.after(() => { if (proc.exitCode === null) proc.kill(); });
    const reader = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
    let seq = 0;
    const send = async (args: object) => {
      const id = String(++seq);
      // The native boundary supplies Rust's canonical drive spelling, not the UI.
      proc.stdin.write(JSON.stringify({ id, conversationId: 'smoke', operation: 'project_search', root: toNamespacedPath(root), ...args }) + '\n');
      const { value, done } = await reader.next(); assert.equal(done, false);
      const frame = JSON.parse(value!); assert.equal(frame.id, id); assert.equal(frame.error, undefined); return frame.result;
    };
    assert.deepEqual((await send({ mode: 'list' })).matches, [{ path: 'src', type: 'directory' }]);
    assert.deepEqual((await send({ mode: 'files', query: 'SRC\\view\\例' })).matches, [{ path: 'src/view/例子.ts', type: 'file' }]);
    const found = await send({ mode: 'text', query: 'needle.*[字]', path: 'src/view' });
    assert.deepEqual(found.matches, [
      { path: 'src/view/例子.ts', type: 'file', line: 2, preview: 'needle.*[字]' },
      { path: 'src/view/例子.ts', type: 'file', line: 3, preview: '最后 needle.*[字]' },
    ]);
    assert.equal(found.truncated, false); assert.equal(found.stats.bytes, Buffer.byteLength(text));
    assert.deepEqual((await send({ mode: 'text', query: 'NEEDLE' })).matches, []);
    assert.deepEqual(await send({ mode: 'read', path: found.matches[0].path }), { path: 'src/view/例子.ts', content: text, truncated: false });
    assert.equal(await readFile(join(sub, '例子.ts'), 'utf8'), text);
    await assert.rejects(stat(directory), { code: 'ENOENT' }); // no spill, index, or profile state
    proc.stdin.end(); assert.deepEqual(await exit, [0, null]);
  });

  it('rejects ambiguous, absolute, device, ADS and escaping paths; never uses cwd or the feature profile as root', async t => {
    const { cmd, root, directory } = await fixture(t);
    for (const path of ['..', '../x', 'sub/../x', '/x', '\\x', 'C:relative', 'C:\\absolute', '\\\\host\\share',
      '\\\\?\\C:\\Windows', '\\\\.\\pipe\\example', '\\??\\x', 'a:stream', 'AUX.dat', 'com¹.log', 'CONOUT$', 'prn .x', 'NUL',
      'x.', 'x ', 'a//b', 'a\0b', 'a/./b', 'foo/../', 'a/'.repeat(17) + 'f', '.git/config', 'node_modules/x']) {
      await assert.rejects(cmd({ mode: 'read', path }), /绑定项目/);
    }
    for (const bad of [undefined, directory + '\\..', '.', 'D:relative', '\\\\server\\share', '\\\\?\\UNC\\server\\s',
      '\\\\?\\GLOBALROOT\\Device\\x', '\\\\.\\C:\\test', '\\??\\D:\\x', 'C:\\NUL.txt', 'file:///C:/foo']) {
      await assert.rejects(cmd({ root: bad, mode: 'list' }), /绑定项目/);
    }
    for (const query of ['', ' \t ', 'x\ny', 'x\ry', 'x\0', '字'.repeat(86)]) await assert.rejects(cmd({ mode: 'text', query }), /单行/);
    for (const args of [{ mode: 'run' }, { mode: 'list', cwd: root }, { mode: 'list', maxFiles: Infinity },
      { mode: 'read', path: 'x', command: 'noop' }, { operation: 'list', mode: 'list' }]) await assert.rejects(cmd(args), /无效/);
  });

  it('never lists, traverses or reads junctions (even in-root), symlinks or multi-link files', async t => {
    const { cmd, root, other } = await fixture(t);
    const local = join(root, 'local'), nested = join(other, 'nested'); await mkdir(local); await mkdir(nested);
    await writeFile(join(local, 'ok.txt'), 'ordinary'); await writeFile(join(nested, 'secret.txt'), 'outside test fixture');
    await symlink(other, join(root, 'away'), 'junction'); await symlink(local, join(root, 'alias'), 'junction');
    await link(join(nested, 'secret.txt'), join(root, 'hard.txt'));
    try { await symlink(join(nested, 'secret.txt'), join(root, 'soft.txt'), 'file'); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e; t.diagnostic('file symlink creation not permitted; junction and hard-link checks still exercised'); }
    for (const path of ['away', 'away/nested', 'alias']) await assert.rejects(cmd({ mode: 'list', path }));
    for (const path of ['away/nested/secret.txt', 'alias/ok.txt', 'hard.txt', 'soft.txt']) await assert.rejects(cmd({ mode: 'read', path }));
    for (const path of ['away', 'away/nested']) await assert.rejects(cmd({ mode: 'list', root: join(root, path) }));
    assert.deepEqual((await cmd({ mode: 'list' })).matches, [{ path: 'local', type: 'directory' }]);
    assert.deepEqual((await cmd({ mode: 'files', query: '.txt' })).matches, [{ path: 'local/ok.txt', type: 'file' }]);
    const found = await cmd({ mode: 'text', query: 'outside' }); assert.deepEqual(found.matches, []); assert.ok(found.stats.skipped >= 3);
  });

  it('keeps results and matching lines bounded; binary or invalid UTF-8 never becomes source code', async t => {
    const { cmd, root } = await fixture(t); const literal = '--pre=NOOP [x] .*';
    await writeFile(join(root, 'many.ts'), Array.from({ length: 120 }, () => '头🙂'.repeat(60) + literal + '界'.repeat(200)).join('\r\n'));
    await writeFile(join(root, 'large.ts'), 'a'.repeat(fileLimit - 1) + '界tail');
    await writeFile(join(root, 'invalid'), Buffer.from([0xc0, 0xff])); await writeFile(join(root, 'binary'), Buffer.from([97, 0, 10]));
    for (const path of ['binary', 'invalid']) await assert.rejects(cmd({ mode: 'read', path }), /UTF-8/);
    const prefix = await cmd({ mode: 'read', path: 'large.ts' }); assert.equal(prefix.truncated, true); assert.equal(prefix.content, 'a'.repeat(fileLimit - 1));
    const results = await cmd({ mode: 'text', query: literal });
    assert.equal(results.truncated, true); assert.equal(results.stoppedBy, 'results'); assert.equal(results.matches.length, 80);
    assert.equal(results.matches[79].line, 80); assert.ok(results.matches.every((m: { preview: string }) => m.preview.includes(literal) && !m.preview.includes('\ufffd') && Buffer.byteLength(m.preview) < 550));
    assert.ok(results.stats.skipped >= 3); assert.ok(Buffer.byteLength(JSON.stringify(results)) <= 64 * KiB);
  });

  it('caps aggregate file bytes and the actual serialized result size for multi-byte paths', async t => {
    const { root, cmd } = await fixture(t); const zeros = Buffer.alloc(fileLimit, 97);
    await files(33, i => writeFile(join(root, `${i}.txt`), zeros));
    const result = await cmd({ mode: 'text', query: 'absent' }); assert.equal(result.stoppedBy, 'bytes'); assert.equal(result.stats.bytes, 4 * 1024 * KiB);
    const scope = '界'.repeat(110), folder = '中'.repeat(110); await mkdir(join(root, scope, folder), { recursive: true });
    await writeFile(join(root, scope, folder, 'source'), ('A' + '长'.repeat(200) + '\n').repeat(100));
    const wide = await cmd({ mode: 'text', query: 'A', path: scope }); assert.equal(wide.stoppedBy, 'output');
    assert.ok(wide.matches.length > 0 && wide.matches.length < 80); assert.ok(Buffer.byteLength(JSON.stringify(wide)) <= 64 * KiB);
  });

  it('bounds candidate files, not just matching or readable files', async t => {
    const { root, cmd } = await fixture(t);
    await files(1025, i => writeFile(join(root, `item-${i}.txt`), ''));
    const names = await cmd({ mode: 'files', query: 'missing' }); assert.equal(names.stoppedBy, 'files'); assert.equal(names.stats.files, 1024);
    const page = await cmd({ mode: 'list' }); assert.equal(page.stoppedBy, 'results'); assert.equal(page.matches.length, 250);
  });

  it('counts ignored directory entries against the walk budget and never returns over-depth descendants', async t => {
    const { root, cmd } = await fixture(t);
    const hidden = join(root, 'many'); await mkdir(hidden);
    await files(4097, i => writeFile(join(hidden, `.ignored-${i}`), ''));
    const bounded = await cmd({ mode: 'files', query: 'missing', path: 'many' });
    assert.equal(bounded.stoppedBy, 'entries'); assert.equal(bounded.stats.entries, 4096); assert.equal(bounded.stats.bytes, 0);
    const chain = Array(16).fill('level'), deep = join(root, ...chain); await mkdir(deep, { recursive: true });
    await writeFile(join(deep, 'deep.txt'), 'literal');
    const depth = await cmd({ mode: 'text', query: 'literal', path: 'level' });
    assert.deepEqual(depth.matches, []); assert.equal(depth.stats.skipped, 1);
    await assert.rejects(cmd({ mode: 'read', path: [...chain, 'deep.txt'].join('/') }), /绑定项目/);
  });

  it('honors host cancellation and expires its fixed deadline, even waiting for filesystem IO', async t => {
    const { cmd } = await fixture(t);
    const cancel = new AbortController(); cancel.abort(); await assert.rejects(cmd({ mode: 'list' }, cancel.signal), /已停止/);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const first = cmd({ mode: 'list' }), second = cmd({ mode: 'list' });
      await assert.rejects(cmd({ mode: 'list' }), /正忙/);
      t.mock.timers.tick(5001);
      await Promise.all([assert.rejects(first, /超时/), assert.rejects(second, /超时/)]);
    } finally { t.mock.timers.reset(); }
  });
});
