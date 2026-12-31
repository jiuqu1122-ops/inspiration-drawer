import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join, toNamespacedPath, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import { TOOL_OUTCOME_UNKNOWN } from '@deepseek-ai/dsh-session';
import { Context } from '@deepseek-ai/cordis';
import SessionStore from '@deepseek-ai/dsh-session-store';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import { z } from 'zod';
import { ensureSessionHead } from './runtime-session-head.mjs';
import toolPolicies from '../tool-policies.json' with { type: 'json' };

const hash = value => createHash('sha256').update(value).digest('hex');
const json = value => JSON.stringify(value);
const plain = value => value && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const identity = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/\p{Cc}/u.test(value);
const MAX_CONTEXT_BYTES = 25 * 1024 ** 2;
const standingTodos = new WeakMap();
// Audited parallel readers plus serial native readers. Never infer safety from
// a model's tool description or accept a new plugin/command by default.
const resumableReads = new Set([
  ...toolPolicies.tools.filter(tool => tool.readOnly && tool.concurrencySafe).map(tool => tool.name),
  'search_tools', 'web_search', 'web_fetch', 'read_chat_attachment', 'search_agent_knowledge',
  'list_workflows', 'get_canvas_selection', 'get_canvas_selected_shapes', 'search_assets',
  'search_github_skills', 'inspect_github_skill', 'inspect_ui_reference', 'read_ui_design_guidance',
  'list_chat_images', 'read', 'read_image', 'view_image',
]);

// Same private round namespace as Native provider_id; a model cannot choose it.
export function nativeProviderRequestId(root, round) {
  if (typeof root !== 'string' || root.length < 8 || root.length > 128 || root.includes('.dsh-r')
    || !/^[A-Za-z0-9_.:-]+$/.test(root) || !Number.isSafeInteger(round) || round < 1 || round > 0xffffffff) {
    refuse('RUNTIME_RECEIPT_CONFLICT', 'Invalid native model request identity');
  }
  if (round === 1) return root;
  const suffix = `.dsh-r${round}`;
  return root.length + suffix.length <= 128 ? root + suffix
    : `${root.slice(0, 128 - 1 - 64 - suffix.length)}~${hash(root)}${suffix}`;
}

// Native alone can prove a reference was rejected before inference. A single
// lookup never authorizes a retry for an unknown result, or a second repair.
export function validNativeRetryProof(retry) {
  return plain(retry) && Object.keys(retry).length === 6
    && ['source', 'code', 'providerRequestId', 'taskId', 'queries', 'retry'].every(key => Object.hasOwn(retry, key))
    && retry.source === 'dsh-native'
    && ((retry.code === 'UPSTREAM_RESULT_UNKNOWN' && retry.queries === 6)
      || (retry.code === 'AGENT_INPUT_LIMIT' && retry.queries === 1 && retry.retry === 1)
      || (retry.code === 'CHAT_REFERENCE_MISSING' && retry.queries === 1 && retry.retry === 1));
}

export class RuntimeSessionError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const refuse = (code, message) => { throw new RuntimeSessionError(code, message); };

function safeArguments(raw) {
  let value;
  try { value = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return {}; }
  if (!plain(value)) return {};
  const output = {};
  for (const key of ['operation', 'action', 'path', 'filePath', 'target', 'id', 'name']) {
    if (typeof value[key] !== 'string') continue;
    let text = value[key].replace(/\p{Cc}/gu, '').slice(0, 256);
    if (/^https?:\/\//i.test(text)) { try { const url = new URL(text); text = url.origin + url.pathname; } catch { continue; } }
    output[key] = text;
  }
  return output;
}

function recoverySummary(row) {
  const proof = JSON.parse(row.proof_json);
  const common = { runId: row.run_id, kind: row.kind, source: proof.source, observedAt: row.observed_at };
  if (row.kind === 'tool') return { ...common, callId: row.key_value, name: row.name, disposition: proof.disposition,
    arguments: row.arguments_summary ? JSON.parse(row.arguments_summary) : {} };
  const result = proof.result;
  let content = typeof result?.content === 'string' ? result.content : '';
  content = content.replace(/\b(api[_-]?key|password|authorization|token|secret)\s*[:=]\s*\S+/gi, '$1: [redacted]');
  return { ...common, round: /^\d+$/.test(row.key_value) ? Number(row.key_value) : row.key_value,
    disposition: proof.terminalStatus === 'unknown' ? 'acknowledged_unknown' : proof.terminalStatus,
    proposedToolsWereExecuted: false,
    ...(plain(result) && { result: { content: content.slice(0, 8000), truncated: content.length > 8000,
      toolCalls: Array.isArray(result.toolCalls) ? result.toolCalls.slice(0, 32).map(call => ({ id: call.id, name: call.name, arguments: safeArguments(call.arguments) })) : [] } }) };
}

function boundedRecoveries(rows) {
  let bytes = 0;
  return rows.map(row => {
    const summary = recoverySummary(row);
    const encodedBytes = Buffer.byteLength(json(summary));
    if (bytes + encodedBytes <= 256 * 1024) { bytes += encodedBytes; return summary; }
    const compact = { ...summary, detailOmitted: true };
    delete compact.result;
    delete compact.arguments;
    bytes += Buffer.byteLength(json(compact));
    return compact;
  });
}

async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) refuse('RUNTIME_PATH_INVALID', 'Runtime data directory is not a private local directory');
}

/** Native-only configuration. Never merge this object with model/tool arguments. */
export function validateRuntime(start) {
  const value = start.runtime;
  if (!plain(value) || Object.keys(value).some(key => !['version', 'root', 'accountId', 'conversationId', 'runId', 'planning', 'recoveredSteeringIds', 'independentTurn', 'autoResumeRunId'].includes(key))
    || (value.independentTurn !== undefined && value.independentTurn !== true)
    || (value.autoResumeRunId !== undefined && (!identity(value.autoResumeRunId) || value.autoResumeRunId === value.runId || value.independentTurn))
    || value.version !== 2 || typeof value.root !== 'string' || !isAbsolute(value.root)
    || ![value.accountId, value.conversationId, value.runId].every(identity)
    || value.conversationId !== start.sessionId || value.runId !== start.requestId) {
    refuse('RUNTIME_SCOPE_INVALID', 'Invalid native runtime scope');
  }
  if (value.planning !== undefined && (!plain(value.planning) || Object.keys(value.planning).some(key => !['active', 'goal'].includes(key))
    || typeof value.planning.active !== 'boolean' || typeof value.planning.goal !== 'string' || Buffer.byteLength(value.planning.goal) > 4000)) {
    refuse('RUNTIME_SCOPE_INVALID', 'Invalid native planning preferences');
  }
  if (value.recoveredSteeringIds !== undefined && (!Array.isArray(value.recoveredSteeringIds) || value.recoveredSteeringIds.length > 64
    || !value.recoveredSteeringIds.every(identity) || new Set(value.recoveredSteeringIds).size !== value.recoveredSteeringIds.length)) {
    refuse('RUNTIME_SCOPE_INVALID', 'Invalid native recovered steering identities');
  }
  return structuredClone(value);
}

