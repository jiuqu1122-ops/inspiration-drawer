// Development workers run directly from this tree. Node skips TS stripping
// inside node_modules. Installed workers use the prebuilt DSH module instead.
import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';

const url = import.meta.resolve('@deepseek-ai/dsh-session-auto-resume/src/domain.ts');
const hooks = registerHooks({
  load(resource, context, next) {
    if (resource !== url) return next(resource, context);
    return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8')) };
  },
});
let domain;
try { domain = await import(url); }
finally { hooks.deregister(); }
export const { turnProjection, wasInterrupted, CONTINUATION_TEXT } = domain;
