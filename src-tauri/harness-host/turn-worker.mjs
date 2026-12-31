// One NDJSON connection, one in-memory DSH turn. Only Rust builds or executes wallet requests.
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod'; // already locked in the host runtime
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry';
import LlmRuntime, { LlmAdapter, createUserMessage, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import SessionStore from '@deepseek-ai/dsh-session-store';
import PersistedSessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import policy from './features/alpha4-policy.json' with { type: 'json' };
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import * as RepeatToolReminder from '@deepseek-ai/dsh-repeat-tool-reminder';
import PlanMode from '@deepseek-ai/dsh-plan-mode';
import Goal from '@deepseek-ai/dsh-goal';
import * as Todo from '@deepseek-ai/dsh-tool-todo';
import { openRuntimeSession, runtimeContext, nativeProviderRequestId, validNativeRetryProof } from './features/runtime-session.mjs';
import { ModelEventProjection } from './features/model-stream.mjs';
import auditedToolPolicies from './tool-policies.json' with { type: 'json' };

const MiB = 1024 ** 2;
const LIMITS = Object.freeze({
  argumentBytes: MiB / 2, outputBytes: MiB, turnOutputBytes: 8 * MiB,
  childBytes: 32 * 1024,
  frameBytes: 32 * MiB, totalBytes: 128 * MiB,
  flushMs: 4000,
});
const ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool', 'function']);
class TurnError extends Error {}
class HostInputEnded extends TurnError {}
function check(ok, message) { if (!ok) throw new TurnError(message); }
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && value.length <= 1024 && value.trim().length > 0;
const validCallId = value => id(value) && value.trim() === value && Buffer.byteLength(value) <= 256 && !/\p{Cc}/u.test(value);
const visible = text => /[^\s\u200B-\u200D\u2060\uFEFF]/u.test(text);
const validSummary = value => typeof value === 'string' && Buffer.byteLength(value) <= 32 * 1024 && visible(value);
const summaryOnly = obj => record(obj) && Object.keys(obj).length === 1 && Object.hasOwn(obj,'summary') && validSummary(obj.summary);
const toolText = output => typeof output === 'string' ? output : JSON.stringify(output);
const auditedSafeReads = new Set(auditedToolPolicies.version === 1 && auditedToolPolicies.maxParallel === 4
  && Array.isArray(auditedToolPolicies.tools) && auditedToolPolicies.tools.every(item => record(item)
    && item.readOnly === true && item.concurrencySafe === true && typeof item.name === 'string')
  ? auditedToolPolicies.tools.map(item => item.name) : []);

// The ordered model/control lane never overlaps a tool lane. Tool replies use one-use
// (round, callId) slots; bytes received before a slot existed cannot settle that slot.
class Port {
  controller = new AbortController();
  pending = new Map();
  get signal() { return this.controller.signal; }
  constructor(output) {
    this.output = output;
  }

  checkLive() {
    this.signal.throwIfAborted();
  }

  fail(error) {
    if (this.signal.aborted) return;
    const reason = error instanceof TurnError ? error : new TurnError(typeof error?.code === 'string' && error.code.startsWith('RUNTIME_')
      ? `${error.code}: ${error.message}` : 'DSH turn failed');
    this.controller.abort(reason);
    for (const pending of this.pending.values()) pending.reject(reason);
    this.pending.clear();
  }

  key(round, callId) { return callId === undefined ? 'control' : JSON.stringify([round, callId]); }
  snapshot() { return new Map(this.pending); }

  wait(type, round, callId, onEvent) {
    this.signal.throwIfAborted();
    const key = this.key(round, callId);
    check(!this.pending.has(key) && (key === 'control' ? this.pending.size === 0
      : !this.pending.has('control') && this.pending.size < 4), 'Overlapping or excessive turn exchanges');
    const { promise, resolve, reject } = Promise.withResolvers();
    this.pending.set(key, { types: Array.isArray(type) ? type : [type], round, callId, resolve, reject, onEvent });
    return promise;
  }

  receive(frame, atFirstByte) {
    check(record(frame), 'Invalid turn frame');
    if (this.requestId === undefined && id(frame.requestId)) this.requestId = frame.requestId;
    check(id(frame.requestId) && frame.requestId === this.requestId, 'Mismatched requestId');
    if (frame.type === 'cancel') throw new TurnError('Turn cancelled');
    if (frame.type === 'error' || Object.hasOwn(frame, 'error')) throw new TurnError('Rust reported a turn error');
    const key = this.key(frame.round, frame.callId);
    const p = this.pending.get(key);
    if (frame.type === 'provider_event') {
      check(p && p === atFirstByte.get(key) && p.onEvent && p.round === frame.round && frame.callId === undefined, 'Unexpected provider event');
      p.onEvent(frame.event);
      return;
    }
    check(p && p === atFirstByte.get(key) && p.types.includes(frame.type) && frame.round === p.round && frame.callId === p.callId, 'Unexpected frame, round or callId');
    this.pending.delete(key);
    p.resolve(frame);
  }

  write(frame) {
    return new Promise((resolve, reject) => this.output.write(`${JSON.stringify(frame)}\n`, err => err ? reject(err) : resolve()));
  }

  async exchange(frame, signal, replyTypes = frame.type === 'provider' ? ['result', 'local_final'] : ['tool_result'], onEvent) {
    signal.throwIfAborted();
    this.checkLive();
    const reply = this.wait(replyTypes, frame.round, frame.callId, onEvent);
    const cancel = () => this.fail(new TurnError('DSH cancelled the exchange'));
    signal.addEventListener('abort', cancel, { once: true });
    try {
      void this.write({ ...frame, requestId: this.requestId }).catch(() => this.fail(new TurnError('Turn output closed')));
      const result = await reply;
      this.checkLive();
      return result;
    } finally { signal.removeEventListener('abort', cancel); }
  }

  // A native context snapshot has no edit authority over the agent's session.
  // The SDK selects a range, and only Native can author the auxiliary request
  // and replace its own verified rows. All frames share the ordered control lane.
  async compact(frame, signal) {
    const { round, sequence, messages, contextWindow, reserve, forced, model } = frame;
    check(Number.isSafeInteger(sequence) && sequence > 0 && Array.isArray(messages) && messages.length
      && Number.isSafeInteger(contextWindow) && Number.isSafeInteger(reserve)
      && contextWindow > reserve && reserve >= 0 && typeof forced === 'boolean', 'Invalid compaction request');
    const { compactTurn } = await import('./features/turn-compaction.mjs');
    let asked = false, protocolFailure;
    const summarize = async ({ consumed, pruned = [] }) => {
      try {
        check(!asked && Number.isSafeInteger(consumed) && consumed > 0 && consumed <= messages.length,
          'Unexpected summary range');
        asked = true;
        const receipt = await this.exchange({ type: 'compact_summary', round, sequence, consumed, pruned },
          signal, ['compact_receipt']);
        check(receipt.sequence === sequence && (receipt.summary === null || typeof receipt.summary === 'string'),
          'Mismatched compaction receipt');
        return receipt.summary;
      } catch (error) { protocolFailure = error; throw error; }
    };
    const result = await compactTurn({ messages, contextWindow, reserve, forced, model: model ?? 'default',
      signal, summarize }).catch(() => null);
    if (protocolFailure) throw protocolFailure;
    signal.throwIfAborted();
    this.checkLive();
    // No summary text crosses back into the wallet from the worker.
    return { type: 'compacted', round, sequence, consumed: result?.consumed ?? 0, pruned: result?.pruned ?? [] };
  }

  async *providerFrames(frame, signal) {
    const queue = [];
    let cursor = 0;
    let wake, settled = false, result, failure;
    const notify = () => { wake?.(); wake = undefined; };
    const receive = async () => {
      let pending = frame;
      for (;;) {
        const response = await this.exchange(pending, signal,
          ['result', 'local_final', 'provider_rejected', 'provider_retry', 'compact'], event => { queue.push(event); notify(); });
        if (response.type !== 'compact') return response;
        pending = await this.compact(response, signal);
      }
    };
    const complete = receive();
    void complete.then(value => { result = value; settled = true; notify(); }, error => { failure = error; settled = true; notify(); });
    while (!settled || cursor < queue.length) {
      if (cursor < queue.length) {
        const event = queue[cursor]; queue[cursor++] = undefined;
        yield { event };
        if (cursor === queue.length) { queue.length = 0; cursor = 0; }
      }
      else await new Promise(resolve => { wake = resolve; });
    }
    if (failure) throw failure;
    yield { frame: result };
  }
}

// Bound bytes *before* decoding or accumulating an unterminated line. Never parse a partial
// final line on EOF, and never put JSON.parse diagnostics (which include input text) on stdout.
function readFrames(input, port, limits) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parts = [], size = 0, total = 0, atFirstByte;
  function data(chunk) {
    try {
      for (let start = 0; start < chunk.length && !port.signal.aborted;) {
        if (!parts.length) atFirstByte = port.snapshot();
        const nl = chunk.indexOf(10, start);
        const end = nl < 0 ? chunk.length : nl;
        size += end - start;
        total += end - start + Number(nl >= 0);
        check(size <= limits.frameBytes && total <= limits.totalBytes, 'Turn input byte budget exceeded');
        parts.push(chunk.subarray(start, end));
        if (nl < 0) return;
        let frame;
        try { frame = JSON.parse(decoder.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts, size))); }
        catch { throw new TurnError('Invalid UTF-8 or JSON frame'); }
        parts = []; size = 0; start = nl + 1;
        port.receive(frame, atFirstByte);
      }
    } catch (error) { port.fail(error); }
  }
  const closed = () => port.fail(new TurnError('Turn input closed'));
  // Only a clean end of the native pipe, between complete frames, is a
  // possible host disposal. A stop, protocol error or torn reply stays terminal.
  const ended = () => size ? closed() : port.fail(new HostInputEnded('Turn input closed'));
  input.on('end', ended).on('close', closed).on('error', closed).on('data', data);
  if (input.destroyed || input.readableEnded) closed();
  return {
    hasPartial: () => size > 0,
    stop() { input.pause(); input.off('data', data).off('end', ended).off('close', closed).off('error', closed); },
  };
}