function storageScope(start) {
  const config = validateRuntime(start);
  const accountKey = hash(config.accountId);
  const sessionId = hash(json(['drawer-runtime-v2', config.accountId, config.conversationId]));
  return { config, sessionId, directory: join(config.root, accountKey, sessionId) };
}

async function receivedSteering(directory, sessionId) {
  const path = join(directory, 'native-steering');
  let stat;
  try { stat = await lstat(path); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) refuse('RUNTIME_STEERING_INVALID', 'Native steering directory is invalid');
  const names = (await readdir(path)).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
  if (names.length > 1024) refuse('RUNTIME_STEERING_INVALID', 'Native steering journal exceeds its recovery budget');
  const records = [];
  let bytes = 0;
  for (const name of names) {
    const file = join(path, name), info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (bytes += info.size) > 8 * 1024 ** 2) refuse('RUNTIME_STEERING_INVALID', 'Native steering record is invalid or exceeds its budget');
    const record = JSON.parse(await readFile(file, 'utf8'));
    if (!plain(record) || Object.keys(record).some(key => !['v', 'sessionId', 'runId', 'messageId', 'content', 'receivedAt'].includes(key))
      || record.v !== 2 || record.sessionId !== sessionId || !identity(record.runId) || !identity(record.messageId)
      || name !== `${hash(record.messageId)}.json` || !Number.isSafeInteger(record.receivedAt) || record.receivedAt < 0
      || !(typeof record.content === 'string' || Array.isArray(record.content))) refuse('RUNTIME_STEERING_INVALID', 'Native steering owner or identity does not match');
    records.push(record);
  }
  return records;
}

function pendingSteering(db, entries) {
  return entries.filter(entry => {
    const applied = db.prepare("SELECT content_json FROM steering_events WHERE message_id = ? AND state = 'applied' LIMIT 1").get(entry.messageId);
    if (applied && applied.content_json !== json(entry.content)) refuse('RUNTIME_RECEIPT_CONFLICT', 'Applied steering identity has conflicting content');
    return !applied;
  });
}

// Only bounded, untrusted result previews cross the native recovery channel.
// Never forward the original invocation, local path fields, or credential fields.
function readPreviews(reads) {
  if (!reads.length) return [];
  const latest = reads.slice(-8);
  const budget = Math.floor((8192 - 2) / latest.length) - 1;
  return latest.map(({ name, text }) => {
    let content = text;
    try {
      content = JSON.stringify(JSON.parse(text), (key, value) =>
        /^(?:api[_-]?key|password|authorization|token|secret|cookie|args|arguments|(?:file|local)?path)$/i.test(key)
          ? '[redacted]' : value);
    } catch { /* Plain text is also a valid result. */ }
    content = content.replace(/\b(api[_-]?key|password|authorization|token|secret|cookie)\s*[:=]\s*(?:bearer\s+)?\S+/gi, '$1: [redacted]');
    const item = { name, content: content.slice(0, budget), untrusted: true, truncated: false };
    while (Buffer.byteLength(json(item)) > budget) item.content = item.content.slice(0, Math.floor(item.content.length * 0.9));
    item.content = item.content.toWellFormed();
    item.truncated = item.content.length < content.length;
    return item;
  });
}

// Look up a single, already-issued request only. Neither result shape grants
// permission to start another run, even if the original wallet task is missing.
function answerReadback(db, run, models) {
  const runId = run.run_id, model = models.at(-1), round = models.length;
  if (!model || model.round !== round || !['requested', 'reconciled'].includes(model.state)
    || model.has_receipt || db.prepare('SELECT 1 FROM tool_executions WHERE run_id = ? AND round >= ? LIMIT 1').get(runId, round)) return;
  const taskId = model.identity_json === null ? undefined : JSON.parse(model.identity_json)?.taskId;
  if (model.identity_json !== null && !identity(taskId)) return;
  const evidence = db.prepare('SELECT kind, key_value, proof_hash, proof_json FROM runtime_reconciliations WHERE run_id = ? LIMIT 2').all(runId);
  if (model.state === 'requested') {
    if (run.error_code === null && model.receipt_hash === null && !evidence.length) {
      return { pendingAnswer: { runId, round, ...(taskId && { taskId }) } };
    }
    return;
  }
  // The UI could have disappeared after reconciliation, before displaying the
  // answer. Recover only the exact original wallet proof, never a proposal.
  const row = evidence[0];
  if (run.status !== 'interrupted' || run.error_code !== 'RECONCILED' || evidence.length !== 1
    || row.kind !== 'model' || row.key_value !== String(round) || row.proof_hash !== model.receipt_hash || hash(row.proof_json) !== row.proof_hash) return;
  const proof = JSON.parse(row.proof_json), result = proof.result;
  if (proof.kind !== 'model' || proof.source !== 'wallet-task' || proof.round !== round || proof.runId !== runId
    || proof.requestId !== nativeProviderRequestId(runId, round) || !identity(proof.taskId) || (taskId && taskId !== proof.taskId)
    || proof.terminalStatus !== 'succeeded' || !plain(result) || Object.keys(result).length !== 3
    || result.finishReason !== 'stop' || !Array.isArray(result.toolCalls) || result.toolCalls.length
    || typeof result.content !== 'string' || !result.content.trim() || Buffer.byteLength(json(result.content)) > 256 * 1024) return;
  return { completedAnswer: { runId, round, taskId: proof.taskId, completedText: result.content } };
}

