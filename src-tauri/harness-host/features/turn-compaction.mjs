/* global AbortController */
// A private, in-memory DSH surface. Nothing here can append to the live turn,
// grant a tool, or send model input. Rust owns the original transcript and
// independently verifies every proposed cut and pruned tool result.
import { Context } from '@deepseek-ai/cordis';
import LlmRuntime, { LlmAdapter, createUserMessage, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm';
import SessionStore from '@deepseek-ai/dsh-session-store';
import PersistedSessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner';
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic';

const text = value => [{ type: 'text', text: value }];
const append = { surfaceOp: 'append' };
const source = { kind: 'drawer-compaction' };
class NoCheckpoint extends Error {}

function replay(session, messages, route) {
  const pending = new Set();
  const results = new Map();
  let step = 0;
  for (const [index, row] of messages.entries()) {
    if (row.role === 'tool') {
      if (!pending.delete(row.tool_call_id) || typeof row.content !== 'string') throw new Error('Unpaired tool result');
      const message = createToolResultMessage({ callId: row.tool_call_id, content: text(row.content), isError: false });
      results.set(session.append('tool/result', { turn: 1, step, message }, append).seq, index);
      if (!pending.size) session.append('step/end', { turn: 1, step });
      continue;
    }
    if (pending.size) throw new Error('Missing tool result');
    if (row.role === 'user' && typeof row.content === 'string') {
      session.append('user/message', createUserMessage({ source, content: text(row.content) }), append);
      continue;
    }
    if (row.role !== 'assistant' || typeof (row.content ?? '') !== 'string') throw new Error('Unsupported compaction message');
    session.append('step/start', { turn: 1, step: ++step });
    const content = row.content ? text(row.content) : [];
    for (const call of row.tool_calls ?? []) {
      if (!call.id || pending.has(call.id) || !call.function?.name || typeof call.function.arguments !== 'string') {
        throw new Error('Invalid tool call');
      }
      pending.add(call.id);
      content.push({ type: 'tool-call', id: call.id, name: call.function.name, arguments: call.function.arguments });
    }
    if (!content.length) throw new Error('Empty assistant message');
    const message = createAssistantMessage({ source: route, content });
    session.append('assistant/message', { turn: 1, step, message, stream: [] }, append);
    if (!pending.size) session.append('step/end', { turn: 1, step });
  }
  if (pending.size) throw new Error('Missing tool result');
  // DSH keeps at least the final node even on overflow. Rust holds the
  // protected latest batch outside this region. The empty node represents it
  // and must never be counted as a row available to the summary adapter.
  session.append('user/message', createUserMessage({ source, content: [] }), append);
  return results;
}

export async function compactTurn({ messages, contextWindow, reserve, forced, model, signal = new AbortController().signal, summarize }) {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(contextWindow) || !Number.isSafeInteger(reserve) || reserve < 0
    || reserve >= contextWindow || !Array.isArray(messages) || !messages.length) return null;

  const route = { provider: 'drawer', model };
  const pruned = [];
  let attempted = false;
  let committed;
  class CapacityAdapter extends LlmAdapter {
    resolveModel(provider, id) { return { provider, id, name: id, context: { contextWindow } }; }
  }
  class TurnCompaction extends BasicCompactionEngine {
    async summarize(input) {
      const consumed = input.messages.length;
      if (attempted || !consumed || consumed > messages.length || messages[consumed]?.role === 'tool') {
        throw new Error('Invalid compaction prefix');
      }
      // DSH protects tool pairs, but can retain the answer without its
      // question. Never ask Rust to summarize half a dialogue exchange.
      const retained = messages[consumed];
      if (messages[consumed - 1].role === 'user' && retained?.role === 'assistant' && !retained.tool_calls?.length) {
        throw new NoCheckpoint('Split question and answer');
      }
      attempted = true;
      const prefix = pruned.filter(row => row.index < consumed);
      const summary = await summarize(prefix.length ? { consumed, pruned: prefix } : { consumed });
      signal.throwIfAborted();
      if (typeof summary !== 'string' || !summary.trim()) throw new NoCheckpoint('No compaction summary');
      return { ...route, summary: text(summary) };
    }

    async compactRegion(...args) {
      const result = await super.compactRegion(...args);
      // A valid reduction can still be above the soft threshold. Use the
      // committed checkpoint even when DSH reports no more passes available.
      committed = { consumed: result.shadowedSeqs.length, summary: result.summary[0].text };
      return result;
    }
  }

  const ctx = new Context();
  let data, detach;
  try {
    for (const service of [LlmRuntime, SessionStore, PersistedSessionData, SessionProjection, TokenMeter, ToolResultPruner]) {
      await ctx.plugin(service);
    }
    // This is only a slice of the model window. Scale the standard 65,536
    // headroom down to at most 20% of its usable size for smaller regions.
    const headroomTokens = Math.min(65_536, Math.floor((contextWindow - reserve) / 5));
    await ctx.plugin(TurnCompaction, { auto: false, compactionRetries: 0, headroomTokens, maxTokens: Math.max(1, headroomTokens) });
    ctx.llm.registerAdapter([route.provider], new CapacityAdapter());
    data = await ctx.sessionData.create('compaction');
    const session = ctx.sessions.prepare(data, { mode: 'create' });
    detach = ctx.sessions.enter(session);
    ctx.sessions.announce(session);
    session.append('turn/start', { turn: 1 });
    session.append('request/header', { header: { config: { ...route, ...(reserve && { maxTokens: reserve }) } }, reason: 'initial' });
    const results = replay(session, messages, route);
    ctx.on('session/event', (_, event) => {
      if (event.type !== 'tool/result' || event.surfaceOp?.op !== 'replace') return;
      const index = results.get(event.surfaceOp.startSeq);
      if (index !== undefined) pruned.push({ index, content: event.data.message.content[0].text });
    });
    signal.throwIfAborted();
    try {
      await ctx.compaction.compactIfNeeded({ session, options: route }, forced ? 'context-overflow' : 'pressure', signal);
    } catch (error) {
      signal.throwIfAborted();
      // An unusable summary must not undo a successful model-free reduction.
      if (!committed && !pruned.length && !(error instanceof NoCheckpoint)
        && !error?.message?.startsWith('summary is not smaller than the shadowed content')) throw error;
    }
    signal.throwIfAborted();
    return committed ?? (pruned.length ? { pruned } : null);
  } finally {
    detach?.();
    try { await data?.close(); } finally { await ctx.fiber.dispose(); }
  }
}
