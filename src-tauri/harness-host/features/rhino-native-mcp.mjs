// Private Native IPC only. This adapter never reads or writes user MCP settings.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { basename, isAbsolute, parse, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { CHECKPOINT_PREFIX, checkpointScript, IDENTITY_SCRIPT, snapshotProgram, verifyCheckpointScript } from './rhino-native-checkpoint.mjs';
import { buildRhinoRepairPlan } from './rhino-native-repair-plan.mjs';
import { materialSnapshot } from './rhino-native-materials.mjs';
import { REPAIR_PREFIX, guardRepairDocument, matchesRepairBaseline, repairScript,
  verifiedRepairDelta, verifiedRepairCheckpoint } from './rhino-native-repair.mjs';

const playbackProgram = readFileSync(new URL('./rhino-native-playback.py', import.meta.url), 'utf8');
const PLAYBACK_PREFIX = 'DRAWER_PROCESS_REPLAY_V1 ';
const MAX_RESULT = 16 * 1024 * 1024;
const BUSY = 'RHINO_MCP_UNRESOLVED_WRITE';
const IDENTITY_PREFIX = 'DRAWER_RHINO_IDENTITY_V1 ';
const PRIVATE_TOOLS = new Set(['list_slots', 'spawn_slot', 'close_slot', 'adopt_slot', 'open_doc', 'import_doc', 'save_doc', 'export_doc', 'close_doc', 'manage_plugin_commands']);
const ROUTING_FIELDS = new Set(['slot', 'slotId', 'pid', 'port', 'documentId', 'processToken', 'originSpawn', 'recoverEmptyDraft', 'savedEmptyDraft', 'savedModelDraft', 'recoverMismatchedCheckpoint', 'verifyPublishedFile', 'verifyDeliveryPath', 'verifiedDeliveryPath', 'repair', 'repairOf', 'emptyRetry', 'emptyRetryOf']);
const UNKNOWN_READ_TOOLS = new Set(['get_context', 'list_objects', 'get_selection']);
// Keep in sync with geometry_read in rhino_official_draft.rs. Optional MCP
// hints must neither turn diagnostics into saves nor suppress a write receipt.
const GEOMETRY_READ_TOOLS = new Set([...UNKNOWN_READ_TOOLS, 'get_commands', 'get_viewport_image',
  'g1_get_canvas_graph', 'g2_get_canvas_graph', 'g1_search_components', 'g2_search_components',
  'g1_describe_component', 'g2_describe_component']);
const targetGates = new Map(), targetQuarantine = new Map();
// Transport teardown is local to the host. It must never be a wire action.
const disconnectRouter = Symbol('disconnectRouter');
const targetKey = target => `${target?.pid}:${target?.port}:${target?.processToken ?? 'ungranted'}`;
async function serializeTarget(target, work) {
  const key = targetKey(target), previous = targetGates.get(key) ?? Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  targetGates.set(key, current);
  await previous;
  try { return await work(); }
  finally { release(); if (targetGates.get(key) === current) targetGates.delete(key); }
}
const SNAPSHOT_PREFIX = 'INSPIRATION_DOCUMENT_GEOMETRY_V1:';
const digest = value => createHash('sha256').update(value).digest('hex');
const failure = (code, message, extra = {}) => ({ outcome: 'rejected', error: { code, message }, toolsNotDispatched: true, ...extra });
// Only fixed probe diagnostics may cross the adapter boundary. The raw SDK
// exception can contain router arguments, paths or the control script.
class RhinoProbeError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const NUGET_UNAVAILABLE = 'RHINO_MCP_NUGET_UNAVAILABLE';
// These fragments describe router startup stages, never ownership or permission
// to retry. Keep unknown, ambiguous and localized messages unclassified.
function startupDiagnostic(message) {
  if (typeof message !== 'string' || message.length > 16 * 1024) return;
  const matches = [
    message.includes('exited with code ') && message.includes(' before binding port ') && 'exited_before_bind',
    message.includes('is running but never created a main window') && 'window_not_ready',
    message.includes('has a main window but did not bind port ') && 'listener_not_ready',
    (message.includes('was already being launched by another router but never became ready')
      || (message.includes('s for a sibling Rhino ') && message.includes(' to become ready but none did.'))) && 'concurrent_launch',
  ].filter(Boolean);
  if (matches.length === 1) return matches[0];
}
// RhinoAI can return a successful MCP envelope containing a RhinoCode
// initialization failure. Only classify responses from our fixed probes.
function checkPythonProbe(raw) {
  if (jsonBlocks(raw).some(({ payload }) => payload?.error === 'Failed'
    && /can\s*not reach NuGet without internet access/i.test(String(payload.message)))) {
    throw new RhinoProbeError(NUGET_UNAVAILABLE, 'Rhino could not initialize Python because NuGet was unavailable.');
  }
}
const sameTarget = (a, b) => a && b && ['slotId', 'pid', 'port', 'processToken', 'documentId', 'owned', 'version'].every(key => a[key] === b[key]);
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 512
  && Array.from(value).every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127);