// The arguments and result have already matched both durable journals. Keep
// only a status and basename for a confirmed file mutation, never its payload,
// absolute path, diff, command or an executable tool proposal.
function verifiedFileAction(name, args, output) {
  if (!plain(args) || !plain(output) || typeof output.path !== 'string' || !output.path.trim()) return;
  const project = name === 'local_project';
  const operation = project ? args.operation : name;
  const requested = project ? args.path ?? '.' : args.file_path;
  if (typeof requested !== 'string' || !requested.trim()) return;
  const input = win32.normalize(requested), target = win32.normalize(output.path);
  if (project) {
    if (input !== target) return;
    if ((operation === 'read' && typeof output.content === 'string' && identity(output.version))
      || (operation === 'list' && Array.isArray(output.entries))) return { read: true };
    if (!['write', 'insert', 'replace'].includes(operation) || !identity(output.version)
      || !/^[a-f0-9]{64}$/.test(output.localProjectRevision ?? '')
      || !(output.operation === 'update' || operation === 'write' && output.operation === 'create')) return;
  } else {
    if (output.source !== 'dsh-native' || output.nativeTool !== name || !win32.isAbsolute(target)
      || !(target === input || !win32.isAbsolute(input) && target.endsWith('\\' + input))) return;
    if (name === 'write') {
      if (typeof args.content !== 'string' || output.after !== args.content
        || !(output.operation === 'create' && output.before === null
          || output.operation === 'update' && typeof output.before === 'string')) return;
    } else if (name !== 'edit' || !(typeof output.before === 'string' && typeof output.after === 'string'
      || output.contentOmitted === true && Number.isSafeInteger(output.beforeLength) && output.beforeLength >= 0
        && Number.isSafeInteger(output.afterLength) && output.afterLength >= 0)) return;
  }
  const file = win32.basename(target);
  if (!identity(file) || !file.trim() || file === '.' || file === '..') return;
  return { write: { name, content: json({ operation, status: 'completed', file }), truncated: false, untrusted: true } };
}

function writePreviews(writes) {
  if (!writes.length) return {};
  const latest = writes.slice(-8);
  while (Buffer.byteLength(json(latest)) > 8192) latest.shift();
  return { writes: latest, ...(writes.length > latest.length && { omittedWrites: writes.length - latest.length }) };
}

// A wallet readback never authorizes dispatch. A new turn additionally
// requires a clean global ledger, including all preceding runs.
function verifiedReceipts(db, run, models, readback) {
  if (!readback && (run.error_code !== null
    || db.prepare("SELECT 1 FROM model_calls WHERE state NOT IN ('settled', 'reconciled') LIMIT 1").get()
    || db.prepare("SELECT 1 FROM tool_executions WHERE state NOT IN ('settled', 'reconciled', 'not_dispatched') LIMIT 1").get())) return;
  if (models.some((row, index) => row.round !== index + 1 || row.state !== 'settled' || !row.receipt_hash)) return;
  const receipts = new Map();
  for (const row of db.prepare('SELECT dsh_call_id, name, state, round, arguments_hash, receipt_json FROM tool_executions WHERE run_id = ?').iterate(run.run_id)) {
    const fileAction = ['write', 'edit', 'local_project'].includes(row.name);
    if (row.state !== 'settled' || row.round < 1 || row.round > models.length || receipts.has(row.dsh_call_id)
      || (!fileAction && !resumableReads.has(row.name) && row.name !== 'todo_write')) return;
    const receipt = JSON.parse(row.receipt_json);
    if (receipt?.isError !== false || receipt.outcome || receipt.stopAfterReceipt) return;
    const output = receipt.output;
    if (plain(output) && (output.error || output.isError || output.pending || output.cancelled || output.outcomeUnknown
      || output.outcome || output.notDispatched || output.dispatched === false || output.ok === false || output.success === false
      || output.aborted || output.timedOut || output.paidActionDispatched || output.approvalRequired || output.requiresApproval
      || output.denied || ['pending', 'awaiting-approval', 'running', 'cancelled', 'declined', 'error', 'failed', 'unknown'].includes(output.status))) return;
    const text = typeof receipt.output === 'string' ? receipt.output : json(receipt.output);
    // The standing task list is native metadata. Match the committed DSH
    // projection and never replay the write or copy it into read previews.
    const todos = row.name === 'todo_write' ? json(receipt.output.todos.map(({ content, status }) => ({ content, status }))) : undefined;
    receipts.set(row.dsh_call_id, { name: row.name, round: row.round, argsHash: row.arguments_hash,
      hash: hash(text), todos, fileAction });
  }
  if (!!models.length !== !!receipts.size) return;
  return receipts;
}

