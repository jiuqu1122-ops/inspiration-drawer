import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { callMcp, mcpError, mcpErrorPayload, preflightMcp, probeMcp } from '../../src-tauri/harness-host/features/mcp-diagnostics.mjs';

test('KeyShot bridge errors explain MCP start without treating an uncertain transport as a refusal', async () => {
  for (const code of ['MCP_TOOL_ERROR', 'MCP_TIMED_OUT']) {
    const tool = { name: 'mcp__keyshot__keyshot_status', execute() { throw Object.assign(new Error('Pont KeyShot introuvable'), { code }); } };
    await assert.rejects(callMcp(tool, {}, new AbortController().signal),
      code === 'MCP_TOOL_ERROR' ? /未找到 KeyShot 连接.*MCP start/ : /NATIVE_EXECUTION_OUTCOME_UNKNOWN/);
  }
});

test('stdio preflight reads cwd and executable candidates without starting the configured program or printing secrets', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-preflight-'));
  t.after(() => rm(root, { recursive: true }));
  await mkdir(join(root, 'bin'));
  await writeFile(join(root, 'bin', 'fixture.cmd'), 'DO NOT EXECUTE');
  const entry = { transport: 'stdio', command: 'fixture', cwd: root, args: ['private-argument'], env: { PATH: join(root, 'bin'), PRIVATE_KEY: 'private-secret' } };
  assert.equal(await preflightMcp(entry, { platform: 'win32', env: { PATHEXT: '.CMD' } }), undefined);
  const missing = await preflightMcp({ ...entry, command: 'missing-command' }, { platform: 'win32', env: {} });
  assert.equal(missing.code, 'MCP_COMMAND_NOT_FOUND');
  assert(!JSON.stringify(missing).includes('private-'));
  assert.equal((await preflightMcp({ ...entry, cwd: join(root, 'missing') })).code, 'MCP_CWD_NOT_FOUND');
  assert.equal((await preflightMcp({ ...entry, cwd: join(root, 'bin', 'fixture.cmd') })).code, 'MCP_CWD_INVALID');
});

test('read-only probe uses the replacement manager and retries reload cancellation exactly once', async () => {
  let calls = 0, barriers = 0, manager = 1;
  const result = await probeMcp({ name: 'fixture', settled: async () => { barriers++; },
    getManager: () => ({ probe: async () => { calls++; return manager === 1
      ? { ok: false, stage: 'connect', message: 'probe aborted', closeConfirmed: true }
      : { ok: true, toolNames: ['read_marker'] }; } }), pause: async () => { manager++; } });
  assert.equal(result.ok, true); assert.equal(result.attempts, 2);
  assert.equal(calls, 2); assert.equal(barriers, 2);
});

test('a real probe failure or unconfirmed cleanup is never automatically replayed', async () => {
  for (const result of [{ ok: false, stage: 'connect', message: 'Connection closed' },
    { ok: false, stage: 'connect', message: 'probe aborted', closeConfirmed: false }]) {
    let count = 0;
    const actual = await probeMcp({ name: 'fixture', getManager: () => ({ probe: async () => { count++; return result; } }) });
    assert.equal(count, 1); assert.equal(actual.attempts, 1); assert.equal(actual.ok, false);
  }
});

test('MCP tool dispatch follows the SDK deadline, preserves machine failures and never retries', async () => {
  const controller = new AbortController();
  for (const code of ['MCP_TIMEOUT', 'MCP_CONNECTION_CLOSED', 'MCP_INVALID_RESULT']) {
    let count = 0;
    const tool = { execute: async (_args, { signal }) => {
      count++; assert.equal(signal, controller.signal);
      throw Object.assign(new Error('redacted SDK diagnostic'), { code });
    } };
    await assert.rejects(callMcp(tool, {}, controller.signal), error => {
      assert.equal(error.code, code); assert.equal(error.outcome, 'unknown');
      assert.match(error.message, /^NATIVE_EXECUTION_OUTCOME_UNKNOWN:/);
      assert.equal(mcpErrorPayload(error).code, code); return true;
    });
    assert.equal(count, 1);
  }
  const unsent = mcpError(Object.assign(new Error('server disconnected'), { code: 'MCP_SERVER_UNAVAILABLE' }), { dispatched: true });
  assert.equal(unsent.outcome, 'not_dispatched'); assert(!unsent.message.includes('OUTCOME_UNKNOWN'));
});

test('pre-cancelled tools are not dispatched and in-flight cancellation remains unknown', async () => {
  const cancelled = new AbortController(); cancelled.abort();
  let calls = 0;
  await assert.rejects(callMcp({ execute: async () => { calls++; } }, {}, cancelled.signal));
  assert.equal(calls, 0);
  const running = new AbortController();
  await assert.rejects(callMcp({ execute: async () => { running.abort(new Error('stopped')); throw running.signal.reason; } }, {}, running.signal),
    error => error.outcome === 'unknown' && error.code === 'MCP_CANCELLED');
});

const blenderName = 'mcp__blender__generate_3d';
const blenderConnection = "Error generating model: Could not connect to Blender at localhost:9876. Make sure Blender is open and the addon's server is started (3D Viewport sidebar → MCP for Blender → Connect to MCP server).";
const blenderInput = 'Error: give exactly one of prompt or image.';
const blenderReply = text => ({ content: [{ type: 'text', text }], structuredContent: { result: text } });

test('Blender generation refusals returned as successful MCP data become tool errors without resubmission', async () => {
  for (const [text, reason] of [[blenderConnection, /localhost:9876/], [blenderInput, /prompt.*image/]]) {
    for (const flags of [{}, { isError: false }]) {
      let calls = 0;
      const tool = { name: blenderName, execute: async () => { calls++; return { ...blenderReply(text), ...flags }; } };
      await assert.rejects(callMcp(tool, {}, new AbortController().signal), error => {
        const payload = mcpErrorPayload(error);
        assert.equal(payload.code, 'MCP_TOOL_ERROR');
        assert.equal(payload.outcome, undefined);
        assert.match(payload.error, reason);
        assert.match(payload.error, /blender_environment/);
        assert.match(payload.error, /不要重发/);
        return true;
      });
      assert.equal(calls, 1);
    }
  }
});

test('only matching Blender generation error receipts are reclassified, preserving other results and transport uncertainty', async () => {
  const known = blenderReply(blenderConnection);
  for (const [name, receipt] of [
    ['mcp__other__generate_3d', known], ['mcp__blender__get_scene_info', known],
    [blenderName, blenderReply('Created model with receipt 42')],
    [blenderName, blenderReply('Error generating model: Waiting for task status')],
    [blenderName, { content: known.content }],
    [blenderName, { structuredContent: known.structuredContent }],
    [blenderName, { ...known, content: blenderReply(blenderInput).content }],
    [blenderName, { ...known, content: [...known.content, { type: 'text', text: 'Task started' }] }],
    [blenderName, { ...known, structuredContent: { ...known.structuredContent, task_id: 'running' } }],
  ]) {
    assert.equal(await callMcp({ name, execute: async () => receipt }, {}, new AbortController().signal), receipt);
  }
  let calls = 0;
  const lost = { name: blenderName, execute: async () => {
    calls++;
    throw Object.assign(new Error(blenderConnection), { code: 'MCP_CONNECTION_CLOSED' });
  } };
  await assert.rejects(callMcp(lost, {}, new AbortController().signal), error =>
    error.code === 'MCP_CONNECTION_CLOSED' && error.outcome === 'unknown');
  assert.equal(calls, 1);
});