const integer = value => Number.isSafeInteger(value) && value > 0;
const validToken = value => typeof value === 'string' && /^[1-9]\d{9,21}$/u.test(value);
// Native owns and pins the directory and final file. Accept only a delivery
// in this conversation's generated result tree, never an arbitrary model path.
function validDeliveryPath(value, conversationId) {
  if (typeof value !== 'string' || value.length > 32767 || !isAbsolute(value)
    || typeof conversationId !== 'string' || !/^[\w-]{1,160}$/u.test(conversationId)) return false;
  const path = value.replaceAll('/', sep);
  const { root } = parse(path);
  if (sep === '\\' && !/^(?:\\\\\?\\)?[A-Za-z]:\\$/u.test(root)) return false;
  const parts = path.slice(root.length).split(sep);
  if (parts.length < 5 || parts.some(part => !validId(part) || /[<>:"|?*]|[. ]$/u.test(part))) return false;
  const [chat, conversation, channel, workspace, name] = parts.slice(-5);
  return chat === 'chat' && conversation === conversationId && channel === 'rhino-official'
    && /^[\w-]{1,128}$/u.test(workspace) && /^[a-f0-9]{32}\.3dm$/u.test(name);
}
const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);

function jsonBlocks(raw) {
  const values = [];
  const visit = (value, depth = 0) => {
    if (depth > 6 || value == null) return;
    if (typeof value === 'string') { try { visit(JSON.parse(value), depth + 1); } catch { /* Plain text. */ } return; }
    if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
    if (typeof value !== 'object') return;
    values.push(value);
    for (const key of ['payload', 'result', 'content', 'text']) if (Object.hasOwn(value, key)) visit(value[key], depth + 1);
  };
  visit(raw);
  return values;
}
function controlLines(stdout) {
  const variants = [stdout];
  // Older official routers expose an already JSON-escaped stdout string body.
  // Decode at most one layer, only for our fixed control programs; raw tool
  // receipts and user script output are never rewritten.
  if ([IDENTITY_PREFIX, SNAPSHOT_PREFIX, CHECKPOINT_PREFIX, REPAIR_PREFIX, PLAYBACK_PREFIX].some(prefix => stdout.startsWith(prefix))) {
    try {
      const decoded = JSON.parse('"' + stdout + '"');
      if (typeof decoded === 'string' && decoded !== stdout) variants.push(decoded);
    } catch { /* Retain the original control line. */ }
  }
  return variants.flatMap(value => value.split(/\r?\n/u));
}
function singleModelProbe(result, prefix) {
  let count = 0;
  for (const value of jsonBlocks(result)) {
    if (value.error || value.isError || value.stderr || value.structuredContent?.isError || value.structuredContent?.error) return false;
    if (typeof value.stdout !== 'string') continue;
    // Count only decoded, fixed JSON-object lines. Older routers also expose
    // the escaped original, which cannot be a second independent probe.
    for (const line of controlLines(value.stdout)) {
      if (line.startsWith(prefix) && /^\s*\{\s*"/u.test(line.slice(prefix.length))) count++;
    }
  }
  return count === 1;
}
const motionId = id => typeof id === 'string' && id !== '00000000-0000-0000-0000-000000000000'
  && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(id);
function checkedMotionPlan(value) {
  const exact = (item, keys) => item && typeof item === 'object' && !Array.isArray(item)
    && Object.keys(item).length === keys.length && keys.every(key => Object.hasOwn(item, key));
  const vector = v => Array.isArray(v) && v.length === 3
    && [0, 1, 2].every(i => Number.isFinite(v[i]) && Math.abs(v[i]) <= 1e9);
  if (!exact(value, ['sourceKey', 'tracks']) || typeof value.sourceKey !== 'string' || !/^[a-f0-9]{64}$/u.test(value.sourceKey)
    || !Array.isArray(value.tracks) || !value.tracks.length || value.tracks.length > 6) return;
  const seen = new Set();
  const tracks = [];
  for (const track of value.tracks) {
    if (!exact(track, ['ids', 'move', 'axis', 'pivot', 'degrees'])) return;
    const { ids, move, axis, pivot, degrees } = track;
    if (!Array.isArray(ids) || !ids.length || seen.size + ids.length > 128
      || !vector(move) || !vector(axis) || !vector(pivot) || !axis.some(n => n !== 0)
      || !Number.isFinite(degrees) || Math.abs(degrees) > 360 || (degrees === 0 && !move.some(n => n !== 0))) return;
    const selected = [];
    for (const id of ids) {
      if (!motionId(id) || seen.has(id.toLowerCase())) return;
      seen.add(id.toLowerCase());
      selected.push(id.toLowerCase());
    }
    // Rebuild only numeric vectors, scalar angles and canonical GUIDs for the fixed Python program.
    tracks.push({ ids: selected, move: [...move], axis: [...axis], pivot: [...pivot], degrees });
  }
  return { sourceKey: value.sourceKey, tracks };
}
function motionContextFrom({ objects, units }) {
  if (!validId(units) || objects.some(obj => !motionId(obj.id))
    || new Set(objects.map(obj => obj.id.toLowerCase())).size !== objects.length) return;
  // Include hidden and unselected geometry. Fixed-width GUIDs sort in the same order as native IDs.
  const sourceKey = digest(objects.map(obj => obj.id + ':' + obj.fingerprint).sort().join('|'));
  const visible = objects.filter(obj => obj.visible === true && obj.hidden === false);
  const point = v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  const context = { sourceKey, units, objects: [] };
  if (visible.length <= 128) {
    for (const { id, name, min, max, geometryType } of visible) {
      if (!point(min) || !point(max) || min.some((n, i) => n > max[i]) || !validId(geometryType)) continue;
      const label = typeof name === 'string' ? Array.from(name.slice(0, 160)).slice(0, 80).join('') : '';
      context.objects.push({ id: id.toLowerCase(), name: label, min, max, geometryType });
    }
  }
  return context;
}
function playbackProof(result, objectCount, animate, record, plan) {
  if (result?.content?.length !== 1 || result.isError || result.structuredContent?.isError || result.structuredContent?.error) return;
  const value = payload(result);
  if (value.error || value.stderr?.trim() || typeof value.stdout !== 'string' || value.stdout.length > 6 * 1024 * 1024 + 8192) return;
  const text = value.stdout.trim();
  if (!text.startsWith(PLAYBACK_PREFIX) || /[\r\n]/u.test(text)) return;
  // The same fixed marker may contain one layer of escaped stdout on older routers.
  const lines = controlLines(text).filter(line => line.startsWith(PLAYBACK_PREFIX) && /^\{\s*"/u.test(line.slice(PLAYBACK_PREFIX.length)));
  if (lines.length !== 1) return;
  const proof = JSON.parse(lines[0].slice(PLAYBACK_PREFIX.length));
  const { objectCount: visible, stageCount, frames, animated, restored, images, modelKey } = proof;
  if (modelKey !== undefined && (typeof modelKey !== 'string' || !/^[a-f0-9]{64}$/u.test(modelKey))) return;
  const expectedFrames = animate ? 61 : stageCount * (record ? 6 : 1);
  if (restored !== true || ![visible, stageCount, frames].every(n => Number.isSafeInteger(n) && n >= 0)
    || visible > objectCount || stageCount > Math.min(visible, 8) || typeof animated !== 'boolean') return;
  if (plan && (!frames || stageCount !== plan.tracks.length || visible < plan.tracks.reduce((n, track) => n + track.ids.length, 0))) return;
  // Zero frames is an explicit unsupported result. Native explains a missing
  // hinge or too few stages without claiming a replay or trying to encode it.
  if (!frames) {
    if (animated || (!animate && stageCount >= 2) || images !== undefined) return;
  } else if ((!plan && stageCount < 2) || animated !== animate || frames !== expectedFrames
    || (record ? !Array.isArray(images) || images.length !== frames || images.some(item => typeof item !== 'string' || !item)
      : images !== undefined)) return;
  return { objectCount: visible, stageCount, frames, animated, restored, ...(images && { images }), ...(modelKey && { modelKey }) };
}
function payload(raw) {
  const envelope = jsonBlocks(raw).find(value => Object.hasOwn(value, 'payload') || Object.hasOwn(value, 'error'));
  if (envelope?.error) throw new Error('Official Rhino MCP reported an error.');
  if (envelope) return envelope.payload;
  throw new Error('Official Rhino MCP returned an invalid result envelope.');
}
function checkedModelSettings(settings) {
  const { units, absoluteTolerance, angleToleranceRadians } = settings ?? {};
  const angleToleranceDegrees = angleToleranceRadians * (180 / Math.PI);
  if (!validId(units) || ![absoluteTolerance, angleToleranceRadians, angleToleranceDegrees]
    .every(n => Number.isFinite(n) && n > 0)) return null;
  return { units, absoluteTolerance, angleToleranceRadians, angleToleranceDegrees };
}
function identityFrom(raw) {
  checkPythonProbe(raw);
  for (const value of jsonBlocks(raw)) {
    if (typeof value.stdout !== 'string') continue;
    for (const line of controlLines(value.stdout)) {
      if (!line.startsWith(IDENTITY_PREFIX)) continue;
      let identity;
      try { identity = JSON.parse(line.slice(IDENTITY_PREFIX.length)); } catch { continue; }
      if (integer(identity.pid) && validToken(identity.processStartTimeUtcTicks) && identity.processToken === identity.processStartTimeUtcTicks
        && integer(identity.documentId) && Number.isSafeInteger(identity.objectCount) && identity.objectCount >= 0) {
        // Keep mutable modeling settings out of the persistent binding.
        const { modelSettings, ...binding } = identity;
        return { identity: binding, modelSettings: checkedModelSettings(modelSettings) };
      }
    }
  }
  throw new Error('The fixed Rhino identity probe did not confirm its document.');
}
function snapshotFrom(raw, documentId, reviver) {
  checkPythonProbe(raw);
  for (const value of jsonBlocks(raw)) if (typeof value.stdout === 'string') for (const line of controlLines(value.stdout)) {
    if (!line.startsWith(SNAPSHOT_PREFIX)) continue;
    let snapshot;
    try { snapshot = JSON.parse(line.slice(SNAPSHOT_PREFIX.length), reviver); } catch { continue; }
    const objects = snapshot?.objects;
    if (snapshot.version !== 1 || snapshot.documentId !== documentId || snapshot.readOnly !== true || snapshot.documentChanged !== false
      || !Number.isSafeInteger(snapshot.objectCount) || snapshot.objectCount < 0 || snapshot.objectCount > 5000
      || !Array.isArray(objects) || objects.length !== snapshot.objectCount
      || objects.some(item => !validId(item?.id)) || new Set(objects.map(item => item.id)).size !== objects.length) throw new Error('Invalid document-bound geometry snapshot.');
    return snapshot;
  }
  throw new Error('The bound geometry inspection returned no complete snapshot.');
}
// snapshot.documentChanged describes the inspection itself. RhinoDoc.Modified
// additionally detects non-geometry edits such as a layer or material change.
function cleanEmptyDraft(identity, snapshot) {
  return identity.documentModified === false && emptyGeometry(identity, snapshot);
}
// An isolated Failed envelope is distinct from an error string printed by a script.
// The Rust journal and the client independently validate the same failure.
function terminalPythonLookupFailure(result) {
  const block = result?.content?.[0];
  if (!Array.isArray(result?.content) || result.content.length !== 1 || Object.keys(result).length !== 1
    || block?.type !== 'text' || Object.keys(block).length !== 2 || typeof block.text !== 'string' || block.text.length > 1024
    || block.text.match(/"\s*:/g)?.length !== 3) return false;
  try {
    const body = JSON.parse(block.text);
    return Object.keys(body).length === 1 && body.payload?.error === 'Failed' && Object.keys(body.payload).length === 2
      && typeof body.payload.message === 'string'
      && /^(?:type object '[A-Za-z_][A-Za-z0-9_]{0,63}' has no attribute '[A-Za-z_][A-Za-z0-9_]{0,63}'|name '[A-Za-z_][A-Za-z0-9_]{0,63}' is not defined)$/u.test(body.payload.message);
  } catch { return false; }
}
function emptyGeometry(identity, snapshot) {
  return typeof identity.documentModified === 'boolean' && identity.documentPath === '' && identity.objectCount === 0
    && snapshot.objectCount === 0 && snapshot.documentId === identity.documentId && validId(snapshot.units)
    && Number.isFinite(snapshot.tolerance) && snapshot.tolerance > 0;
}
function checkpointMetadataMatches(snapshot, saved, identity) {
  const source = saved.sourceState;
  return saved.outcome === 'completed' && !saved.error && !saved.checkpointFailed && !saved.resultOmitted
    && source?.pathPreserved === true && source.pathBefore === '' && source.pathAfter === ''
    && source.modifiedPreserved === true && typeof identity.documentModified === 'boolean'
    && source.modifiedBefore === identity.documentModified && source.modifiedAfter === identity.documentModified
    && saved.readback?.verified === true && saved.readback.objectCount === snapshot.objectCount && saved.readback.units === snapshot.units;
}
function checkpointMatches(snapshot, saved, identity) {
  return checkpointMetadataMatches(snapshot, saved, identity)
    && snapshot.objects.every(obj => obj.valid && saved.readback.objects.some(read => read.id === obj.id && read.valid === true));
}
function savedModelMatches(snapshot, saved, identity) {
  if (!checkpointMetadataMatches(snapshot, saved, identity) || !singleModelProbe(saved.result, CHECKPOINT_PREFIX)
    || snapshot.objectCount !== identity.objectCount || !validId(snapshot.units)
    || !Number.isFinite(snapshot.tolerance) || snapshot.tolerance <= 0) return false;
  const byId = new Map(saved.readback.objects.map(item => [item.id, item]));
  // A reopened curved Brep can have slightly different extrema even after
  // native geometry equality. Only compare file bounds with this allowance.
  // Live snapshots and fingerprints still require exact equality.
  const samePoint = (a, b, epsilon) => Array.isArray(a) && Array.isArray(b) && a.length === 3 && b.length === 3
    && a.every((value, i) => Number.isFinite(value) && Number.isFinite(b[i]) && Math.abs(value - b[i]) <= epsilon);
  return byId.size === snapshot.objectCount && snapshot.objects.every(obj => {
    const item = byId.get(obj.id);
    const epsilon = saved.readback.publishedVerified === true && snapshot.units === 'Millimeters'
      && item?.type === 'Brep' && item.closed === true && item.volume > 0 && obj.volume > 0
      ? Math.max(1e-6, Math.min(0.001, snapshot.tolerance)) : 1e-6;
    return item?.valid === true && obj.valid === true && obj.isValid !== false && typeof obj.fingerprint === 'string' && obj.fingerprint.trim()
      && typeof obj.name === 'string' && item.name === obj.name && validId(item.type) && obj.geometryType === 'Rhino.Geometry.' + item.type
      && (item.type !== 'Brep' || typeof obj.isSolid === 'boolean' && item.closed === obj.isSolid
        && (!item.closed || Number.isFinite(item.volume) && Number.isFinite(obj.volume) && Math.abs(Math.abs(item.volume) - obj.volume) <= 1e-6))
      && samePoint(obj.min, item.min, epsilon) && samePoint(obj.max, item.max, epsilon);
  });
}
function boundedResult(result) {
  const encoded = JSON.stringify(result);
  const resultBytes = Buffer.byteLength(encoded);
  if (resultBytes <= MAX_RESULT - 32 * 1024) return { result };
  // A received terminal receipt stays completed even if its content is too large.
  return { resultOmitted: true, resultBytes, resultHash: digest(encoded),
    error: { code: 'RHINO_MCP_RESULT_TOO_LARGE', message: 'The tool returned a complete result exceeding the output limit. It has already run; do not repeat the operation.' } };
}
export function boundRhinoNativeReply(value) {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) <= MAX_RESULT - 4096) return value;
  const next = { ...value };
  if (Object.hasOwn(next, 'result')) {
    const body = JSON.stringify(next.result);
    delete next.result;
    Object.assign(next, { resultOmitted: true, resultHash: digest(body), resultBytes: Buffer.byteLength(body) });
  }
  if (next.checkpoint) {
    next.checkpoint = { ...next.checkpoint };
    for (const key of ['result', 'receipt']) if (Object.hasOwn(next.checkpoint, key)) {
      delete next.checkpoint[key]; next.checkpoint.resultOmitted = true;
    }
  }
  if (Buffer.byteLength(JSON.stringify(next)) <= MAX_RESULT - 4096) return next;
  if (value.target) targetQuarantine.set(targetKey(value.target), { operationId: value.operationId, target: value.target });
  return { sessionKey: value.sessionKey, outcome: value.outcome, operationId: value.operationId, target: value.target,
    ...(value.toolOutcome ? { toolOutcome: value.toolOutcome } : {}), resultOmitted: true,
    resultHash: digest(encoded), resultBytes: Buffer.byteLength(encoded), inspectionFailed: true, writeBlocked: true,
    error: { code: 'RHINO_MCP_RECEIPT_TOO_LARGE', message: 'A complete native receipt was received but exceeds the total output budget. Its execution must not be repeated or reported as geometrically verified.' } };
}
function businessTool(tool) {
  const copy = structuredClone(tool);
  if (copy.name === 'get_context') {
    copy.description = 'Read the bound document. modelSettings provides units, absoluteTolerance in model units, '
      + 'angleToleranceRadians and angleToleranceDegrees when available. Use this instead of running a script to inspect units or tolerances. '
      + (copy.description ?? '');
  }
  if (copy.inputSchema?.properties) for (const key of ROUTING_FIELDS) delete copy.inputSchema.properties[key];
  if (Array.isArray(copy.inputSchema?.required)) copy.inputSchema.required = copy.inputSchema.required.filter(key => !ROUTING_FIELDS.has(key));
  return copy;
}
function checkpointFrom(raw, target) {
  for (const value of jsonBlocks(raw)) if (typeof value.stdout === 'string') for (const line of controlLines(value.stdout)) {
    if (!line.startsWith(CHECKPOINT_PREFIX)) continue;
    let facts;
    try { facts = JSON.parse(line.slice(CHECKPOINT_PREFIX.length)); } catch { continue; }
    if (facts?.sourceState?.pid === target.pid && facts.sourceState.processToken === target.processToken
      && facts.sourceState.documentId === target.documentId
      && facts.readback?.verified === true && Number.isSafeInteger(facts.readback.objectCount) && Array.isArray(facts.readback.objects)
      && facts.readback.objects.length === facts.readback.objectCount && Array.isArray(facts.files) && facts.files.length === 1) return facts;
  }
  throw new Error('The checkpoint did not return independent readback facts.');
}

function checkpointGuard(target, expected, modified) {
  if (!expected) return '';
  return guardRepairDocument(snapshotProgram, target, expected) + (typeof modified === 'boolean'
    ? `if bool(_doc.Modified) != ${modified ? 'True' : 'False'}: raise RuntimeError("The draft modification state changed.")\n` : '');
}

function repairMarker(raw) {
  const values = jsonBlocks(raw);
  if (raw.isError || values.some(value => value.error || value.isError || value.stderr)) return;
  const markers = [];
  for (const value of values) if (typeof value.stdout === 'string') for (const line of controlLines(value.stdout)) {
    if (!line.startsWith(REPAIR_PREFIX)) continue;
    try { markers.push(JSON.parse(line.slice(REPAIR_PREFIX.length))); } catch { /* Try the router's escaped form. */ }
  }
  if (markers.length === 1) return markers[0];
}

export async function createRhinoNativeMcp(options, dependencies = {}) {
  options.signal?.throwIfAborted();
  const { mode, routerPath, home, workingDirectory, rhinoExePath, version = '9' } = options;
  if (!['draft', 'live'].includes(mode) || !isAbsolute(routerPath || '') || !isAbsolute(workingDirectory || '')
    || (mode === 'draft' ? !isAbsolute(home || '') : home != null) || !['8', '9', 'WIP', 'BETA'].includes(version)) throw new Error('Invalid trusted Rhino MCP session configuration.');
  const router = await lstat(routerPath);
  if (!router.isFile() || router.isSymbolicLink()) throw new Error('The installed official Rhino MCP router is not a regular file.');
  if (rhinoExePath != null) {
    if (!isAbsolute(rhinoExePath)) throw new Error('The Native Rhino executable override must be absolute.');
    const executable = await lstat(rhinoExePath);
    if (!executable.isFile() || executable.isSymbolicLink()) throw new Error('The Native Rhino executable override must be a regular installed file.');
  }
  for (const path of [workingDirectory, ...(home ? [home] : [])]) {
    await mkdir(path, { recursive: true });
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Invalid trusted Rhino MCP workspace.');
  }
  const env = getDefaultEnvironment();
  if (mode === 'draft') {
    env.RHINO_MCP_HOME = home;
    env.DRAWER_RHINO_OFFICIAL_DRAFT = '1';
    // Our Rhino 9 probes and modeling run against bundled RhinoCommon. Keep
    // RhinoCode's optional NuGet restore out of this process's startup path.
    // No global proxy changes, and never affect an artist's live session.
    if (version === '9') env.RHINOCODE_BLOCK_INTERNET = '1';
  }
  const launch = { command: routerPath, args: ['--default-version', version, '--startup-timeout', '120', '--tool-timeout', '600', ...(rhinoExePath ? ['--rhino-exe', `${version}=${rhinoExePath}`] : [])], cwd: workingDirectory, env, stderr: 'pipe', maxBufferSize: 64 * 1024 * 1024 };
  const transport = dependencies.transportFactory ? dependencies.transportFactory(launch) : new StdioClientTransport(launch);
  // Drain diagnostics without logging scripts, paths, credentials or raw errors.
  transport.stderr?.on('data', () => {});
  const client = new Client({ name: 'drawer-rhino-native', version: '1.0.0' }, { capabilities: {}, versionNegotiation: { mode: 'auto' } });
  // A cold official router can exceed 20 seconds during SDK negotiation.
  // Keep the caller's AbortSignal and stay within Native's create budget.
  try { await client.connect(transport, { signal: options.signal, timeout: options.startupTimeoutMs ?? 60_000 }); }
  catch (error) { await client.close().catch(() => {}); throw error; }
  const server = client.getServerVersion();
  if (server?.name !== 'rhino-mcp-router') { await client.close(); throw new Error('The selected process is not the official Rhino MCP router.'); }
  const bindings = new Map(), operations = new Map(), births = new Map(), repairs = new Set();
  // At most one full, private baseline per router. Every document write
  // invalidates it before dispatch, including a write with an unknown result.
  let exportBaseline;
  function rememberModel(target, identity, snapshot, recoverMismatchedCheckpoint = false) {
    exportBaseline = structuredClone({ target, identity, snapshot, recoverMismatchedCheckpoint });
  }
  const normalizedPath = path => path ? (process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)) : null;
  const scopeHash = digest(canonical({ mode, home: normalizedPath(home), workingDirectory: normalizedPath(workingDirectory), routerPath: normalizedPath(routerPath), rhinoExePath: normalizedPath(rhinoExePath), version }));
  let tools = [], unknown, disposed = false, sequence = Promise.resolve(), retainedReceiptBytes = 0, documentWrites = 0, checkpointWrites = 0;
  const completed = extra => ({ outcome: 'completed', mode, server, routerPid: transport.pid, ...extra });
  const reject = (code, message, extra) => failure(code, message, { mode, ...extra });
  const blocked = target => reject(BUSY, 'A prior dispatched operation remains unconfirmed. Only read-only diagnostics are allowed.', { blockedOperationId: (unknown ?? targetQuarantine.get(targetKey(target)))?.operationId });
  const check = signal => { if (disposed) throw new Error('The Rhino MCP session is disposed.'); signal?.throwIfAborted(); };
  const invoke = (name, args, signal) => client.callTool({ name, arguments: args }, { signal, timeout: options.toolTimeoutMs ?? 600_000 });
  const serial = work => {
    const result = sequence.then(work, work);
    sequence = result.then(() => {}, () => {});
    return result;
  };
  function markUnknown(operationId, target, receipt) {
    unknown = { operationId, ...(target ? { target } : {}) };
    if (target) targetQuarantine.set(targetKey(target), unknown);
    return { outcome: 'unknown', ...unknown, ...(receipt ? { receivedTerminalReceipt: true, ...boundedResult(receipt) } : {}), error: { code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN', message: 'The dispatched Rhino operation has no confirmed safe outcome. Do not replay it.' } };
  }
  async function catalog(signal) {
    check(signal);
    const values = []; let cursor;
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, { signal, timeout: 20_000 });
      values.push(...page.tools); cursor = page.nextCursor;
      if (values.length > 1024) throw new Error('Official Rhino MCP tool catalog exceeded the limit.');
    } while (cursor);
    tools = values;
    return completed({ partialRepairVersion: 1, emptyRetryVersion: 1, tools: tools.filter(tool => !PRIVATE_TOOLS.has(tool.name) && !tool.name.startsWith('_router_')).map(businessTool) });
  }
  async function listSlots(signal, { identities = false } = {}) {
    check(signal);
    const result = await invoke('list_slots', {}, signal);
    const slots = payload(result);
    if (!Array.isArray(slots) || slots.length > 256) throw new Error('Official Rhino MCP returned an invalid slot list.');
    const visible = [];
    for (const slot of slots) {
      if (!identities) { visible.push(slot); continue; }
      try {
        const { identity } = identityFrom(await invoke('run_python', { script: IDENTITY_SCRIPT, slot: slot.slotId }, signal));
        visible.push(identity.pid === slot.pid ? { ...slot, ...identity, identity } : { ...slot, identityAvailable: false });
      } catch { visible.push({ ...slot, identityAvailable: false }); }
    }
    return completed({ slots: visible, ...boundedResult(result) });
  }
  async function readIdentity(target, signal, resumingModel = false) {
    check(signal);
    const listed = await listSlots(signal);
    const slot = listed.slots.find(item => item.slotId === target.slotId && item.pid === target.pid && item.port === target.port);
    if (!slot || (target.version != null && slot.version !== target.version)
      || (resumingModel && (listed.resultOmitted || listed.result?.isError || listed.slots.filter(item => item.slotId === target.slotId).length !== 1)))
      throw new RhinoProbeError('RHINO_MCP_ENDPOINT_CHANGED', 'The pinned Rhino slot, process, version or endpoint changed.');
    const result = await invoke('run_python', { script: IDENTITY_SCRIPT, slot: target.slotId }, signal);
    const { identity, modelSettings } = identityFrom(result);
    if (identity.pid !== target.pid || (target.processToken != null && identity.processToken !== target.processToken)
      || (target.documentId != null && identity.documentId !== target.documentId))
      throw new RhinoProbeError('RHINO_MCP_DOCUMENT_CHANGED', 'The pinned Rhino document or process changed.');
    return { slot, identity, modelSettings, result };
  }
  async function workingFileAbsent() {
    try { await lstat(resolve(workingDirectory, 'working.3dm')); return false; }
    catch (error) { if (error?.code !== 'ENOENT') return false; }
    try { return (await lstat(workingDirectory)).isDirectory(); } catch { return false; }
  }
  function originBirth(proof, target, recoveryKey, saved) {
    const pregrant = recoveryKey === undefined;
    if (!proof || proof.v !== 1 || proof.pregrant !== pregrant || proof.scopeHash !== scopeHash || !validId(proof.spawnOperationId)
      || proof.pid !== target.pid || !validToken(proof.processToken) || proof.processToken !== target.processToken
      || proof.version !== version || target.version !== version || !Array.isArray(proof.baselinePids)
      || proof.baselinePids.some(pid => !integer(pid)) || proof.baselinePids.includes(target.pid)) return;
    if (!pregrant) {
      if (!validId(recoveryKey) || proof.spawnOperationId !== 'spawn-' + recoveryKey
        || (saved ? !sameTarget(saved.target, target) : proof.originalSlotId !== target.slotId || proof.originalPort !== target.port)
        || proof.receipt?.isError === true) return;
    } else if (documentWrites || checkpointWrites || bindings.size) return;
    let child;
    try { child = payload(proof.receipt); } catch { return; }
    if (child?.pid !== proof.pid || child.version !== proof.version || child.adopted !== false
      || child.slotId !== proof.originalSlotId || child.port !== proof.originalPort) return;
    return { ...proof };
  }
  // spawn_slot starts Rhino only once. The panel can publish its listener
  // before RhinoCode and the empty document are ready. Only retry fixed
  // read-only probes, with no fallback to an existing process or open file.
  async function stabilizeBirth(proof, signal, expectedDocumentId) {
    const timeout = AbortSignal.timeout(45_000);
    const probe = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let previous, documentId = expectedDocumentId, phase = 'slot_missing';
    const conflict = () => new RhinoProbeError('identity_conflict', 'The new Rhino process or document identity conflicts with its launch receipt.');
    // Cap attempts as well as wall time, including in tests with short delays.
    for (let attempt = 0; attempt < 48 && !probe.aborted; attempt++) {
      try {
        check(probe);
        phase = 'slot_missing';
        const listed = await listSlots(probe);
        if (listed.result?.isError || listed.resultOmitted) throw new Error();
        const rows = listed.slots.filter(item => item.pid === proof.pid);
        const [row] = rows;
        if (rows.length > 1 || listed.slots.some(item => item.slotId === proof.originalSlotId && item.pid !== proof.pid)) throw conflict();
        if (row) {
          if (row.version !== proof.version || !validId(row.slotId) || !integer(row.port) || row.port > 65535
            || listed.slots.some(item => item !== row && (item.slotId === row.slotId || item.port === row.port))) throw conflict();
          // A port may change after the first verified identity (Rhino 9
          // panel restart). PID alone cannot authorize a different endpoint.
          if (!proof.processToken && (row.slotId !== proof.originalSlotId || row.port !== proof.originalPort)) throw conflict();
          phase = 'probe_unavailable';
          const result = await invoke('run_python', { script: IDENTITY_SCRIPT, slot: row.slotId }, probe);
          check(probe);
          const { identity } = identityFrom(result);
          if (!singleModelProbe(result, IDENTITY_PREFIX) || identity.pid !== proof.pid
            || (proof.processToken && identity.processToken !== proof.processToken)
            || (documentId && identity.documentId !== documentId)) throw conflict();
          if (identity.objectCount !== 0) throw new RhinoProbeError('document_occupied', 'The new Rhino document is not empty.');
          proof.processToken ??= identity.processToken;
          documentId ??= identity.documentId;
          const target = { transport: 'official-mcp', slotId: row.slotId, pid: row.pid, port: row.port,
            processToken: proof.processToken, documentId, version: row.version, owned: true };
          if (sameTarget(target, previous)) return { target, slot: row, identity, result };
          previous = target;
          phase = 'endpoint_unstable';
        } else previous = undefined;
      } catch (error) {
        if (error instanceof RhinoProbeError) throw error;
        // During cold start list_slots can briefly fail or a probe may
        // return no identity. Require two fresh successes after any gap.
        previous = undefined;
      }
      if (attempt < 47 && !probe.aborted) {
        const pause = previous && version === '9' ? 1600 : Math.min(1000, 350 + 150 * attempt);
        try { await delay(options.bootstrapDelayMs ?? pause, undefined, { signal: probe }); }
        catch (error) { if (!probe.aborted) throw error; }
      }
    }
    throw new RhinoProbeError(phase, 'The newly spawned empty document did not reach a stable same-process endpoint.');
  }
  // Native either reconciles a rejected empty save, or holds the verified
  // checkpoint file and supplies the originally granted, stable target.
  async function recoverEmptyDraft(target, signal, originSpawn, sessionKey, saved) {
    if (unknown || targetQuarantine.has(targetKey(target))) return blocked(target);
    const birth = originBirth(originSpawn, target, sessionKey, saved);
    const fresh = !bindings.size && !births.size && !documentWrites && !checkpointWrites;
    if (mode !== 'draft' || !birth || (saved && !fresh) || (!fresh && (!isDeepStrictEqual(bindings.get(target.slotId), target)
      || !isDeepStrictEqual(births.get(target.pid), birth)))) {
      return reject('RHINO_MCP_OWNERSHIP_UNPROVEN', 'The original granted draft or its birth receipt does not match.');
    }
    const modified = !!saved && Object.hasOwn(saved, 'modifiedLayerCount');
    if (modified && !integer(saved.modifiedLayerCount)) {
      return reject('RHINO_MCP_DRAFT_CHANGED', 'The saved layer inventory is invalid.');
    }
    const first = await readIdentity(target, signal);
    const snapshot = snapshotFrom(await invoke('run_python', { script: snapshotProgram, slot: target.slotId }, signal), target.documentId);
    const resumedLayerCount = modified ? await checkedLayerCount(target, snapshot, signal).catch(() => null) : undefined;
    const checked = await readIdentity(target, signal);
    const matchesEmpty = modified
      ? first.identity.documentModified === true && emptyGeometry(first.identity, snapshot) && resumedLayerCount === saved.modifiedLayerCount
      : cleanEmptyDraft(first.identity, snapshot);
    if (!matchesEmpty || !isDeepStrictEqual(first.identity, checked.identity)
      || (saved ? !isDeepStrictEqual(snapshot, saved.snapshot) : !(await workingFileAbsent()))) {
      return reject('RHINO_MCP_DRAFT_CHANGED', 'The original draft no longer matches the verified empty document.');
    }
    check(signal);
    if (fresh) {
      births.set(target.pid, birth);
      bindings.set(target.slotId, { ...target });
    }
    return completed({ target, identity: checked.identity, birthProof: birth, ...(modified && { resumedLayerCount }),
      ...(saved ? { resumedEmptyDraft: true } : { recoveredEmptyDraft: true }), ...boundedResult(checked.result) });
  }
  // The OS and Rhino may see different file representations. Require a fresh,
  // independent native read of the final file matching the original receipt.
  async function verifyPublished(target, identity, snapshot, expectedFile, signal, deliveryPath) {
    const expectedPath = deliveryPath ?? resolve(workingDirectory, 'working.3dm');
    const script = checkpointGuard(target, snapshot, identity.documentModified) + verifyCheckpointScript(workingDirectory, target, deliveryPath);
    const result = await invoke('run_python', { script, slot: target.slotId }, signal);
    if (!singleModelProbe(result, CHECKPOINT_PREFIX)) return;
    let proof;
    try { proof = checkpointFrom(result, target); } catch { return; }
    const [file] = proof.files;
    if (proof.readback.publishedVerified !== true || file?.name !== basename(expectedPath) || file.format !== '3dm'
      || file.path !== expectedPath || file.size !== expectedFile.size || file.id !== expectedFile.id
      || !savedModelMatches(snapshot, completed({ ...proof, result }), identity)) return;
    return { publishedReadback: proof.readback, publishedFile: { size: file.size, id: file.id },
      ...(deliveryPath && { verifiedDeliveryPath: file.path }) };
  }
  // Native checks the journal and file. A mismatched file is never a valid
  // model proof: only the live geometry on the original endpoint can be used
  // for a separately authorized, guarded checkpoint.
  async function resumeModelDraft(target, signal, originSpawn, sessionKey, saved, conversationId) {
    if (unknown || targetQuarantine.has(targetKey(target))) return blocked(target);
    if (exportBaseline?.recoverMismatchedCheckpoint) exportBaseline = undefined;
    const recover = saved?.recoverMismatchedCheckpoint === true;
    const file = saved?.verifyPublishedFile;
    const deliveryPath = saved?.verifyDeliveryPath;
    if (!saved || (Object.hasOwn(saved, 'recoverMismatchedCheckpoint') && (!recover || Object.hasOwn(saved, 'legacyOmittedIds')))
      || (Object.hasOwn(saved, 'verifyOnly') && (!recover || saved.verifyOnly !== true))
      || (Object.hasOwn(saved, 'verifyDeliveryPath') && (!file || saved.verifyOnly !== true || !validDeliveryPath(deliveryPath, conversationId)))
      || (Object.hasOwn(saved, 'verifyPublishedFile') && (!recover || !integer(file?.size) || file.size > 128 * 1024 * 1024
        || typeof file.id !== 'string' || !/^[0-9a-f]{64}$/u.test(file.id) || Object.keys(file).length !== 2))) {
      return reject('RHINO_MCP_INVALID_REQUEST', 'Checkpoint recovery requires exact draft evidence.');
    }
    const birth = originBirth(originSpawn, target, sessionKey, saved);
    const fresh = !bindings.size && !births.size && !documentWrites && !checkpointWrites;
    const existing = recover && bindings.size === 1 && births.size === 1
      && isDeepStrictEqual(bindings.get(target.slotId), target) && isDeepStrictEqual(births.get(target.pid), birth);
    if (mode !== 'draft' || (!fresh && !existing)
      || !validId(sessionKey) || !birth || !validId(birth.originalSlotId) || !integer(birth.originalPort) || birth.originalPort > 65535
      || !isDeepStrictEqual(saved?.target, target) || jsonBlocks(birth.receipt).some(value => value.error || value.isError)) {
      return reject('RHINO_MCP_OWNERSHIP_UNPROVEN', 'The original model draft or its birth receipt does not match this router.');
    }
    const changed = () => reject('RHINO_MCP_DRAFT_CHANGED', 'The live model no longer matches the verified draft.');
    // A read-only rebind can verify zero objects. It never certifies a file
    // or seeds a save/export baseline from an empty document.
    const emptyLive = recover && saved.verifyOnly === true && !file && saved.snapshot?.objectCount === 0;
    if (typeof saved.documentModified !== 'boolean' || (!emptyLive && !integer(saved.snapshot?.objectCount))
      || saved.snapshot.documentId !== target.documentId) return changed();
    const first = await readIdentity(target, signal, true);
    if (!singleModelProbe(first.result, IDENTITY_PREFIX) || first.identity.documentPath !== '' || first.identity.documentModified !== saved.documentModified
      || first.identity.objectCount !== saved.snapshot.objectCount) return changed();
    const raw = await invoke('run_python', { script: snapshotProgram, slot: target.slotId }, signal);
    // JSON IPC serializes Python's rounded -0.0 as 0. Preserve every other
    // number exactly and compare the original fingerprint strings verbatim.
    const snapshot = snapshotFrom(raw, target.documentId, (_, value) => value === 0 ? 0 : value);
    const checked = await readIdentity(target, signal, true);
    // A pre-migration snapshot excluded hidden objects. The native journal can
    // recover their geometry and names, but not their post-edit display flags.
    // Only those three flags may be different for those exact object IDs.
    let expected = saved.snapshot;
    if (saved.legacyOmittedIds !== undefined) {
      const ids = saved.legacyOmittedIds;
      if (!Array.isArray(ids) || !ids.length || ids.length >= snapshot.objectCount
        || !ids.every(validId) || new Set(ids).size !== ids.length || !Array.isArray(expected.objects)) return changed();
      expected = structuredClone(expected);
      const omitted = new Set(ids);
      for (const [index, row] of expected.objects.entries()) {
        if (!omitted.delete(row.id)) continue;
        const live = snapshot.objects[index];
        for (const key of ['hidden', 'locked', 'visible']) {
          if (typeof live?.[key] !== 'boolean') return changed();
          row[key] = live[key];
        }
      }
      if (omitted.size) return changed();
    }
    if (!singleModelProbe(raw, SNAPSHOT_PREFIX) || !singleModelProbe(checked.result, IDENTITY_PREFIX)
      || !isDeepStrictEqual(first.identity, checked.identity) || !isDeepStrictEqual(snapshot, expected)
      || !validId(snapshot.units) || !Number.isFinite(snapshot.tolerance) || snapshot.tolerance <= 0
      || !snapshot.objects.every(item => item.valid === true && validId(item.geometryType)
        && typeof item.fingerprint === 'string' && item.fingerprint.trim())) return changed();
    const live = snapshotFrom(raw, target.documentId);
    let published;
    if (file) {
      published = await verifyPublished(target, checked.identity, live, file, signal, deliveryPath);
      const after = await checkpointSnapshot(target, signal);
      const final = await readIdentity(target, signal, true);
      if (!singleModelProbe(final.result, IDENTITY_PREFIX) || !isDeepStrictEqual(final.identity, checked.identity)
        || !isDeepStrictEqual(after, live)) return changed();
      if (deliveryPath && !published) return reject('RHINO_MCP_DELIVERY_UNVERIFIED', 'The final delivery did not match the bound model and file receipt.');
    }
    check(signal);
    births.set(target.pid, birth);
    bindings.set(target.slotId, { ...target });
    // Retain the live numbers (including signed zero) for live-to-live checks.
    // A byte-for-byte match with only a stale length needs read-only journal
    // reconciliation. It grants no checkpoint recovery and leaves export usable.
    if (emptyLive) exportBaseline = undefined;
    else rememberModel(target, checked.identity, live, recover && !saved.verifyOnly && !published);
    return completed({ target, identity: checked.identity, birthProof: birth, resumedModelDraft: true,
      ...(recover && { recoveredMismatchedCheckpoint: true }), ...published, ...boundedResult(checked.result) });
  }
  async function bindTarget(target, signal, originSpawn, recoveryKey, saved, savedModel, conversationId) {
    return serial(async () => {
      check(signal);
      if (!target || target.transport !== 'official-mcp' || !validId(target.slotId) || !integer(target.pid) || !integer(target.port) || target.port > 65535 || !validToken(target.processToken) || !integer(target.documentId)
        || target.owned !== (mode === 'draft')) return reject('RHINO_MCP_INVALID_TARGET', 'A trusted, explicit Rhino slot and document binding is required.');
      if (savedModel !== undefined) {
        if (saved !== undefined) return reject('RHINO_MCP_INVALID_REQUEST', 'Conflicting draft recovery proofs.');
        return serializeTarget(target, () => resumeModelDraft(target, signal, originSpawn, recoveryKey, savedModel, conversationId));
      }
      if (recoveryKey !== undefined) return serializeTarget(target, () => recoverEmptyDraft(target, signal, originSpawn, recoveryKey, saved));
      const existing = bindings.get(target.slotId);
      let birth = births.get(target.pid);
      if (mode === 'draft' && !sameTarget(existing, target)) {
        if (birth?.pregrant === false) return reject('RHINO_MCP_READY_TARGET_CHANGED', 'A granted draft cannot silently change its document or endpoint.');
        birth ??= originBirth(originSpawn, target);
        if (!birth) return reject('RHINO_MCP_OWNERSHIP_UNPROVEN', 'The independent draft has no matching Native birth proof or existing binding.');
        const recovered = await stabilizeBirth(birth, signal, target.documentId);
        births.set(target.pid, { ...birth, pregrant: false });
        bindings.set(recovered.target.slotId, recovered.target);
        // Resolve only an ungranted bootstrap guard, leaving its historical receipt untouched.
        if (unknown?.operationId === birth.spawnOperationId && !documentWrites && !checkpointWrites) unknown = undefined;
        return completed({ target: recovered.target, identity: recovered.identity, birthProof: { ...birth, pregrant: false }, recoveredPregrant: true, ...boundedResult(recovered.result) });
      }
      if (unknown || targetQuarantine.has(targetKey(target))) return blocked(target);
      const checked = await readIdentity(target, signal);
      const bound = { transport: 'official-mcp', slotId: target.slotId, pid: target.pid, port: target.port, processToken: target.processToken, documentId: target.documentId, owned: mode === 'draft', version: checked.slot.version };
      bindings.set(bound.slotId, bound);
      return completed({ target: bound, identity: checked.identity, ...(birth ? { birthProof: birth } : {}), ...boundedResult(checked.result) });
    });
  }
  async function once(operationId, descriptor, work) {
    if (!validId(operationId)) return reject('RHINO_MCP_INVALID_OPERATION_ID', 'The Native operation identity is required.');
    const fingerprint = digest(canonical(descriptor));
    const existing = operations.get(operationId);
    if (existing) return existing.fingerprint === fingerprint ? existing.result : reject('RHINO_MCP_OPERATION_ID_CONFLICT', 'A Rhino operation identity cannot be reused with different arguments.');
    if (operations.size >= 2048) return reject('RHINO_MCP_OPERATION_LIMIT', 'Save the draft and start a new session before submitting more operations.');
    const result = serial(work);
    const entry = { fingerprint, result, bytes: 0, terminal: false };
    operations.set(operationId, entry);
    void result.then(value => {
      const encoded = JSON.stringify(value);
      entry.terminal = true; entry.bytes = Buffer.byteLength(encoded); retainedReceiptBytes += entry.bytes;
      entry.marker = { outcome: value.outcome, operationId, ...(value.target ? { target: value.target } : {}),
        ...(value.toolOutcome ? { toolOutcome: value.toolOutcome } : {}), ...(value.checkpoint?.outcome === 'unknown' ? { checkpoint: value.checkpoint } : {}),
        receiptEvicted: true, resultOmitted: true, resultHash: digest(encoded), resultBytes: entry.bytes,
        error: value.error ?? { code: 'RHINO_MCP_TERMINAL_RECEIPT_EVICTED', message: 'This operation already completed. Its large receipt is held by Native; it must not be replayed.' } };
      for (const cached of operations.values()) {
        if (retainedReceiptBytes <= (options.receiptBudgetBytes ?? 8 * 1024 * 1024)) break;
        if (!cached.terminal || cached.bytes === 0) continue;
        retainedReceiptBytes -= cached.bytes; cached.bytes = 0;
        cached.result = Promise.resolve(cached.marker);
      }
    }, () => {});
    return result;
  }
  async function spawnDraft(operationId, signal) {
    return once(operationId, { action: 'spawnDraft', version }, async () => {
      check(signal);
      if (mode !== 'draft') return reject('RHINO_MCP_LIVE_SPAWN_FORBIDDEN', 'Live sessions never create an implicit Rhino target.');
      if (unknown) return blocked();
      // Native allows 180s for the whole request, including the router's
      // 120s launch timeout. Keep time to return the single launch receipt.
      const deadline = AbortSignal.timeout(170_000);
      const startup = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const before = (await listSlots(startup)).slots;
      startup.throwIfAborted();
      let target, result, birthProof;
      try {
        result = await invoke('spawn_slot', { version }, startup);
        const problem = jsonBlocks(result).find(value => value.error?.code)?.error;
        if (problem?.code === 'rhino_not_installed') return reject('RHINO_MCP_RHINO_NOT_INSTALLED', 'The requested Rhino installation could not be located.', { operationId, ...boundedResult(result) });
        // An official startup timeout can leave a launched process. Never turn
        // that into permission to spawn again, including after cancellation.
        if (problem?.code === 'startup_timeout') {
          const spawnDiagnostic = startupDiagnostic(problem.message);
          // Official messages can include private paths, PIDs and crash reports.
          // Retain the receipt digest without returning the original envelope.
          const body = JSON.stringify(result);
          return { ...markUnknown(operationId), receivedTerminalReceipt: true,
            resultOmitted: true, resultHash: digest(body), resultBytes: Buffer.byteLength(body),
            spawnFailure: 'startup_timeout', ...(spawnDiagnostic && { spawnDiagnostic }) };
        }
        if (problem) return { ...markUnknown(operationId, undefined, result), spawnFailure: 'launch_unconfirmed' };
        const child = payload(result);
        if (result.isError || !child || !validId(child.slotId) || !integer(child.pid) || !integer(child.port) || child.port > 65535 || child.adopted !== false || child.version !== version
          || before.some(item => item.pid === child.pid)) return markUnknown(operationId, undefined, result);
        target = { transport: 'official-mcp', slotId: child.slotId, pid: child.pid, port: child.port, owned: true, version: child.version };
        birthProof = { v: 1, scopeHash, spawnOperationId: operationId, pid: child.pid, version: child.version, originalSlotId: child.slotId, originalPort: child.port, baselinePids: before.map(item => item.pid).filter(integer), pregrant: true, receipt: result };
        births.set(child.pid, birthProof);
        // A fresh PID is not proof of an empty document (templates/startup scripts exist).
        const checked = await stabilizeBirth(birthProof, startup);
        target = checked.target;
        births.set(target.pid, { ...birthProof, pregrant: false });
        bindings.set(target.slotId, target);
        return completed({ operationId, target, identity: checked.identity, birthProof: { ...birthProof, pregrant: false }, ...boundedResult(result) });
      } catch (error) {
        const reason = error instanceof RhinoProbeError ? error.code : undefined;
        return { ...markUnknown(operationId, target, result), ...(birthProof ? { birthProof } : {}),
          spawnFailure: reason === NUGET_UNAVAILABLE ? 'nuget_unavailable'
            : birthProof ? 'identity_unconfirmed' : 'launch_unconfirmed',
          ...(birthProof && reason && reason !== NUGET_UNAVAILABLE ? { spawnDiagnostic: reason } : {}) };
      }
    });
  }
  async function checkedLayerCount(target, snapshot, signal) {
    const result = await invoke('get_context', { slot: target.slotId }, signal);
    const context = payload(result), doc = context?.document;
    if (result.isError || context?.error || doc?.error || doc?.objectCount !== snapshot.objectCount
      || (doc.documentId !== undefined && doc.documentId !== target.documentId)
      || !integer(doc.layerCount)) throw new Error('The draft inventory is not confirmed.');
    return doc.layerCount;
  }
  async function call({ operationId, target, name, args = {}, repair, emptyRetry }, signal) {
    return once(operationId, { action: 'call', target, name, args, repair, emptyRetry }, () => serializeTarget(target, async () => {
      check(signal);
      if (!sameTarget(bindings.get(target?.slotId), target)) return reject('RHINO_MCP_INVALID_TARGET', 'The call does not match this session’s trusted Rhino binding.');
      if (!args || typeof args !== 'object' || Array.isArray(args) || (Object.hasOwn(args, 'slot') && args.slot !== target.slotId)) return reject('RHINO_MCP_INVALID_ARGUMENTS', 'The native tool arguments cannot change the pinned Rhino slot.');
      if (!tools.length) await catalog(signal);
      const definition = tools.find(item => item.name === name);
      if (!definition || ['spawn_slot', 'close_slot', 'list_slots'].includes(name)) return reject('RHINO_MCP_TOOL_UNAVAILABLE', 'Use an available native document tool on the trusted target.');
      if (PRIVATE_TOOLS.has(name)) return reject('RHINO_MCP_TOOL_UNAVAILABLE', 'Document lifecycle and file paths belong to Native, not model tools.');
      if ([...ROUTING_FIELDS].some(key => key !== 'slot' && Object.hasOwn(args, key))) return reject('RHINO_MCP_INVALID_ARGUMENTS', 'Native routing identities are not model arguments.');
      // Script/command metadata can never waive write inspection. Viewport capture
      // can change view settings, but needs no geometry snapshot or 3DM checkpoint.
      const readOnly = GEOMETRY_READ_TOOLS.has(name);
      if ((unknown || targetQuarantine.has(targetKey(target))) && !UNKNOWN_READ_TOOLS.has(name)) return blocked(target);
      let plan, toolArgs = args;
      if (emptyRetry !== undefined && (repair !== undefined || name !== 'run_python' || mode !== 'draft' || target.owned !== true
        || !validId(emptyRetry?.operationId) || emptyRetry.operationId === operationId || repairs.has(emptyRetry.operationId)
        || !integer(emptyRetry.layerCount) || !emptyRetry.snapshot || typeof args.script !== 'string' || !args.script.trim()
        || Object.keys(args).length !== 1)) {
        return reject('RHINO_MCP_INVALID_REPAIR', 'Only one corrected script on the original empty draft is allowed.', { operationId, target });
      }
      if (repair !== undefined) {
        if (name !== 'run_python' || mode !== 'draft' || target.owned !== true || !validId(repair?.operationId)
          || repair.operationId === operationId || !repair.snapshot || repairs.has(repair.operationId)
          || !Object.hasOwn(args, 'script') || Object.keys(args).length !== 1) {
          return reject('RHINO_MCP_INVALID_REPAIR', 'Only one append to the original owned Rhino draft is allowed.', { operationId, target });
        }
        try { plan = buildRhinoRepairPlan(args.script); }
        catch (error) { return reject('RHINO_MCP_INVALID_REPAIR_PLAN', error.message, { operationId, target }); }
      }
      let beforeSnapshot, beforeIdentity, beforeSettings, emptyCandidate = false, noWorkingFile = false, materialCandidate = false;
      try {
        const first = await readIdentity(target, signal);
        beforeIdentity = first.identity;
        if (name === 'get_context' && singleModelProbe(first.result, IDENTITY_PREFIX)) beforeSettings = first.modelSettings;
        if (!readOnly) {
          const raw = await invoke('run_python', { script: snapshotProgram, slot: target.slotId }, signal);
          beforeSnapshot = snapshotFrom(raw, target.documentId);
          materialCandidate = mode === 'draft' && target.owned === true && !plan && !emptyRetry
            && (name === 'run_python' || name === 'run_csharp') && typeof args.script === 'string' && !!args.script.trim()
            && singleModelProbe(first.result, IDENTITY_PREFIX) && singleModelProbe(raw, SNAPSHOT_PREFIX);
        }
        if (emptyRetry) {
          if (!emptyGeometry(beforeIdentity, beforeSnapshot) || !isDeepStrictEqual(beforeSnapshot, emptyRetry.snapshot)
            || await checkedLayerCount(target, beforeSnapshot, signal) !== emptyRetry.layerCount) {
            return reject('RHINO_MCP_REPAIR_BASELINE_CHANGED', 'The empty draft or its layer count changed.', { operationId, target });
          }
          // Recheck within the same Rhino invocation, after the separate read-only probes.
          toolArgs = { script: guardRepairDocument(snapshotProgram, target, beforeSnapshot)
            + 'if int(_doc.Layers.Count) != ' + emptyRetry.layerCount + ': raise RuntimeError("The draft layers changed.")\n'
            + args.script };
        }
        if (plan) {
          if (!matchesRepairBaseline(beforeIdentity, beforeSnapshot, repair.snapshot, plan.parts)) {
            return reject('RHINO_MCP_REPAIR_BASELINE_CHANGED', 'The draft no longer matches the failed write or already contains a proposed part name.', { operationId, target });
          }
          toolArgs = { script: repairScript(snapshotProgram, target, beforeSnapshot, operationId, plan) };
        }
        emptyCandidate = mode === 'draft' && (name === 'run_python' || name === 'run_csharp') && target.owned === true
          && cleanEmptyDraft(beforeIdentity, beforeSnapshot);
        noWorkingFile = emptyCandidate && await workingFileAbsent();
        signal?.throwIfAborted();
      } catch (error) {
        if (error instanceof RhinoProbeError) return reject(error.code, error.message, { operationId, target });
        return reject('RHINO_MCP_BASELINE_INSPECTION_FAILED', 'The target identity or baseline geometry inspection was not confirmed. The requested tool was not dispatched.', { operationId, target });
      }
      let result;
      try {
        if (!readOnly) {
          exportBaseline = undefined;
          documentWrites++;
        }
        if (plan) repairs.add(repair.operationId);
        if (emptyRetry) repairs.add(emptyRetry.operationId);
        result = await invoke(name, { ...toolArgs, slot: target.slotId }, signal);
      } catch {
        return readOnly ? reject('RHINO_MCP_READ_FAILED', 'The read-only Rhino tool did not return a terminal result.', { operationId, target })
          : { ...markUnknown(operationId, target), ...(plan ? { writeBlocked: true } : {}) };
      }
      let afterSnapshot, afterIdentity, canRetainModel;
      try {
        const checked = await readIdentity(target, signal);
        afterIdentity = checked.identity;
        if (name === 'get_context') {
          // Preserve the router's original text blocks for native verification.
          // Never supply guessed units or combine two different readings.
          const stable = beforeSettings && singleModelProbe(checked.result, IDENTITY_PREFIX)
            && isDeepStrictEqual(beforeSettings, checked.modelSettings);
          result = { ...result, modelSettings: stable ? beforeSettings : null };
        }
        if (!readOnly) {
          const birth = births.get(target.pid);
          const script = materialCandidate && birth?.pregrant === false && birth.processToken === target.processToken
            ? materialSnapshot(snapshotProgram, {
              mode, target, name, before: beforeIdentity, after: afterIdentity, snapshot: beforeSnapshot, result, signal,
              confirmed: !unknown && !targetQuarantine.has(targetKey(target)) && isDeepStrictEqual(bindings.get(target.slotId), target)
                && singleModelProbe(checked.result, IDENTITY_PREFIX),
            }) : snapshotProgram;
          const raw = await invoke('run_python', { script, slot: target.slotId }, signal);
          afterSnapshot = snapshotFrom(raw, target.documentId);
          canRetainModel = mode === 'draft' && target.owned && afterIdentity.documentPath === '' && afterSnapshot.objectCount > 0
            && singleModelProbe(checked.result, IDENTITY_PREFIX) && singleModelProbe(raw, SNAPSHOT_PREFIX);
        }
      } catch {
        // A failed geometry probe after a terminal reply and an identity check is
        // not an outstanding document mutation. Keep the failed observation.
        const settled = !readOnly && !!afterIdentity && !signal?.aborted && !plan && !emptyRetry;
        if (!readOnly && !settled) markUnknown(operationId, target);
        return { ...completed({ operationId, target, toolOutcome: 'completed', inspectionFailed: true, writeBlocked: !readOnly && !settled,
          ...(settled ? { postIdentityVerified: true } : {}),
          ...(beforeSnapshot ? { beforeSnapshot } : {}), ...boundedResult(result),
          error: { code: 'RHINO_MCP_INSPECTION_FAILED', message: 'The tool returned a terminal receipt, but the post-operation inspection did not complete. Do not replay it or claim geometry verification.' } }), ...(!readOnly ? { outcome: 'unknown' } : {}) };
      }
      const snapshots = beforeSnapshot ? { beforeSnapshot, afterSnapshot } : {};
      if (readOnly) return completed({ operationId, target, ...boundedResult(result) });
      function retainVerifiedModel(saved) {
        if (!canRetainModel || signal?.aborted) return;
        try {
          if (savedModelMatches(afterSnapshot, saved, afterIdentity)) rememberModel(target, afterIdentity, afterSnapshot);
        } catch { /* An unavailable export baseline does not invalidate the tool receipt. */ }
      }
      if (plan || emptyRetry) {
        const terminal = boundedResult(result);
        const blockRepair = checkpoint => ({ ...markUnknown(operationId, target), toolOutcome: 'completed', writeBlocked: true,
          ...snapshots, ...terminal, checkpoint, error: { code: 'RHINO_MCP_REPAIR_UNVERIFIED',
            message: 'The corrected geometry or preservation of prior work could not be verified. Do not repeat it.' } });
        if (emptyRetry) {
          if (signal?.aborted || terminal.resultOmitted || result.isError || !result.content?.length
            || jsonBlocks(result).some(value => value.error || value.isError || value.stderr)
            || afterIdentity.documentPath !== '' || afterIdentity.objectCount !== afterSnapshot.objectCount
            || afterSnapshot.objectCount < 1 || beforeSnapshot.units !== afterSnapshot.units || beforeSnapshot.tolerance !== afterSnapshot.tolerance
            || await checkedLayerCount(target, afterSnapshot, signal).catch(() => null) !== emptyRetry.layerCount) {
            return blockRepair({ outcome: 'not_dispatched' });
          }
          const saved = await saveCheckpoint(target, operationId + ':checkpoint', signal, afterSnapshot);
          if (signal?.aborted || !checkpointMatches(afterSnapshot, saved, afterIdentity)) return blockRepair(saved);
          retainVerifiedModel(saved);
          return completed({ operationId, target, toolOutcome: 'completed', emptyRetryVerified: true,
            emptyGeometryLayerCount: emptyRetry.layerCount, ...snapshots, ...terminal, checkpoint: saved, files: saved.files, readback: saved.readback });
        }
        // Keep the previous 3DM intact on partial, ambiguous or failed append.
        if (signal?.aborted || terminal.resultOmitted || afterIdentity.documentPath !== ''
          || afterIdentity.objectCount !== afterSnapshot.objectCount
          || !verifiedRepairDelta(beforeSnapshot, afterSnapshot, plan.parts, repairMarker(result), operationId)) {
          return blockRepair({ outcome: 'not_dispatched' });
        }
        const saved = await saveCheckpoint(target, operationId + ':checkpoint', signal, afterSnapshot);
        if (signal?.aborted || !verifiedRepairCheckpoint(afterSnapshot, saved)) return blockRepair(saved);
        retainVerifiedModel(saved);
        return completed({ operationId, target, toolOutcome: 'completed', repairVerified: true,
          ...snapshots, ...terminal, checkpoint: saved, files: saved.files, readback: saved.readback });
      }
      // The fixed identity probes bracket the script. A checkpoint's sourceState
      // only brackets the save itself and cannot rule out an earlier layer edit.
      const emptyDraftUnchanged = emptyCandidate && !signal?.aborted && isDeepStrictEqual(beforeIdentity, afterIdentity)
        && isDeepStrictEqual(beforeSnapshot, afterSnapshot) && isDeepStrictEqual(bindings.get(target.slotId), target);
      // A script can catch its own construction error. Keep an independent
      // empty-file readback for possible writes even if the router reports success.
      const possibleWrite = /\.\s*(?:Add\w*|Delete\w*|Move\w*|Rotate\w*|Scale\w*|Transform\w*|Replace|ModifyGeometry|BakeGeometry|commit)\s*\(/.test(args.script);
      if (name === 'run_python' && !possibleWrite && emptyDraftUnchanged && noWorkingFile
        && !result.isError && Array.isArray(result.content) && result.content.length && !jsonBlocks(result).some(item => item.error)
        && await workingFileAbsent() && !signal?.aborted) {
        const terminal = boundedResult(result);
        if (!terminal.resultOmitted) return completed({ operationId, target, toolOutcome: 'completed', ...snapshots, ...terminal,
          checkpoint: { outcome: 'not_required', reason: 'unchanged_empty_draft',
            beforeModified: beforeIdentity.documentModified, afterModified: afterIdentity.documentModified } });
      }
      // A failing script may have made partial changes too; preserve those facts and checkpoint them.
      if (signal?.aborted) return completed({ operationId, target, toolOutcome: 'completed', ...snapshots, ...boundedResult(result), checkpoint: { outcome: 'not_dispatched' } });
      const saved = await saveCheckpoint(target, operationId + ':checkpoint', signal);
      if (saved.outcome === 'unknown') return { ...saved, operationId, toolOutcome: 'completed', ...snapshots, ...boundedResult(result), checkpoint: { outcome: 'unknown', operationId: operationId + ':checkpoint' } };
      retainVerifiedModel(saved);
      // Layer creation alone sets RhinoDoc.Modified. Prove only zero geometry,
      // never an unchanged document. A failed optional probe grants no retry.
      let emptyGeometryLayerCount;
      if (mode === 'draft' && name === 'run_python' && target.owned === true && !signal?.aborted
        && terminalPythonLookupFailure(result) && emptyGeometry(beforeIdentity, beforeSnapshot) && emptyGeometry(afterIdentity, afterSnapshot)
        && isDeepStrictEqual(beforeSnapshot, afterSnapshot) && isDeepStrictEqual(bindings.get(target.slotId), target)
        && checkpointMatches(afterSnapshot, saved, afterIdentity)) {
        emptyGeometryLayerCount = await checkedLayerCount(target, afterSnapshot, signal).catch(() => undefined);
      }
      return completed({ operationId, target, toolOutcome: 'completed', ...snapshots, ...boundedResult(result), checkpoint: saved,
        ...(emptyGeometryLayerCount && !signal?.aborted ? { emptyGeometryVerified: true, emptyGeometryLayerCount } : {}),
        ...(emptyDraftUnchanged && !signal?.aborted && saved.readback?.verified === true && saved.readback.objectCount === 0
          && saved.readback.units === beforeSnapshot.units ? { emptyDraftUnchanged: true } : {}),
        ...(saved.files ? { files: saved.files, readback: saved.readback } : {}) });
    }));
  }
  async function saveCheckpoint(target, operationId, signal, expected, expectedModified) {
    let dispatched = false;
    try {
      check(signal);
      const script = checkpointGuard(target, expected, expectedModified)
        + checkpointScript(workingDirectory, digest(operationId).slice(0, 24), target);
      dispatched = true;
      checkpointWrites++;
      const result = await invoke('run_python', { script, slot: target.slotId }, signal);
      if (result.isError === true || jsonBlocks(result).some(value => value.error)) return completed({ operationId, target, toolOutcome: 'completed', checkpointFailed: true, error: { code: 'RHINO_MCP_CHECKPOINT_FAILED', message: 'The native tool completed but its checkpoint was not verified. Inspect the working file and any backup; do not replay the tool.' }, receipt: result, ...boundedResult(result) });
      let facts;
      try { facts = checkpointFrom(result, target); }
      catch { return completed({ operationId, target, toolOutcome: 'completed', checkpointFailed: true, error: { code: 'RHINO_MCP_CHECKPOINT_UNVERIFIED', message: 'The checkpoint returned no complete independent readback proof. Do not claim it was saved or replay the preceding tool.' }, receipt: result, ...boundedResult(result) }); }
      return completed({ operationId, target, ...facts, ...boundedResult(result) });
    } catch { return dispatched ? markUnknown(operationId, target) : completed({ operationId, target, checkpointFailed: true, checkpointNotDispatched: true, error: { code: 'RHINO_MCP_CHECKPOINT_NOT_DISPATCHED', message: 'The completed tool was not checkpointed after cancellation. Do not replay it or claim a saved file.' } }); }
  }
  // Native grants 780s. Leave 30s to return the terminal receipt and never
  // spend the save's 600s tool budget collecting an optional baseline.
  function optionalDeadline(signal, started, reserve = 0) {
    const remaining = Math.floor(750_000 - (performance.now() - started) - reserve);
    if (remaining <= 0) throw new Error('No time remains for optional export verification.');
    const timeout = AbortSignal.timeout(Math.min(remaining, 600_000));
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }
  async function checkpointSnapshot(target, signal) {
    const raw = await invoke('run_python', { script: snapshotProgram, slot: target.slotId }, signal);
    if (singleModelProbe(raw, SNAPSHOT_PREFIX)) return snapshotFrom(raw, target.documentId);
  }
  async function checkpoint(target, operationId, signal, recoverMismatchedCheckpoint = false) {
    return once(operationId, { action: 'checkpoint', target, recoverMismatchedCheckpoint }, () => serializeTarget(target, async () => {
      check(signal);
      if (unknown || targetQuarantine.has(targetKey(target))) return blocked(target);
      if (!sameTarget(bindings.get(target?.slotId), target)) return reject('RHINO_MCP_INVALID_TARGET', 'Checkpoint requires the trusted Rhino target.');
      const started = performance.now();
      const baseline = exportBaseline;
      const changed = () => reject('RHINO_MCP_DRAFT_CHANGED', 'The original live model was not verified for checkpoint recovery.', { operationId, target });
      if (recoverMismatchedCheckpoint !== (baseline?.recoverMismatchedCheckpoint === true)) return changed();
      exportBaseline = undefined;
      const first = await readIdentity(target, signal, recoverMismatchedCheckpoint);
      signal?.throwIfAborted();
      if (recoverMismatchedCheckpoint && (mode !== 'draft' || !target.owned || !isDeepStrictEqual(target, baseline.target)
        || !singleModelProbe(first.result, IDENTITY_PREFIX) || !isDeepStrictEqual(first.identity, baseline.identity))) return changed();
      if (mode !== 'draft' || !target.owned || !integer(first.identity.objectCount) || first.identity.documentPath !== ''
        || typeof first.identity.documentModified !== 'boolean') return saveCheckpoint(target, operationId, signal);
      let before;
      try {
        if (singleModelProbe(first.result, IDENTITY_PREFIX)) {
          before = !recoverMismatchedCheckpoint && baseline && isDeepStrictEqual(baseline.target, target) && isDeepStrictEqual(baseline.identity, first.identity)
            ? baseline.snapshot : await checkpointSnapshot(target, optionalDeadline(signal, started, 600_000));
        }
      } catch { /* Ordinary export can proceed without an optional baseline. */ }
      signal?.throwIfAborted();
      if (recoverMismatchedCheckpoint && !isDeepStrictEqual(before, baseline.snapshot)) return changed();
      const saved = recoverMismatchedCheckpoint
        ? await saveCheckpoint(target, operationId, signal, before, baseline.identity.documentModified)
        : await saveCheckpoint(target, operationId, signal);
      try {
        if (!before || signal?.aborted || !savedModelMatches(before, saved, first.identity)) return saved;
        // Always compare a fresh, complete live snapshot and the reopened
        // file against the baseline. Matching object counts cannot suffice.
        const deadline = optionalDeadline(signal, started);
        const afterSnapshot = await checkpointSnapshot(target, deadline);
        if (!isDeepStrictEqual(before, afterSnapshot)) return saved;
        const last = await readIdentity(target, deadline, true);
        if (deadline.aborted || !singleModelProbe(last.result, IDENTITY_PREFIX) || !isDeepStrictEqual(first.identity, last.identity)) return saved;
        const extended = { ...saved, afterSnapshot, ...(recoverMismatchedCheckpoint && { recoveredMismatchedCheckpoint: true }) };
        // Leave room for the private session key and the transport envelope.
        if (Buffer.byteLength(JSON.stringify(extended)) <= MAX_RESULT - 8192) {
          rememberModel(target, last.identity, afterSnapshot);
          return extended;
        }
      } catch { /* Preserve the verified file and its original terminal receipt. */ }
      return saved;
    }));
  }
  async function closeOwned(target, operationId, signal) {
    return once(operationId, { action: 'closeOwned', target }, () => serializeTarget(target, async () => {
      check(signal);
      if (unknown || targetQuarantine.has(targetKey(target))) return blocked(target);
      if (mode !== 'draft' || !target?.owned || !sameTarget(bindings.get(target.slotId), target)) return reject('RHINO_MCP_CLOSE_FORBIDDEN', 'Only this independent draft may be closed.');
      const { slot } = await readIdentity(target, signal);
      signal?.throwIfAborted();
      // Birth proof identifies our workpiece. The router can subsequently adopt
      // its endpoint without transferring permission to close the Rhino process.
      if (slot.adopted !== false) return reject(
        slot.adopted === true ? 'RHINO_MCP_CANNOT_CLOSE_ADOPTED' : 'RHINO_MCP_CLOSE_FORBIDDEN',
        '当前连接没有关闭 Rhino 实例的权限。文档保持打开，可继续编辑或导出。', { operationId, target },
      );
      let closeReceipt;
      try {
        const result = closeReceipt = await invoke('close_slot', { slot: target.slotId }, signal);
        const closeError = jsonBlocks(result).find(value => value.error?.code === 'cannot_close_adopted')?.error;
        if (closeError) return reject('RHINO_MCP_CANNOT_CLOSE_ADOPTED', String(closeError.message).slice(0, 4000), { operationId, target, ...boundedResult(result) });
        if (result?.isError === true || payload(result)?.closed !== true) return markUnknown(operationId, target, result);
        bindings.delete(target.slotId);
        return completed({ operationId, target, closed: true, ...boundedResult(result) });
      } catch { return markUnknown(operationId, target, closeReceipt); }
    }));
  }
  async function playbackState(target, signal) {
    const { identity, result } = await readIdentity(target, signal, true);
    if (!singleModelProbe(result, IDENTITY_PREFIX)) return;
    const snapshot = await checkpointSnapshot(target, signal);
    if (!snapshot || identity.objectCount !== snapshot.objectCount
      || snapshot.objects.some(item => typeof item.fingerprint !== 'string' || !item.fingerprint.trim())) return;
    return { identity, snapshot };
  }
  async function withPlaybackState(target, signal, work) {
    return serializeTarget(target, async () => {
      check(signal);
      if (target?.transport !== 'official-mcp' || !sameTarget(bindings.get(target.slotId), target) || !validToken(target.processToken)
        || !integer(target.documentId) || !integer(target.pid))
        return reject('RHINO_MCP_INVALID_TARGET', 'An active document binding is required.');
      if (unknown || targetQuarantine.has(targetKey(target))) return blocked(target);
      const before = await playbackState(target, signal).catch(() => undefined);
      if (!before || signal?.aborted || !sameTarget(bindings.get(target.slotId), target))
        return reject('RHINO_PLAYBACK_UNAVAILABLE', 'Could not verify the bound document before playback.');
      return work(before);
    });
  }
  async function motionContext(target, signal) {
    return withPlaybackState(target, signal, ({ identity, snapshot }) => {
      const context = motionContextFrom(snapshot);
      return context ? completed({ target, identity, context })
        : reject('RHINO_PLAYBACK_UNAVAILABLE', 'Invalid geometry for motion planning.');
    });
  }
  // A motion plan can only select objects from the just-verified geometry.
  // No script or output path is accepted and no draft is created or saved.
  async function playback(target, animate, record, signal, motionPlan) {
    if (typeof animate !== 'boolean' || typeof record !== 'boolean')
      return reject('RHINO_MCP_INVALID_TARGET', 'An active document binding is required.');
    const plan = animate && motionPlan !== undefined ? checkedMotionPlan(motionPlan) : undefined;
    if (motionPlan !== undefined && !plan) return reject('RHINO_MCP_INVALID_REQUEST', 'Invalid Rhino motion plan.');
    return withPlaybackState(target, signal, async before => {
      if (plan) {
        const context = motionContextFrom(before.snapshot);
        const ids = new Set(context?.objects.map(obj => obj.id));
        if (context?.sourceKey !== plan.sourceKey || !plan.tracks.every(track => track.ids.every(id => ids.has(id))))
          return reject('RHINO_PLAYBACK_UNAVAILABLE', 'The motion plan does not match the bound geometry.');
      }
      const script = [
        'from System.Diagnostics import Process',
        'if (Process.GetCurrentProcess().Id != ' + target.pid
          + ' or int(Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks) != ' + target.processToken
          + ' or __rhino_doc__.RuntimeSerialNumber != ' + target.documentId + '):',
        '    raise RuntimeError("Rhino playback binding changed.")',
        '_drawer_motion_plan = ' + (plan ? JSON.stringify(plan.tracks) : 'None'),
        playbackProgram.replace('__DRAWER_ANIMATE__ = False', '__DRAWER_ANIMATE__ = ' + (animate ? 'True' : 'False'))
          .replace('__DRAWER_RECORD__ = False', '__DRAWER_RECORD__ = ' + (record ? 'True' : 'False')),
      ].join('\n');
      const failed = () => reject('RHINO_PLAYBACK_UNVERIFIED', 'No verified native presentation.', { toolsNotDispatched: false });
      try {
        const result = await invoke('run_python', { script, slot: target.slotId }, signal);
        const after = await playbackState(target, signal);
        if (signal?.aborted || !isDeepStrictEqual(before, after) || !sameTarget(bindings.get(target.slotId), target)) return failed();
        const proof = playbackProof(result, before.identity.objectCount, animate, record, plan);
        return proof ? completed({ target, identity: after.identity, geometryUnchanged: true, proof }) : failed();
      } catch { return failed(); }
    });
  }
  async function identity(target, signal) {
    if (!sameTarget(bindings.get(target?.slotId), target) && !sameTarget(unknown?.target, target)) return reject('RHINO_MCP_INVALID_TARGET', 'The identity probe requires a trusted session target.');
    const checked = await readIdentity(target, signal);
    return completed({ target, identity: checked.identity, ...boundedResult(checked.result) });
  }
  async function disconnect() {
    if (disposed) return;
    await client.close();
    disposed = true;
  }
  async function dispose(signal) {
    return serial(async () => {
      check(signal);
      if (unknown) return blocked();
      if ([...bindings.values()].some(target => target.owned)) return reject('RHINO_MCP_OWNED_SLOT_OPEN', 'Save and explicitly close the owned draft before disposing its router.');
      await disconnect();
      return completed({ disposed: true });
    });
  }
  return { info: () => completed({ scopeHash }), catalog, listSlots, spawnDraft, bindTarget, call, checkpoint, exportModel: checkpoint, closeOwned, identity, motionContext, playback, dispose, [disconnectRouter]: disconnect };
}

// Called only through Native's dedicated, account-keyed features-host pipe.
export function createRhinoNativeMcpHandler(create = createRhinoNativeMcp) {
  const sessions = new Map();
  let draining;
  const handle = (request, context) => draining
    ? Promise.resolve(failure('RHINO_MCP_SESSION_CLOSING', 'The Rhino router is closing.'))
    : dispatchRhinoNativeMcp(sessions, create, request, context);
  // EOF ends the parent pipe, not the user's Rhino session. Never send
  // close_slot, replay an operation or change an unknown result to success.
  handle.endOfInput = () => draining ??= Promise.allSettled([...sessions.values()].map(async entry => {
    const api = await entry.pending;
    await Promise.allSettled([...entry.active, entry.closing]);
    await api[disconnectRouter]();
  }));
  return handle;
}
export const handleRhinoNativeMcp = createRhinoNativeMcpHandler();

async function dispatchRhinoNativeMcp(sessions, create, request, context) {
  const { sessionKey, action } = request;
  if (Object.hasOwn(request, 'verifyDeliveryPath') || Object.hasOwn(request, 'verifiedDeliveryPath')) {
    return failure('RHINO_MCP_INVALID_REQUEST', 'The delivery path is restricted to verified model bindings.');
  }
  if (Object.hasOwn(request, 'recoverMismatchedCheckpoint') && (action !== 'checkpoint' || request.recoverMismatchedCheckpoint !== true)) {
    return failure('RHINO_MCP_INVALID_REQUEST', 'Invalid guarded checkpoint request.');
  }
  if (Object.hasOwn(request, 'motionPlan') && (action !== 'playback' || request.animate !== true || !request.motionPlan)) {
    return failure('RHINO_MCP_INVALID_REQUEST', 'A motion plan requires animated playback.');
  }
  if ((action === 'playback' || action === 'motionContext') && Object.keys(request).some(key =>
    !['id', 'operation', 'conversationId', 'sessionKey', 'action', 'target'].includes(key)
      && (action !== 'playback' || !['animate', 'record', 'motionPlan'].includes(key)))) {
    return failure('RHINO_MCP_INVALID_REQUEST', 'Invalid private playback fields.');
  }
  const resumeModel = Object.hasOwn(request, 'savedModelDraft');
  if (resumeModel && (action !== 'bindTarget' || !request.savedModelDraft || Object.hasOwn(request, 'savedEmptyDraft')
    || Object.hasOwn(request, 'recoverEmptyDraft'))) return failure('RHINO_MCP_INVALID_REQUEST', 'Invalid model draft binding.');
  if (Object.hasOwn(request, 'repairOf') || Object.hasOwn(request, 'emptyRetryOf')
    || ((Object.hasOwn(request, 'repair') || Object.hasOwn(request, 'emptyRetry')) && action !== 'call')) {
    return failure('RHINO_MCP_INVALID_REPAIR', 'Native must resolve repair evidence for a single call.');
  }
  if (!validId(sessionKey) || !['create', 'catalog', 'listSlots', 'spawnDraft', 'bindTarget', 'call', 'checkpoint', 'exportModel', 'closeOwned', 'identity', 'motionContext', 'playback', 'dispose'].includes(action)) return failure('RHINO_MCP_INVALID_REQUEST', 'Invalid private Rhino MCP operation.');
  const key = `${context.directory}\0${context.conversationKey}\0${sessionKey}`;
  let entry = sessions.get(key);
  const reply = value => boundRhinoNativeReply({ sessionKey, ...value });
  try {
    if (action === 'create') {
      const config = { mode: request.mode, routerPath: request.routerPath, rhinoExePath: request.rhinoExePath, home: request.home, workingDirectory: request.workingDirectory, version: request.version ?? '9' };
      const fingerprint = digest(canonical(config));
      if (entry && entry.fingerprint !== fingerprint) return reply(failure('RHINO_MCP_SESSION_ID_CONFLICT', 'A Rhino session cannot silently change its router or scope.'));
      if (!entry) {
        if (sessions.size >= 32) return reply(failure('RHINO_MCP_SESSION_LIMIT', 'Too many native Rhino sessions are open.'));
        entry = { fingerprint, pending: create({ ...config, signal: context.signal }), active: new Set() };
        sessions.set(key, entry);
        try { entry.api = await entry.pending; } catch (error) { sessions.delete(key); throw error; }
      }
      const api = await entry.pending;
      if (entry.closing) return reply(failure('RHINO_MCP_SESSION_CLOSING', 'The Rhino router is closing.'));
      return reply(api.info());
    }
    if (!entry) return reply(failure('RHINO_MCP_SESSION_NOT_FOUND', 'The trusted Rhino session has not been created.'));
    const api = await entry.pending;
    if (entry.closing) {
      if (action === 'dispose') return reply(await entry.closing);
      return reply(failure('RHINO_MCP_SESSION_CLOSING', 'The Rhino router is closing.'));
    }
    if (action === 'dispose') {
      entry.closing = (async () => {
        await Promise.allSettled([...entry.active]);
        const result = await api.dispose(context.signal);
        if (result.outcome === 'completed' && sessions.get(key) === entry) sessions.delete(key);
        return result;
      })();
      try { return reply(await entry.closing); } finally { entry.closing = undefined; }
    }
    const args = action === 'call' ? [{ operationId: request.operationId, target: request.target, name: request.name, args: request.args,
      ...(Object.hasOwn(request, 'repair') ? { repair: request.repair } : {}),
      ...(Object.hasOwn(request, 'emptyRetry') ? { emptyRetry: request.emptyRetry } : {}) }, context.signal]
      : action === 'spawnDraft' ? [request.operationId, context.signal]
      : action === 'checkpoint' ? [request.target, request.operationId, context.signal, request.recoverMismatchedCheckpoint]
      : ['closeOwned', 'exportModel'].includes(action) ? [request.target, request.operationId, context.signal]
      : action === 'listSlots' ? [context.signal, { identities: true }]
      : action === 'bindTarget' ? [request.target, context.signal, request.originSpawn,
        request.recoverEmptyDraft === true || request.savedEmptyDraft || resumeModel ? sessionKey : undefined,
        request.savedEmptyDraft, request.savedModelDraft, request.conversationId]
      : action === 'playback' ? [request.target, request.animate, request.record, context.signal, request.motionPlan]
      : action === 'identity' || action === 'motionContext' ? [request.target, context.signal] : [context.signal];
    const work = api[action](...args);
    entry.active.add(work);
    try { return reply(await work); } finally { entry.active.delete(work); }
  } catch (error) {
    // No raw exception/argv/environment/script content crosses the pipe.
    if (action === 'bindTarget' || action === 'spawnDraft') {
      if (context.signal?.aborted) return reply(failure('RHINO_MCP_PREPARATION_CANCELLED', 'Rhino preparation was cancelled.'));
      // spawnDraft handles every exception after invoking spawn_slot as unknown.
      if (action === 'spawnDraft') return reply(failure('RHINO_MCP_SLOT_LIST_FAILED', 'Could not list Rhino instances before launch.'));
      if (error instanceof RhinoProbeError) return reply(failure(error.code, error.message));
      return reply(failure('RHINO_MCP_IDENTITY_UNAVAILABLE', 'Could not verify the original Rhino instance and document.'));
    }
    return reply(failure('RHINO_MCP_OPERATION_REJECTED', 'The Rhino operation could not pass connection, identity or cancellation checks. No target tool was dispatched.'));
  }
}
