// This is a build input, never a runtime loader of arbitrary system messages.
// Re-run with --write and review the diff when updating the pinned SDK.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { URL, pathToFileURL, fileURLToPath } from 'node:url';
import process from 'node:process';
import console from 'node:console';
import assert from 'node:assert/strict';

const host = fileURLToPath(new URL('../src-tauri/harness-host/', import.meta.url));
const root = process.env.DRAWER_HARNESS_RUNTIME || host;
const target = join(host, 'features/alpha4-policy.json');
const version = '0.2.3-alpha.4';
async function sdk(name, file) {
  const base = join(root, 'node_modules/@deepseek-ai', name);
  assert.equal(JSON.parse(await readFile(join(base, 'package.json'), 'utf8')).version, version);
  return readFile(join(base, file), 'utf8');
}
const profile = await sdk('dsh-sdk-app', 'cordis.patch.yml');
const base = await sdk('dsh-base', 'cordis.patch.yml');
const persona = profile.match(/personaPrefix: >-\s+([^\r\n]+)/)?.[1];
assert.ok(persona?.includes('{{model}}'));
// Desktop plan exit is a human UI action. Import the applicable policy paragraphs
// only. The SDK's exit_plan_mode and unchanged writable catalog are not exposed.
const paragraphs = base.split('name: \'@deepseek-ai/dsh-plan-mode\'')[1]?.split(/\r?\n/).map(line => line.trim()) ?? [];
const plan = ['Explore first.', 'Resolve discoverable facts', 'Make the plan decision-complete'].map(prefix => {
  const paragraph = paragraphs.find(line => line.startsWith(prefix));
  assert.ok(paragraph && !paragraph.includes('exit_plan_mode'));
  return paragraph;
});
const identity = (await sdk('dsh-system-prompt', 'lib/index.js')).match(/name: "harness:identity",\s+order: [^\n]+\n\s+text: "([^"]+)"/)?.[1];
assert.ok(identity);
const refs = 'dsh-deliverable-file-references';
await sdk(refs, 'lib/index.js');
const references = await import(pathToFileURL(join(root, 'node_modules/@deepseek-ai', refs, 'lib/index.js')).href);
let files;
references.apply({ systemPrompt: { getSectionOrder: () => 0, section: section => {
  assert.equal(section.name, 'ui:deliverable-file-references');
  files = section.text;
} } });
assert.ok(files?.includes('present'));
// Read official bundle rows as data, including any disabled !!js expressions.
// The worker mounts the SDK guard verbatim. Native owns the paid context and
// uses the same pressure/retention and tool text budgets on its closed batches.
const { parse } = createRequire(join(root, 'package.json'))('yaml');
const [{ insert }] = parse(base, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }] });
const config = name => insert.find(row => row.name === '@deepseek-ai/' + name).config;
const repeatTool = config('dsh-repeat-tool-reminder');
assert.deepEqual(repeatTool.thresholds, [3, 5, 8], 'Review the native notice protocol on threshold changes');
const pruner = 'dsh-compaction-tool-result-pruner';
await sdk(pruner, 'lib/index.js');
const { resolveConfig, PRUNE_MARKER } = await import(pathToFileURL(join(root, 'node_modules/@deepseek-ai', pruner, 'lib/index.js')).href);
const budget = resolveConfig(config(pruner));
assert.ok(budget.tailChars > 0);
const basic = await sdk('dsh-compaction-basic', 'lib/index.js');
const percent = name => {
  const value = Number(basic.match(new RegExp('const DEFAULT_' + name + '_RATIO = ([0-9.]+);'))?.[1]) * 100;
  assert.ok(Number.isInteger(value) && value > 0 && value < 100);
  return value;
};
const compaction = { pressurePercent: percent('THRESHOLD'), retainPercent: percent('RETAIN'), ...budget, marker: PRUNE_MARKER };
assert.ok(compaction.retainPercent < compaction.pressurePercent);
const policy = { version, identity, persona, plan, files, repeatTool, compaction };
if (process.argv.includes('--write')) await writeFile(target, JSON.stringify(policy, null, 2) + '\n');
else assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), policy);
console.log('DSH policy verified', version);