function declarations(start) {
  check(id(start.sessionId) && (start.model == null || id(start.model)), 'Invalid turn session or model');
  check(Array.isArray(start.messages) && start.messages.length && start.messages.length <= 200 && start.messages.every(m => record(m) && ROLES.has(m.role)), 'Invalid turn messages');
  check(Array.isArray(start.tools) && (start.tools.length <= 128 || start.tools.some(tool => tool?.function?.name === 'search_tools')), 'Invalid turn tool declarations');
  const defs = new Map();
  for (const item of start.tools) {
    const fn = item?.function;
    check(item?.type === 'function' && record(fn) && id(fn.name) && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(fn.name)
      && fn.name !== 'run_code' && !defs.has(fn.name)
      && (fn.description === undefined || typeof fn.description === 'string')
      && (fn.parameters === undefined || record(fn.parameters)), 'Invalid or duplicate product tool');
    defs.set(fn.name, { name: fn.name, description: fn.description ?? '', parameters: fn.parameters ?? { type: 'object' } });
  }
  return defs;
}

// Supplied only by the native host's audited catalog, never by model tool arguments.
// Absence preserves the serial fixture/product protocol. Mixed read/write tools must not
// appear until their complete operation surface is safe for parallel execution.
function toolPolicies(start, defs) {
  const policy = start.toolPolicies;
  if (policy === undefined) return { maxParallel: 1, safe: new Set() };
  check(record(policy) && Object.keys(policy).every(key => ['version', 'maxParallel', 'tools'].includes(key))
    && policy.version === 1 && Number.isInteger(policy.maxParallel) && policy.maxParallel >= 1 && policy.maxParallel <= 4
    && Array.isArray(policy.tools) && policy.tools.length <= defs.size, 'Invalid native tool concurrency policy');
  const safe = new Set();
  const declared = new Set();
  const exclusive = new Set(['finish_task', 'todo_write', 'run_workflow', 'canvas_run_workflow', 'subagent', 'fork_subagent',
    'send_message', 'list_agents', 'interrupt_agent', 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']);
  for (const item of policy.tools) {
    check(record(item) && Object.keys(item).length === 3 && typeof item.name === 'string' && defs.has(item.name)
      && !declared.has(item.name) && !exclusive.has(item.name) && item.readOnly === true && item.concurrencySafe === true,
    'Invalid native safe-read declaration');
    declared.add(item.name);
    if (auditedSafeReads.has(item.name)) safe.add(item.name);
  }
  return { maxParallel: policy.maxParallel, safe };
}

// Official preset tools can carry their own parallel classifier. Apply the host policy
// at the root as well, retaining stable definition identity for DSH ToolStep ownership.
class PolicyNativeRegistry extends NativeToolRegistry.NativeToolRegistry {
  views = new WeakMap();
  constructor(adapter) { super('Drawer native policy registry'); this.adapter = adapter; }
  view(definition) {
    if (definition === undefined) return undefined;
    let view = this.views.get(definition);
    if (!view) {
      view = Object.freeze({ ...definition, origin: definition,
        isConcurrencySafe: () => this.adapter.policies.safe.has(definition.name) && !this.adapter.batchBlocked });
      this.views.set(definition, view);
    }
    return view;
  }
  get(name, scope) { return this.view(super.get(name, scope)); }
  getAll(scope) { return super.getAll(scope).map(definition => this.view(definition)); }
}

// The approved OpenAI messages are a migration *view*, not an upstream DSH event log.
// In particular they have no trustworthy model provenance, stream, DSH step or tool execution
// timestamp. Admit them as producer-attributed context on the official surface; never synthesize
// assistant/message, tool/call, tool/result, settlement or attachment-store records for old rows.
const INPUT_SOURCE = 'drawer-approved-context';
const historyProjection = {
  key: 'drawer-approved-input-v1', stateVersion: 1, stateSchema: z.array(z.object({id:z.string(), role:z.string()})).max(200),
  init: () => [],
  apply(ids, event) {
    if (event.type !== 'user/message' || event.data.source.kind !== INPUT_SOURCE) return ids;
    check(ids.length < 200 && event.data.source.slot === ids.length, 'Invalid approved context sequence');
    return [...ids, {id:event.data.id, role:event.data.source.fields.role}]; // References and original roles only. No second transcript, wire projection, or persistence plugin.
  },
};
const runtimeHistoryProjection = {
  key: 'drawer-approved-input-v2', stateVersion: 1,
  stateSchema: z.object({ runId: z.string(), ids: z.array(z.object({ id: z.string(), role: z.string() })).max(200) }),
  init: () => ({ runId: '', ids: [] }),
  apply(state, event) {
    if (event.type !== 'user/message' || event.data.source.kind !== INPUT_SOURCE) return state;
    const source = event.data.source;
    const ids = source.runId === state.runId ? state.ids : [];
    check(typeof source.runId === 'string' && source.slot === ids.length && ids.length < 200, 'Invalid runtime context sequence');
    return { runId: source.runId, ids: [...ids, { id: event.data.id, role: source.fields.role }] };
  },
};

function checkContextShape(messages) {
  // Limit shape as well as wire bytes before snapshotting data into Cordis. Never interpret paths,
  // data URLs or remote references, or resolve a previous turn by looking up a profile/session ID.
  let nodes = 0;
  function visit(v, depth) {
    check(++nodes <= 65536 && depth <= 32, 'Approved context exceeds structure budget');
    if (v && typeof v === 'object') for (const k of Object.keys(v)) {
      check(k !== '__proto__', 'Invalid approved context key');
      visit(v[k], depth + 1);
    }
  }
  visit(messages, 0);
  const pending = new Set();
  let legacy;
  for (const m of messages) {
    const c = m.content;
    check(c == null || typeof c === 'string' || (Array.isArray(c) && c.length <= 256 && c.every(p => record(p) && id(p.type))), 'Invalid approved message content');
    if (m.role === 'tool') {
      check(validCallId(m.tool_call_id) && pending.delete(m.tool_call_id), 'Unpaired historical tool result');
    } else if (m.role === 'function') {
      check(legacy !== undefined && legacy === m.name, 'Unpaired historical function result'); legacy = undefined;
    } else {
      check(!pending.size && legacy === undefined, 'Incomplete historical tool exchange');
      if (m.role !== 'assistant') continue;
      if (m.tool_calls != null) {
        check(Array.isArray(m.tool_calls), 'Invalid historical tool calls');
        for (const call of m.tool_calls) {
          check(call?.type === 'function' && validCallId(call.id) && !pending.has(call.id)
            && id(call.function?.name) && typeof call.function.arguments === 'string', 'Invalid historical tool call');
          pending.add(call.id);
        }
      }
      if (m.function_call != null) {
        check(!pending.size && id(m.function_call.name) && typeof m.function_call.arguments === 'string', 'Invalid historical function call');
        legacy = m.function_call.name;
      }
    }
  }
  check(!pending.size && legacy === undefined, 'Incomplete historical tool exchange');
}

// ContentBlockMap/MessageSourceMap are upstream extension points. URL-based image parts remain
// lossless reference blocks, not fake DSH attachment IDs with invented size/dimensions. Native
// roles and exact call/receipt fields live in the source; untrusted tool text never becomes an
// actual DSH dispatch or a new instruction. Plain text also stays visible as regular DSH text.
function admitRow(row, slot) {
  const { content, ...fields } = row;
  const shape = !Object.hasOwn(row,'content') ? 'absent' : content === null ? 'null' : Array.isArray(content) ? 'parts' : 'text';
  const blocks = shape === 'text' ? [{ type:'text', text:content }] : shape !== 'parts' ? [] : content.map(part =>
    part.type === 'text' && typeof part.text === 'string' && Object.keys(part).length === 2
      ? part : { type:'drawer-native-part', part });
  return createUserMessage({ source:{ kind:INPUT_SOURCE, slot, fields, shape }, content:blocks });
}

function nativeRow(message) {
  const { fields, shape } = message.source, blocks = message.content;
  check(record(fields) && ROLES.has(fields.role) && Array.isArray(blocks), 'Invalid projected context');
  if (shape === 'absent' || shape === 'null') {
    check(!blocks.length, 'Changed empty context');
    return shape === 'absent' ? fields : { ...fields, content:null };
  }
  if (shape === 'text') {
    check(blocks.length === 1 && blocks[0].type === 'text' && typeof blocks[0].text === 'string', 'Changed context text');
    return { ...fields, content:blocks[0].text };
  }
  check(shape === 'parts', 'Invalid context representation');
  return { ...fields, content:blocks.map(b => {
    if (b.type === 'text' && typeof b.text === 'string') return { type:'text', text:b.text };
    check(b.type === 'drawer-native-part' && record(b.part), 'Changed context attachment');
    return b.part;
  }) };
}

// Canonicalize the location of content and the two keys of a simple text part; nothing else
// is normalized (arguments JSON spelling, signed URLs, block order, detail and old text matter).
function rowFingerprint(row) {
  const { content, ...fields } = row;
  const c = Array.isArray(content) ? content.map(p => p.type === 'text' && Object.keys(p).length === 2 && typeof p.text === 'string'
    ? { type:'text', text:p.text } : p) : content;
  return createHash('sha256').update(JSON.stringify([fields, Object.hasOwn(row,'content'), c])).digest('hex');
}

function bindApprovedContext(agent, projection, rows, delegation, runtime, contextHash, adapter) {
  checkContextShape(rows);
  const seenReminders = new Set();
  const fingerprints = rows.map(rowFingerprint);
  const continuationIds = new Set();
  const readIds = projection.readerFor(agent.session);
  const oldIds = runtime ? new Set(agent.session.deriveMessages().map(message => message.id)) : undefined;
  const references = new Map();
  const admit = (row, slot) => {
    if (!runtime) return admitRow(row, slot);
    const message = createUserMessage({ source: { kind: INPUT_SOURCE, runId: runtime.runId, slot,
      fields: { role: row.role }, contextHash, fingerprint: fingerprints[slot] },
      content: [{ type: 'text', text: `Native approved context ${contextHash}:${slot}` }] });
    references.set(message.id, JSON.stringify(message));
    return message;
  };
  const last = rows.pop();
  // Persisted v4 sessions need DSH to commit the protected system head first.
  // inject queues the whole prefix for the same step without waking the agent.
  for (const [slot, row] of rows.entries()) {
    const message = admit(row, slot);
    if (runtime) agent.inject(message);
    else agent.session.append('user/message', message, {surfaceOp:'append'});
  }
  const followup = admit(last, rows.length);
  rows.length = 0; // release the parsed input; only the current DSH context owns this view.
  return { followup, continuation() {
    // Rust owns the supplement. This marker only wakes the next SDK step.
    const message = createUserMessage({ source: { kind: 'drawer-steering-continuation' },
      content: [{ type:'text', text:'Continue with the pending user supplement.' }] });
    continuationIds.add(message.id);
    return message;
  }, slots(request) {
    const state = readIds();
    const ids = runtime ? state.ids : state;
    // Admission occupies the exact leading surface; an unrelated/reordered input cannot be
    // silently skipped and then billed. Follow-up rows are DSH's own assistant/tool settlements;
    // only Rust's copies, never these messages or IDs, may extend the native provider request.
    // The host admits scoped sections from the same pinned policy before hashing.
    // Never promote a dynamic worker/plugin system message to wallet instructions.
    const messages = runtime ? request.messages.filter(m => !oldIds.has(m.id) && m.role !== 'system'
      && !['runtime-context', 'plan-mode', 'goal', 'goal/change', 'working-directory'].includes(m.source?.kind) && !delegation?.allowsNotice(m))
      : delegation ? request.messages.filter(m => m.role !== 'system'
        && m.source?.kind !== 'runtime-context' && !delegation.allowsNotice(m)) : request.messages;
    const imported = messages.slice(0, ids.length);
    const suffix = messages.slice(ids.length);
    // Only a threshold crosses the wire. Data in a tool argument or notice
    // cannot become a user message or a native instruction.
    const reminder = message => {
      if (message.role !== 'user' || message.source?.kind !== 'repeat-tool-reminder' || message.source.form !== 'notice') return false;
      const match = /^([a-zA-Z0-9_-]+) × (3|5|8)$/u.exec(message.source.summary);
      if (!match || !adapter.defs.has(match[1])) return false;
      if (!seenReminders.has(message.id)) {
        seenReminders.add(message.id);
        adapter.repeatThreshold = Number(match[2]);
      }
      return true;
    };
    check(suffix.every(m => m.role === 'assistant' || m.role === 'tool'
      || (m.role === 'user' && continuationIds.has(m.id)) || reminder(m)), 'Unexpected DSH context suffix');
    check(request.sessionId === agent.session.id && ids.length === fingerprints.length && imported.length === ids.length, 'Missing approved DSH context');
    return imported.map((m,i) => {
      if (runtime) {
        check(state.runId === runtime.runId && m.source.runId === runtime.runId && m.id === ids[i].id
          && m.source.slot === i && m.source.fingerprint === fingerprints[i] && references.get(m.id) === JSON.stringify(m), 'Changed runtime context reference');
        return i;
      }
      check(m.source.kind === INPUT_SOURCE && m.id === ids[i].id && m.source.fields.role === ids[i].role && m.source.slot === i && rowFingerprint(nativeRow(m)) === fingerprints[i], 'Changed approved DSH context');
      return m.source.slot;
    });
  } };
}

// Usage is optional DSH telemetry, never wallet accounting. Do not invent counts when the
// provider supplied only a total. OpenAI prompt counts include cached tokens; DSH's do not.
function dshUsage(usage) {
  if (usage == null) return;
  check(record(usage), 'Invalid provider usage');
  const canonical = usage.inputTokens !== undefined;
  const input = canonical ? usage.inputTokens : usage.prompt_tokens ?? usage.input_tokens;
  const output = usage.outputTokens ?? usage.completion_tokens ?? usage.output_tokens;
  if (input === undefined || output === undefined) return;
  const cached = canonical ? usage.cacheReadTokens : usage.prompt_cache_hit_tokens
    ?? usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens;
  const written = canonical ? usage.cacheWriteTokens : undefined;
  const reasoning = usage.reasoningTokens ?? usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens;
  const total = usage.totalTokens ?? usage.total_tokens;
  for (const n of [input, output, cached, written, reasoning, total]) {
    check(n === undefined || (Number.isSafeInteger(n) && n >= 0), 'Invalid provider token count');
  }
  check(canonical || (cached ?? 0) <= input, 'Invalid provider cache count');
  const counts = { inputTokens: canonical ? input : input - (cached ?? 0), outputTokens: output };
  if (cached !== undefined) counts.cacheReadTokens = cached;
  if (written !== undefined) counts.cacheWriteTokens = written;
  if (reasoning !== undefined) counts.reasoningTokens = reasoning;
  if (total === counts.inputTokens + (cached ?? 0) + (written ?? 0) + output) counts.totalTokens = total;
  return counts;
}

function* modelChunks(result, usage) {
  let index = 0;
  for (const [type, text] of [['reasoning', result.reasoning], ['text', result.content]]) {
    if (!text) continue;
    yield { type: 'block-start', index, blockType: type };
    yield { type: `${type}-delta`, index, text };
    yield { type: 'block-end', index: index++, block: { type, text } };
  }
  for (const { id, name, arguments: args } of result.toolCalls) {
    yield { type: 'block-start', index, blockType: 'tool-call' };
    yield { type: 'tool-call-delta', index, id, name, argumentsDelta: args };
    yield { type: 'block-end', index: index++, block: { type: 'tool-call', id, name, arguments: args } };
  }
  if (usage) yield { type: 'usage', usage };
  yield { type: 'finish', reason: { kind: result.toolCalls.length ? 'tool-calls' : 'stop' } };
}

// Only Rust can authorize another billable request. The SDK owns the retry
// chain, cancellable backoff and durable failed-attempt events for that step.
const walletRetryPolicy = resolveRetryPolicy({
  mode: 'normal', retryableCodes: ['NATIVE_MODEL_RETRY_AUTHORIZED'],
}, 'drawer.retryPolicy');

class WalletAdapter extends LlmAdapter {
  providerRetryPolicy() { return walletRetryPolicy; }
  round = 0;
  retryCount = 0;
  retryResume = false;
  seenCallIds = new Set();
  outputBytes = 0;
  calls = [];
  committed = 0;
  started = 0;
  activeByDsh = new Map();
  activeByNative = new Map();
  unknownOutcomes = new Set();
  blockedAdmissions = new Set();
  get batchBlocked() { return this.unknownOutcomes.size > 0 || this.blockedAdmissions.size > 0; }
  finalCommitted = false;
  constructor(port, defs, limits) { super(); this.port = port; this.defs = defs; this.limits = limits; }

  async *stream(request) {
    // LlmRuntime converts thrown adapter errors to stream finishes; retain the first
    // protocol failure rather than letting it look like an ordinary idle/stop.
    try {
      if (this.delegation && request.sessionId !== this.rootId) {
        check(this.localActive, 'Child request has no exclusive delegation owner');
        const step = (this.localActive.childSteps ?? 0) + 1;
        check(step <= 5, 'Child workspace step budget exhausted');
        this.localActive.childSteps = step;
        const childKey = `child:${this.round}${step === 1 ? '' : '.' + step}:${this.localActive.call.id}`;
        await this.flushSession?.();
        this.runtime?.modelRequested(childKey);
        const result = await this.delegation.requestChild(request);
        if (result.rejectedResult) {
          this.runtime?.modelSettled(childKey, result.rejectedResult);
          // The child has a definite wallet receipt, but no executable proposal.
          // Return its failure as parent feedback through the SDK tool settlement.
          yield { type:'finish', reason:{ kind:'error', failure:result.failure } };
          return;
        }
        check(record(result) && !Object.hasOwn(result, 'error') && (result.toolCalls.length || visible(result.content))
          && (result.reasoning === undefined || typeof result.reasoning === 'string')
          && [result.finishReason, result.finish_reason].every(finish => finish == null || finish === 'completed' || finish === 'stop' || (finish === 'tool_calls' && result.toolCalls.length)),
        'Child wallet response did not finish successfully');
        this.runtime?.modelSettled(childKey, result);
        yield* modelChunks(result, dshUsage(result.usage));
      } else {
        yield* this.providerRound(request.signal, this.contextSlots(request));
      }
    }
    catch (e) { this.port.fail(e); throw e; }
  }

  agentRoundOffset = 0;
  steeringPending = false;

  async *providerRound(signal, contextSlots) {
    const { port, limits } = this;
    // Drain the old batch before asking for a new decision. The native journal
    // still protects the unresolved effect on subsequent admissions.
    check(!this.blockedAdmissions.size || this.unknownOutcomes.size > 0, 'RUNTIME_RECONCILIATION_REQUIRED: Native resource admission requires reconciliation');
    const steered = this.steeringPending;
    const retrying = this.retryResume === true;
    this.retryResume = false;
    this.steeringPending = false;
    check(this.round === 0 || steered || retrying || (this.calls.length > 0 && this.committed === this.calls.length && this.activeByDsh.size === 0), 'Missing native tool receipts');
    this.unknownOutcomes.clear();
    this.blockedAdmissions.clear();
    const lastSummary = this.finishSummary;
    this.finishSummary = undefined;
    await this.flushSession?.();
    const round = ++this.round;
    // DSH fixes execution order at block-start. Text can stream immediately,
    // but tool order is authoritative only on the final native receipt.
    const projection = new ModelEventProjection({ deferTools: true });
    const metadata = this.runtime ? runtimeContext(this.ctx, this.agent) : {};
    if (this.repeatThreshold) {
      metadata.repeatThreshold = this.repeatThreshold;
      this.repeatThreshold = undefined;
    }
    let frame;
    if (lastSummary === undefined) this.runtime?.modelRequested(round);
    for await (const packet of port.providerFrames({ type: 'provider', round, contextSlots, ...metadata }, signal)) {
      if (packet.frame) frame = packet.frame;
      else {
        const chunks = projection.consume(packet.event);
        this.runtime?.modelEvent(round, packet.event);
        yield* chunks;
      }
    }
    if (frame.type === 'provider_retry') {
      const retry = frame.retry;
      check(lastSummary === undefined && Object.keys(frame).every(key => ['type','requestId','round','retry','steering'].includes(key))
        && validNativeRetryProof(retry)
        && retry.providerRequestId === nativeProviderRequestId(port.requestId, round)
        && validCallId(retry.taskId)
        && Number.isSafeInteger(retry.retry) && retry.retry === this.retryCount + 1 && retry.retry <= 5
        && (projection.taskId === undefined || projection.taskId === retry.taskId)
        && !this.retryArmed && this.activeByDsh.size === 0,
      'Invalid Native provider retry authorization');
      await this.runtime?.steering(frame.steering);
      this.runtime?.modelRetryAuthorized(round, retry);
      this.retryCount = retry.retry;
      const failure = { code: 'NATIVE_MODEL_RETRY_AUTHORIZED',
        message: retry.code === 'AGENT_INPUT_LIMIT'
          ? `Native verified an input rejection and reduced the original context (${round})`
          : retry.code === 'CHAT_REFERENCE_MISSING'
          ? `Native confirmed missing reference before inference and authorized retry (${round})`
          : `Native authorized model retry ${retry.retry} after six original-task queries (${round})` };
      this.retryArmed = { round, step: round - this.agentRoundOffset, failure };
      await this.flushSession?.();
      port.checkLive(); signal.throwIfAborted();
      await port.write({ type: 'provider_retry_ready', requestId: port.requestId, round,
        providerRequestId: retry.providerRequestId, taskId: retry.taskId, retry: retry.retry });
      // The official AgentLoop settles a failed AssistantStreamAttempt before
      // requesting recovery. A new stream on that same SDK step cannot mix this
      // attempt's partial blocks with the later successful response.
      yield { type: 'finish', reason: { kind: 'error', failure } };
      return;
    }
    if (frame.type === 'provider_rejected') {
      const rejection = frame.rejection, result = frame.result;
      check(lastSummary === undefined
        && Object.keys(frame).every(key => ['type','requestId','round','result','rejection','steering'].includes(key))
        && record(rejection) && Object.keys(rejection).length === 4
        && rejection.source === 'dsh-native' && rejection.code === 'MODEL_RESULT_REJECTED'
        && rejection.toolsNotDispatched === true && typeof rejection.message === 'string'
        && visible(rejection.message) && Buffer.byteLength(rejection.message) <= 4000
        && record(result) && Object.keys(result).every(key => ['requestId','content','reasoning','toolCalls','finishReason','usage'].includes(key))
        && result.requestId === nativeProviderRequestId(port.requestId, round)
        && typeof result.content === 'string' && (result.reasoning === undefined || typeof result.reasoning === 'string')
        && Array.isArray(result.toolCalls) && result.toolCalls.every(call => record(call)
          && Object.keys(call).length === 3 && ['id','name','arguments'].every(key => typeof call[key] === 'string')),
      'Invalid Native rejected provider receipt');
      await this.runtime?.steering(frame.steering);
      this.runtime?.modelRejected(round, result, rejection);
      // This terminal error is also the Native closeout ACK. No invalid model block or tool is yielded.
      throw new TurnError(`${rejection.code}: ${rejection.message}`);
    }
    if (frame.type === 'local_final') {
      check(Object.keys(frame).length === 4 && lastSummary !== undefined && frame.summary === lastSummary, 'Invalid local final receipt');
      this.calls = []; this.committed = 0; this.started = 0; this.localFinal = lastSummary;
      yield { type:'block-start', index:0, blockType:'text' };
      yield { type:'text-delta', index:0, text:lastSummary };
      yield { type:'block-end', index:0, block:{ type:'text', text:lastSummary } };
      yield { type:'finish', reason:{ kind:'stop' } };
      return; // No provider result, usage, ACK or synthetic tool result.
    }
    check(lastSummary === undefined, 'Unexpected paid result after successful terminal tool');
    const { result } = frame;
    check(record(result) && !Object.hasOwn(result, 'error') && typeof result.content === 'string'
      && (result.reasoning === undefined || typeof result.reasoning === 'string') && Array.isArray(result.toolCalls), 'Invalid provider result');
    const calls = result.toolCalls;
    // Rust may include a Chat Completions finish reason or a Responses API status.
    for (const finish of [result.finishReason, result.finish_reason]) {
      check(finish == null || finish === 'completed' || finish === 'stop' || (finish === 'tool_calls' && calls.length), 'Provider did not finish successfully');
    }
    check(calls.length || visible(result.content), 'No visible final provider response');
    this.terminalBatch = calls.at(-1)?.name === 'finish_task' && calls.filter(c => c?.name === 'finish_task').length === 1;
    for (const call of calls) {
      check(record(call) && validCallId(call.id) && !this.seenCallIds.has(call.id) && this.defs.has(call.name), 'Invalid, duplicate or undeclared tool call');
      check(typeof call.arguments === 'string' && Buffer.byteLength(call.arguments) <= limits.argumentBytes, 'Invalid or oversized tool arguments');
      let args;
      try { args = JSON.parse(call.arguments); } catch { throw new TurnError('Invalid tool arguments JSON'); }
      check(record(args), 'Product tool arguments must be a JSON object');
      if (call.name === 'finish_task') check(this.terminalBatch && summaryOnly(args), 'Invalid terminal tool declaration or order');
      this.seenCallIds.add(call.id);
    }
    const usage = dshUsage(result.usage);
    // Validate the entire batch before DSH can commit an assistant message or dispatch a tool.
    this.calls = calls; this.committed = 0; this.started = 0;
    const steer = frame.continueWithSteering === true;
    check(!steer || !calls.length, 'Invalid steering continuation');
    await this.runtime?.steering(frame.steering);
    this.runtime?.modelSettled(round, result);
    this.retryCount = 0;
    const streamed = projection.seal(result);
    if (steer) {
      // Queue before the finish chunk so AgentLoop claims it in this turn.
      // Only failed-attempt retries reuse a step and change agentRoundOffset.
      port.checkLive(); signal.throwIfAborted();
      this.agent.steer(this.continuation());
      this.steeringPending = true;
    }
    if (streamed) {
      yield* projection.tailChunks;
      if (usage) yield { type: 'usage', usage };
      yield { type: 'finish', reason: { kind: calls.length ? 'tool-calls' : 'stop' }, ...(result.replayState && { replayState: result.replayState }) };
    } else yield* modelChunks(result, usage);
  }

  // DSH starts and commits in model order while safe read bodies may finish in any order.
  // Keep each native call separate from its scheduler-owned DSH ID until its own commit.
  observe({ type, data }) {
    const currentStep = this.round - this.agentRoundOffset;
    if (type === 'llm/retry') {
      const armed = this.retryArmed;
      check(armed && data.provider === 'drawer' && data.step === armed.step && data.retry === this.retryCount
        && data.failure.code === armed.failure.code && data.failure.message === armed.failure.message
        && !armed.retryId, 'Unapproved DSH model retry');
      armed.retryId = data.retryId;
    } else if (type === 'llm/retry-started') {
      const armed = this.retryArmed;
      check(armed?.retryId && data.retryId === armed.retryId && data.retry === this.retryCount
        && data.step === armed.step && armed.round === this.round && !this.retryResume,
      'Native retry authorization was already consumed');
      this.retryArmed = undefined;
      this.retryResume = true;
      this.agentRoundOffset++;
    } else if (type === 'tool/call') {
      const call = this.calls[this.started];
      check(data.step === currentStep && call && data.name === call.name && data.arguments === call.arguments
        && !this.activeByDsh.has(data.callId) && !this.activeByNative.has(call.id), 'Unexpected DSH tool dispatch');
      const safe = this.policies.safe.has(call.name) && !this.batchBlocked;
      check(safe ? [...this.activeByDsh.values()].every(active => active.safe) : this.activeByDsh.size === 0,
        'An exclusive tool crossed an unfinished batch barrier');
      if (call.name === 'finish_task') check(this.committed === this.calls.length - 1, 'Terminal tool overtook earlier results');
      const active = { call, dshId: data.callId, safe };
      this.activeByDsh.set(data.callId, active);
      this.activeByNative.set(call.id, active);
      this.started++;
    } else if (type === 'tool/result') {
      const { message } = data;
      const active = this.activeByDsh.get(message.toolCallId);
      const receipt = active?.receipt;
      check(data.step === currentStep && receipt && active.call.id === this.calls[this.committed]?.id
        && message.isError === receipt.isError && message.content.length === 1
        && message.content[0].type === 'text' && message.content[0].text === receipt.text, 'Missing or inconsistent DSH tool receipt');
      if (this.terminalBatch && this.committed === this.calls.length - 1 && !receipt.isError) this.finishSummary = receipt.summary;
      this.activeByDsh.delete(active.dshId); this.activeByNative.delete(active.call.id); this.committed++;
    } else if (type === 'assistant/message') {
      this.finalCommitted = data.step === currentStep && !data.interrupted && !this.calls.length
        && data.message.content.some(b => b.type === 'text' && visible(b.text))
        && (this.localFinal === undefined || (data.message.content.length === 1 && data.message.content[0].text === this.localFinal && data.usage == null));
    } else if (type === 'turn/end') {
      this.end = data.reason.kind;
    }
  }

  async askHost(name, signal, dshCallId, local = false) {
    const active = this.activeByDsh.get(dshCallId);
    check(active && active.call.name === name && !active.sent, 'Uncorrelated DSH tool execution');
    active.sent = true;
    const { id: callId, arguments: args } = active.call;
    await this.flushSession?.();
    if (this.batchBlocked) {
      active.notDispatched = true;
      this.runtime?.toolNotDispatched(active.call, active.dshId, this.round);
      return this.port.exchange({ type: 'tool_not_dispatched', round: this.round, callId, name, arguments: args, reason: 'prior_unknown' }, signal);
    }
    this.runtime?.toolDispatched(active.call, active.dshId, this.round);
    return this.port.exchange({ type: 'tool', round: this.round, callId, name, arguments: args }, signal,
      local ? ['local_tool_grant', 'tool_result'] : ['tool_result']);
  }

  checkToolOutput(output) {
    const size = Buffer.byteLength(JSON.stringify(output));
    check(size <= this.limits.outputBytes && this.outputBytes + size <= this.limits.turnOutputBytes, 'Tool output byte budget exceeded');
    return size;
  }

  acceptToolReceipt(frame, name, dshCallId) {
    const active = this.activeByDsh.get(dshCallId);
    check(active?.sent && active.call.id === frame.callId && active.call.name === name && !active.receipt, 'Uncorrelated or duplicate Rust tool receipt');
    check(Object.hasOwn(frame, 'output') && typeof frame.isError === 'boolean', 'Invalid Rust tool receipt');
    const environmentBlocked = frame.stopAfterReceipt === 'sandbox_environment';
    check(frame.stopAfterReceipt === undefined || environmentBlocked && name === 'run_command'
      && frame.isError && frame.outcome === undefined, 'Invalid native environment stop');
    check(frame.outcome === undefined || ['unknown', 'not_dispatched'].includes(frame.outcome) && frame.isError === true, 'Invalid native tool outcome classification');
    if (frame.outcome === 'not_dispatched') {
      const output = frame.output;
      check(record(output) && output.notDispatched === true
        && ['prior_unknown', 'resource_blocked'].includes(output.reason), 'Invalid native zero-dispatch proof');
      if (Object.keys(output).length === 2) {
        // Legacy acknowledgements and genuinely uncertain prior actions still require reconciliation.
        this.blockedAdmissions.add(active.call.id);
      } else {
        // Native skips all unissued peers in this batch. Only a fresh model
        // decision can request another grant, and native checks the lock again.
        check(Object.keys(output).length === 4 && output.reason === 'resource_blocked'
          && ['RESOURCE_LOCK_TIMEOUT', 'RESOURCE_LOCK_INVALID', 'RESOURCE_OUTCOME_UNKNOWN', 'RESOURCE_BATCH_SKIPPED'].includes(output.code)
          && typeof output.error === 'string' && output.error.length <= 240 && visible(output.error), 'Invalid native zero-dispatch proof');
      }
    }
    if (active.notDispatched) check(frame.isError && (frame.outcome === undefined || frame.outcome === 'not_dispatched') && record(frame.output)
      && Object.keys(frame.output).length === 2 && frame.output.notDispatched === true && frame.output.reason === 'prior_unknown', 'Invalid native zero-dispatch acknowledgement');
    if (frame.outcome === 'unknown') this.unknownOutcomes.add(active.call.id);
    this.outputBytes += this.checkToolOutput(frame.output);
    const terminal = name === 'finish_task' && !frame.isError;
    if (terminal) check(summaryOnly(frame.output), 'Invalid terminal tool receipt');
    active.receipt = { text: toolText(frame.output), isError: frame.isError,
      summary: terminal ? frame.output.summary : undefined };
    if (!active.notDispatched) this.runtime?.toolSettled(active.call.id, { output: frame.output, isError: frame.isError,
      ...(frame.outcome !== undefined && { outcome: frame.outcome }),
      ...(environmentBlocked && { stopAfterReceipt: 'sandbox_environment' }) });
    if (environmentBlocked) throw new TurnError('SANDBOX_ENVIRONMENT_BLOCKED: 本地沙盒准备失败，命令未运行；已停止当前任务，修复环境后再试。');
    // Only the native finish receipt can close a failed verification. Let DSH
    // commit its tool/result before rejecting the next step, never fake success.
    if (name === 'finish_task' && frame.isError && frame.outcome === undefined
      && frame.output?.kind === 'runtime_verification' && frame.output.nextAction === 'reconcile') {
      this.verificationBlocked = true;
    }
    if (this.runtime && name === 'todo_write' && !frame.isError) {
      const todos = frame.output?.todos;
      check(Array.isArray(todos) && todos.length <= 32 && todos.every(item => record(item) && typeof item.content === 'string'
        && item.content.length <= 240 && Buffer.byteLength(item.content) <= 960
        && ['pending', 'in_progress', 'completed'].includes(item.status)), 'Invalid todo receipt');
      this.agent.session.append('todo/write', { todos: todos.map(({ content, status }) => ({ content, status })) });
    }
    return frame.output;
  }

  async delegate(name, signal, dshCallId) {
    return this.acceptToolReceipt(await this.askHost(name, signal, dshCallId), name, dshCallId);
  }

  async runLocalTool(exec, next) {
    const { name, signal } = exec;
    const active = this.activeByDsh.get(exec.callId);
    check(exec.agent?.id === this.rootId && active && this.activeByDsh.size === 1 && !this.localActive, 'Uncorrelated DSH local tool execution');
    this.localActive = active;
    try {
      const grant = await this.askHost(name, signal, exec.callId, true);
      if (grant.type === 'tool_result') {
        check(grant.isError === true, 'Local tools require an explicit host grant');
        this.acceptToolReceipt(grant, name, exec.callId);
        const message = active.receipt.text;
        return { isError: true, error: { message }, content: [{ type: 'text', text: message }] };
      }
      check(Object.keys(grant).length === 4, 'Unexpected local tool grant fields');
      const { id: callId, arguments: args } = active.call;
      const result = await this.delegation.runGranted({ id: callId, name, arguments: args, round: this.round }, signal, next);
      check(result.content.every(block => block.type === 'text'), 'Unexpected local tool output block');
      const output = result.content.map(block => block.text).join('\n');
      this.checkToolOutput(output);
      const receipt = await this.port.exchange({ type: 'local_tool_result', round: this.round, callId, output, isError: result.isError }, signal);
      check(receipt.output === output && receipt.isError === result.isError, 'Local tool result does not match the host receipt');
      this.acceptToolReceipt(receipt, name, exec.callId);
      return result;
    } finally { this.localActive = undefined; }
  }

  installTools(scope) {
    scope.on('agent/pre-step', async ({ agent }, next) =>
      this.verificationBlocked && agent === this.agent ? { kind: 'reject' } : next());
    for (const def of this.defs.values()) {
      if (this.delegation?.isLocal(def.name)) continue;
      scope.tools.register({ ...def,
        output: { schema: {}, render: (_args, value) => [{ type: 'text', text: toolText(value) }] },
        execute: async (_args, exec) => {
          try {
            if (def.name === 'local_project') await this.changes?.capture(_args, exec).catch(() => {});
            const delegate = signal => this.delegate(def.name, signal, exec.callId);
            if (this.runWorkflow && exec.agent && (def.name === 'run_workflow' || def.name === 'canvas_run_workflow')) {
              return await this.runWorkflow({ parent: exec.agent, signal: exec.signal, dispatch: delegate });
            }
            return await delegate(exec.signal);
          }
          catch (e) { this.port.fail(e); throw e; } // Native error normalization must not trigger another priced request.
        },
      });
    }
    if (this.delegation) scope.on('tools/execute', async (exec, next) => {
      if (!this.delegation.isLocal(exec.name)) return next();
      try { return await this.runLocalTool(exec, next); }
      catch (error) { this.port.fail(error); throw error; }
    });
    // A correlated product failure is model feedback, not a transport failure. Preserve
    // the actual output as content and let DSH commit an error result and choose the next step.
    scope.on('tools/post-execute', (exec, result, next) => {
      const receipt = this.activeByDsh.get(exec.callId)?.receipt;
      if (this.delegation?.isLocal(exec.name) && receipt) {
        if (receipt.isError !== result.isError) {
          this.port.fail(new TurnError('Local tool status changed after the host receipt'));
          return next();
        }
        // The native pipeline renders around-dispatch success again from its
        // validated value. Publish the host-sealed child text at its post hook.
        const content = [{ type: 'text', text: receipt.text }];
        return receipt.isError ? { kind: 'block', feedback: content } : { kind: 'accept', content };
      }
      return receipt?.isError && !result.isError ? { kind: 'block', feedback: result.content } : next();
    });
  }
}

async function drive(start, port, limits, stateRoot) {
  const adapter = new WalletAdapter(port, declarations(start), limits);
  adapter.policies = toolPolicies(start, adapter.defs);
  checkContextShape(start.messages);
  const ctx = new Context();
  let stateDirectory;
  let cleanupState;
  let runtime;
  try {
    runtime = start.runtime === undefined ? undefined : await openRuntimeSession(start);
    adapter.runtime = runtime;
    adapter.ctx = ctx;
    for (const plugin of [LlmRuntime, SessionStore, PersistedSessionData, SessionProjection]) await ctx.plugin(plugin);
    await runtime?.mount(ctx);
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false });
    await ctx.plugin(ToolRuntime);
    await ctx.plugin(RepeatToolReminder, policy.repeatTool);
    ctx.tools.setRoot(new PolicyNativeRegistry(adapter));
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: adapter.policies.maxParallel });
    await ctx.plugin(LlmRetry);
    if (runtime) {
      await ctx.plugin(PlanMode, { section: policy.plan.join('\n\n') });
      await ctx.plugin(Goal, { defaultMaxGoalRounds: 1 });
      await ctx.plugin(Todo, { allowParallelInProgress: true });
    }
    if (start.delegation !== undefined) {
      const config = start.delegation;
      check(record(config) && Object.keys(config).every(key => ['preset','team','workspace'].includes(key))
        && (config.workspace === undefined || (config.workspace?.name === 'child_workspace' && adapter.defs.has('local_project')))
        && config.preset === 'standard' && typeof config.team === 'boolean',
        'Invalid host delegation configuration');
      const { installTurnDelegation, createDelegationStateDirectory, removeDelegationStateDirectory } =
        await import('./features/dsh-turn-delegation.mjs');
      stateDirectory = await createDelegationStateDirectory(stateRoot);
      cleanupState = removeDelegationStateDirectory;
      adapter.delegation = await installTurnDelegation(ctx, config, stateDirectory, {
        port, check, maxChildBytes: limits.childBytes, persistenceMounted: !!runtime, workingDirectory: runtime?.workingDirectory, runtime,
      });
    }
    if (adapter.defs.has('run_workflow') || adapter.defs.has('canvas_run_workflow')) {
      const { installDshWorkflowProduct } = await import('./dsh-workflow-product.mjs');
      adapter.runWorkflow = await installDshWorkflowProduct(ctx, { runtimeDirectory: fileURLToPath(new URL('.', import.meta.url)) });
    }
    if (start.review) {
      const { installChanges } = await import('./features/turn-changes.mjs');
      adapter.changes = await installChanges(ctx, start.review).catch(() => undefined);
    }
    ctx.llm.registerAdapter(['drawer'], adapter);
    const options = {
      sessionId: createHash('sha256').update(start.sessionId).digest('hex'),
      agentOptions: { provider: 'drawer', model: start.model ?? 'default' }, signal: port.signal,
      meta: { ...(adapter.delegation && { agentPreset: start.delegation.preset }), ...(adapter.changes && { cwd: adapter.changes.cwd }) },
      setup: async scope => {
        await adapter.delegation?.setup(scope);
        adapter.installTools(scope);
      },
    };
    const { agent, dispose } = runtime ? await runtime.resumeOrCreate(ctx, options) : await ctx.agents.create(options);
    adapter.agent = agent;
    adapter.flushSession = () => ctx.sessions.flush(agent.session);
    adapter.rootId = agent.id;
    await adapter.delegation?.bindRoot(agent);
    const contextHash = runtime ? await runtime.begin(agent, start.messages) : undefined;
    if (runtime) {
      // The new native-approved snapshot is the continuation boundary. Preserve old facts,
      // but never wake an interrupted inbox and silently replay its priced work.
      if (adapter.delegation) await ctx.workingDirectory.set(agent, adapter.changes?.cwd ?? runtime.workingDirectory, port.signal);
      agent.inbox.clear();
      const prefs = runtime.config.planning;
      if (prefs) {
        ctx.planMode.set(agent, prefs.active);
        const goal = ctx.goals.get(agent);
        const objective = prefs.goal.trim();
        if (goal && !objective) ctx.goals.clear(agent, goal);
        else if (goal && goal.objective !== objective) ctx.goals.edit(agent, goal, { objective });
        else if (!goal && objective) ctx.goals.create(agent, { objective });
      }
      ctx.goals.disarm(agent);
    }
    const projection = await ctx.sessionProjections.register(runtime ? runtimeHistoryProjection : historyProjection);
    const approved = bindApprovedContext(agent, projection, start.messages, adapter.delegation, runtime, contextHash, adapter);
    adapter.contextSlots = approved.slots;
    adapter.continuation = approved.continuation;
    ctx.on('session/event', (session, event) => {
      if (session !== agent.session || port.signal.aborted) return;
      try { adapter.observe(event); } catch (e) { port.fail(e); }
    });
    // Preserve the DSH interruption marker only. Native still checks the
    // shutdown window and the journal before any continuation or readback.
    const cancel = () => agent.cancel({ kind: runtime && port.signal.reason instanceof HostInputEnded ? 'disposed' : 'parent' }, { keepInbox: true });
    port.signal.addEventListener('abort', cancel, { once: true });
    try {
      port.signal.throwIfAborted();
      agent.followup(approved.followup);
      delete approved.followup;
      await agent.whenIdle();
      port.signal.throwIfAborted();
      if (adapter.verificationBlocked) {
        check(adapter.end === 'blocked' && adapter.committed === adapter.calls.length && adapter.activeByDsh.size === 0,
          'DSH did not commit the failed verification');
        await adapter.flushSession();
        throw new TurnError('RUNTIME_VERIFICATION_BLOCKED: 交付核验未通过，已停止自动修复。');
      }
      check(adapter.end === 'completed' && adapter.finalCommitted && !adapter.steeringPending
        && adapter.activeByDsh.size === 0, 'DSH did not commit a successful final response');
      await adapter.changes?.save(agent.session.id, port.signal).catch(() => {});
      await adapter.flushSession();
      runtime?.complete();
      return adapter.round;
    } finally {
      port.signal.removeEventListener('abort', cancel);
      try { await adapter.delegation?.drain?.(); }
      finally { if (adapter.delegation || runtime) await dispose(); }
    }
  } finally {
    try { await ctx.fiber.dispose(); }
    finally {
      try { if (stateDirectory) await cleanupState(stateDirectory); }
      finally { runtime?.close(); }
    }
  }
}

