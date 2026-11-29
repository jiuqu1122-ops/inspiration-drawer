import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { runProjectSsh } from '../../src-tauri/harness-host/features/project-ssh.mjs';

const closed = { exitCode: 255, stderr: 'debug1: Connection established.\nkex_exchange_identification: Connection closed by remote host\n' };
const addressed = { exitCode: 0, stdout: 'hostname ssh.example\naddressfamily inet\nport 2222\n' };
const candidates = { exitCode: 0, stdout: '2001:db8::10\r\n192.0.2.11\r\n192.0.2.11\r\n192.0.2.12\r\n' };

function fixture(results, overrides = {}) {
  const scripts = [];
  const run = runProjectSsh({
    options: { host: 'example-vps', user: 'operator', port: 2222, identityFile: "keys/user's key", knownHostsFile: 'keys/known hosts' },
    command: "printf '%s\\n' hello", signal: new AbortController().signal, timeoutMs: 10000,
    execute: async (script, timeout) => {
      assert.ok(timeout > 0 && timeout <= 10000);
      scripts.push(script);
      assert.ok(results.length, 'unexpected extra command');
      return results.shift();
    },
    ...overrides,
  });
  return { run, scripts };
}

test('uses existing host verification and executes a successful SSH command once', async () => {
  const { run, scripts } = fixture([{ exitCode: 0, stdout: 'hello\n' }]);
  const result = await run;
  assert.deepEqual(result.ssh, { attempts: 1, route: 'system' });
  assert.equal(scripts.length, 1);
  assert.match(scripts[0], /StrictHostKeyChecking=yes/);
  assert.match(scripts[0], /keys\/user''s key/);
  assert.match(scripts[0], /'--' 'example-vps' 'printf ''%s\\n'' hello'/);
});

test('tries a compatible physical address after a confirmed pre-authentication disconnect', async () => {
  const { run, scripts } = fixture([closed, addressed, candidates, { exitCode: 0, stdout: 'remote output', stderr: 'debug1: Authenticated to ssh.example' }]);
  const result = await run;
  assert.deepEqual(result.ssh, { attempts: 2, route: 'alternate' });
  assert.equal(result.stdout, 'remote output');
  assert.equal(result.stderr, '');
  assert.match(scripts[1], /'-G'/);
  assert.doesNotMatch(scripts[1], /printf/);
  assert.match(scripts[2], /Get-NetIPConfiguration/);
  assert.match(scripts[3], /'-b' '192.0.2.11'/);
});

test('honors explicit jump hosts and binding choices', async () => {
  for (const setting of ['proxyjump jump.example', 'proxycommand existing-proxy', 'bindaddress 192.0.2.10', 'bindinterface Ethernet']) {
    const { run, scripts } = fixture([closed, { ...addressed, stdout: addressed.stdout + setting }]);
    assert.equal((await run).ssh.failurePhase, 'before_authentication');
    assert.equal(scripts.length, 2);
  }
});

test('keeps authentication, host-key and post-authentication failures single-attempt', async () => {
  for (const result of [
    { exitCode: 255, stderr: 'Permission denied (publickey).' },
    { exitCode: 255, stderr: 'Host key verification failed.' },
    { ...closed, stderr: 'debug1: Authenticated to ssh.example\n' + closed.stderr },
    { ...closed, timedOut: true },
    { ...closed, sandbox: { denied: true } },
    { ...closed, stdout: 'already received remote output' },
  ]) {
    const { run, scripts } = fixture([result]);
    assert.equal((await run).ssh.attempts, 1);
    assert.equal(scripts.length, 1);
  }
});

test('does not start another route after the first alternate authenticates but the remote command fails', async () => {
  const { run, scripts } = fixture([closed, addressed, candidates,
    { exitCode: 255, stderr: 'Authenticated to ssh.example\n' + closed.stderr }]);
  assert.deepEqual((await run).ssh, { attempts: 2, route: 'alternate' });
  assert.equal(scripts.length, 4);
});

test('rejects option-shaped host arguments before execution', async () => {
  const { run, scripts } = fixture([], { options: { host: '-oProxyCommand=unwanted' } });
  await assert.rejects(run, /SSH/);
  assert.equal(scripts.length, 0);
});
