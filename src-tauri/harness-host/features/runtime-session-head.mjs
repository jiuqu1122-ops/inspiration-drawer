// Older desktop builds appended native history references before the SDK could
// emit the first system prompt. V4 accepts these live but rejects them on reopen.
import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join, toNamespacedPath } from 'node:path';
import { validateSessionLog } from '@deepseek-ai/dsh-session-store';

const digest = value => createHash('sha256').update(value).digest('hex');
const headError = 'system/message requires a protected first surface head';

function orderedLog(bytes, sessionId) {
  if (bytes.at(-1) !== 10) return;
  // Leave everything after the first system message byte-for-byte identical.
  const prefix = [];
  let offset = 0;
  while (prefix.length < 216 && offset < bytes.length) {
    const end = bytes.indexOf(10, offset);
    const row = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(offset, end)));
    prefix.push(row);
    offset = end + 1;
    if (row.type === 'system/message') break;
  }
  const [header, ...events] = prefix;
  const system = events.at(-1);
  if (header.type !== 'session' || header.id !== sessionId || header.version !== 4 || header.isSeeded !== false
    || header.parentSession || system?.type !== 'system/message' || system.surfaceOp !== 'append'
    || system.data?.turn !== 1 || system.data.step !== 1 || system.data.message?.source?.kind !== 'system-prompt'
    || events.some((e, i) => e.seq !== i || e.sourceEventSeqs !== undefined)) return;
  const first = events.findIndex(e => e.surfaceOp !== undefined);
  const boundary = events.findIndex(e => e.type === 'agent/inbox/spliced');
  if (first < 0 || first >= boundary || boundary - first >= 200) return;
  const refs = events.slice(first, boundary);
  const {contextHash, runId} = refs[0].data?.source ?? {};
  if (!/^[a-f0-9]{64}$/.test(contextHash) || !runId || refs.some(({ type, surfaceOp, data }, i) =>
    type !== 'user/message' || surfaceOp !== 'append' || data?.role !== 'user'
    || data.source?.kind !== 'drawer-approved-context' || data.source.slot !== i
    || data.source.contextHash !== contextHash || data.source.runId !== runId
    || !/^[a-f0-9]{64}$/.test(data.source.fingerprint) || data.content?.length !== 1
    || data.content[0]?.type !== 'text' || data.content[0].text !== `Native approved context ${contextHash}:${i}`)) return;
  const opening = events.slice(boundary, -1);
  if (opening.some(e => e.surfaceOp !== undefined)
    || !/^agent\/inbox\/spliced,turn\/start,agent\/inbox\/spliced,(workspace-root\/change,)?step\/start$/.test(opening.map(e => e.type).join(','))) return;
  const last = opening[0].data?.inserted?.[0]?.source;
  if (last?.kind !== 'drawer-approved-context' || last.runId !== runId || last.contextHash !== contextHash
    || last.slot !== refs.length) return;
  // Move only the contiguous placeholder batch, keeping turn/step boundaries
  // before the prompt and every later tool, header and receipt at its original seq.
  const ordered = [...events.slice(0, first), ...opening, system, ...refs];
  const lines = [header, ...ordered.map((e, seq) => ({ ...e, seq }))].map(e => JSON.stringify(e));
  return { candidate: Buffer.concat([Buffer.from(lines.join('\n') + '\n'), bytes.subarray(offset)]), first, last: system.seq };
}

async function saveNew(path, bytes) {
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(bytes); await file.sync(); }
  finally { await file.close(); }
}

export async function ensureSessionHead(ctx, directory, sessionId, stored, signal) {
  const persistence = ctx.sessionPersistence;
  const path = join(directory, 'sessions', '_no-cwd', sessionId, 'session.v4.jsonl');
  if (!stored || stored.location?.kind !== 'jsonl'
    || toNamespacedPath(stored.location.path) !== toNamespacedPath(path)) return;
  // The read probe uses the SDK's revision cache. A healthy session never
  // acquires a migration lease or writes a backup.
  let failure;
  try {
    const reader = await persistence.open(sessionId, 'read', { signal });
    await reader.close();
    return;
  } catch (error) {
    if (error?.cause?.message !== headError) throw error;
    failure = error;
  }
  const folder = dirname(path);
  for (const dir of [join(directory, 'sessions'), dirname(folder), folder]) {
    if (!(await lstat(dir)).isDirectory()) throw failure;
  }
  // Use the same cross-process writer lease as the pinned alpha.4 JSONL backend.
  const lease = await persistence.acquireLease(sessionId, stored.header.cwd, folder);
  try {
    const current = await persistence.stat(sessionId, { signal });
    if (current?.revision !== stored.revision) return; // The normal open will validate the new revision.
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024 ** 2) throw failure;
    const bytes = await readFile(path, { signal });
    const repair = orderedLog(bytes, sessionId);
    if (!repair) throw failure;
    const { candidate, first, last } = repair;
    const decoded = await persistence.decodeStoredLog(path, sessionId, candidate, 'candidate-' + digest(candidate), signal);
    // A later reference to a moved event would acquire a different meaning.
    if (decoded.tornTruncateTo !== undefined
      || decoded.events.some(e => e.sourceEventSeqs?.some(seq => seq >= first && seq <= last))) throw failure;
    validateSessionLog(decoded.meta, decoded.events, decoded.inheritedEventCount, 'shared-frozen', ctx.get('sessions')?.messageProjections);
    const backup = join(folder, 'pre-head-' + digest(bytes) + '.bak');
    try { await saveNew(backup, bytes); }
    catch (error) {
      if (error.code !== 'EEXIST' || !(await lstat(backup)).isFile() || !(await readFile(backup)).equals(bytes)) throw error;
    }
    const temp = join(folder, randomUUID() + '.tmp');
    await saveNew(temp, candidate);
    try {
      if ((await persistence.stat(sessionId, { signal }))?.revision !== stored.revision) throw failure;
      signal?.throwIfAborted();
      await rename(temp, path);
    } catch (error) { await unlink(temp).catch(() => {}); throw error; }
  } finally { await lease.release(); }
}
