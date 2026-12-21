import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { callMcp, mcpError, mcpErrorPayload, preflightMcp, probeMcp } from '../../src-tauri/harness-host/features/mcp-diagnostics.mjs';

const keyshotReads = ['mcp__keyshot__keyshot_status', 'mcp__keyshot__get_scene_info'];
async function failedDispatch(name, code, detail, { presetKeyshot = true, args = {}, abort = false } = {}) {
  const controller = new AbortController();
  let calls = 0;
  const tool = { name, execute() {
    calls++;
    if (abort) controller.abort();
    throw Object.assign(new Error(detail), { code });
  } };
  const payload = await callMcp(tool, args, controller.signal, { presetKeyshot })
    .then(() => assert.fail('expected a failed tool call'), mcpErrorPayload);
  assert.equal(calls, 1);
  return payload;
}

test('KeyShot accept 10013 takes precedence over the subsequent timeout, refusal and generic launch advice', async () => {
  const detail = '[WinError 10061] timed out. KEYSHOT_BRIDGE_ACCEPT_ERROR: 10013 Pont KeyShot introuvable. token=private';
  for (const [name, code] of [[keyshotReads[0], 'MCP_READ_FAILED'], ['mcp__keyshot__render', 'MCP_TOOL_ERROR']]) {
    const payload = await failedDispatch(name, 'MCP_TOOL_ERROR', detail);
    assert.equal(payload.code, code);
    assert.equal(payload.outcome, undefined);
    assert.match(payload.error, /accept\(\).*WinError 10013.*访问被拒绝.*尚未确定限制来源/);
    assert.doesNotMatch(payload.error, /10061|超时|MCP start|private|token|OUTCOME_UNKNOWN/);
  }
});

test('only preset KeyShot status and scene queries with empty arguments report read failures', async () => {
  for (const name of keyshotReads) {
    for (const [code, detail] of [
      ['MCP_TIMEOUT', 'REQUEST_TIMEOUT'], ['MCP_TIMED_OUT', 'deadline'], ['MCP_CONNECTION_CLOSED', 'closed'],
      ['MCP_TOOL_ERROR', 'timed out (delai)'], ['MCP_TOOL_ERROR', '[WinError 10061]'],
    ]) {
      const payload = await failedDispatch(name, code, detail + ' token=private');
      assert.equal(payload.code, 'MCP_READ_FAILED');
      assert.equal(payload.outcome, undefined);
      assert.match(payload.error, /^MCP_READ_FAILED: /);
      assert.ok(payload.error.includes(code));
      assert.doesNotMatch(payload.error, /NATIVE_EXECUTION_OUTCOME_UNKNOWN|private|token/);
    }
    const unsent = await failedDispatch(name, 'MCP_SERVER_UNAVAILABLE', 'unavailable');
    assert.equal(unsent.code, 'MCP_SERVER_UNAVAILABLE');
    assert.equal(unsent.outcome, 'not_dispatched');
  }
});

test('timeouts remain unknown for lookalikes, mutations, extra arguments, cancellation and unrelated MCP servers', async () => {
  for (const [name, options] of [
    ...keyshotReads.map(name => [name, { presetKeyshot: false }]),
    ...keyshotReads.map(name => [name, { args: { id: 1 } }]),
    [keyshotReads[0], { args: [] }], [keyshotReads[1], { args: null }], [keyshotReads[0], { abort: true }],
    ['mcp__keyshot__get_scene_info_copy', {}], ['mcp__keyshot__render', {}],
    ['mcp__blender__get_scene_info', {}], ['mcp__other__keyshot_status', {}],
  ]) {
    const payload = await failedDispatch(name, 'MCP_TIMEOUT', 'REQUEST_TIMEOUT', options);
    assert.equal(payload.code, 'MCP_TIMEOUT');
    assert.equal(payload.outcome, 'unknown');
    assert.match(payload.error, /^NATIVE_EXECUTION_OUTCOME_UNKNOWN: MCP_TIMEOUT:/);
    if (!name.startsWith('mcp__keyshot__')) assert.ok(payload.error.endsWith('REQUEST_TIMEOUT'));
  }
});

