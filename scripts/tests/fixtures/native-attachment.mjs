// Invoked by file_inputs::tests::previous_turn_attachment_through_native_file_tools
// with a synthetic SQLite conversation and a real Native import receipt.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleFileProduct } from '../../../src-tauri/harness-host/dsh-file-product.mjs';

const { home, receipt, unrelated } = JSON.parse(process.argv[2]);
const { path, workspace, workspaceRelativePath, copyVerified, sha256 } = receipt;
const runtime = fileURLToPath(new URL('../../../src-tauri/harness-host/', import.meta.url));
assert.equal(copyVerified, true);
assert.ok(!isAbsolute(workspaceRelativePath));
assert.equal(resolve(workspace, workspaceRelativePath), path);
assert.equal(createHash('sha256').update(await readFile(path)).digest('hex'), sha256);
const context = { directory: join(home, 'state'), delivery: join(home, 'delivery'), conversationKey: 'b'.repeat(64) };
const request = {
  root: workspace, accountId: 'a'.repeat(64), sandboxMode: 'workspace-write',
  nativeRuntime: runtime, primaryRuntime: resolve(runtime, '../target/harness-primary-v3/primary-runtime'),
};
let round = 0;
const invoke = (name, args, overrides = {}) => handleFileProduct({
  ...request, ...overrides, operation: 'product_office_execute', name, args, round: ++round, callId: 'fixture-' + round,
}, context);

for (const file_path of [path, workspaceRelativePath]) {
  const read = await invoke('read', { file_path });
  assert.equal(read.lines[0].text, '<!doctype html><h1>Original</h1>');
}
const edit = { file_path: workspaceRelativePath, old_string: 'Original', new_string: 'Revised' };
await assert.rejects(invoke('edit', edit, { sandboxMode: 'read-only' }), /read-only/);
await assert.rejects(invoke('read', { file_path: path }, { root: unrelated }), /outside/);
await assert.rejects(invoke('read', { file_path: workspaceRelativePath }, { root: unrelated }));
await invoke('edit', edit);
const updated = '<!doctype html><h1>Revised</h1>';
assert.equal((await invoke('read', { file_path: workspaceRelativePath })).lines[0].text, updated);
const published = await invoke('present', { files: [{ path: workspaceRelativePath }] });
assert.equal(published.files.length, 1);
assert.equal(await readFile(published.files[0].path, 'utf8'), updated);
assert.notEqual(published.files[0].path, path);
