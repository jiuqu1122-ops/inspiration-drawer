import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';

// File tools run outside a DSH Agent. Every unowned SDK job is visible within
// its registry, so never share a Cordis context across native bindings.
const sessions = new Map();
const live = job => job.status === 'running' || job.status === 'stopping';
const idleMs = 30 * 60_000;

export const commandNames = Object.freeze(['run_command', 'job_list', 'job_output', 'job_kill']);

// Native supplies both identities. A rebind invalidates every previous
// workspace/mode for this one owner, including commands from earlier turns.
export function commandOwner({ accountId, conversationId }) {
  if (/^[0-9a-f]{64}$/u.test(accountId ?? '') && typeof conversationId === 'string' && conversationId.trim()) {
    return JSON.stringify([accountId, conversationId]);
  }
}

function drop(slot) {
  clearTimeout(slot.timer);
  sessions.delete(slot.key);
  return slot.ready.then(author => author.dispose(), () => {});
}

function expire(slot) {
  if (slot.author.jobs.list().some(live)) schedule(slot);
  else void drop(slot).catch(() => {});
}

function schedule(slot) {
  slot.timer = setTimeout(() => expire(slot), idleMs);
  slot.timer.unref();
}

async function release(slot) {
  if (--slot.busy || !sessions.has(slot.key)) return;
  if (!slot.author) return drop(slot);
  const jobs = slot.author.jobs;
  const entries = jobs.list();
  if (!entries.length) return drop(slot);
  for (const job of entries.filter(job => !live(job)).slice(0, -32)) jobs.remove(job.id);
  const running = new Set(entries.filter(live).map(job => job.id));
  for (const [id, job] of slot.detached) if (!running.has(job)) slot.detached.delete(id);
  schedule(slot);
}

// A renderer callId can recur in another conversation. Only the private
// transport id assigned by Native can cancel a handed-off process here.
export function cancelAuthoringJob(id) {
  for (const slot of sessions.values()) {
    const jobId = slot.detached.get(id);
    if (jobId) return slot.author.jobs.kill(jobId, undefined, 'Native cancelled this command.') === 'requested';
  }
  return false;
}

export async function disposeAuthoringJobs() {
  await Promise.allSettled([...sessions.values()].map(drop));
}

export async function revokeAuthoringJobs(owner) {
  if (!owner) throw new Error('Missing command scope.');
  // The caller has blocked new admissions and drained all active RPCs.
  // SDK teardown cancels running processes and waits for them to settle.
  await Promise.all([...sessions.values()].filter(slot => slot.owner === owner).map(drop));
}

export async function executeAuthoringCommand(create, request, conversationKey, workspace, signal, protectedRoots) {
  const { sandboxMode, primaryRuntime, projectRevision, name, args, callId } = request;
  const root = await realpath(workspace);
  const key = createHash('sha256').update(JSON.stringify([conversationKey, root, projectRevision, sandboxMode, protectedRoots])).digest('hex');
  signal.throwIfAborted();
  let slot = sessions.get(key);
  if (!slot) {
    if (sessions.size >= 16) {
      const idle = [...sessions.values()].find(item => !item.busy && !item.author.jobs.list().some(live));
      if (!idle) throw new Error('Too many active command sessions. Collect or stop an existing job first.');
      void drop(idle).catch(() => {});
    }
    slot = { key, owner: commandOwner(request), ready: create({ root, primaryRuntime, sandboxMode, sessionKey: key }), busy: 0, detached: new Map() };
    sessions.set(key, slot);
  }
  clearTimeout(slot.timer);
  slot.busy++;
  try {
    const author = slot.author = await slot.ready;
    signal.throwIfAborted();
    const result = await author.execute(name, args, { signal, callId });
    if (name === 'run_command' && ['background', 'promoted'].includes(result.kind)) {
      if (signal.aborted) {
        author.jobs.kill(result.jobId, undefined, 'Native cancelled before handoff.');
        signal.throwIfAborted();
      }
      if (request.id) slot.detached.set(request.id, result.jobId);
    }
    return result;
  } finally {
    await release(slot);
  }
}
