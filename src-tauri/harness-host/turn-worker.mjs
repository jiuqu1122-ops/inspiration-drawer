// One NDJSON connection, one in-memory DSH turn. Only Rust builds or executes wallet requests.
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod'; // already locked in the host runtime
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import SessionStore from '@deepseek-ai/dsh-session';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native';
import ToolRuntime from '@deepseek-ai/dsh-tools';

const MiB = 1024 ** 2;
const LIMITS = Object.freeze({
  rounds: 16, calls: 64, argumentBytes: MiB / 2, outputBytes: MiB, turnOutputBytes: 8 * MiB,
  childRounds: 4, childBytes: 32 * 1024,
  frameBytes: 16 * MiB, totalBytes: 64 * MiB,
  timeoutMs: 30 * 60_000, flushMs: 4000,
});
const ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool', 'function']);
class TurnError extends Error {}
function check(ok, message) { if (!ok) throw new TurnError(message); }
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && value.length <= 1024 && value.trim().length > 0;
const validCallId = value => id(value) && value.trim() === value && Buffer.byteLength(value) <= 256 && !/\p{Cc}/u.test(value);
const visible = text => /[^\s\u200B-\u200D\u2060\uFEFF]/u.test(text);
const validSummary = value => typeof value === 'string' && Buffer.byteLength(value) <= 32 * 1024 && visible(value);
const summaryOnly = obj => record(obj) && Object.keys(obj).length === 1 && Object.hasOwn(obj,'summary') && validSummary(obj.summary);
const toolText = output => typeof output === 'string' ? output : JSON.stringify(output);

// Exactly one outstanding exchange. Consume its slot synchronously, including when multiple
// lines arrive in one read: a duplicate/early response must not settle a future exchange.
class Port {
  controller = new AbortController();
  get signal() { return this.controller.signal; }
  constructor(output, timeoutMs) {
    this.output = output;
    this.expires = performance.now() + timeoutMs;
  }

  checkLive() {
    this.signal.throwIfAborted();
    // Processing a large frame can delay the timer callback past its deadline.
    check(performance.now() < this.expires, 'Turn time budget exceeded');
  }

  fail(error) {
    if (this.signal.aborted) return;
    const reason = error instanceof TurnError ? error : new TurnError('DSH turn failed');
    this.controller.abort(reason);
    this.pending?.reject(reason);
    this.pending = undefined;
  }

  wait(type, round, callId) {
    this.signal.throwIfAborted();
    check(!this.pending, 'Overlapping turn exchanges');
    const { promise, resolve, reject } = Promise.withResolvers();
    this.pending = { types: Array.isArray(type) ? type : [type], round, callId, resolve, reject };
    return promise;
  }

  receive(frame, atFirstByte) {
    check(record(frame), 'Invalid turn frame');
    if (this.requestId === undefined && id(frame.requestId)) this.requestId = frame.requestId;
    check(id(frame.requestId) && frame.requestId === this.requestId, 'Mismatched requestId');
    if (frame.type === 'cancel') throw new TurnError('Turn cancelled');
    if (frame.type === 'error' || Object.hasOwn(frame, 'error')) throw new TurnError('Rust reported a turn error');
    const p = this.pending;
    check(p && p === atFirstByte && p.types.includes(frame.type) && frame.round === p.round && frame.callId === p.callId, 'Unexpected frame, round or callId');
    this.pending = undefined;
    p.resolve(frame);
  }

  write(frame) {
    return new Promise((resolve, reject) => this.output.write(`${JSON.stringify(frame)}\n`, err => err ? reject(err) : resolve()));
  }

