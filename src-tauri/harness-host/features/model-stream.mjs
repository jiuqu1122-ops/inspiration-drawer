import { createHash } from 'node:crypto';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const check = (ok, message) => { if (!ok) throw new Error(`Invalid model event stream: ${message}`); };

/** A single durable task stream. Incremental display never authorizes tools before the native final receipt. */
export class ModelEventProjection {
  constructor({ deferTools = false } = {}) { this.deferTools = deferTools; }
  blocks = new Map();
  seen = new Map();
  sequence = 0n;
  sawEvents = false;
  sawModel = false;
  completed = false;
  finished = false;
  bytes = 0;
  consume(event) {
    check(record(event) && event.v === 2 && typeof event.taskId === 'string' && event.taskId.length <= 256
      && typeof event.attemptId === 'string' && event.attemptId.length <= 256
      && typeof event.sequence === 'string' && /^[1-9]\d{0,18}$/.test(event.sequence)
      && typeof event.type === 'string' && record(event.payload), 'envelope');
    const encoded = JSON.stringify(event);
    const digest = createHash('sha256').update(encoded).digest('hex');
    const sequence = BigInt(event.sequence);
    if (this.seen.has(event.sequence)) {
      check(this.seen.get(event.sequence) === digest, 'conflicting replay');
      return [];
    }
    check(sequence > this.sequence && (this.sequence === 0n || sequence === this.sequence + 1n), 'event gap or reordering');
    check(!this.completed && (this.taskId === undefined || this.taskId === event.taskId), 'task scope or terminal replay');
    this.taskId = event.taskId;
    this.sequence = sequence;
    this.seen.set(event.sequence, digest);
    this.bytes += Buffer.byteLength(encoded);
    check(this.bytes <= 64 * 1024 ** 2 && this.seen.size <= 200_000, 'event budget');
    this.sawEvents = true;
    const p = event.payload;
    if (['task.accepted', 'task.status'].includes(event.type)) return [];
    if (this.attemptId !== undefined) check(event.attemptId === this.attemptId, 'model attempt changed');
    if (event.type === 'task.completed') { this.completed = true; return []; }
    check(!['task.failed', 'task.cancelled'].includes(event.type), 'task did not complete');
    if (event.type === 'usage') { this.usage = p.usage; return []; }
    if (event.type === 'model.finish') {
      if (p.choiceIndex !== 0) return [];
      check(!this.finished, 'duplicate model finish');
      this.finished = true;
      return []; // Only the verified native result may seal the DSH model step.
    }
    check(['block.start', 'text.delta', 'tool_call.delta', 'block.end'].includes(event.type), 'unknown event type');
    check(Number.isSafeInteger(p.blockIndex) && p.blockIndex >= 0 && p.blockIndex < 4096, 'block index');
    if (event.type === 'block.start') {
      check(!this.finished && !this.blocks.has(p.blockIndex) && ['text', 'reasoning', 'refusal', 'tool_call'].includes(p.kind)
        && Number.isSafeInteger(p.choiceIndex) && p.choiceIndex >= 0, 'block start');
      const block = { kind: p.kind, choice: p.choiceIndex, text: '', id: '', name: '', closed: false };
      this.blocks.set(p.blockIndex, block);
      if (block.choice !== 0) return [];
      this.sawModel = true;
      this.attemptId ??= event.attemptId;
      check(this.attemptId === event.attemptId, 'model attempt changed');
      if (this.deferTools && block.kind === 'tool_call') return [];
      return [{ type: 'block-start', index: p.blockIndex, blockType: p.kind === 'tool_call' ? 'tool-call' : p.kind === 'refusal' ? 'text' : p.kind }];
    }
    const block = this.blocks.get(p.blockIndex);
    check(block && !block.closed, 'missing or closed block');
    if (block.choice !== 0) { if (event.type === 'block.end') block.closed = true; return []; }
    check(this.attemptId === event.attemptId && !this.finished, 'model attempt or finished block');
    if (event.type === 'text.delta') {
      check(block.kind !== 'tool_call' && typeof p.text === 'string', 'text delta');
      block.text += p.text;
      return [{ type: block.kind === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: p.blockIndex, text: p.text }];
    }
    if (event.type === 'tool_call.delta') {
      check(block.kind === 'tool_call' && typeof p.argumentsDelta === 'string'
        && (p.id === undefined || typeof p.id === 'string') && (p.name === undefined || typeof p.name === 'string'), 'tool delta');
      if (p.id !== undefined) { check(!block.id || p.id.startsWith(block.id), 'tool identity changed'); block.id = p.id; }
      if (p.name !== undefined) { check(!block.name || p.name.startsWith(block.name), 'tool name changed'); block.name = p.name; }
      block.text += p.argumentsDelta;
      check(Buffer.byteLength(block.text) <= 512 * 1024, 'tool argument budget');
      if (this.deferTools || !block.id) return []; // Some providers disclose the identity after the first argument fragment.
      const delta = block.text.slice(block.sentArgumentsLength ?? 0);
      block.sentArgumentsLength = block.text.length;
      return [{ type: 'tool-call-delta', index: p.blockIndex, id: block.id, ...(block.name && { name: block.name }), argumentsDelta: delta }];
    }
    block.closed = true;
    if (block.kind === 'tool_call') check(block.id && block.name, 'incomplete tool identity');
    if (this.deferTools && block.kind === 'tool_call') return [];
    const value = block.kind === 'tool_call'
      ? { type: 'tool-call', id: block.id, name: block.name, arguments: block.text }
      : { type: block.kind === 'reasoning' ? 'reasoning' : 'text', text: block.text };
    return [{ type: 'block-end', index: p.blockIndex, block: value }];
  }
  seal(result) {
    if (!this.sawEvents) return false;
    if (!this.sawModel) return false;
    const blocks = [...this.blocks.values()].filter(block => block.choice === 0);
    const text = blocks.filter(block => block.kind === 'text' || block.kind === 'refusal').map(block => block.text).join('');
    const reasoning = blocks.filter(block => block.kind === 'reasoning').map(block => block.text).join('');
    const calls = blocks.filter(block => block.kind === 'tool_call').map(block => ({ id: block.id, name: block.name, arguments: block.text }));
    check(typeof result.content === 'string' && result.content.startsWith(text) && (result.reasoning ?? '').startsWith(reasoning)
      && calls.length <= result.toolCalls.length, 'final receipt differs from streamed content');
    this.tailChunks = [];
    let nextIndex = Math.max(-1, ...this.blocks.keys()) + 1;
    const close = (index, block) => {
      if (block.closed) return;
      block.closed = true;
      this.tailChunks.push({ type: 'block-end', index, block: block.kind === 'tool_call'
        ? { type: 'tool-call', id: block.id, name: block.name, arguments: block.text }
        : { type: block.kind === 'reasoning' ? 'reasoning' : 'text', text: block.text } });
    };
    const fillText = (kind, prefix, full) => {
      const delta = full.slice(prefix.length);
      let entry = [...this.blocks].reverse().find(([, block]) => block.choice === 0 && !block.closed && block.kind === kind);
      if (!entry && delta) {
        entry = [nextIndex++, { kind, choice: 0, text: '', closed: false }];
        this.blocks.set(...entry);
        this.tailChunks.push({ type: 'block-start', index: entry[0], blockType: kind });
      }
      if (entry) {
        const [index, block] = entry;
        if (delta) this.tailChunks.push({ type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta', index, text: delta });
        block.text += delta;
        close(index, block);
      }
    };
    fillText('reasoning', reasoning, result.reasoning ?? '');
    fillText('text', text, result.content);
    let entries = [...this.blocks].filter(([, block]) => block.choice === 0 && block.kind === 'tool_call');
    if (this.deferTools) {
      // SSE block indices follow arrival order. The final receipt follows the
      // provider's tool indices. Only a matching ID can reorder an entry; an
      // unfinished ID may still match its original ordinal by prefix below.
      const positions = new Map(result.toolCalls.map((call, ordinal) => [call.id, ordinal]));
      const ordered = [];
      for (const [ordinal, entry] of entries.entries()) {
        const position = positions.get(entry[1].id) ?? ordinal;
        check(!ordered[position], 'conflicting streamed tool identity');
        ordered[position] = entry;
      }
      entries = ordered;
    }
    for (const [ordinal, final] of result.toolCalls.entries()) {
      let entry = entries[ordinal];
      if (!entry) {
        entry = [nextIndex++, { kind: 'tool_call', choice: 0, id: '', name: '', text: '', closed: false }];
        this.blocks.set(...entry);
      }
      const [index, block] = entry;
      check(final.id.startsWith(block.id) && final.name.startsWith(block.name) && final.arguments.startsWith(block.text)
        && (!block.closed || (final.id === block.id && final.name === block.name && final.arguments === block.text)), 'final receipt differs from streamed tool');
      if (this.deferTools || !entries[ordinal]) {
        this.tailChunks.push({ type: 'block-start', index, blockType: 'tool-call' });
        block.closed = false;
      }
      if (!block.closed) {
        this.tailChunks.push({ type: 'tool-call-delta', index, id: final.id, name: final.name,
          argumentsDelta: final.arguments.slice(block.sentArgumentsLength ?? 0) });
        block.id = final.id; block.name = final.name; block.text = final.arguments;
        close(index, block);
      }
    }
    for (const [index, block] of this.blocks) if (block.choice === 0) close(index, block);
    return true;
  }
}