test('a responsive long render stays on one job through short waits without adding model calls', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const calls = [];
  const job_id = 'ac5bd123';
  const signal = new AbortController().signal;
  const tool = { name: 'mcp__keyshot__wait_for_render', async execute(args) {
    calls.push(args);
    now += args.timeout_s * 1000;
    const text = JSON.stringify({ job_id, etat: now >= 150_000 ? 'termine' : 'en_cours' });
    return { content: [{ type: 'text', text }], structuredContent: { result: text } };
  } };
  const result = await callMcp(tool, { job_id }, signal, { presetKeyshot: true });
  assert.equal(JSON.parse(result.content[0].text).etat, 'termine');
  assert.equal(calls.length, 10);
  for (const args of calls) assert.deepEqual(args, { job_id, timeout_s: 15 });
  now = 0;
  const limited = await callMcp(tool, { job_id, timeout_s: 21 }, signal, { presetKeyshot: true });
  const job = JSON.parse(limited.content[0].text);
  assert.equal(now, 21_000);
  assert.equal(job.job_id, job_id);
  assert.equal(job.etat, 'en_cours');
  assert.match(job.nextAction, /同一个 job_id/);
});

test('only verified render reads can resume after a dropped wait, with no render replay', async () => {
  const args = { job_id: 'ac5bd123' };
  for (const op of ['wait_for_render', 'render_status']) {
    const name = 'mcp__keyshot__' + op;
    const failure = await failedDispatch(name, 'MCP_TIMEOUT', 'REQUEST_TIMEOUT token=unknown', { args });
    assert.equal(failure.code, 'MCP_READ_FAILED');
    assert.equal(failure.outcome, undefined);
    assert.match(failure.error, /render_status.*ac5bd123.*不要再次提交/);
    assert.doesNotMatch(failure.error, /token|OUTCOME_UNKNOWN/);
    for (const options of [{ args, presetKeyshot: false }, { args: { ...args, write: true } }]) {
      assert.equal((await failedDispatch(name, 'MCP_TIMEOUT', 'timeout', options)).outcome, 'unknown');
    }
  }
});

test('a cancelled wait or a different job cannot continue the loop', async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    let calls = 0;
    const tool = { name: 'mcp__keyshot__wait_for_render', async execute({ job_id }) {
      calls++;
      if (cancel) controller.abort();
      const text = JSON.stringify({ job_id: cancel ? job_id : 'aaaaaaaa', etat: 'en_cours' });
      return { content: [{ type: 'text', text }] };
    } };
    await assert.rejects(callMcp(tool, { job_id: 'ac5bd123' }, controller.signal, { presetKeyshot: true }));
    assert.equal(calls, 1);
  }
});

test('preset KeyShot writes stay unknown when the wrapper reports an interrupted bridge', async () => {
  for (const detail of ['timed out (delai)', 'Connexion au pont KeyShot perdue pendant render',
    'KEYSHOT_FILES_TIMEOUT', 'KEYSHOT_FILES_LOST', 'KEYSHOT_FILES_PROTOCOL']) {
    const payload = await failedDispatch('mcp__keyshot__render', 'MCP_TOOL_ERROR', detail);
    assert.equal(payload.code, 'MCP_CONNECTION_CLOSED');
    assert.equal(payload.outcome, 'unknown');
    assert.match(payload.error, /^NATIVE_EXECUTION_OUTCOME_UNKNOWN:/);
    const other = await failedDispatch('mcp__other__render', 'MCP_TOOL_ERROR', detail);
    assert.deepEqual(other, { code: 'MCP_TOOL_ERROR', error: 'MCP_TOOL_ERROR: ' + detail });
  }
});

test('an unclaimed file request can be withdrawn, while a lost read receipt goes back to the model', async () => {
  const expired = await failedDispatch('mcp__keyshot__render', 'MCP_TOOL_ERROR', 'KEYSHOT_FILES_EXPIRED');
  assert.equal(expired.code, 'MCP_TOOL_ERROR');
  assert.match(expired.error, /已撤回/);
  for (const read of keyshotReads) {
    const result = await failedDispatch(read, 'MCP_TOOL_ERROR', 'KEYSHOT_FILES_TIMEOUT token=hidden');
    assert.equal(result.code, 'MCP_READ_FAILED');
    assert.match(result.error, /文件通信超时/);
    assert.doesNotMatch(result.error, /token|hidden|OUTCOME_UNKNOWN/);
  }
});

test('KeyShot bridge errors explain MCP start without treating an uncertain transport as a refusal', async () => {
  for (const code of ['MCP_TOOL_ERROR', 'MCP_TIMED_OUT']) {
    const tool = { name: 'mcp__keyshot__keyshot_status', execute() { throw Object.assign(new Error('Pont KeyShot introuvable'), { code }); } };
    await assert.rejects(callMcp(tool, {}, new AbortController().signal),
      code === 'MCP_TOOL_ERROR' ? /未找到 KeyShot 连接.*MCP start/ : /NATIVE_EXECUTION_OUTCOME_UNKNOWN/);
  }
});

