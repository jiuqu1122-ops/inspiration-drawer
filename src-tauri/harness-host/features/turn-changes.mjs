import * as Changes from '@deepseek-ai/dsh-workspace-changes';
import { stageChangeSelection } from './change-selection.mjs';
import FsLocal from '@deepseek-ai/dsh-fs-local';
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local';
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export async function installChanges(ctx, { cwd, destination }) {
  cwd = await realpath(cwd);
  if (!ctx.get('fs')) await ctx.plugin(FsLocal, { cwd });
  if (!ctx.get('subprocess')) await ctx.plugin(SubprocessLocal);
  await ctx.plugin(Changes, { maxFiles: 80, maxFileBytes: 192000, timeoutMs: 6000, outputMaxBytes: 2000000, diffTimeoutMs: 100 });
  let seq;
  ctx.on('session/event', (session, event) => {
    if (event.type === 'workspace/changes' && session.header.origin !== 'subagent') seq = event.seq;
  });
  const inside = path => {
    const rel = relative(cwd, path);
    return rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  };
  return {
    cwd,
    async capture(args, exec) {
      if (!['write', 'replace', 'insert'].includes(args.operation) || typeof args.path !== 'string' || isAbsolute(args.path) || /[:*?<>|\x22]/u.test(args.path)) return;
      const absolute = resolve(cwd, args.path);
      if (!inside(absolute)) return;
      const target = await ctx.fs.resolve(absolute, { signal: exec.signal });
      const canonical = ctx.fs.processPath(target);
      if (!inside(canonical)) return;
      const info = await stat(canonical).catch(e => { if(e.code !== 'ENOENT') throw e; });
      if (info && (!info.isFile() || info.nlink > 1)) return;
      await ctx.waterfall('fs/write-intent', target, exec, () => undefined);
    },
    async save(sessionId, signal) {
      if (seq === undefined) return;
      const summary = ctx.workspaceChanges.summary(sessionId, seq);
      if (!summary?.files.length) return;
      const files = [];
      await mkdir(destination, { recursive: true });
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
      let budget = 4 * 1024 * 1024;
      for (const [index, file] of summary.files.entries()) {
        if (!inside(resolve(cwd, file.path))) continue;
        const entry = { path: file.path, added: file.added, deleted: file.deleted, kind: 'unavailable' };
        if (file.binary || file.oversized) entry.kind = file.binary ? 'binary' : 'oversized';
        else if (budget > 0 && !deadline.aborted) {
          const diff = await ctx.workspaceChanges.diff(sessionId, seq, index, deadline).catch(() => undefined);
          if (diff?.kind === 'text') {
            const body = JSON.stringify(diff.hunks);
            const bytes = Buffer.byteLength(body);
            if (bytes <= budget) {
              await writeFile(join(destination, files.length + '.json'), body);
              budget -= bytes;
              entry.kind = 'text';
              entry.selectable = await stageChangeSelection(destination, files.length, cwd, file.path, diff).catch(() => false);
            }
          }
        }
        files.push(entry);
      }
      if (files.length) await writeFile(join(destination, 'summary.json'), JSON.stringify({ files, truncated: summary.files.length < summary.total }));
    },
  };
}
