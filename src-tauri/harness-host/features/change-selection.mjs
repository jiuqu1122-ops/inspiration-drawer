import { Context } from '@deepseek-ai/cordis';
import FsSandbox from '@deepseek-ai/dsh-fs-sandbox';
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const active = new Set();
const readJson = path => readFile(path, 'utf8').then(JSON.parse);
function within(root, path) {
  const rel = relative(root, path);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}
function projectText(original, hunks, undone) {
  const trailing = original.endsWith('\n');
  const crlf = original.includes('\r\n') && !/(^|[^\r])\n/u.test(original);
  const normalize = text => crlf ? text.replace(/\r$/u, '') : text;
  let lines = original ? (trailing ? original.slice(0, -1) : original).split('\n').map(normalize) : [];
  for (const index of [...undone].sort((a, b) => b - a)) {
    const { newStart, newLines, lines: body } = hunks[index];
    const offset = Math.max(0, newStart - 1);
    const after = body.filter(line => /^[ +]/.test(line)).map(line => normalize(line.slice(1)));
    const before = body.filter(line => /^[ -]/.test(line)).map(line => normalize(line.slice(1)));
    if (after.length !== newLines || offset > lines.length || after.some((line, i) => lines[offset + i] !== line)) {
      throw new Error('变更块与保存的文件版本不一致。');
    }
    lines.splice(offset, after.length, ...before);
  }
  const eol = crlf ? '\r\n' : '\n';
  return lines.length ? lines.join(eol) + (trailing ? eol : '') : '';
}

export async function stageChangeSelection(directory, index, cwd, path, diff) {
  if (!diff.before || !diff.after || !diff.hunks.length) return false;
  const file = resolve(cwd, path);
  if (!within(cwd, file) || await realpath(file) !== file) return false;
  const info = await lstat(file);
  if (!info.isFile() || info.nlink > 1 || info.size > 192_000) return false;
  const original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(file));
  projectText(original, diff.hunks, diff.hunks.map((_, i) => i));
  await writeFileAtomic(join(directory, index + '.selection.json'), JSON.stringify({ cwd, path, original, undone: [] }), { mode: 0o600 });
  return true;
}

export async function handleChangeSelection(request, { signal }, preview = false) {
  if (request.operation === 'turn_change_revert_all') {
    const summary = await readJson(join(request.reviewDir, 'summary.json'));
    if (summary.truncated || !summary.files.length || summary.files.some(file => !file.selectable)) {
      throw new Error('这轮含有无法逐行回退的文件。请查看各文件或在工作树中处理。');
    }
    const entries = summary.files.map((file, i) => ({
      file, request: { ...request, operation: 'turn_change_apply', index: i, revert: true },
    }));
    for (const entry of entries) {
      if (!await handleChangeSelection(entry.request, { signal }, true)) throw new Error('工作区已切换。');
    }
    const applied = [];
    for (const entry of entries) {
      try {
        if (!await handleChangeSelection(entry.request, { signal })) throw new Error('工作区已切换。');
        applied.push(entry.file.path);
      } catch (error) {
        return { applied, error: error.message };
      }
    }
    return { applied };
  }
  const { root, reviewDir, index, hunk, operation, revert } = request;
  if (!Number.isSafeInteger(index) || index < 0 || index >= 80) throw new Error('请选择有效的文件变更。');
  const file = join(reviewDir, index + '.selection.json');
  const record = await readJson(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!record || await realpath(root) !== record.cwd) return null;
  if (operation === 'turn_change_selection') return { undone: record.undone };
  const target = resolve(record.cwd, record.path);
  if (!within(record.cwd, target) || await realpath(target) !== target || active.has(target)) {
    throw new Error('文件位置已改变，或已有变更操作正在进行。');
  }
  active.add(target);
  const context = new Context();
  try {
    const hunks = await readJson(join(reviewDir, index + '.json'));
    const info = await lstat(target);
    if (!info.isFile() || info.nlink > 1 || info.size > 192_000) throw new Error('文件已被替换或超过安全编辑大小。');
    await context.plugin(SessionProjection);
    await context.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: root });
    await context.plugin(FsSandbox, { cwd: root });
    const fs = context.fs;
    const handle = await fs.resolve(target, { signal });
    if (await realpath(fs.processPath(handle)) !== target) throw new Error('文件路径已经指向其他位置。');
    const stat = await fs.stat(handle, signal);
    if (stat?.type !== 'file' || stat.size > 192_000) throw new Error('该文件无法安全编辑。');
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      await fs.readByteRange(handle, { offset: 0, length: stat.size }, signal));
    if (record.pending && content === projectText(record.original, hunks, record.pending)) record.undone = record.pending;
    if (content !== projectText(record.original, hunks, record.undone)) throw new Error('文件在这轮之后又被修改过，当前改动已保留。');
    if (typeof revert !== 'boolean' || (hunk != null && (!Number.isSafeInteger(hunk) || hunk < 0 || hunk >= hunks.length))) {
      throw new Error('请选择有效的代码块。');
    }
    const selection = new Set(record.undone);
    for (const n of hunk == null ? hunks.map((_, i) => i) : [hunk]) {
      if (revert) selection.add(n);
      else selection.delete(n);
    }
    const pending = [...selection].sort((a, b) => a - b);
    const updated = projectText(record.original, hunks, pending);
    if (preview) return { undone: record.undone };
    await writeFileAtomic(file, JSON.stringify({ ...record, pending }), { mode: 0o600 });
    if (updated !== content) await fs.writeText(handle, updated, { kind: 'replaceIfVersion', version: stat.version }, signal);
    await writeFileAtomic(file, JSON.stringify({ ...record, pending: undefined, undone: pending }), { mode: 0o600 });
    return { undone: pending };
  } finally {
    active.delete(target);
    await context.fiber.dispose();
  }
}