test('KeyShot diagnoses the bridge failure before the bundled server’s generic MCP start suffix', async () => {
  const suffix = ' Pont KeyShot introuvable. Ouvrez KeyShot, puis Window > Scripting Console > Scripts > MCP start > Run';
  const secret = 'ab'.repeat(32);
  for (const [detail, expected] of [
    ['Le pont KeyShot ne répond pas sur le port 9999 ([WinError 10061] 由于目标计算机积极拒绝，无法连接。).' + suffix, /服务已响应.*桥接端口拒绝连接.*WinError 10061/],
    ['Le pont KeyShot ne répond pas sur le port 9999 (timed out).' + suffix, /服务已响应.*桥接通信超时/],
    ['Le pont KeyShot ne répond pas sur le port 9999 ([WinError 10060] timeout).' + suffix, /桥接通信超时/],
    ['Le pont KeyShot ne répond pas sur le port 9999 (unreachable).' + suffix, /无法连接已登记的桥接端口/],
    ["KeyShot (pid 42) n'est plus ouvert : la fiche du pont est périmée." + suffix, /实例已失效/],
    ["KeyShot n'a pas répondu en 60 s à status (delai)", /服务已响应.*桥接通信超时/],
    ['Connexion au pont KeyShot perdue pendant status (reset).', /桥接连接中断/],
    ['un autre client est déjà connecté au pont KeyShot (client_deja_connecte)', /另一个客户端占用/],
    ['KeyShot est occupé (occupe)', /正在处理其他任务/],
    ['jeton absent ou invalide (voir pont-actif.json) (jeton)', /身份验证失败/],
    ['Authorization: Bearer sensitive', /已隐藏/],
    ['Erreur de connexion', /已隐藏/],
    ['X'.repeat(3950), /已隐藏/],
  ]) {
    let calls = 0;
    const tool = { name: 'mcp__keyshot__keyshot_status', execute() {
      calls++;
      throw Object.assign(new Error('Error executing tool keyshot_status: ' + detail + ' ' + secret), { code: 'MCP_TOOL_ERROR' });
    } };
    await assert.rejects(callMcp(tool, {}, new AbortController().signal), error => {
      const payload = mcpErrorPayload(error);
      assert.equal(payload.code, 'MCP_TOOL_ERROR');
      assert.equal(payload.outcome, undefined);
      assert.match(payload.error, expected);
      assert.doesNotMatch(payload.error, /MCP start|NATIVE_EXECUTION_OUTCOME_UNKNOWN|sensitive|9999/);
      assert(!JSON.stringify(payload).includes(secret));
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('KeyShot SDK transport failures preserve uncertainty and unsent requests without exposing connection details', async () => {
  for (const [code, outcome, expected] of [
    ['MCP_TIMEOUT', 'unknown', /请求超时/],
    ['MCP_CONNECTION_CLOSED', 'unknown', /连接已中断/],
    ['MCP_SERVER_UNAVAILABLE', 'not_dispatched', /尚未派发/],
    ['MCP_REQUEST_FAILED', 'unknown', /已隐藏/],
  ]) {
    let calls = 0;
    const tool = { name: 'mcp__keyshot__render', execute() {
      calls++;
      throw new Error('REQUEST_TIMEOUT Pont KeyShot introuvable token=private-credential', { cause: { code } });
    } };
    await assert.rejects(callMcp(tool, {}, new AbortController().signal), error => {
      const payload = mcpErrorPayload(error);
      assert.equal(payload.code, code);
      assert.equal(payload.outcome, outcome);
      assert.match(payload.error, expected);
      assert.equal(payload.error.startsWith('NATIVE_EXECUTION_OUTCOME_UNKNOWN:'), outcome === 'unknown');
      assert.doesNotMatch(payload.error, /MCP start|服务已响应|private-credential/);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('KeyShot diagnostics leave ordinary parameter errors and unrelated servers alone', async () => {
  for (const [name, detail] of [
    ['mcp__keyshot__keyshot_status', 'paused doit être true ou false (parametres)'],
    ['mcp__other__status', '[WinError 10061] Pont KeyShot introuvable'],
  ]) {
    const tool = { name, execute() { throw Object.assign(new Error(detail), { code: 'MCP_TOOL_ERROR' }); } };
    await assert.rejects(callMcp(tool, {}, new AbortController().signal), error => error.message === 'MCP_TOOL_ERROR: ' + detail);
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