async function interruptedRecovery(db, directory, sessionId, view) {
  const run = db.prepare('SELECT run_id, context_hash, status, started_at, error_code FROM agent_runs ORDER BY rowid DESC LIMIT 1').get();
  if (!run || !['running', 'interrupted'].includes(run.status)) return;
  const models = db.prepare('SELECT round, state, receipt_hash, identity_json, receipt_json IS NOT NULL AS has_receipt FROM model_calls WHERE run_id = ? ORDER BY round').all(run.run_id);
  const answer = !view && answerReadback(db, run, models);
  const settled = answer ? models.slice(0, -1) : models;
  const receipts = verifiedReceipts(db, run, settled, answer);
  if (!receipts) return;
  const { turnProjection, wasInterrupted, CONTINUATION_TEXT } = await import('./session-auto-resume.mjs');
  const ctx = view ? undefined : new Context();
  try {
    if (ctx) {
      await ctx.plugin(SessionStore); await ctx.plugin(SessionData);
      await ctx.plugin(JsonlPersistence, { root: join(directory, 'sessions'), compression: 'none' });
      // Read mode validates the log and projects crash closers in memory only.
      view = await ctx.sessionData.open(sessionId, { mode: 'read' });
    }
    if (view.header.origin === 'subagent' || !wasInterrupted(view.evaluateState(turnProjection))) return;
    const events = await view.readEvents();
    const turn = events.slice(events.findLastIndex(event => event.type === 'turn/start'));
    const source = turn.findLast(event => event.type === 'user/message' && event.data.source?.kind === 'drawer-approved-context')?.data.source;
    if (source?.runId !== run.run_id || source.contextHash !== run.context_hash) return;
    // Match the durable DSH surface to the native receipts. A crash between
    // settlement and logging, including a final answer, must not replay work.
    // Even an unissued tool at the end of an otherwise settled batch blocks
    // continuation: every proposed call needs its own exact execution record.
    const reads = [], writes = [];
    let responses = 0, pendingTodos;
    for (const { type, data } of turn) {
      if (answer && type === 'step/start' && data.step > models.length) return;
      if (type === 'assistant/message') {
        const proposals = data.message.content.filter(part => part.type === 'tool-call');
        if (answer && data.step === models.length && data.interrupted && !proposals.length) continue;
        if (data.interrupted || !proposals.length || data.step !== responses + 1) return;
        for (const proposal of proposals) {
          const receipt = receipts.get(proposal.id);
          if (receipt?.name !== proposal.name || receipt.round !== data.step || receipt.proposed
            || receipt.argsHash !== hash(proposal.arguments)) return;
          receipt.proposed = true;
        }
        responses++;
      } else if (type === 'tool/call') {
        const receipt = receipts.get(data.callId);
        if (pendingTodos || !receipt?.proposed || receipt.called || receipt.name !== data.name
          || receipt.round !== data.step || receipt.argsHash !== hash(data.arguments)) return;
        pendingTodos = receipt.todos;
        receipt.called = true;
        if (receipt.fileAction) receipt.args = JSON.parse(data.arguments);
      } else if (type === 'todo/write') {
        if (pendingTodos !== json(data.todos)) return;
        pendingTodos = undefined;
      } else if (type === 'tool/result') {
        const { toolCallId, isError, content } = data.message;
        const receipt = receipts.get(toolCallId);
        if (pendingTodos || data.error || isError || !receipt?.called || receipt.round !== data.step || content.length !== 1
          || content[0].type !== 'text' || receipt.hash !== hash(content[0].text)) return;
        const action = receipt.fileAction && verifiedFileAction(receipt.name, receipt.args, JSON.parse(content[0].text));
        if (receipt.fileAction && !action) return;
        if (action?.write) writes.push(action.write);
        else if (!receipt.todos) reads.push({ name: receipt.name, text: content[0].text });
        receipts.delete(toolCallId);
      }
    }
    if (responses !== settled.length || receipts.size || pendingTodos) return;
    if (answer) return answer;
    // A renderer restart may continue only from a committed checkpoint.
    // A pre-dispatch interruption has no such checkpoint (even with an empty reads array).
    return { autoResume: { runId: run.run_id, continuation: CONTINUATION_TEXT, startedAt: run.started_at,
      ...(responses > 0 && { checkpoint: true }), reads: readPreviews(reads), ...writePreviews(writes) } };
  } finally { await ctx?.fiber.dispose(); }
}

const staleResume = () => refuse('RUNTIME_AUTO_RESUME_STALE', 'The interrupted Session is no longer eligible to continue');

