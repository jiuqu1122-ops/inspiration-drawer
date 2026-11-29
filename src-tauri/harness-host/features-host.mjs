import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { dispatchLocalFeature } from './features/dispatch.mjs';

// Separate from capabilities.mjs: no model provider, extensible profile,
// terminal, MCP server, wallet credential or plugin manager in this process.
console.log = (...args) => console.error(...args);
const directory = resolve(process.argv[2]);
const incoming = createInterface({input: process.stdin, crlfDelay: Infinity});
const lifetime = new AbortController();
const active = new Set();
const reply = frame => process.stdout.write(`${JSON.stringify(frame)}\n`);
incoming.on('line', line => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (typeof req?.id !== 'string' || !req.id || req.id.length > 100) return;
  if (active.has(req.id)) return;
  if (active.size >= 64) { reply({id:req.id, error:'本地任务繁忙，请稍后再试'}); return; }
  active.add(req.id);
  void dispatchLocalFeature(req, directory, lifetime.signal)
    .then(value => reply({id:req.id, result:value ?? null}), e => reply({id:req.id, error:String(e?.message || e).slice(0, 1024)}))
    .finally(() => active.delete(req.id));
});
incoming.once('close', () => { lifetime.abort(); });