  async exchange(frame, signal, replyTypes = frame.type === 'provider' ? ['result', 'local_final'] : ['tool_result']) {
    signal.throwIfAborted();
    this.checkLive();
    const reply = this.wait(replyTypes, frame.round, frame.callId);
    const cancel = () => this.fail(new TurnError('DSH cancelled the exchange'));
    signal.addEventListener('abort', cancel, { once: true });
    try {
      void this.write({ ...frame, requestId: this.requestId }).catch(() => this.fail(new TurnError('Turn output closed')));
      const result = await reply;
      this.checkLive();
      return result;
    } finally { signal.removeEventListener('abort', cancel); }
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
        if (!parts.length) atFirstByte = port.pending;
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
  input.on('end', closed).on('close', closed).on('error', closed).on('data', data);
  if (input.destroyed || input.readableEnded) closed();
  return {
    hasPartial: () => size > 0,
    stop() { input.pause(); input.off('data', data).off('end', closed).off('close', closed).off('error', closed); },
  };
}

function declarations(start) {
  check(id(start.sessionId) && (start.model == null || id(start.model)), 'Invalid turn session or model');
  check(Array.isArray(start.messages) && start.messages.length && start.messages.length <= 200 && start.messages.every(m => record(m) && ROLES.has(m.role)), 'Invalid turn messages');
  check(Array.isArray(start.tools) && start.tools.length <= 128, 'Invalid turn tool declarations');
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
        check(Array.isArray(m.tool_calls) && m.tool_calls.length <= LIMITS.calls, 'Invalid historical tool calls');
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

function bindApprovedContext(agent, projection, rows, delegation) {
  checkContextShape(rows);
  const fingerprints = rows.map(rowFingerprint);
  const continuationIds = new Set();
  const readIds = projection.readerFor(agent.session);
  const last = rows.pop();
  for (const [slot, row] of rows.entries()) agent.session.append('user/message', admitRow(row, slot), {surfaceOp:'append'});
  const followup = admitRow(last, rows.length);
  rows.length = 0; // release the parsed input; only the current DSH context owns this view.
  return { followup, continuation() {
    // Only Rust owns the real supplemental user content. This local followup
    // advances the DSH agent after a response that would otherwise go idle.
    const message = createUserMessage({ source: { kind: 'drawer-steering-continuation' },
      content: [{ type:'text', text:'Continue with the pending user supplement.' }] });
    continuationIds.add(message.id);
    return message;
  }, slots(request) {
    const ids = readIds();
    // Admission occupies the exact leading surface; an unrelated/reordered input cannot be
    // silently skipped and then billed. Follow-up rows are DSH's own assistant/tool settlements;
    // only Rust's copies, never these messages or IDs, may extend the native provider request.
    // Preset prompt sections and child notices stay in DSH. Rust already has the
    // approved system rows and the provider-backed child text in the tool receipt.
    const messages = delegation ? request.messages.filter(m => m.role !== 'system'
      && m.source?.kind !== 'runtime-context' && !delegation.allowsNotice(m)) : request.messages;
    const imported = messages.slice(0, ids.length);
    check(messages.slice(ids.length).every(m => m.role === 'assistant' || m.role === 'tool'
      || (m.role === 'user' && continuationIds.has(m.id))), 'Unexpected DSH context suffix');
    check(request.sessionId === agent.session.id && ids.length === fingerprints.length && imported.length === ids.length, 'Missing approved DSH context');
    return imported.map((m,i) => {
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

class WalletAdapter extends LlmAdapter {
  round = 0;
  seenCallIds = new Set();
  outputBytes = 0;
  calls = [];
  committed = 0;
  finalCommitted = false;
  constructor(port, defs, limits) { super(); this.port = port; this.defs = defs; this.limits = limits; }

  async *stream(request) {
    // LlmRuntime converts thrown adapter errors to stream finishes; retain the first
    // protocol failure rather than letting it look like an ordinary idle/stop.
    try {
      if (this.delegation && request.sessionId !== this.rootId) {
        const result = await this.delegation.requestChild(request);
        check(record(result) && !Object.hasOwn(result, 'error') && visible(result.content)
          && (result.reasoning === undefined || typeof result.reasoning === 'string')
          && [result.finishReason, result.finish_reason].every(finish => finish == null || finish === 'completed' || finish === 'stop'),
        'Child wallet response did not finish successfully');
        yield* modelChunks(result, dshUsage(result.usage));
      } else {
        yield* this.providerRound(request.signal, this.contextSlots(request));
      }
    }
    catch (e) { this.port.fail(e); throw e; }
  }

  agentRoundOffset = 0;

  async *providerRound(signal, contextSlots) {
    const { port, limits } = this;
    const steered = this.resumeSteering === true;
    this.resumeSteering = false;
    if (steered) this.agentRoundOffset = this.round;
    check(this.round === 0 || steered || (this.calls.length > 0 && this.committed === this.calls.length && !this.active), 'Missing native tool receipts');
    const lastSummary = this.finishSummary;
    this.finishSummary = undefined;
    check(this.round < limits.rounds || (this.round === limits.rounds && lastSummary !== undefined), 'Provider round budget exceeded');
    const frame = await port.exchange({ type: 'provider', round: ++this.round, contextSlots }, signal);
    if (frame.type === 'local_final') {
      check(Object.keys(frame).length === 4 && lastSummary !== undefined && frame.summary === lastSummary, 'Invalid local final receipt');
      this.calls = []; this.committed = 0; this.localFinal = lastSummary;
      yield { type:'block-start', index:0, blockType:'text' };
      yield { type:'text-delta', index:0, text:lastSummary };
      yield { type:'block-end', index:0, block:{ type:'text', text:lastSummary } };
      yield { type:'finish', reason:{ kind:'stop' } };
      return; // No provider result, usage, ACK or synthetic tool result.
    }
    check(this.round <= limits.rounds, 'Paid result outside provider round budget');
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
    check(!calls.length || this.round < limits.rounds || this.terminalBatch, 'No provider round left after tool calls');
    check(this.seenCallIds.size + calls.length <= limits.calls, 'Tool call budget exceeded');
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
    this.calls = calls; this.committed = 0;
    if (frame.continueWithSteering === true) {
      check(!calls.length && this.round < limits.rounds, 'Invalid steering continuation');
      this.resumeSteering = true;
    }
    yield* modelChunks(result, usage);
  }

  // The native executor schedules these exclusive tools in model order. Bind its logged
  // call to that slot; never use the executor's ID or reserialize its parsed args on the wire.
  observe({ type, data }) {
    const currentStep = this.round - this.agentRoundOffset;
    if (type === 'tool/call') {
      const call = this.calls[this.committed];
      check(data.step === currentStep && !this.active && call && data.name === call.name && data.arguments === call.arguments, 'Unexpected DSH tool dispatch');
      this.active = { call, dshId: data.callId };
    } else if (type === 'tool/result') {
      const { message } = data;
      const receipt = this.active?.receipt;
      check(data.step === currentStep && receipt && message.toolCallId === this.active.dshId
        && message.isError === receipt.isError && message.content.length === 1
        && message.content[0].type === 'text' && message.content[0].text === receipt.text, 'Missing or inconsistent DSH tool receipt');
      if (this.terminalBatch && this.committed === this.calls.length - 1 && !receipt.isError) this.finishSummary = receipt.summary;
      this.active = undefined; this.committed++;
    } else if (type === 'assistant/message') {
      this.finalCommitted = data.step === currentStep && !data.interrupted && !this.calls.length
        && data.message.content.some(b => b.type === 'text' && visible(b.text))
        && (this.localFinal === undefined || (data.message.content.length === 1 && data.message.content[0].text === this.localFinal && data.usage == null));
    } else if (type === 'turn/end') {
      this.end = data.reason.kind;
    }
  }

  async askHost(name, signal, local = false) {
    const active = this.active;
    check(active && active.call.name === name && !active.sent, 'Uncorrelated DSH tool execution');
    active.sent = true;
    const { id: callId, arguments: args } = active.call;
    return this.port.exchange({ type: 'tool', round: this.round, callId, name, arguments: args }, signal,
      local ? ['local_tool_grant', 'tool_result'] : ['tool_result']);
  }

  checkToolOutput(output) {
    const size = Buffer.byteLength(JSON.stringify(output));
    check(size <= this.limits.outputBytes && this.outputBytes + size <= this.limits.turnOutputBytes, 'Tool output byte budget exceeded');
    return size;
  }

  acceptToolReceipt(frame, name) {
    check(Object.hasOwn(frame, 'output') && typeof frame.isError === 'boolean', 'Invalid Rust tool receipt');
    this.outputBytes += this.checkToolOutput(frame.output);
    const terminal = name === 'finish_task' && !frame.isError;
    if (terminal) check(summaryOnly(frame.output), 'Invalid terminal tool receipt');
    this.active.receipt = { text: toolText(frame.output), isError: frame.isError,
      summary: terminal ? frame.output.summary : undefined };
    return frame.output;
  }

  async delegate(name, signal) {
    return this.acceptToolReceipt(await this.askHost(name, signal), name);
  }

  async runLocalTool(exec, next) {
    const { name, signal } = exec;
    check(exec.agent?.id === this.rootId && this.active?.dshId === exec.callId, 'Uncorrelated DSH local tool execution');
    const grant = await this.askHost(name, signal, true);
    if (grant.type === 'tool_result') {
      check(grant.isError === true, 'Local tools require an explicit host grant');
      this.acceptToolReceipt(grant, name);
      const message = this.active.receipt.text;
      return { isError: true, error: { message }, content: [{ type: 'text', text: message }] };
    }
    check(Object.keys(grant).length === 4, 'Unexpected local tool grant fields');
    const { id: callId, arguments: args } = this.active.call;
    const result = await this.delegation.runGranted({ id: callId, name, arguments: args, round: this.round }, signal, next);
    check(result.content.every(block => block.type === 'text'), 'Unexpected local tool output block');
    const output = result.content.map(block => block.text).join('\n');
    this.checkToolOutput(output);
    const receipt = await this.port.exchange({ type: 'local_tool_result', round: this.round, callId, output, isError: result.isError }, signal);
    check(receipt.output === output && receipt.isError === result.isError, 'Local tool result does not match the host receipt');
    this.acceptToolReceipt(receipt, name);
    return result;
  }

  installTools(scope) {
    for (const def of this.defs.values()) {
      if (this.delegation?.isLocal(def.name)) continue;
      scope.tools.register({ ...def,
        output: { schema: {}, render: (_args, value) => [{ type: 'text', text: toolText(value) }] },
        execute: async (_args, exec) => {
          try {
            if (def.name === 'local_project') await this.changes?.capture(_args, exec).catch(() => {});
            const delegate = signal => this.delegate(def.name, signal);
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
      const receipt = this.active?.receipt;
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
  const ctx = new Context();
  let stateDirectory;
  let cleanupState;
  try {
    for (const plugin of [LlmRuntime, SessionStore, SessionProjection]) await ctx.plugin(plugin);
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false });
    for (const plugin of [ToolRuntime, NativeToolExecutor, AgentRegistry]) await ctx.plugin(plugin);
    await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 });
    if (start.delegation !== undefined) {
      const config = start.delegation;
      check(record(config) && Object.keys(config).length === 2 && config.preset === 'standard' && typeof config.team === 'boolean',
        'Invalid host delegation configuration');
      const { installTurnDelegation, createDelegationStateDirectory, removeDelegationStateDirectory } =
        await import('./features/dsh-turn-delegation.mjs');
      stateDirectory = await createDelegationStateDirectory(stateRoot);
      cleanupState = removeDelegationStateDirectory;
      adapter.delegation = await installTurnDelegation(ctx, config, stateDirectory, {
        port, check, maxChildRounds: limits.childRounds, maxChildBytes: limits.childBytes,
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
    const { agent, dispose } = await ctx.agents.create({
      sessionId: createHash('sha256').update(start.sessionId).digest('hex'),
      agentOptions: { provider: 'drawer', model: start.model ?? 'default' }, signal: port.signal,
      meta: { ...(adapter.delegation && { agentPreset: start.delegation.preset }), ...(adapter.changes && { cwd: adapter.changes.cwd }) },
      setup: async scope => {
        await adapter.delegation?.setup(scope);
        adapter.installTools(scope);
      },
    });
    adapter.rootId = agent.id;
    await adapter.delegation?.bindRoot(agent);
    const projection = await ctx.sessionProjections.register(historyProjection);
    const approved = bindApprovedContext(agent, projection, start.messages, adapter.delegation);
    adapter.contextSlots = approved.slots;
    ctx.on('session/event', (session, event) => {
      if (session !== agent.session || port.signal.aborted) return;
      try { adapter.observe(event); } catch (e) { port.fail(e); }
    });
    const cancel = () => agent.cancel({ kind: 'parent' }, { keepInbox: true });
    port.signal.addEventListener('abort', cancel, { once: true });
    try {
      port.signal.throwIfAborted();
      agent.followup(approved.followup);
      delete approved.followup;
      while (true) {
        await agent.whenIdle();
        port.signal.throwIfAborted();
        check(adapter.end === 'completed' && adapter.finalCommitted && !adapter.active, 'DSH did not commit a successful final response');
        if (!adapter.resumeSteering) break;
        agent.followup(approved.continuation());
      }
      await adapter.changes?.save(agent.session.id, port.signal).catch(() => {});
      return adapter.round;
    } finally {
      port.signal.removeEventListener('abort', cancel);
      if (adapter.delegation) await dispose();
    }
  } finally {
    try { await ctx.fiber.dispose(); }
    finally { if (stateDirectory) await cleanupState(stateDirectory); }
  }
}

// The optional host-only limits let tests exercise deadlines/limits without expensive calls.
// No limits, wallet inputs, tool implementations, or policies are read from environment variables.
export async function runTurnWorker(input, output, overrides, stateRoot) {
  const limits = { ...LIMITS, ...overrides };
  const port = new Port(output, limits.timeoutMs);
  const start = port.wait('start');
  const reader = readFrames(input, port, limits);
  const outputClosed = () => port.fail(new TurnError('Turn output closed'));
  output.on('error', outputClosed).on('close', outputClosed);
  if (output.destroyed || output.writableEnded) outputClosed();
  const deadline = setTimeout(() => port.fail(new TurnError('Turn time budget exceeded')), limits.timeoutMs);
  let terminal;
  try {
    const frame = await start;
    port.checkLive();
    const round = await drive(frame, port, limits, stateRoot);
    port.checkLive();
    check(!reader.hasPartial(), 'Unfinished frame at end of turn');
    terminal = { type: 'done', requestId: port.requestId, round };
  } catch (error) {
    port.fail(error);
    terminal = { type: 'error', requestId: port.requestId ?? '', error: port.signal.reason.message };
  } finally {
    reader.stop();
    clearTimeout(deadline);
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const validArgs = args.length === 0 || (args.length === 2 && args[0] === '--delegation-state' && args[1]);
  try { process.exitCode = validArgs && await runTurnWorker(process.stdin, process.stdout, undefined, args[1]) ? 0 : 1; }
  catch { process.exitCode = 1; } // The peer may have already closed stdout.
  finally { process.stdin.destroy(); }
}