/** One account/conversation domain. Official JSONL write ownership supplies the cross-process Session lock. */
export async function openRuntimeSession(start) {
  const { config, sessionId, directory } = storageScope(start);
  const accountDirectory = join(config.root, hash(config.accountId));
  for (const path of [config.root, accountDirectory, directory, join(directory, 'contexts'), join(directory, 'workspace')]) await privateDirectory(path);
  const dbPath = join(directory, 'runtime.sqlite3');
  let existingSize;
  try {
    const existing = await lstat(dbPath);
    if (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1) refuse('RUNTIME_PATH_INVALID', 'Runtime journal is not a private regular file');
    existingSize = existing.size;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const db = new DatabaseSync(toNamespacedPath(dbPath), { allowExtension: false, timeout: 3000 });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    if (existingSize) {
      let metadata;
      try { metadata = db.prepare('SELECT version, session_id FROM runtime_metadata').all(); }
      catch { refuse('RUNTIME_JOURNAL_INVALID', 'Existing runtime journal has no readable owner/version metadata'); }
      if (metadata.length !== 1 || metadata[0].version !== 2 || metadata[0].session_id !== sessionId) {
        refuse('RUNTIME_VERSION_UNSUPPORTED', 'Existing runtime journal version or owner does not match');
      }
    } else {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec('CREATE TABLE IF NOT EXISTS runtime_metadata (version INTEGER PRIMARY KEY CHECK(version = 2), session_id TEXT NOT NULL)');
        db.prepare('INSERT INTO runtime_metadata VALUES (2, ?) ON CONFLICT DO NOTHING').run(sessionId);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    db.exec(`PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS runtime_metadata (version INTEGER PRIMARY KEY CHECK(version = 2), session_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_runs (run_id TEXT PRIMARY KEY, context_hash TEXT NOT NULL, status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, error_code TEXT);
      CREATE TABLE IF NOT EXISTS model_calls (run_id TEXT NOT NULL, round INTEGER NOT NULL, state TEXT NOT NULL, receipt_hash TEXT, identity_json TEXT, PRIMARY KEY(run_id, round));
      CREATE TABLE IF NOT EXISTS tool_executions (run_id TEXT NOT NULL, call_id TEXT NOT NULL, dsh_call_id TEXT NOT NULL, round INTEGER NOT NULL, name TEXT NOT NULL, arguments_hash TEXT NOT NULL, state TEXT NOT NULL, receipt_json TEXT, arguments_summary TEXT, PRIMARY KEY(run_id, call_id));
      CREATE TABLE IF NOT EXISTS steering_events (run_id TEXT NOT NULL, message_id TEXT NOT NULL, content_json TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(run_id, message_id));
      CREATE TABLE IF NOT EXISTS native_model_retries (run_id TEXT NOT NULL, round INTEGER NOT NULL, retry INTEGER NOT NULL, proof_json TEXT NOT NULL, PRIMARY KEY(run_id, round));
      CREATE TABLE IF NOT EXISTS runtime_reconciliations (proof_hash TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL, key_value TEXT NOT NULL, proof_json TEXT NOT NULL, observed_at INTEGER NOT NULL);`);
    if (!db.prepare('PRAGMA table_info(model_calls)').all().some(column => column.name === 'identity_json')) db.exec('ALTER TABLE model_calls ADD COLUMN identity_json TEXT');
    if (!db.prepare('PRAGMA table_info(model_calls)').all().some(column => column.name === 'receipt_json')) db.exec('ALTER TABLE model_calls ADD COLUMN receipt_json TEXT');
    if (!db.prepare('PRAGMA table_info(tool_executions)').all().some(column => column.name === 'arguments_summary')) db.exec('ALTER TABLE tool_executions ADD COLUMN arguments_summary TEXT');
    const metadata = db.prepare('SELECT version, session_id FROM runtime_metadata').all();
    if (metadata.length && (metadata.length !== 1 || metadata[0].version !== 2 || metadata[0].session_id !== sessionId)) {
      refuse('RUNTIME_VERSION_UNSUPPORTED', 'Runtime journal version or owner does not match');
    }
    if (!metadata.length) db.prepare('INSERT INTO runtime_metadata VALUES (2, ?)').run(sessionId);
    if (db.prepare('SELECT 1 FROM agent_runs WHERE run_id = ?').get(config.runId)) refuse('RUNTIME_RUN_ALREADY_USED', 'This runtime run was already admitted; query its records instead of replaying it');
  } catch (error) { db.close(); throw error; }

  let admitted = false;
  let finished = false;
  const modelIdentities = new Map();
  const runId = config.runId;
  const runtime = {
    config, directory, sessionId, runId, workingDirectory: join(directory, 'workspace'),
    async mount(ctx) {
      await ctx.plugin(JsonlPersistence, { root: join(directory, 'sessions'), compression: 'none' });
      // Official Todo's UI fold clears at turn/start. A standing run plan intentionally
      // retains the last genuine todo/write across turns without inventing a new write.
      const schema = z.array(z.object({ content: z.string(), status: z.enum(['pending', 'in_progress', 'completed']) }));
      standingTodos.set(ctx, await ctx.sessionProjections.register({
        key: 'drawer-runtime-standing-todos', stateVersion: 1, stateSchema: schema,
        init: () => [], apply: (state, event) => event.type === 'todo/write' ? event.data.todos : state,
      }));
    },
    async resumeOrCreate(ctx, options) {
      const stored = await ctx.sessionPersistence.stat(sessionId);
      if (!stored && config.autoResumeRunId !== undefined) staleResume();
      await ensureSessionHead(ctx, directory, sessionId, stored, options.signal);
      return stored ? ctx.agents.resume({ ...options, resumeSessionId: sessionId })
        : ctx.agents.create({ ...options, sessionId });
    },
    async begin(agent, messages) {
      // Recheck under DSH's exclusive Session lease before admitting this run.
      if (config.autoResumeRunId !== undefined) {
        const candidate = await interruptedRecovery(db, directory, sessionId, agent.session.readonlyView());
        if (candidate?.autoResume?.runId !== config.autoResumeRunId) staleResume();
      }
      // Resume repairs interrupted official logs before any new model/tool is admitted.
      db.prepare("UPDATE agent_runs SET status = 'interrupted', ended_at = ? WHERE status = 'running'").run(Date.now());
      // A user send is a new run. Do not replay, acknowledge or settle an earlier request.
      // Unattended runs still require a known outcome before proceeding.
      if (!config.independentTurn) {
        const unknownTools = db.prepare("SELECT run_id, call_id FROM tool_executions WHERE state = 'dispatched' LIMIT 1").get();
        const unknownModels = db.prepare("SELECT run_id, round FROM model_calls WHERE state = 'requested' LIMIT 1").get();
        if (unknownTools || unknownModels) refuse('RUNTIME_RECONCILIATION_REQUIRED', 'An earlier model or tool request has an unknown outcome. Reconcile its saved request before continuing');
        for (const event of await agent.session.readEvents()) {
          if (event.type !== 'tool/result' || event.data.error?.code !== TOOL_OUTCOME_UNKNOWN) continue;
          const receipt = db.prepare("SELECT 1 FROM tool_executions WHERE dsh_call_id = ? AND state IN ('settled', 'reconciled', 'not_dispatched')").get(event.data.message.toolCallId);
          if (!receipt) refuse('RUNTIME_RECONCILIATION_REQUIRED', 'A recovered tool outcome is unknown. Reconcile the external operation before continuing');
        }
      }
      const recovered = new Set(config.recoveredSteeringIds ?? []);
      const pending = pendingSteering(db, await receivedSteering(directory, sessionId));
      if (config.autoResumeRunId !== undefined && pending.length) staleResume();
      if (pending.some(entry => entry.runId !== runId && !recovered.has(entry.messageId))) refuse('RUNTIME_STEERING_RECOVERY_REQUIRED', 'Earlier accepted user supplements must be restored into the native approved request');
      const snapshot = json(messages);
      if (Buffer.byteLength(snapshot) > MAX_CONTEXT_BYTES) refuse('RUNTIME_CONTEXT_TOO_LARGE', 'Approved context exceeds the local snapshot budget');
      const digest = hash(snapshot);
      const path = join(directory, 'contexts', `${digest}.json`);
      try {
        const file = await open(path, 'wx', 0o600);
        try { await file.writeFile(snapshot); await file.sync(); }
        finally { await file.close(); }
      }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const stat = await lstat(path);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || hash(await readFile(path)) !== digest) {
          refuse('RUNTIME_CONTEXT_CORRUPT', 'Saved approved context does not match its digest');
        }
      }
      db.prepare("INSERT INTO agent_runs VALUES (?, ?, 'running', ?, NULL, NULL)").run(runId, digest, Date.now());
      admitted = true;
      return digest;
    },
    modelRequested(round) {
      db.prepare("INSERT INTO model_calls (run_id, round, state) VALUES (?, ?, 'requested')").run(runId, round);
      modelIdentities.set(round, null);
    },
    modelEvent(round, event) {
      if (!modelIdentities.has(round)) refuse('RUNTIME_RECEIPT_CONFLICT', 'Model event has no pending local request');
      const previous = modelIdentities.get(round);
      if (previous !== null) {
        if (previous !== event.taskId) refuse('RUNTIME_RECEIPT_CONFLICT', 'Model task identity changed');
        return; // Identity durability once per request, never an fsync for every token delta.
      }
      db.prepare('UPDATE model_calls SET identity_json = ? WHERE run_id = ? AND round = ?')
        .run(json({ taskId: event.taskId }), runId, round);
      modelIdentities.set(round, event.taskId);
    },
    modelSettled(round, result) {
      const updated = db.prepare("UPDATE model_calls SET state = 'settled', receipt_hash = ? WHERE run_id = ? AND round = ? AND state = 'requested'")
        .run(hash(json(result)), runId, round);
      if (updated.changes !== 1) refuse('RUNTIME_RECEIPT_CONFLICT', 'Model receipt does not match a pending local request');
    },
    modelRetryAuthorized(round, retry) {
      if (!validNativeRetryProof(retry)
        || retry.providerRequestId !== nativeProviderRequestId(runId, round) || !identity(retry.taskId)
        || !Number.isSafeInteger(retry.retry) || retry.retry < 1 || retry.retry > 5) {
        refuse('RUNTIME_RECEIPT_CONFLICT', 'Model retry requires exact native original-task evidence');
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db.prepare("SELECT identity_json FROM model_calls WHERE run_id=? AND round=? AND state='requested'").get(runId, round);
        if (!row || (row.identity_json && JSON.parse(row.identity_json).taskId !== retry.taskId)) {
          refuse('RUNTIME_RECEIPT_CONFLICT', 'Model retry evidence does not match the pending task');
        }
        const lastSettled = db.prepare("SELECT coalesce(max(round),0) round FROM model_calls WHERE run_id=? AND typeof(round)='integer' AND state='settled' AND round<?").get(runId, round).round;
        const used = db.prepare('SELECT count(*) count FROM native_model_retries WHERE run_id=? AND round>?').get(runId,lastSettled).count;
        if (retry.retry !== used + 1 || used >= 5) refuse('RUNTIME_RECEIPT_CONFLICT','Native model retry budget or chain changed');
        const rejected = retry.code !== 'UPSTREAM_RESULT_UNKNOWN';
        const policy = retry.code === 'AGENT_INPUT_LIMIT' ? 'compact-rejected-input-v1'
          : rejected ? 'restore-missing-reference-v1' : 'query-original-six-then-new-v1';
        const proof = { kind:'model',source:'dsh-native-policy',runId,round,requestId:retry.providerRequestId,
          taskId:retry.taskId,terminalStatus:rejected ? 'failed' : 'unknown',allowNewRequest:true,queries:retry.queries,retry:retry.retry,
          ...(rejected && { code:retry.code }),policy,observedAt:Date.now() };
        const encoded = json(proof), digest = hash(encoded);
        db.prepare('INSERT INTO native_model_retries VALUES (?,?,?,?)').run(runId,round,retry.retry,encoded);
        db.prepare("UPDATE model_calls SET state=?,receipt_hash=?,identity_json=?,receipt_json=? WHERE run_id=? AND round=? AND state='requested'")
          .run(rejected ? 'reconciled' : 'acknowledged_unknown',rejected ? digest : null,
            json({ taskId:retry.taskId,requestId:retry.providerRequestId }),json({retry:proof,resultUnknown:!rejected}),runId,round);
        db.prepare('INSERT INTO runtime_reconciliations VALUES (?,?,?,?,?,?)')
          .run(digest,runId,'model',String(round),encoded,proof.observedAt);
        db.exec('COMMIT');
        modelIdentities.set(round,retry.taskId);
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    modelRejected(round, result, rejection) {
      if (result?.requestId !== nativeProviderRequestId(runId, round) || rejection?.source !== 'dsh-native'
        || rejection.code !== 'MODEL_RESULT_REJECTED' || rejection.toolsNotDispatched !== true) {
        refuse('RUNTIME_RECEIPT_CONFLICT', 'Rejected model receipt has no Native authority');
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db.prepare("SELECT identity_json FROM model_calls WHERE run_id=? AND round=? AND state='requested'").get(runId, round);
        if (!row) refuse('RUNTIME_RECEIPT_CONFLICT', 'Rejected model receipt has no pending request');
        const originalIdentity = row.identity_json ? JSON.parse(row.identity_json) : {};
        // Preserve the exact Native result/usage as data, never as executable DSH tool proposals.
        db.prepare("UPDATE model_calls SET state='settled',receipt_hash=?,receipt_json=?,identity_json=? WHERE run_id=? AND round=? AND state='requested'")
          .run(hash(json(result)), json({ result, rejection }), json({ ...originalIdentity, requestId:result.requestId }), runId, round);
        const updated = db.prepare("UPDATE agent_runs SET status='failed',ended_at=?,error_code=? WHERE run_id=? AND status='running'")
          .run(Date.now(), rejection.code, runId);
        if (updated.changes !== 1) refuse('RUNTIME_RECEIPT_CONFLICT', 'Rejected receipt does not belong to the active run');
        db.exec('COMMIT');
        finished = true;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    toolDispatched(call, dshCallId, round) {
      db.prepare("INSERT INTO tool_executions (run_id, call_id, dsh_call_id, round, name, arguments_hash, state, arguments_summary) VALUES (?, ?, ?, ?, ?, ?, 'dispatched', ?)")
        .run(runId, call.id, dshCallId, round, call.name, hash(call.arguments), json(safeArguments(call.arguments)));
    },
    toolNotDispatched(call, dshCallId, round) {
      db.prepare("INSERT INTO tool_executions (run_id, call_id, dsh_call_id, round, name, arguments_hash, state, arguments_summary, receipt_json) VALUES (?, ?, ?, ?, ?, ?, 'not_dispatched', ?, ?)")
        .run(runId, call.id, dshCallId, round, call.name, hash(call.arguments), json(safeArguments(call.arguments)), json({ notDispatched: true, reason: 'prior_unknown' }));
    },
    toolSettled(callId, receipt) {
      const blocked = receipt.stopAfterReceipt === 'sandbox_environment';
      if (blocked) db.exec('BEGIN IMMEDIATE');
      try {
        const updated = db.prepare("UPDATE tool_executions SET state = ?, receipt_json = ? WHERE run_id = ? AND call_id = ? AND state = 'dispatched'")
          .run(receipt.outcome === 'unknown' ? 'dispatched' : receipt.outcome === 'not_dispatched' ? 'not_dispatched' : 'settled', json(receipt), runId, callId);
        if (updated.changes !== 1) refuse('RUNTIME_RECEIPT_CONFLICT', 'Tool receipt does not match a pending local execution');
        if (blocked) {
          const run = db.prepare("UPDATE agent_runs SET status='failed',ended_at=?,error_code='SANDBOX_ENVIRONMENT_BLOCKED' WHERE run_id=? AND status='running'").run(Date.now(),runId);
          if (run.changes !== 1) refuse('RUNTIME_RECEIPT_CONFLICT', 'Environment failure does not belong to the active run');
          db.exec('COMMIT');
          finished = true;
        }
      } catch (error) { if (blocked) db.exec('ROLLBACK'); throw error; }
    },
    async steering(entries) {
      if (entries === undefined) return;
      if (!Array.isArray(entries) || entries.length > 12 || Buffer.byteLength(json(entries)) > 8 * 1024 ** 2) refuse('RUNTIME_STEERING_INVALID', 'Invalid native steering batch');
      const originals = new Map((await receivedSteering(directory, sessionId)).map(entry => [entry.messageId, entry]));
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const entry of entries) {
          if (!plain(entry) || Object.keys(entry).some(key => !['id', 'content', 'originRunId'].includes(key)) || !identity(entry.id)
            || (entry.originRunId !== undefined && !identity(entry.originRunId))
            || !(typeof entry.content === 'string' || Array.isArray(entry.content))) refuse('RUNTIME_STEERING_INVALID', 'Invalid native steering entry');
          const content = json(entry.content);
          const origin = entry.originRunId ?? runId;
          const original = originals.get(entry.id);
          if ((origin !== runId && !original) || (original && (original.runId !== origin || json(original.content) !== content))) refuse('RUNTIME_RECEIPT_CONFLICT', 'Applied steering does not match its native receipt');
          const previous = db.prepare('SELECT content_json FROM steering_events WHERE run_id = ? AND message_id = ?').get(origin, entry.id);
          if (previous && previous.content_json !== content) refuse('RUNTIME_RECEIPT_CONFLICT', 'Steering identity was reused with different content');
          db.prepare("INSERT INTO steering_events VALUES (?, ?, ?, 'applied') ON CONFLICT DO NOTHING").run(origin, entry.id, content);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    complete() {
      db.prepare("UPDATE agent_runs SET status = 'completed', ended_at = ? WHERE run_id = ?").run(Date.now(), runId);
      finished = true;
    },
    close() {
      if (admitted && !finished) db.prepare("UPDATE agent_runs SET status = 'interrupted', ended_at = ? WHERE run_id = ?").run(Date.now(), runId);
      db.close();
    },
  };
  return runtime;
}

/** Fixed typed metadata; Rust validates and renders this data rather than accepting arbitrary system text. */
export function runtimeContext(ctx, agent) {
  const plan = ctx.planMode.get(agent);
  const goal = ctx.goals.get(agent);
  const todos = standingTodos.get(ctx)?.stateOf(agent.session) ?? [];
  const contextSections = [
    { kind: 'plan', active: plan.active },
    { kind: 'goal', objective: goal?.objective ?? '' },
    { kind: 'todo', items: todos.map(({ content, status }) => ({ content, status })) },
  ];
  if (Buffer.byteLength(contextSections[1].objective) > 4000 || todos.length > 32 || todos.some(item => typeof item.content !== 'string'
    || item.content.length > 240 || Buffer.byteLength(item.content) > 960
    || !['pending', 'in_progress', 'completed'].includes(item.status))) refuse('RUNTIME_CONTEXT_INVALID', 'Planning state exceeds the trusted context contract');
  return { contextSections, contextRevision: hash(json(contextSections)) };
}

async function openExistingJournal(start) {
  const scope = storageScope(start);
  for (const path of [scope.config.root, join(scope.config.root, hash(scope.config.accountId)), scope.directory]) {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) refuse('RUNTIME_PATH_INVALID', 'Runtime recovery directory is invalid');
  }
  const path = join(scope.directory, 'runtime.sqlite3');
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) refuse('RUNTIME_PATH_INVALID', 'Runtime journal is not a private regular file');
  const db = new DatabaseSync(toNamespacedPath(path), { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const rows = db.prepare('SELECT version, session_id FROM runtime_metadata').all();
    if (rows.length !== 1 || rows[0].version !== 2 || rows[0].session_id !== scope.sessionId) refuse('RUNTIME_VERSION_UNSUPPORTED', 'Runtime journal owner or version does not match');
  } finally { db.close(); }
  return { ...scope, path };
}

/** Native status/readback entry point; no implicit session, directory or database creation. */
export async function inspectRuntimeSession(start) {
  let storage;
  try { storage = await openExistingJournal(start); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const { directory, sessionId } = storageScope(start);
    return { version: 2, sessionId, runs: [], models: [], tools: [], recoveries: [],
      pendingSteering: (await receivedSteering(directory, sessionId)).map(({ messageId, runId, receivedAt }) => ({ messageId, runId, receivedAt })) };
  }
  const { path, directory, sessionId } = storage;
  const db = new DatabaseSync(toNamespacedPath(path), { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
    const metadata = db.prepare('SELECT version, session_id FROM runtime_metadata').get();
    if (metadata?.version !== 2 || metadata.session_id !== sessionId) refuse('RUNTIME_VERSION_UNSUPPORTED', 'Runtime journal owner or version does not match');
    const pending = pendingSteering(db, await receivedSteering(directory, sessionId));
    // An unavailable/corrupt DSH log must not hide native reconciliation data.
    const recovery = pending.length ? undefined : await interruptedRecovery(db, directory, sessionId).catch(() => undefined);
    return {
      version: 2, sessionId,
      ...recovery,
      runs: db.prepare('SELECT run_id, context_hash, status, started_at, ended_at, error_code FROM agent_runs ORDER BY started_at DESC LIMIT 100').all().map(row => ({ ...row })),
      models: db.prepare("SELECT run_id, round, state, identity_json FROM model_calls WHERE state IN ('requested', 'acknowledged_unknown') LIMIT 100").all().map(row => ({
        runId: row.run_id, round: row.round, state: row.state, blocking: row.state === 'requested',
        ...(row.identity_json ? JSON.parse(row.identity_json) : {}) })),
      tools: db.prepare("SELECT run_id, call_id, dsh_call_id, name, state, arguments_summary FROM tool_executions WHERE state = 'dispatched' LIMIT 100").all().map(row => ({
        runId: row.run_id, callId: row.call_id, dshCallId: row.dsh_call_id, name: row.name, state: row.state,
        arguments: row.arguments_summary ? JSON.parse(row.arguments_summary) : {} })),
      pendingSteering: pending.map(({ messageId, runId, receivedAt }) => ({ messageId, runId, receivedAt })),
      recoveries: boundedRecoveries(db.prepare(`SELECT r.*, t.name, t.arguments_summary FROM runtime_reconciliations r
        LEFT JOIN tool_executions t ON r.kind = 'tool' AND r.run_id = t.run_id AND r.key_value = t.call_id ORDER BY r.observed_at DESC LIMIT 50`).all()),
    };
  } finally { db.close(); }
}

/**
 * Apply evidence already verified by native account/task ownership or an explicit product
 * confirmation. This is not exposed as a model tool. It repairs no wallet ledger, invokes no
 * upstream request, and never executes a tool. Callers subsequently start a fresh admitted run.
 */
export async function reconcileRuntimeRecord(start, proof) {
  if (!plain(proof) || !identity(proof.runId) || (proof.observedAt !== undefined && (!Number.isSafeInteger(proof.observedAt) || proof.observedAt < 0))
    || Buffer.byteLength(json(proof)) > 8 * 1024 ** 2) refuse('RUNTIME_RECONCILIATION_INVALID', 'Invalid native reconciliation evidence');
  let key;
  if (proof.kind === 'model') {
    if (Object.keys(proof).some(field => !['kind', 'source', 'runId', 'round', 'requestId', 'taskId', 'terminalStatus', 'result', 'allowNewRequest', 'confirmationId', 'observedAt'].includes(field))
      || proof.source !== 'wallet-task'
      || (proof.terminalStatus !== 'unknown' && (!identity(proof.requestId) || !identity(proof.taskId)))
      || (proof.requestId !== undefined && !identity(proof.requestId)) || (proof.taskId !== undefined && !identity(proof.taskId))
      || !['succeeded', 'failed', 'cancelled', 'unknown'].includes(proof.terminalStatus)
      || (proof.result !== undefined && !plain(proof.result))
      || (proof.terminalStatus === 'unknown' && !(proof.allowNewRequest === true && identity(proof.confirmationId)))
      || (proof.allowNewRequest !== undefined && proof.allowNewRequest !== true)
      || !(Number.isSafeInteger(proof.round) && proof.round > 0 || typeof proof.round === 'string' && identity(proof.round))) {
      refuse('RUNTIME_RECONCILIATION_INVALID', 'Model reconciliation requires native wallet-task verification; an unknown outcome needs explicit new-request consent');
    }
    if (typeof proof.round === 'number' && proof.requestId !== undefined
      && proof.requestId !== nativeProviderRequestId(proof.runId, proof.round)) {
      refuse('RUNTIME_RECONCILIATION_CONFLICT', 'Wallet request does not match the original model round');
    }
    key = proof.round;
  } else if (proof.kind === 'tool') {
    if (Object.keys(proof).some(field => !['kind', 'source', 'runId', 'callId', 'disposition', 'readback', 'confirmationId', 'observedAt'].includes(field))
      || !identity(proof.callId) || !['completed', 'not_executed'].includes(proof.disposition)
      || !(proof.source === 'tool-readback' && plain(proof.readback) || proof.source === 'user-confirmation' && identity(proof.confirmationId))) {
      refuse('RUNTIME_RECONCILIATION_INVALID', 'Tool reconciliation requires external readback or an explicit product confirmation');
    }
    key = proof.callId;
  } else refuse('RUNTIME_RECONCILIATION_INVALID', 'Unsupported reconciliation kind');

  const { path, directory, sessionId } = await openExistingJournal(start);
  const ctx = new Context();
  let data, db;
  try {
    await ctx.plugin(SessionStore); await ctx.plugin(SessionData);
    await ctx.plugin(JsonlPersistence, { root: join(directory, 'sessions'), compression: 'none' });
    // The same official kernel lease excludes reconciliation racing a live model/tool.
    await ensureSessionHead(ctx, directory, sessionId, await ctx.sessionPersistence.stat(sessionId));
    data = await ctx.sessionData.open(sessionId, { mode: 'write' });
    db = new DatabaseSync(toNamespacedPath(path), { allowExtension: false, timeout: 3000 });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    try {
      const digest = hash(json(proof));
      if (db.prepare('SELECT 1 FROM runtime_reconciliations WHERE proof_hash = ?').get(digest)) { db.exec('COMMIT'); return { reconciled: true, replay: true }; }
      const row = proof.kind === 'model'
        ? db.prepare('SELECT state, identity_json FROM model_calls WHERE run_id = ? AND round = ?').get(proof.runId, key)
        : db.prepare('SELECT state FROM tool_executions WHERE run_id = ? AND call_id = ?').get(proof.runId, key);
      const expected = proof.kind === 'model' ? 'requested' : 'dispatched';
      if (!row || row.state !== expected) refuse('RUNTIME_RECONCILIATION_CONFLICT', 'Evidence does not address an unresolved original request');
      if (proof.kind === 'model' && row.identity_json && (proof.terminalStatus !== 'unknown' || proof.taskId !== undefined)
        && JSON.parse(row.identity_json).taskId !== proof.taskId) refuse('RUNTIME_RECONCILIATION_CONFLICT', 'Wallet task does not match the recorded stream identity');
      if (proof.kind === 'model') db.prepare("UPDATE model_calls SET state = ?, receipt_hash = ? WHERE run_id = ? AND round = ? AND state = 'requested'").run(proof.terminalStatus === 'unknown' ? 'acknowledged_unknown' : 'reconciled', digest, proof.runId, key);
      else db.prepare("UPDATE tool_executions SET state = 'reconciled', receipt_json = ? WHERE run_id = ? AND call_id = ? AND state = 'dispatched'").run(json(proof), proof.runId, key);
      db.prepare('INSERT INTO runtime_reconciliations VALUES (?, ?, ?, ?, ?, ?)').run(digest, proof.runId, proof.kind, String(key), json(proof), proof.observedAt ?? Date.now());
      db.prepare("UPDATE agent_runs SET status = 'interrupted', error_code = ? WHERE run_id = ?").run(proof.terminalStatus === 'unknown' ? 'UNKNOWN_OUTCOME_ACKNOWLEDGED' : 'RECONCILED', proof.runId);
      db.exec('COMMIT');
      return { reconciled: true, replay: false };
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally {
    db?.close();
    try { await data?.close(); } finally { await ctx.fiber.dispose(); }
  }
}
