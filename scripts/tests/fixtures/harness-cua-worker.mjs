import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

export async function runCuaWorker(executable, workerArgs, frame, { env = process.env, allow = true, duplicate = false } = {}) {
  const child = spawn(executable, workerArgs, { env, windowsHide: true, timeout: 40_000 });
  const completion = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  let diagnostics = '';
  const replies = [], requests = [];
  child.stderr.setEncoding('utf8').on('data', data => { diagnostics += data; });
  child.stdin.on('error', () => {});
  child.stdin.write(JSON.stringify(frame) + '\n');
  if (duplicate) child.stdin.write(JSON.stringify(frame) + '\n');
  for await (const line of lines) {
    const reply = JSON.parse(line);
    if (reply.applicationAccess) {
      requests.push(reply.applicationAccess);
      const allowedId = allow ? reply.applicationAccess.id : null;
      child.stdin.write(JSON.stringify({ type: 'application_access', allowedId }) + '\n');
    } else {
      replies.push(reply);
      child.stdin.end();
    }
  }
  const [status] = await completion;
  assert.equal(status, 0, diagnostics || 'Worker must exit cleanly');
  assert.equal(replies.length, 1);
  const calls = diagnostics.split(/\r?\n/).filter(line => line.startsWith('WIRE ')).map(line => JSON.parse(line.slice(5)));
  return { ...replies[0], calls, requests };
}
