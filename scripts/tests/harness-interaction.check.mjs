import assert from 'node:assert/strict';
import test from 'node:test';
import { handleInteraction } from '../../src-tauri/harness-host/features/interaction.mjs';

// No wallet, provider, UI responder stub, installed profile, nor live desktop session.
const env = { directory: 'isolated-test-profile' };
const call = frame => handleInteraction(frame, env);
const fields = [
  { id: 'size', question: '多大？', header: '尺寸', options: [{ label: '大' }, { label: '小', description: '容易收纳' }] },
  { id: 'finish', question: '表面效果？', multi_select: true, options: [{ label: '哑光' }, { label: '纹理' }] },
  { id: 'other', question: '其他约束？' },
];
const answers = [{ id: 'size', selected: ['小'] }, { id: 'finish', selected: ['纹理', '哑光'], custom: '防滑' }, { id: 'other', selected: [], custom: '可回收' }];
const open = async (conversationId, questions = fields) => {
  const owner = { conversationId, callId: 'same-call', messageId: 'same-message' };
  const { interactionId, ...display } = await call({ ...owner, operation: 'interaction_open', args: { questions } });
  return { owner: { ...owner, interactionId }, display };
};
const submit = (owner, a = answers) => call({ ...owner, operation: 'interaction_answer', answers: a });
const cancel = owner => call({ ...owner, operation: 'interaction_cancel' });

test('the installed legacy tool supplies the schema, normalized waterfall prompt and actual result', async () => {
  const schema = await call({ operation: 'interaction_schema', conversationId: 'schema' });
  assert.equal(schema.name, 'ask_user_question');
  assert.equal(schema.parameters.properties.questions.items.properties.multi_select.type, 'boolean');
  assert.equal(schema.parameters.properties.timeout, undefined);
  const { owner, display } = await open('normal');
  assert.equal(display.questions[1].multiSelect, true); // Only the legacy plugin performs this mapping.
  assert.equal(display.questions[1].multi_select, undefined);
  assert.deepEqual(display.questions[0], fields[0]);
  assert.ok(display.expiresAt > Date.now());
  await assert.rejects(open('normal'));
  assert.deepEqual(await submit(owner, answers.toReversed()), { answers });
  await assert.rejects(submit(owner));
  await assert.rejects(cancel(owner));
});

test('a ticket is bound to profile, conversation, message, call and one live instance; no reopening by id', async () => {
  const a = await open('a'), b = await open('b');
  for (const altered of [{ conversationId: 'b' }, { messageId: 'other' }, { callId: 'other' }, { interactionId: b.owner.interactionId }]) {
    await assert.rejects(submit({ ...a.owner, ...altered }));
    await assert.rejects(cancel({ ...a.owner, ...altered }));
  }
  await assert.rejects(handleInteraction({ ...a.owner, operation: 'interaction_cancel' }, { directory: 'other-profile' }));
  assert.deepEqual(await cancel(a.owner), { cancelled: true });
  await assert.rejects(submit(a.owner));
  const replacement = await open('a');
  assert.notEqual(replacement.owner.interactionId, a.owner.interactionId);
  await assert.rejects(cancel(a.owner));
  await cancel(replacement.owner);
  const claims = await Promise.allSettled([submit(b.owner), submit(b.owner), cancel(b.owner)]);
  assert.deepEqual(claims.map(c => c.status), ['fulfilled', 'rejected', 'rejected']);
});

test('rejects model-provided authority, answers, dispatch fields, oversized or ambiguous questions', async () => {
  const owner = { conversationId: 'invalid', callId: 'c', messageId: 'm' };
  for (const args of [{ questions: [] }, { questions: [...fields, ...fields] }, { questions: [fields[0], fields[0]] },
    { questions: [{ ...fields[0], options: [{ label: 'a' }, { label: 'a' }] }] }, { questions: [{ ...fields[0], question: 'x'.repeat(601) }] },
    { questions: [{ ...fields[0], intent: { kind: 'approval' } }] }, { questions: [{ ...fields[0], approved: true }] },
    { questions: fields, answers }, { questions: fields, timeout: 1 }, { questions: fields, operation: 'desktop_control' }]) {
    await assert.rejects(call({ ...owner, operation: 'interaction_open', args }));
  }
  await assert.rejects(call({ ...owner, operation: 'interaction_open', args: { questions: fields }, approved: true }));
  await assert.rejects(call({ ...owner, operation: 'interaction_approve' }));
  const { owner: ticket } = await open('invalid');
  const invalid = [answers.slice(1), [answers[1], answers[1], answers[2]], ...[
    { id: 'another', selected: ['小'] }, { id: 'size', selected: ['不存在'] }, { id: 'size', selected: ['小', '大'] },
    { id: 'size', selected: ['小', '小'] }, { id: 'size', selected: ['小'], custom: '是' }, { id: 'size', selected: [] },
    { id: 'size', selected: [], custom: ' ' }, { ...answers[0], approved: true },
  ].map(first => [first, ...answers.slice(1)])];
  for (const batch of invalid) await assert.rejects(submit(ticket, batch));
  assert.deepEqual(await cancel(ticket), { cancelled: true });
});

test('abandoned blocking waits expire without waiting for another IPC or emitting a late turn', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { owner } = await open('abandoned');
  t.mock.timers.tick(5 * 60_000 + 1);
  await assert.rejects(submit(owner));
  const fresh = await open('abandoned');
  await assert.rejects(submit(owner));
  await cancel(fresh.owner);
});

test('closing the host lifetime cancels the official waterfall and revokes the ticket immediately', async () => {
  const life = new AbortController();
  const owner = { conversationId: 'closing', callId: 'c', messageId: 'm' };
  const { interactionId } = await handleInteraction({ ...owner, operation: 'interaction_open', args: { questions: fields } }, { ...env, signal: life.signal });
  life.abort();
  await assert.rejects(submit({ ...owner, interactionId }));
  await assert.rejects(handleInteraction({ ...owner, operation: 'interaction_open', args: { questions: fields } }, { ...env, signal: life.signal }));
  const replacement = await open('closing'); await cancel(replacement.owner);
});

test('isolated JSON-lines feature host completes all four conversation-scoped operations', { timeout: 6_000 }, async t => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { fileURLToPath } = await import('node:url');
  const { createInterface } = await import('node:readline');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../src-tauri/harness-host/features-host.mjs', import.meta.url)), env.directory],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout }); const output = lines[Symbol.asyncIterator]();
  t.after(() => { lines.close(); if (child.exitCode === null) child.kill(); });
  let sequence = 0;
  const ipc = async (operation, data = {}) => {
    const id = String(++sequence);
    child.stdin.write(JSON.stringify({ id, conversationId: 'stdio', operation, ...data }) + '\n');
    const reply = JSON.parse((await output.next()).value);
    assert.equal(reply.id, id); assert.equal(reply.error, undefined); return reply.result;
  };
  assert.equal((await ipc('interaction_schema')).name, 'ask_user_question');
  const owner = { messageId: 'message', callId: 'call' };
  const first = await ipc('interaction_open', { ...owner, args: { questions: fields } });
  assert.deepEqual(await ipc('interaction_answer', { ...owner, interactionId: first.interactionId, answers }), { answers });
  const second = await ipc('interaction_open', { ...owner, args: { questions: fields } });
  assert.deepEqual(await ipc('interaction_cancel', { ...owner, interactionId: second.interactionId }), { cancelled: true });
  child.stdin.end(); assert.equal((await exited)[0], 0);
});