// Rust supervises individual exchanges and closes the pipe on cancellation.
// Healthy multi-step projects have no aggregate wall-clock deadline.
// No limits, wallet inputs, tool implementations, or policies are read from environment variables.
export async function runTurnWorker(input, output, overrides, stateRoot) {
  const limits = { ...LIMITS, ...overrides };
  const port = new Port(output);
  const start = port.wait('start');
  const reader = readFrames(input, port, limits);
  const outputClosed = () => port.fail(new TurnError('Turn output closed'));
  output.on('error', outputClosed).on('close', outputClosed);
  if (output.destroyed || output.writableEnded) outputClosed();
  let terminal;
  try {
    const frame = await start;
    port.checkLive();
    const round = await drive(frame, port, limits, stateRoot);
    port.checkLive();
    check(!reader.hasPartial(), 'Unfinished frame at end of turn');
    terminal = { type: 'done', requestId: port.requestId, round };
  } catch (error) {
    const missingModule = error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND';
    port.fail(missingModule ? new TurnError('Missing desktop runtime module') : error);
    terminal = { type: 'error', requestId: port.requestId ?? '', error: port.signal.reason.message };
  } finally {
    reader.stop();
  }

  // If the peer stopped draining its pipe, even the terminal error can be stuck behind
  // a previous tool frame. Drop the broken transport rather than pinning the process.
  let flushTimer;
  try {
    if (output.destroyed || output.writableEnded) return false;
    await Promise.race([port.write(terminal), new Promise((_, reject) => {
      flushTimer = setTimeout(() => { output.destroy(); reject(new TurnError('Turn output stalled')); }, limits.flushMs);
    })]);
    return terminal.type === 'done';
  } finally {
    clearTimeout(flushTimer);
    output.off('error', outputClosed).off('close', outputClosed);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const validArgs = args.length === 0 || (args.length === 2 && args[0] === '--delegation-state' && args[1]);
  try { process.exitCode = validArgs && await runTurnWorker(process.stdin, process.stdout, undefined, args[1]) ? 0 : 1; }
  catch { process.exitCode = 1; } // The peer may have already closed stdout.
  finally { process.stdin.destroy(); }
}
