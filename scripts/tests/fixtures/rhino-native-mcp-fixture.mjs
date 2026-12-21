// Offline stdio MCP fixture. No Rhino, model provider, user document or credentials.
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { setTimeout } from 'node:timers';
import { createInterface } from 'node:readline';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
const config = JSON.parse(process.env.DRAWER_RHINO_FIXTURE);
let count = config.count ?? 0, documentId = config.documentId ?? 7, snapshotCount = 0, identityCount = 0;
const slot = { slotId: 'fixture-draft', pid: config.pid ?? process.pid, port: config.port ?? 20000 + parseInt(createHash('sha256').update(config.directory).digest('hex').slice(0, 6), 16) % 40000, version: config.version ?? '9', adopted: config.mode === 'live' };
const processToken = config.processToken ?? String(638000000000000000n + BigInt(slot.pid));
let spawned = config.mode === 'live' || config.alreadySpawned === true;
const tools = [
  { name: 'list_slots', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
  { name: 'spawn_slot', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } },
  { name: 'close_slot', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } },
  { name: 'save_doc', inputSchema: { type: 'object', properties: { path: {}, slot: {} } }, annotations: { readOnlyHint: false } },
  { name: 'get_context', inputSchema: { type: 'object', properties: { slot: {} } }, annotations: config.missingReadHint ? undefined : { readOnlyHint: true } },
  { name: 'run_python', inputSchema: { type: 'object', properties: { script: { type: 'string' }, slot: {} }, required: ['script'] }, annotations: { readOnlyHint: config.scriptReadOnly === true } },
  ...(config.enableCSharp ? [{ name: 'run_csharp', inputSchema: { type: 'object', properties: { script: { type: 'string' }, slot: {} }, required: ['script'] } }] : []),
  { name: 'make_surface', inputSchema: { type: 'object', properties: { detail: { $ref: '#/$defs/detail' }, slot: {} }, $defs: { detail: { type: 'string' } } }, annotations: { readOnlyHint: config.surfaceReadHint === true } },
];
const rpc = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const raw = payload => ({ content: [{ type: 'text', text: JSON.stringify({ payload }) }] });
const scriptResult = stdout => raw({ stdout: config.escapedStdout ? JSON.stringify(stdout).slice(1, -1).replaceAll('\\"', '\\u0022') : stdout, stderr: '' });
const object = () => ({ id: '11111111-1111-4111-8111-111111111111', name: '', type: 'Surface', geometryType: 'Rhino.Geometry.NurbsSurface', valid: true, isSolid: false, min: [0, 0, 0], max: [10, 10, 0], volume: null, fingerprint: 'surface-fixture' });
const rim = { id: '22222222-2222-4222-8222-222222222222', name: 'Rim', valid: true,
  type: 'Brep', geometryType: 'Rhino.Geometry.Brep', bboxValid: true, min: [-8,-8,20], max: [8,8,21],
  isValid: true, isSolid: true, solidOrientation: 'Outward', volume: 2, fingerprint: 'new-solid' };
