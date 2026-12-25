import { AsyncLocalStorage } from 'node:async_hooks';

// The SDK may run overlapping operations on one registry. Scope an early
// return to the specific private IPC request, never to an entire workspace.
export const currentWait = new AsyncLocalStorage();

export function commandWait(request) {
  const foreground = request.name === 'run_command' && request.args?.run_in_background !== true;
  if (!foreground && !(request.name === 'job_output' && request.args?.wait === true)) return;
  const ready = new AbortController();
  let started = !foreground;
  let requested = false;
  return {
    signal: ready.signal,
    release() {
      requested = true;
      if (started) ready.abort();
    },
    started() {
      started = true;
      if (requested) ready.abort();
    },
  };
}
