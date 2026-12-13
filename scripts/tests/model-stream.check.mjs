import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ModelEventProjection } from '../../src-tauri/harness-host/features/model-stream.mjs';
import { runTurnWorker } from '../../src-tauri/harness-host/turn-worker.mjs';

function stream() {
  const projection = new ModelEventProjection();
  let sequence = 0;
  const event = (type, payload, fields = {}) => ({ v: 2, taskId: 'task-one', attemptId: 'attempt-one', sequence: String(++sequence), type, payload, ...fields });
  return { projection, event, push: (type, payload, fields) => projection.consume(event(type, payload, fields)) };
}

test('incremental text, reasoning and tool arguments map to native DSH chunks; replay never repeats a delta', () => {
  const { projection, push, event } = stream();
  push('task.accepted', {});
  assert.deepEqual(push('block.start', { blockIndex: 0, kind: 'reasoning', choiceIndex: 0 }), [{ type: 'block-start', index: 0, blockType: 'reasoning' }]);
  assert.equal(push('text.delta', { blockIndex: 0, text: 'Checked' })[0].type, 'reasoning-delta');
  push('block.end', { blockIndex: 0 });
  push('block.start', { blockIndex: 1, kind: 'text', choiceIndex: 0 });
  const delta = event('text.delta', { blockIndex: 1, text: 'Hello' });
  assert.deepEqual(projection.consume(delta), [{ type: 'text-delta', index: 1, text: 'Hello' }]);
  assert.deepEqual(projection.consume(delta), []);
  assert.throws(() => projection.consume({ ...delta, payload: { ...delta.payload, text: 'forged' } }), /conflicting replay/);
  push('block.end', { blockIndex: 1 });
  push('block.start', { blockIndex: 2, kind: 'tool_call', choiceIndex: 0 });
  assert.deepEqual(push('tool_call.delta', { blockIndex: 2, argumentsDelta: '{"x":' }), []);
  assert.equal(push('tool_call.delta', { blockIndex: 2, id: 'call-one', name: 'save', argumentsDelta: '1}' })[0].argumentsDelta, '{"x":1}');
  assert.deepEqual(push('block.end', { blockIndex: 2 })[0].block, { type: 'tool-call', id: 'call-one', name: 'save', arguments: '{"x":1}' });
  push('usage', { usage: { prompt_tokens: 10, completion_tokens: 5 } });
  assert.deepEqual(push('model.finish', { choiceIndex: 0, finishReason: 'tool_calls' }), []);
  const result = { content: 'Hello', reasoning: 'Checked', toolCalls: [{ id: 'call-one', name: 'save', arguments: '{"x":1}' }] };
  push('task.completed', {});
  assert.equal(projection.seal(result), true);
  assert.deepEqual(projection.tailChunks, []);
  assert.throws(() => projection.seal({ ...result, content: 'Different' }), /final receipt differs/);
});

test('an authoritative final native result completes a matching streamed prefix without replaying that prefix', () => {
  const { projection, push } = stream();
  push('block.start', { blockIndex: 0, kind: 'text', choiceIndex: 0 });
  push('text.delta', { blockIndex: 0, text: 'Hel' });
  push('block.start', { blockIndex: 1, kind: 'tool_call', choiceIndex: 0 });
  push('tool_call.delta', { blockIndex: 1, id: 'call-one', name: 'save', argumentsDelta: '{"x":' });
  assert.equal(projection.seal({ content: 'Hello', toolCalls: [{ id: 'call-one', name: 'save', arguments: '{"x":1}' }] }), true);
  assert.deepEqual(projection.tailChunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), ['lo']);
  assert.deepEqual(projection.tailChunks.filter(chunk => chunk.type === 'tool-call-delta').map(chunk => chunk.argumentsDelta), ['1}']);
  const mismatch = stream();
  mismatch.push('block.start', { blockIndex: 0, kind: 'text', choiceIndex: 0 });
  mismatch.push('text.delta', { blockIndex: 0, text: 'Forged' });
  assert.throws(() => mismatch.projection.seal({ content: 'Hello', toolCalls: [] }), /final receipt differs/);
});

test('event gaps, task swaps, model-attempt swaps, invalid blocks and failed tasks fail closed', () => {
  for (const change of [
    event => ({ ...event, sequence: '3' }),
    event => ({ ...event, taskId: 'another-task' }),
    event => ({ ...event, attemptId: 'another-attempt' }),
    event => ({ ...event, payload: { blockIndex: 9, text: 'unknown' } }),
    event => ({ ...event, type: 'task.failed', payload: { code: 'upstream' } }),
  ]) {
    const { projection, push, event } = stream();
    push('block.start', { blockIndex: 0, kind: 'text', choiceIndex: 0 });
    assert.throws(() => projection.consume(change(event('text.delta', { blockIndex: 0, text: 'a' }))));
  }
});

test('a real DSH worker consumes streamed deltas but dispatches tools only after the final correlated native result', { timeout: 15_000 }, async t => {
  const input = new PassThrough(), output = new PassThrough();
  const packets = [];
  let text = '';
  output.on('data', chunk => {
    text += chunk.toString('utf8');
    for (;;) { const end = text.indexOf('\n'); if (end < 0) break; packets.push(JSON.parse(text.slice(0, end))); text = text.slice(end + 1); }
  });
  const done = runTurnWorker(input, output, { timeoutMs: 5000 });
  t.after(async () => { input.end(); await done; });
  const send = frame => input.write(JSON.stringify({ requestId: 'streamed-turn', ...frame }) + '\n');
  const wait = async type => {
    for (let attempt = 0; attempt < 300; attempt++) {
      const packet = packets.find(value => value.type === type);
      if (packet) return packet;
      assert(!packets.some(value => value.type === 'error'), JSON.stringify(packets));
      await delay(5);
    }
    assert.fail(`Missing ${type}`);
  };
  send({ type: 'start', sessionId: 'streamed-chat', messages: [{ role: 'user', content: 'Save the result' }], tools: [{ type: 'function', function: { name: 'save' } }] });
  await wait('provider');
  const { event } = stream();
  const emit = (type, payload) => send({ type: 'provider_event', round: 1, event: event(type, payload) });
  emit('task.accepted', {});
  emit('block.start', { blockIndex: 0, kind: 'text', choiceIndex: 0 });
  emit('text.delta', { blockIndex: 0, text: 'Working' });
  emit('block.end', { blockIndex: 0 });
  emit('block.start', { blockIndex: 1, kind: 'tool_call', choiceIndex: 0 });
  emit('tool_call.delta', { blockIndex: 1, id: 'save-one', name: 'save', argumentsDelta: '{}' });
  emit('block.end', { blockIndex: 1 });
  emit('model.finish', { choiceIndex: 0, finishReason: 'tool_calls' });
  emit('task.completed', {});
  await delay(25);
  assert.equal(packets.filter(value => value.type === 'tool').length, 0, 'delta or task completion cannot authorize a product effect');
  send({ type: 'result', round: 1, result: { content: 'Working', toolCalls: [{ id: 'save-one', name: 'save', arguments: '{}' }] } });
  await wait('tool');
  assert.equal(packets.filter(value => value.type === 'tool').length, 1);
  send({ type: 'tool_result', round: 1, callId: 'save-one', output: 'saved', isError: false });
  for (let attempt = 0; attempt < 300 && !packets.some(value => value.type === 'provider' && value.round === 2); attempt++) await delay(5);
  send({ type: 'result', round: 2, result: { content: 'Done', toolCalls: [] } });
  await wait('done');
  assert.equal(await done, true);
});
