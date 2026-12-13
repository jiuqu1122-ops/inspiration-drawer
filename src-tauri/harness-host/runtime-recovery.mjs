// Dedicated native-only subprocess. It is deliberately absent from feature/tool routes.
import { RuntimeSessionError, inspectRuntimeSession, reconcileRuntimeRecord } from './features/runtime-session.mjs';

const MAX_INPUT = 9 * 1024 ** 2;
const MAX_OUTPUT = 1024 ** 2;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => { throw new RuntimeSessionError('RUNTIME_RECOVERY_INPUT_INVALID', 'Expected one native recovery request'); };

export async function runRuntimeRecovery(input, output) {
  let response;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of input) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if ((size += bytes.length) > MAX_INPUT) throw new RuntimeSessionError('RUNTIME_RECOVERY_INPUT_TOO_LARGE', 'Recovery input exceeds its byte budget');
      chunks.push(bytes);
    }
    let request;
    try { request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
    catch { invalid(); }
    if (!plain(request) || Object.keys(request).some(key => !['operation', 'start', 'proof'].includes(key))
      || !['inspect', 'reconcile'].includes(request.operation) || !plain(request.start)
      || Object.keys(request.start).some(key => !['runtime', 'requestId', 'sessionId'].includes(key))
      || (request.operation === 'inspect' && request.proof !== undefined)) invalid();
    if (request.operation === 'reconcile') await reconcileRuntimeRecord(request.start, request.proof);
    const result = await inspectRuntimeSession(request.start);
    response = { ok: true, result };
    if (Buffer.byteLength(JSON.stringify(response)) > MAX_OUTPUT) throw new RuntimeSessionError('RUNTIME_RECOVERY_OUTPUT_TOO_LARGE', 'Recovery output exceeds its byte budget');
  } catch (error) {
    const code = error instanceof RuntimeSessionError ? error.code
      : error?.name === 'SessionAlreadyOwnedError' ? 'RUNTIME_SESSION_BUSY' : 'RUNTIME_RECOVERY_UNAVAILABLE';
    response = { ok: false, error: { code, message: error instanceof RuntimeSessionError ? error.message
      : code === 'RUNTIME_SESSION_BUSY' ? 'The original Session is still running' : 'Recovery data is unavailable; no request was retried' } };
  }
  await new Promise((resolve, reject) => output.write(JSON.stringify(response) + '\n', error => error ? reject(error) : resolve()));
  return response.ok;
}

if (import.meta.main) {
  try { process.exitCode = await runRuntimeRecovery(process.stdin, process.stdout) ? 0 : 1; }
  catch { process.exitCode = 1; }
  finally { process.stdin.destroy(); }
}
