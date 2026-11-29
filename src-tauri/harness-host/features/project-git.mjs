import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';

function command(exe, args, cwd, input) {
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  for (const name of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) delete env[name];
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, { cwd, env, encoding: 'buffer', windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => error
        ? reject(Object.assign(new Error(error.code === 'ENOENT' ? '请先安装 ' + exe.toUpperCase() : (stderr.toString('utf8').trim() || error.message).slice(0, 1500)), { code: error.code, stdout }))
        : resolve(stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const git = (cwd, args, input) => command('git', ['-c', 'core.fsmonitor=false', ...args], cwd, input);
const utf8 = bytes => bytes.toString('utf8').trim();
const disabledHooks = path => ['-c', 'core.hooksPath=' + path];

export function createProjectGit(directory) {
  const data = join(directory, 'project-worktrees');
  const running = new Set();

  return async function operate({ operation, conversationId, root }) {
    if (operation === 'forge_list') {
      const repo = await realpath(root);
      const result = await command('gh', ['pr', 'list', '--limit', '25', '--state', 'all', '--json',
        'number,title,state,isDraft,url,reviewDecision,mergeStateStatus,updatedAt'], repo);
      return JSON.parse(result.toString('utf8')).filter(row => Number.isSafeInteger(row.number) && /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/\d+$/u.test(row.url));
    }
    if (running.has(conversationId)) throw new Error('这个会话正在处理 Git 工作树。');
    running.add(conversationId);
    try {
      const cwd = await realpath(root);
      const key = createHash('sha256').update(conversationId).digest('hex');
      const file = join(data, key + '.json');
      const entry = await readFile(file, 'utf8').then(JSON.parse, error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      const current = entry && (cwd === entry.source || cwd === entry.original || cwd === entry.checkout) ? entry : null;
      if (operation === 'worktree_status') return current;
      if (operation === 'worktree_create') {
        if (current) return current;
        if (entry) throw new Error('这个会话已有其他项目的工作树。请在原项目继续，或创建新会话。');
        const source = await realpath(utf8(await git(cwd, ['rev-parse', '--show-toplevel'])));
        const base = utf8(await git(source, ['rev-parse', 'HEAD']));
        if (!/^[a-f0-9]{40,64}$/u.test(base)) throw new Error('项目需要至少有一个 Git 提交。');
        const slug = randomUUID().slice(0, 8);
        const branch = 'drawer/' + slug;
        const checkout = join(data, 'drawer-' + slug);
        const hooks = join(data, 'empty-hooks');
        await mkdir(hooks, { recursive: true });
        await git(source, [...disabledHooks(hooks), 'worktree', 'add', '-b', branch, checkout, base]);
        const state = { source, original: cwd, checkout: await realpath(checkout), branch, base };
        await writeFileAtomic(file, JSON.stringify(state), { mode: 0o600 });
        return state;
      }
      if (operation !== 'worktree_collect' || !current || cwd !== current.checkout) {
        throw new Error('请先进入当前会话创建的 Git 工作树。');
      }
      const { source, checkout, base } = current;
      if (await realpath(source) !== source || await realpath(checkout) !== checkout) throw new Error('工作树路径已改变。');
      const shared = await Promise.all([source, checkout].map(async path =>
        realpath(utf8(await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])))));
      if (shared[0] !== shared[1]) throw new Error('工作树已移到其他仓库。');
      const unmerged = await git(checkout, ['ls-files', '--unmerged', '-z']);
      if (unmerged.length) throw new Error('工作树有尚未解决的 Git 冲突。');
      const options = ['--no-ext-diff', '--no-textconv', '--binary', '--no-renames'];
      const tracked = await git(checkout, ['diff', ...options, base, '--']);
      const fresh = (await git(checkout, ['ls-files', '--others', '--exclude-standard', '-z'])).toString('utf8').split('\0').filter(Boolean);
      if (fresh.length > 100) throw new Error('有超过 100 个新文件，请先整理工作树。');
      const patches = [tracked];
      let size = tracked.length;
      for (const path of fresh) {
        const patch = await git(checkout, ['diff', ...options, '--no-index', '--', '/dev/null', path]).catch(error => {
          if (error.code === 1 && error.stdout?.length) return error.stdout;
          throw error;
        });
        size += patch.length;
        if (size > 4 * 1024 * 1024) throw new Error('工作树改动超过 4 MiB，请分批收回。');
        patches.push(patch);
      }
      const patch = Buffer.concat(patches, size);
      if (!patch.length) return { ...current, applied: false };
      if (/^(?:new file mode|old mode|new mode|deleted file mode) (?:120000|160000)$/mu.test(patch.toString('utf8'))) {
        throw new Error('收回操作仅支持普通文件，请手动处理符号链接或子模块。');
      }
      try { await git(source, ['apply', '--check', '--binary', '--whitespace=nowarn', '-'], patch); }
      catch (error) { throw new Error('原项目存在冲突，未应用任何改动。\n' + error.message); }
      await git(source, ['apply', '--binary', '--whitespace=nowarn', '-'], patch);
      return { ...current, applied: true };
    } finally { running.delete(conversationId); }
  };
}
