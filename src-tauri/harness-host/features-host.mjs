import { readJsonLines } from './features/json-lines.mjs';
import { resolve } from 'node:path';
import { dispatchLocalFeature } from './features/dispatch.mjs';
import { commandWait, currentWait } from './features/command-wait.mjs';
import { cancelAuthoringJob, commandNames, commandOwner, disposeAuthoringJobs, revokeAuthoringJobs } from './features/authoring-jobs.mjs';

// Separate from capabilities.mjs: no model provider, extensible profile,
// interactive terminal, MCP server, wallet credential or plugin manager in this process.
console.log = (...args) => console.error(...args);
const directory = resolve(process.argv[2]);
const incoming = readJsonLines(process.stdin);
const lifetime = new AbortController();
const active = new Map();
const revocations = new Map();
let usedRhino = false;
// Native may disappear with both pipe ends closed (for example during an
// upgrade). A broken reply pipe must not interrupt another pending checkpoint.
process.stdout.on('error', error => {
  if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') throw error;
});
const reply = frame => process.stdout.writable && process.stdout.write(`${JSON.stringify(frame)}\n`);
incoming.on('line', line => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (typeof req?.id !== 'string' || !req.id || req.id.length > 100) return;
  // Private Native control frame, deliberately absent from routes.json and the model catalog.
  if (req.operation === 'release_office_wait') {
    const wait = typeof req.targetId === 'string' ? active.get(req.targetId)?.wait : undefined;
    wait?.release();
    reply({ id: req.id, result: { released: !!wait } });
    return;
  }
  if (req.operation === 'cancel_office_request') {
    const target = typeof req.targetId === 'string' ? active.get(req.targetId) : undefined;
    if (target?.office) target.controller.abort(new Error('Native cancelled this file operation.'));
    const detached = cancelAuthoringJob(req.targetId);
    reply({ id: req.id, result: { cancelled: detached || Boolean(target?.office) } });
    return;
  }
  if (req.operation === 'revoke_authoring_jobs') {
    const owner = commandOwner(req);
    if (!owner) return reply({ id: req.id, error: 'Invalid command scope.' });
    if (!revocations.has(owner)) {
      const scoped = [...active.values()].filter(item => item.owner === owner);
      for (const item of scoped) item.controller.abort(new Error('Native command scope changed.'));
      const stopped = Promise.allSettled(scoped.map(item => item.done))
        .then(() => revokeAuthoringJobs(owner))
        .finally(() => revocations.delete(owner));
      revocations.set(owner, stopped);
    }
    void revocations.get(owner).then(
      () => reply({ id: req.id, result: { revoked: true } }),
      () => reply({ id: req.id, error: 'Unable to stop previous commands.' }),
    );
    return;
  }
  if (req.operation === 'rhino_native_mcp_cancel') {
    const target = typeof req.targetId === 'string' ? active.get(req.targetId) : undefined;
    if (target?.rhino) target.controller.abort(new Error('Native cancelled this Rhino request.'));
    reply({ id: req.id, result: { cancelled: Boolean(target?.rhino) } });
    return;
  }
  if (active.has(req.id)) return;
  if (active.size >= 64) { reply({id:req.id, error:'本地任务繁忙，请稍后再试'}); return; }
  const controller = new AbortController();
  const office = req.operation === 'product_office_execute';
  const owner = office && commandNames.includes(req.name) ? commandOwner(req) : undefined;
  if (owner && revocations.has(owner)) return reply({ id: req.id, error: 'Native command scope is changing.' });
  const item = { controller, office, owner, wait: office ? commandWait(req) : undefined, rhino: req.operation === 'rhino_native_mcp' };
  active.set(req.id, item);
  // Explicit Native cancellation still applies. EOF alone must let accepted
  // Rhino operations finish their readback and write evidence before teardown.
  usedRhino ||= item.rhino;
  const signal = item.rhino ? controller.signal : AbortSignal.any([lifetime.signal, controller.signal]);
  item.done = currentWait.run(item.wait, () => dispatchLocalFeature(req, directory, signal))
    .then(value => reply({id:req.id, result:value ?? null}), e => {
      const code = office && req.name === 'run_command'
        && ['SANDBOX_PREPARATION_FAILED', 'SANDBOX_INVALID_TEMP_ROOT'].includes(e?.code) ? `${e.code}: ` : '';
      reply({id:req.id, error:(code + String(e?.message || e)).slice(0, 1024)});
    })
    .finally(() => active.delete(req.id));
});
incoming.once('close', async () => {
  lifetime.abort();
  void disposeAuthoringJobs();
  if (!usedRhino) return;
  // Include requests still loading the handler when the final line arrived.
  await Promise.allSettled([...active.values()].filter(item => item.rhino).map(item => item.done));
  const rhino = await import('./features/rhino-native-mcp.mjs').catch(() => null);
  await rhino?.handleRhinoNativeMcp.endOfInput();
});