function inventory() {
  if (!count) return [];
  if (!config.repairCase) return [object()];
  const original = { ...rim, id: object().id, name: 'Cup', fingerprint: 'existing-solid' };
  if (config.originalType) original.geometryType = config.originalType;
  if (count === 1) return [original];
  if (config.changeOriginal) original.fingerprint = 'edited-existing-object';
  return [original, rim];
}
createInterface({ input: process.stdin }).on('line', async line => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.id == null) return;
  if (frame.method === 'initialize') return rpc(frame.id, { protocolVersion: frame.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'rhino-mcp-router', version: 'fixture' } });
  if (frame.method === 'tools/list') return rpc(frame.id, { tools });
  if (frame.method !== 'tools/call') return rpc(frame.id, {});
  const { name, arguments: args } = frame.params;
  let kind = name;
  if (name === 'run_csharp') kind = 'user-script';
  if (name === 'run_python') kind = args.script.includes('DRAWER_RHINO_IDENTITY_V1') ? 'identity' : args.script.includes('DRAWER_RHINO_CHECKPOINT_V1') ? 'checkpoint' : args.script.includes('DRAWER_RHINO_REPAIR_V1') ? 'repair' : args.script.includes('INSPIRATION_DOCUMENT_GEOMETRY_V1:') ? 'snapshot' : 'user-script';
  if (kind === 'snapshot' && args.script.includes('_guard_draft()') && args.script.includes('_doc.Layers.Count')) kind = 'corrected';
  if (kind === 'checkpoint' && !args.script.includes('doc.Write3dmFile')) kind = 'verify-published';
  await appendFile(config.log, JSON.stringify({ name, kind, slot: args.slot, argumentKeys: Object.keys(args).sort(), at: Date.now() }) + '\n');
  if (name === 'list_slots') {
    if (config.invalidSlotList) return rpc(frame.id, raw({ blocked: true }));
    if (spawned && config.moveAfterIdentity === identityCount) {
      slot.port = config.movePort;
      slot.adopted = true;
    }
    const listed = config.adoptAfterSpawn ? { ...slot, adopted: true } : slot;
    return rpc(frame.id, raw(spawned ? (config.duplicateSlot ? [listed, { ...listed, port: listed.port + 1 }] : [listed]) : []));
  }
  if (name === 'spawn_slot') {
    if (config.startupTimeout) return rpc(frame.id, { content: [{ type: 'text', text: JSON.stringify({ error: { code: 'startup_timeout', message: 'Private router diagnostics' } }) }] });
    if (config.notInstalled) return rpc(frame.id, { content: [{ type: 'text', text: JSON.stringify({ error: { code: 'rhino_not_installed', message: 'Fixture installation absent before launch' } }) }] });
    spawned = true; return rpc(frame.id, raw(slot));
  }
  if (name === 'close_slot') {
    if (config.adoptDuringClose) return rpc(frame.id, raw({ error: { code: 'cannot_close_adopted', message: 'Adopted during close' } }));
    if (config.unconfirmedClose) return rpc(frame.id, raw({ closed: false }));
    spawned = false;
    return rpc(frame.id, raw({ closed: true }));
  }
  if (name === 'get_context' && config.changeDocumentAtContext) documentId++;
  if (name === 'get_context' && config.changeUnitsAtContext) config.modelSettings.units = 'Meters';
  if (name === 'get_context' && config.memberFailure) return rpc(frame.id, raw({ document: {
    objectCount: count, layerCount: count && config.addedLayer ? 8 : 7,
  } }));
  if (kind === 'corrected') {
    count = 1;
    return rpc(frame.id, scriptResult('Created body'));
  }
  if (kind === 'identity' && ++identityCount === 3) {
    if (config.failInitialBind) return rpc(frame.id, raw({ error: 'Private probe diagnostics' }));
    if (config.changeDocumentAtBind) documentId++;
  }
  if (kind === 'identity' && (config.nugetEveryProbe || config.nugetProbe === identityCount)
      || kind === 'snapshot' && config.nugetSnapshot) {
    return rpc(frame.id, raw({ error: 'Failed', message: 'Can not reach NuGet without internet access (private detail)' }));
  }
  if (kind === 'identity') return rpc(frame.id, scriptResult('DRAWER_RHINO_IDENTITY_V1 ' + JSON.stringify({
    pid: slot.pid, processToken, processStartTimeUtcTicks: processToken, documentId, objectCount: count,
    modelSettings: args.script.includes('ModelAngleToleranceRadians') ? config.modelSettings : undefined,
    documentName: 'Fixture', documentPath: config.documentPath ?? '',
    documentModified: args.script.includes('__rhino_doc__.Modified') && !config.missingModified && (!config.legacyProbe || snapshotCount >= 2)
      ? config.dirty === true || (snapshotCount > 0 && config.dirtyAfter === true) : undefined,
  })));
  if (kind === 'snapshot') {
    snapshotCount++;
    if (config.dropSnapshot === snapshotCount) return;
    const objects = inventory();
    if (config.changeSnapshot === snapshotCount) objects[0].fingerprint = 'same-bounds-different-geometry';
    const bad = config.badSnapshot === snapshotCount;
    const tolerance = snapshotCount > 1 && config.changeTolerance ? 0.02 : (config.snapshotTolerance ?? 0.01);
    const snapshot = JSON.stringify({ version: 1, documentId: bad ? 88 : documentId, objectCount: objects.length, objects, units: config.snapshotUnits ?? 'Millimeters', tolerance, readOnly: true, documentChanged: false });
    const result = scriptResult('INSPIRATION_DOCUMENT_GEOMETRY_V1:' + (config.signedZero ? snapshot.replace('"min":[0,', '"min":[-0.0,') : snapshot));
    if (config.errorSnapshot) result.isError = true;
    if (config.duplicateSnapshot) result.content.push(result.content[0]);
    return rpc(frame.id, result);
  }
  if (kind === 'repair') {
    if (!args.script.includes('_guard_draft()') || args.script.includes('add_part(')) return rpc(frame.id, raw({ error: 'unsafe repair' }));
    count = 2;
    if (config.repairFailed) return rpc(frame.id, raw({ error: 'Failed', message: 'Stopped while appending.' }));
    if (config.noMarker) return rpc(frame.id, scriptResult('Incomplete result'));
    return rpc(frame.id, scriptResult('DRAWER_RHINO_REPAIR_V1 ' + JSON.stringify({
      operationId: 'repair-1', parts: [{ id: rim.id, name: rim.name }],
    })));
  }
  if (kind === 'checkpoint' || kind === 'verify-published') {
    const verify = kind === 'verify-published';
    if (verify && (!args.script.includes('_guard_draft()') || !args.script.includes('if bool(_doc.Modified) != ')
      || /FileWriteOptions|File\.Replace|os\.(?:remove|replace|rename)|doc\.Modified\s*=/.test(args.script))) {
      return rpc(frame.id, raw({ error: 'unsafe verification' }));
    }
    if (config.dropCheckpoint) return;
    if (config.failCheckpoint) return rpc(frame.id, { isError: true, content: [{ type: 'text', text: 'Checkpoint fixture failure' }] });
    const path = verify && config.deliveryPath ? config.deliveryPath : join(config.directory, 'working.3dm');
    if (verify && JSON.parse(/^target = (.+)$/mu.exec(args.script)[1]) !== path) {
      return rpc(frame.id, raw({ error: 'unexpected verification path' }));
    }
    const bytes = verify ? await readFile(path) : Buffer.from('Offline fixture only; not a real 3DM');
    if (!verify) await writeFile(path, bytes);
    const sourceState = { pid: slot.pid, processToken, documentId: config.badCheckpointIdentity ? documentId + 1 : documentId };
    if (config.repairCase) Object.assign(sourceState, { pathPreserved: true, modifiedPreserved: true });
    if (config.memberFailure) Object.assign(sourceState, { pathBefore: '', pathAfter: '', modifiedBefore: !!config.dirtyAfter, modifiedAfter: !!config.dirtyAfter });
    const objects = inventory().map(item => ({ ...item, closed: item.isSolid, volumeUnavailableReason: item.isSolid ? null : 'not_closed_brep' }));
    if (config.exportProof) {
      Object.assign(sourceState, { pathPreserved: true, pathBefore: '', pathAfter: '', modifiedPreserved: true,
        modifiedBefore: config.dirty === true, modifiedAfter: config.dirty === true, ...config.exportSource });
      if (objects.length) Object.assign(objects[0], { type: objects[0].geometryType.split('.').pop(), ...config.exportReadObject });
    }
    if (config.staleRepairReadback && count === 2) objects.pop();
    if (config.openRepairReadback && count === 2) objects[1].closed = false;
    if (config.zeroRepairReadback && count === 2) objects[1].volume = 0;
    return rpc(frame.id, scriptResult('DRAWER_RHINO_CHECKPOINT_V1 ' + JSON.stringify({ sourceState, files: [{ id: createHash('sha256').update(bytes).digest('hex'), path: config.receiptPath ?? path, name: basename(path), size: bytes.length, format: '3dm', mimeType: 'model/vnd.rhino' }], readback: { verified: true, publishedVerified: !config.noPublishedProof, objectCount: objects.length, units: config.snapshotUnits ?? 'Millimeters', objects } })));
  }
  if (name === 'make_surface' || kind === 'user-script') {
    if (config.writeDelayMs) await new Promise(resolve => setTimeout(resolve, config.writeDelayMs));
    const inspectEmpty = kind === 'user-script' && config.emptyScript === true;
    if (!inspectEmpty) count = 1;
    if (config.drift) documentId++;
    if (config.dropWrite) return;
    if (config.bigWrite) return rpc(frame.id, { content: [{ type: 'text', text: 'x'.repeat(17 * 1024 * 1024) }] });
    if (config.geometryFailure) return rpc(frame.id, { content: [{ type: 'text', text: JSON.stringify({ payload: { error: 'Failed', message: 'cavity result count 0' } }) }] });
    if (config.lookupBlock) return rpc(frame.id, { content: [{ type: 'text', text: config.lookupBlock }] });
    if (config.memberFailure) return rpc(frame.id, raw({ error: 'Failed', message: config.memberFailure }));
    if (inspectEmpty && !config.toolError) return rpc(frame.id, scriptResult('Fixture API response'));
    return rpc(frame.id, { isError: config.toolError === true, content: [{ type: 'text', text: config.toolError ? 'Known script failure with partial geometry' : 'Native surface created' }] });
  }
  return rpc(frame.id, raw({ count }));
});
