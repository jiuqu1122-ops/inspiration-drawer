import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { tmpdir } from 'node:os';
import process from 'node:process';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { checkpointScript, IDENTITY_SCRIPT, snapshotProgram, verifyCheckpointScript } from '../../src-tauri/harness-host/features/rhino-native-checkpoint.mjs';
import { buildRhinoRepairPlan, inspectRhinoRepairScript } from '../../src-tauri/harness-host/features/rhino-native-repair-plan.mjs';
import { repairScript } from '../../src-tauri/harness-host/features/rhino-native-repair.mjs';
import { boundRhinoNativeReply, createRhinoNativeMcp, createRhinoNativeMcpHandler } from '../../src-tauri/harness-host/features/rhino-native-mcp.mjs';
import { hasLocalFeature } from '../../src-tauri/harness-host/features/dispatch.mjs';
const require = createRequire(new URL('../../src-tauri/harness-host/package.json', import.meta.url));
const { StdioClientTransport, getDefaultEnvironment } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/client/stdio')).href);
const fixture = fileURLToPath(new URL('./fixtures/rhino-native-mcp-fixture.mjs', import.meta.url));
const temporary = process.env.DRAWER_RHINO_TEST_ROOT || tmpdir();

async function setup(t, config = {}) {
  const directory = await mkdtemp(join(temporary, 'rhino-mcp-'));
  const log = join(directory, 'calls.jsonl');
  const transports = [];
  const connect = flags => createRhinoNativeMcp({ mode: config.mode ?? 'draft', routerPath: process.execPath, home: config.mode === 'live' ? undefined : join(directory, 'home'), workingDirectory: directory, version: config.version ?? '9', toolTimeoutMs: config.timeout ?? 1500, receiptBudgetBytes: config.receiptBudgetBytes, bootstrapDelayMs: 1 }, {
    transportFactory: launch => {
      if (config.mode === 'live') {
        assert.equal(launch.env.DRAWER_RHINO_OFFICIAL_DRAFT, undefined);
        assert.equal(launch.env.RHINOCODE_BLOCK_INTERNET, undefined);
      } else {
        assert.equal(launch.env.DRAWER_RHINO_OFFICIAL_DRAFT, '1');
        assert.equal(launch.env.RHINOCODE_BLOCK_INTERNET, config.version === '8' ? undefined : '1');
      }
      const transport = new StdioClientTransport({ command: process.execPath, args: [fixture], cwd: directory, env: { ...getDefaultEnvironment(), DRAWER_RHINO_FIXTURE: JSON.stringify({ ...flags, directory, log }) }, stderr: 'pipe', maxBufferSize: 64 * 1024 * 1024 });
      transports.push(transport);
      return transport;
    },
  });
  t.after(async () => { await Promise.all(transports.map(transport => transport.close())); await rm(directory, { recursive: true, force: true }); });
  const calls = async () => { try { return (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };
  return { api: await connect(config), connect, calls, directory, transport: transports[0] };
}
async function draft(t, config) { const f = await setup(t, config); const spawned = await f.api.spawnDraft('spawn-1'); assert.equal(spawned.outcome, 'completed'); return { ...f, target: spawned.target, birthProof: spawned.birthProof }; }

const inspection = target => ({ operationId: 'inspect', target, name: 'run_python', args: { script: 'print("Fixture API response")' } });

const stagedProof = { objectCount: 2, stageCount: 2, animated: false, restored: true, frames: 2 };
async function playbackFixture(t, { proof = stagedProof, stdout, ...flags } = {}) {
  const lookupBlock = JSON.stringify({ payload: { stdout: stdout ?? 'DRAWER_PROCESS_REPLAY_V1 ' + JSON.stringify(proof) + '\n', stderr: '' } });
  const { api, calls, directory, transport } = await setup(t, {
    mode: 'live', count: 2, repairCase: true, emptyScript: true, lookupBlock, ...flags,
  });
  const handle = createRhinoNativeMcpHandler(async () => api);
  const request = fields => handle({ id: 'test', operation: 'rhino_native_mcp', conversationId: 'test', sessionKey: 'bound', ...fields },
    { directory, conversationKey: 'test' });
  assert.equal((await request({ action: 'create', mode: 'live', routerPath: process.execPath, workingDirectory: directory })).outcome, 'completed');
  const [slot] = (await request({ action: 'listSlots' })).slots;
  const { target } = await request({ action: 'bindTarget', target: { ...slot, owned: false, transport: 'official-mcp' } });
  assert.ok(target);
  const offset = (await calls()).length;
  return { target, transport, play: args => request({ action: 'playback', target, animate: false, record: false, ...args }),
    context: args => request({ action: 'motionContext', target, ...args }),
    probes: async () => (await calls()).slice(offset) };
}

test('private playback captures only the pinned viewport, comparing geometry without checkpointing or saving', async t => {
  const send = t.mock.method(StdioClientTransport.prototype, 'send');
  const proof = { ...stagedProof, animated: true, frames: 61, images: Array(61).fill('/9j/2Q==') };
  const stdout = 'DRAWER_PROCESS_REPLAY_V1 {"objectCount": 2, "stageCount": 2, "animated": true, "restored": true, "frames": 61, "images": '
    + JSON.stringify(proof.images) + '}\n';
  const { target, play, probes } = await playbackFixture(t, { stdout });
  const receipt = await play({ animate: true, record: true });
  assert.equal(receipt.outcome, 'completed', JSON.stringify(receipt.error));
  assert.equal(receipt.geometryUnchanged, true);
  assert.deepEqual(receipt.target, target);
  assert.deepEqual(receipt.proof, proof);
  assert.equal(receipt.checkpoint, undefined);
  const calls = await probes();
  assert.deepEqual(calls.map(c => c.kind), ['list_slots', 'identity', 'snapshot', 'user-script', 'list_slots', 'identity', 'snapshot']);
  assert.ok(calls.every(c => c.kind === 'list_slots' || c.slot === target.slotId));
  const commands = send.mock.calls.map(c => c.arguments[0]?.params?.arguments?.script).filter(s => s?.includes('DRAWER_PROCESS_REPLAY_V1'));
  assert.equal(commands.length, 1);
  assert.ok(commands[0].includes('Process.GetCurrentProcess().Id != ' + target.pid));
  assert.ok(commands[0].includes('.Ticks) != ' + target.processToken));
  assert.ok(commands[0].includes('__rhino_doc__.RuntimeSerialNumber != ' + target.documentId));
  assert.match(commands[0], /^_drawer_motion_plan = None$/mu);
  assert.match(commands[0], /__DRAWER_ANIMATE__ = True\r?\n__DRAWER_RECORD__ = True/u);
  assert.match(commands[0], /view\.CaptureToBitmap\(/u);
});

// Fixed vectors for the fixture's "existing-solid" and "new-solid" object fingerprints.
const sliding = { ids: ['11111111-1111-4111-8111-111111111111'], move: [2.5, -4, 0], axis: [0, 0, 1], pivot: [0, 0, 0], degrees: 0 };
const spinning = { ids: ['22222222-2222-4222-8222-222222222222'], move: [0, 0, 0], axis: [1, 1, 0], pivot: [-2, 0, 3], degrees: -360 };
const coordinated = { sourceKey: '8cbacb1e8eba685a35c9e93e454d333bc82791c0eba336abde865d374103d90b', tracks: [sliding, spinning] };
const single = { sourceKey: 'fe4de6782a25c932619f374fbff1a8ab998649adc4f8883c00955050cf7bc6fd', tracks: [sliding] };

// The shared fixture predates visibility fields. Add the live probe's flags only
// to geometry snapshots while leaving the SDK, slot and identity probes intact.
async function motionFixture(t, options, alter = objects => objects) {
  const fixture = await playbackFixture(t, options);
  const { transport } = fixture;
  const receive = transport.onmessage;
  const marker = 'INSPIRATION_DOCUMENT_GEOMETRY_V1:';
  transport.onmessage = frame => {
    const block = frame.result?.content?.[0];
    if (block?.type === 'text' && block.text.includes(marker)) {
      const data = JSON.parse(block.text);
      const snapshot = JSON.parse(data.payload.stdout.slice(marker.length));
      snapshot.objects = alter(snapshot.objects.map(obj => ({ ...obj, visible: true, hidden: false })));
      snapshot.objectCount = snapshot.objects.length;
      data.payload.stdout = marker + JSON.stringify(snapshot);
      block.text = JSON.stringify(data);
    }
    receive(frame);
  };
  return fixture;
}

test('private motionContext summarizes only visible objects but keys the full sorted live geometry', async t => {
  const label = '组🔩'.repeat(45);
  const { target, context, probes, play } = await motionFixture(t, {}, ([a, b]) => [{ ...b, hidden: true }, { ...a, name: label }]);
  const result = await context();
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(result.target, target);
  assert.equal(result.identity.documentId, target.documentId);
  assert.equal(result.identity.objectCount, 2);
  assert.deepEqual(result.context, { sourceKey: coordinated.sourceKey, units: 'Millimeters', objects: [
    { id: sliding.ids[0], name: '组🔩'.repeat(40), min: [-8, -8, 20], max: [8, 8, 21], geometryType: 'Rhino.Geometry.Brep' },
  ] });
  assert.deepEqual((await probes()).map(c => c.kind), ['list_slots', 'identity', 'snapshot']);
  assert.equal((await play({ animate: true, motionPlan: coordinated })).error.code, 'RHINO_PLAYBACK_UNAVAILABLE');
  assert.ok((await probes()).every(c => c.kind !== 'user-script'));
});

test('private motionContext never returns a partial selection above 128 visible objects', async t => {
  let visibleCount = 129;
  const { context } = await motionFixture(t, { count: 129 }, ([obj]) => Array.from({ length: 129 }, (_, i) => ({
    ...obj, id: 'abcdabcd-1234-1234-1234-' + String(i).padStart(12, '0'), visible: i < visibleCount,
  })));
  const large = await context();
  assert.deepEqual(large.context.objects, []);
  visibleCount = 128;
  const smaller = await context();
  assert.equal(smaller.context.objects.length, 128);
  assert.equal(smaller.context.sourceKey, large.context.sourceKey);
});

test('private motionContext accepts only the bound target and requires a fresh verified snapshot', async t => {
  const { target, context, probes } = await motionFixture(t, { changeSnapshot: 2 });
  for (const args of [{ script: 'print(1)' }, { animate: true }, { record: false }, { motionPlan: single },
    { target: { ...target, documentId: target.documentId + 1 } }]) {
    const result = await context(args);
    assert.equal(result.outcome, 'rejected');
    assert.equal(result.toolsNotDispatched, true);
  }
  assert.deepEqual(await probes(), []);
  assert.equal((await context()).context.sourceKey, coordinated.sourceKey);
  assert.notEqual((await context()).context.sourceKey, coordinated.sourceKey);
  const bad = await playbackFixture(t, { errorSnapshot: true });
  assert.equal((await bad.context()).error.code, 'RHINO_PLAYBACK_UNAVAILABLE');
});

test('private playback sends only checked motion tracks to the pinned viewport and clears them on the next call', async t => {
  const send = t.mock.method(StdioClientTransport.prototype, 'send');
  const proof = { ...stagedProof, animated: true, frames: 61, images: Array(61).fill('/9j/2Q==') };
  const { play, probes } = await motionFixture(t, { proof });
  for (const args of [{ motionPlan: coordinated }, {}]) {
    const result = await play({ ...args, animate: true, record: true });
    assert.equal(result.outcome, 'completed');
    assert.deepEqual(result.proof, proof);
    assert.equal(result.geometryUnchanged, true);
  }
  const scripts = send.mock.calls.map(c => c.arguments[0]?.params?.arguments?.script).filter(s => s?.includes('DRAWER_PROCESS_REPLAY_V1'));
  assert.equal(scripts.length, 2);
  assert.ok(scripts[0].includes('_drawer_motion_plan = ' + JSON.stringify(coordinated.tracks) + '\n'));
  assert.ok(!scripts[0].includes(coordinated.sourceKey));
  assert.match(scripts[1], /^_drawer_motion_plan = None$/mu);
  assert.ok((await probes()).every(c => ['list_slots', 'identity', 'snapshot', 'user-script'].includes(c.kind)));
});

test('private playback accepts a single visible moving part only with a matching one-track plan', async t => {
  const proof = { objectCount: 1, stageCount: 1, animated: true, frames: 61, restored: true };
  const { play } = await motionFixture(t, { count: 1, proof });
  assert.deepEqual((await play({ animate: true, motionPlan: single })).proof, proof);
  assert.equal((await play({ animate: true })).error.code, 'RHINO_PLAYBACK_UNVERIFIED');
  const both = await motionFixture(t, { proof: { ...proof, objectCount: 2 } });
  assert.equal((await both.play({ animate: true, motionPlan: coordinated })).error.code, 'RHINO_PLAYBACK_UNVERIFIED');
  const hidden = await motionFixture(t, { proof });
  const grouped = { ...coordinated, tracks: [{ ...sliding, ids: [...sliding.ids, ...spinning.ids] }] };
  assert.equal((await hidden.play({ animate: true, motionPlan: grouped })).error.code, 'RHINO_PLAYBACK_UNVERIFIED');
});

test('private playback rejects malformed, oversized or executable motion data before contacting the document', async t => {
  const { play, probes } = await playbackFixture(t);
  const ids = Array.from({ length: 128 }, (_, i) => 'abcdabcd-1234-1234-1234-' + String(i).padStart(12, '0'));
  const invalid = [
    null, undefined, {}, { ...coordinated, script: 'bad' }, { ...coordinated, sourceKey: coordinated.sourceKey.toUpperCase() },
    { ...coordinated, sourceKey: 'a'.repeat(63) }, { ...coordinated, tracks: [] },
    { ...coordinated, tracks: ids.slice(0, 7).map(id => ({ ...sliding, ids: [id] })) },
    { ...coordinated, tracks: [sliding, { ...spinning, ids }] },
    { ...coordinated, tracks: [{ ...sliding, ids: [ids[0]] }, { ...spinning, ids: [ids[0].toUpperCase()] }] },
    ...[
      { script: 'bad' }, { ids: [] }, { ids: ['bad'] }, { ids: [sliding.ids[0] + '";print(1)'] },
      { ids: ['00000000-0000-0000-0000-000000000000'] },
      { ids: [...sliding.ids, ...sliding.ids] }, { ids: sliding.ids[0] }, { ids: [null] }, { degrees: '42' },
      { axis: [0, 0, 0] }, { pivot: [0, 0] }, { axis: [0, NaN, 1] }, { degrees: Infinity }, { degrees: 361 }, { degrees: -361 },
      { move: [0, 0, 0] }, { move: [1, 2, 3, 4] }, { move: [1, '0', 2] }, { move: [-1e9 - 1, 0, 0] }, { pivot: [1e9 + 1, 0, 0] },
    ].map(change => ({ ...coordinated, tracks: [{ ...sliding, ...change }] })),
    ...Object.keys(sliding).map(key => ({ ...coordinated, tracks: [Object.fromEntries(Object.entries(sliding).filter(([k]) => k !== key))] })),
  ];
  for (const args of [{ motionPlan: coordinated }, { action: 'identity', animate: true, motionPlan: coordinated },
    ...invalid.map(motionPlan => ({ animate: true, motionPlan }))]) {
    const result = await play(args);
    assert.equal(result.error?.code, 'RHINO_MCP_INVALID_REQUEST', JSON.stringify(args));
    assert.equal(result.toolsNotDispatched, true);
  }
  assert.deepEqual(await probes(), []);
});

test('private playback checks all live fingerprints and selected IDs immediately before presenting a motion plan', async t => {
  const absent = { ...sliding, ids: ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'] };
  for (const [options, motionPlan] of [
    [{}, { ...coordinated, tracks: [absent] }],
    [{}, single], // A hash of just the selected object must not match a two-object document.
    [{ changeSnapshot: 1 }, { ...coordinated, tracks: [spinning] }], // An unselected object changed.
  ]) {
    const { play, probes } = await motionFixture(t, options);
    const result = await play({ animate: true, motionPlan });
    assert.equal(result.error?.code, 'RHINO_PLAYBACK_UNAVAILABLE');
    assert.equal(result.toolsNotDispatched, true);
    assert.deepEqual((await probes()).map(c => c.kind), ['list_slots', 'identity', 'snapshot']);
  }
  const { play } = await motionFixture(t, { proof: { ...stagedProof, animated: true, frames: 61 }, changeSnapshot: 2 });
  const result = await play({ animate: true, motionPlan: coordinated });
  assert.equal(result.error?.code, 'RHINO_PLAYBACK_UNVERIFIED');
  assert.equal(result.toolsNotDispatched, false);
});

test('private playback captures six frames per recorded stage and passes through only the validated model key', async t => {
  const proof = { ...stagedProof, frames: 12, images: Array.from({ length: 12 }, (_, i) => 'image' + i), modelKey: 'a9'.repeat(32) };
  const { play } = await playbackFixture(t, { proof: { ...proof, unrelated: 'discard' } });
  const receipt = await play({ record: true });
  assert.equal(receipt.outcome, 'completed');
  assert.deepEqual(receipt.proof, proof);
});

test('private playback supports a single escaped stdout layer from older routers', async t => {
  const line = 'DRAWER_PROCESS_REPLAY_V1 ' + JSON.stringify(stagedProof) + '\n';
  const { play } = await playbackFixture(t, {
    escapedStdout: true, stdout: JSON.stringify(line).slice(1, -1).replaceAll('\\"', '\\u0022'),
  });
  assert.deepEqual((await play()).proof, stagedProof);
});

test('private playback denies script injection and mismatched bindings before any tool runs', async t => {
  const { target, play, probes } = await playbackFixture(t);
  for (const args of [
    { script: 'print("not allowed")' }, { args: { script: 'other' } }, { path: 'somewhere.mp4' },
    { animate: 'True' }, { record: 1 }, { sessionKey: 'other' },
    ...[{ pid: target.pid + 1 }, { documentId: target.documentId + 1 }, { processToken: '638000000000000000' },
      { slotId: 'another' }, { port: target.port + 1 }, { owned: true }].map(change => ({ target: { ...target, ...change } })),
  ]) {
    const receipt = await play(args);
    assert.equal(receipt.outcome, 'rejected');
    assert.equal(receipt.toolsNotDispatched, true);
  }
  assert.deepEqual(await probes(), []);
  assert.deepEqual((await play()).proof, stagedProof);
});

test('private playback stops before dispatch if the document changed or a fresh geometry probe is absent', async t => {
  for (const flags of [{ changeDocumentAtBind: true }, { errorSnapshot: true }, { duplicateSnapshot: true }]) {
    const { play, probes } = await playbackFixture(t, flags);
    const receipt = await play();
    assert.equal(receipt.error.code, 'RHINO_PLAYBACK_UNAVAILABLE');
    assert.equal(receipt.toolsNotDispatched, true);
    assert.ok((await probes()).every(c => ['list_slots', 'identity', 'snapshot'].includes(c.kind)));
  }
});

test('private playback does not certify changed geometry, a lost binding, missing proof or invalid captures', async t => {
  for (const flags of [
    { changeSnapshot: 2 }, { drift: true }, { badSnapshot: 2 }, { dirtyAfter: true },
    { stdout: 'No marker' }, { proof: { restored: true } }, { proof: { ...stagedProof, restored: false } },
    { proof: { ...stagedProof, objectCount: 3 } }, { proof: { ...stagedProof, frames: 1 } },
    { record: true, proof: { ...stagedProof, images: ['one', 'two'] } },
    { record: true, proof: { ...stagedProof, frames: 11, images: Array(11).fill('image') } },
    { record: true, proof: { ...stagedProof, frames: 12, images: Array(11).fill('image') } },
    { proof: { ...stagedProof, frames: 12 } },
    ...[null, ['a'.repeat(64)], 'a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64)].map(modelKey => ({ proof: { ...stagedProof, modelKey } })),
    { animate: true, proof: { ...stagedProof, animated: true, frames: 60 } },
  ]) {
    const { play, probes } = await playbackFixture(t, flags);
    const receipt = await play({ animate: !!flags.animate, record: !!flags.record });
    assert.equal(receipt.error?.code, 'RHINO_PLAYBACK_UNVERIFIED', JSON.stringify(flags));
    assert.equal(receipt.toolsNotDispatched, false);
    assert.equal(receipt.proof, undefined);
    assert.equal((await probes()).filter(c => c.kind === 'user-script').length, 1);
    assert.ok((await probes()).every(c => ['list_slots', 'identity', 'snapshot', 'user-script'].includes(c.kind)));
  }
});

test('private playback keeps zero-frame explanations for missing hinges and too few visible objects', async t => {
  for (const animate of [true, false]) {
    const proof = { ...stagedProof, frames: 0, ...(animate ? {} : { objectCount: 1, stageCount: 1 }) };
    const { play } = await playbackFixture(t, { proof });
    assert.deepEqual((await play({ animate, record: true })).proof, proof);
  }
});

test('private playback cannot bypass or clear the lock for a dispatched write without a terminal receipt', async t => {
  const { api, target, calls } = await draft(t, { dropWrite: true, timeout: 200 });
  const write = { operationId: 'pending', target, name: 'make_surface' };
  assert.equal((await api.call(write)).outcome, 'unknown');
  const offset = (await calls()).length;
  const playback = await api.playback(target, true, false);
  assert.equal(playback.error.code, 'RHINO_MCP_UNRESOLVED_WRITE');
  assert.equal((await api.motionContext(target)).error.code, 'RHINO_MCP_UNRESOLVED_WRITE');
  assert.equal(playback.blockedOperationId, write.operationId);
  assert.equal((await api.call({ ...write, operationId: 'next' })).error.code, 'RHINO_MCP_UNRESOLVED_WRITE');
  assert.equal((await calls()).length, offset);
});

const rimScript = 'add_part(rg.Brep.CreateFromTorus(rg.Torus(rg.Plane.WorldXY, 8, 0.4)), "Rim")';
async function partialDraft(t, config = {}) {
  const f = await draft(t, { repairCase: true, geometryFailure: true, ...config });
  const failure = await f.api.call(inspection(f.target));
  assert.equal(failure.afterSnapshot.objectCount, 1);
  assert.equal(JSON.parse(failure.result.content[0].text).payload.error, 'Failed');
  return { ...f, input: { operationId: 'repair-1', target: f.target, name: 'run_python', args: { script: rimScript },
    repair: { operationId: failure.operationId, snapshot: failure.afterSnapshot } } };
}
test('restricted repair preflight admits finite solid construction and refuses general Python or excessive expressions', () => {
  const script = `# A rail and a rim
points = [rg.Point3d(8*math.sin(i*math.pi/30), 8*math.cos(i*math.pi/30), i/4) for i in range(61)]
rail = rg.Curve.CreateInterpolatedCurve(points, 3)
handle = rg.Brep.CreatePipe(rail, 0.3, False, rg.PipeCapMode.Round, True, 0.01, 0.02)
add_part(handle[0], '把手')
${rimScript}`;
  assert.equal(inspectRhinoRepairScript(script), undefined);
  const plan = buildRhinoRepairPlan(script);
  assert.equal(plan.steps.filter(step => step.key === 'Point3d').length, 61);
  assert.deepEqual(plan.parts.map(part => part.name), ['把手', 'Rim']);
  for (const snippet of ['import Rhino', 'exec("x")', 'x = __rhino_doc__', 'rg = 1', 'doc.Objects.Clear()',
    'x = math.__dict__', 'x = rg.RhinoDoc.ActiveDoc', 'x = rg.Point3d.Origin.GetType()',
    'x = rg.Brep.CreateFromTorus(rg.Circle(9), 0.5)', 'x = rg.Torus(rg.Circle(8), 0, 0.4)',
    'x = [i for i in range(257)]', 'x = [[i for i in range(2)] for j in range(2)]',
    'x = 2**100000', 'x = math.sqrt(-2)', 'x = 1/0', 'x = 1; run()', rimScript]) {
    assert.match(inspectRhinoRepairScript(snippet + '\n' + rimScript), /补做脚本未发送/u, snippet);
  }
});

test('a repair requires a fresh matching owned draft, constrained arguments and a new operation', async t => {
  const { api, calls, input } = await partialDraft(t);
  assert.equal((await api.catalog()).partialRepairVersion, 1);
  const changed = globalThis.structuredClone(input.repair);
  changed.snapshot.objects[0].fingerprint = 'stale';
  let index = 0;
  for (const override of [
    { name: 'get_context' }, { name: 'make_surface' }, { repair: null }, { repair: changed },
    { args: { script: 'import Rhino\n' + rimScript } }, { args: { script: rimScript, slot: input.target.slotId } },
    { args: { script: rimScript.replace('Rim', 'cUP') } }, { args: { ...input.args, repair: input.repair } },
  ]) {
    const receipt = await api.call({ ...input, ...override, operationId: 'invalid-' + index++ });
    assert.equal(receipt.outcome, 'rejected');
    assert.equal(receipt.toolsNotDispatched, true);
  }
  assert.equal((await calls()).filter(c => c.kind === 'repair').length, 0);
  const live = await setup(t, { mode: 'live' });
  const [slot] = (await live.api.listSlots(undefined, { identities: true })).slots;
  const { target } = await live.api.bindTarget({ ...slot, owned: false, transport: 'official-mcp' });
  assert.equal((await live.api.call({ ...input, target })).error.code, 'RHINO_MCP_INVALID_REPAIR');
  assert.equal((await live.calls()).some(c => c.kind === 'repair'), false);
});

test('a solid mesh, SubD or converted extrusion cannot pass the Brep-only guard even with a matching snapshot', async t => {
  for (const originalType of ['Rhino.Geometry.Mesh', 'Rhino.Geometry.SubD', 'Rhino.Geometry.Extrusion']) {
    const { api, calls, input } = await partialDraft(t, { originalType });
    assert.equal(input.repair.snapshot.objects[0].isSolid, true);
    const result = await api.call(input);
    assert.equal(result.outcome, 'rejected');
    assert.equal(result.toolsNotDispatched, true);
    assert.equal((await calls()).filter(call => call.kind === 'repair').length, 0);
  }
});

test('a scoped repair verifies every appended ID and checkpoint and never replays under a changed descriptor', async t => {
  const { api, input, calls, directory } = await partialDraft(t, { escapedStdout: true });
  const handle = createRhinoNativeMcpHandler(async () => api);
  const request = (action, fields = {}) => handle({ sessionKey: 'trusted-draft', action, ...fields },
    { directory, conversationKey: 'fixture' });
  await request('create', { mode: 'draft', routerPath: process.execPath, workingDirectory: directory, home: directory });
  assert.equal((await request('call', { ...input, repairOf: 'unresolved' })).outcome, 'rejected');
  const result = await request('call', input);
  assert.equal(result.outcome, 'completed', JSON.stringify(result.error));
  assert.equal(result.repairVerified, true);
  assert.equal(result.readback.objectCount, 2);
  assert.deepEqual(result.beforeSnapshot.objects[0], result.afterSnapshot.objects[0]);
  assert.deepEqual(await request('call', input), result);
  assert.equal((await api.call({ ...input, repair: undefined })).error.code, 'RHINO_MCP_OPERATION_ID_CONFLICT');
  assert.equal((await api.call({ ...input, operationId: 'another' })).error.code, 'RHINO_MCP_INVALID_REPAIR');
  assert.deepEqual((await calls()).filter(c => ['user-script','checkpoint','repair'].includes(c.kind)).map(c => c.kind),
    ['user-script', 'checkpoint', 'repair', 'checkpoint']);
});

test('a partial append, changed original, ambiguous marker or mismatched checkpoint stops further writes', async t => {
  for (const flags of [{ repairFailed: true }, { noMarker: true }, { changeOriginal: true },
    { staleRepairReadback: true }, { openRepairReadback: true }, { zeroRepairReadback: true }]) {
    const { api, input, calls } = await partialDraft(t, flags);
    const result = await api.call(input);
    assert.equal(result.outcome, 'unknown');
    assert.equal(result.writeBlocked, true);
    assert.equal(result.repairVerified, undefined);
    assert.equal(result.beforeSnapshot.objectCount, 1);
    assert.equal(result.afterSnapshot.objectCount, 2);
    assert.equal((await api.call({ ...input, operationId: 'again' })).outcome, 'rejected');
    assert.equal((await calls()).filter(c => c.kind === 'repair').length, 1);
    const saved = flags.staleRepairReadback || flags.openRepairReadback || flags.zeroRepairReadback;
    assert.equal((await calls()).filter(c => c.kind === 'checkpoint').length, saved ? 2 : 1);
  }
});

test('the repair program checks target and duplicate solids in memory, then rolls back only its own IDs', t => {
  const probe = 'def _id_doc_count(doc): return doc.Objects.ObjectCount(None)\ndef _id_doc_objects(doc): return doc.Objects\ndef _id_doc_snapshot(doc): return doc.Objects.snapshot()\nprint(_ID_DOC_SNAPSHOT_MARKER+...)';
  const target = { pid: 7301, documentId: 7, processToken: '638000000000000001' };
  const expected = { objectCount: 1, objects: [{ id: 'original', name: 'Cup', valid: true, isSolid: true }] };
  const plan = buildRhinoRepairPlan(`${rimScript}
add_part(rg.Brep.CreateFromSphere(rg.Sphere(rg.Point3d.Origin, 3)), "Sphere")
points = [rg.Point3d(8*math.cos(i*math.pi/8), 8*math.sin(i*math.pi/8), i) for i in range(17)]
rail = rg.Curve.CreateInterpolatedCurve(points, 3)
add_part(rg.Brep.CreatePipe(rail, 1, False, rg.PipeCapMode.Round, True, 0.001, 0.02)[0], "Spiral")`);
  const program = repairScript(probe, target, expected, 'repair-1', plan);
  assert.ok(!program.includes('add_part('));
  const stub = `import sys, json
from types import SimpleNamespace as NS
class Brep:
    IsValid = IsSolid = True
    SolidOrientation = 'Outward'
    def __init__(self, key): self.key = key
    def GetVolume(self): return 1
    def GetBoundingBox(self, accurate): return NS(IsValid=True)
    def IsDuplicate(self, other, tol): return self.key == other.key
    CreateFromTorus = staticmethod(lambda torus: Brep('rim'))
    CreateFromSphere = staticmethod(lambda sphere: Brep('sphere'))
    @staticmethod
    def CreatePipe(rail, radius, local, cap, fit, tolerance, angle):
        assert rail == 'rail' and cap == 'round'
        assert local is False and fit is True
        assert all(type(number) is float for number in (radius, tolerance, angle))
        return [Brep('spiral')]
class Point:
    Origin = 'origin'
    def __init__(self, x, y, z):
        assert all(type(number) is float for number in (x, y, z))
class Points(list):
    def Add(self, point):
        assert isinstance(point, Point)
        self.append(point)
def curve(points, degree):
    assert isinstance(points, Points) and len(points) == 17
    assert type(degree) is int and degree == 3
    return 'rail'
def primitive(plane_or_center, *radii):
    assert all(type(number) is float for number in radii)
    return 'primitive'
class Objects:
    def __init__(self, mode):
        self.mode = mode
        self.items = {'original': NS(Geometry=Brep('sphere' if mode == 'duplicate' else 'cup'), Name='Changed' if mode == 'changed' else 'Cup')}
        self.attempted, self.removed = [], []
    @property
    def Count(self): return len(self.items)
    def ObjectCount(self, settings): return len(self.items)
    def __iter__(self): return iter(self.items.values())
    def AddBrep(self, geometry, attr):
        self.attempted.append(geometry.key)
        if self.mode == 'partial' and geometry.key == 'sphere': return 'empty'
        self.items[geometry.key] = NS(Geometry=geometry, Name=attr.Name)
        return geometry.key
    def Delete(self, oid, quiet):
        self.removed.append(oid)
        del self.items[oid]
    def snapshot(self):
        return dict(objectCount=self.Count, objects=[dict(id=oid, name=item.Name, isSolid=True, valid=True) for oid,item in self.items.items()])
rg = NS(Plane=NS(WorldXY=1), Point3d=Point, Sphere=primitive, Torus=primitive,
        Curve=NS(CreateInterpolatedCurve=curve), PipeCapMode=NS(Round='round'),
        Brep=Brep, GeometryBase=NS(GeometryEquals=lambda a,b: False))
sys.modules['Rhino'] = NS(Geometry=rg, DocObjects=NS(ObjectAttributes=NS))
sys.modules['System'] = NS(Guid=NS(Empty='empty'))
sys.modules['System.Collections.Generic'] = NS(List=Points)
sys.modules['System.Diagnostics'] = NS(Process=NS(GetCurrentProcess=lambda: current))
source = sys.stdin.read()
for mode in ['switched', 'reused', 'changed', 'duplicate', 'partial', 'ok']:
    current = NS(Id=7301, StartTime=NS(ToUniversalTime=lambda: NS(Ticks=638000000000000002 if mode == 'reused' else 638000000000000001)))
    objects = Objects(mode)
    doc = NS(RuntimeSerialNumber=8 if mode == 'switched' else 7, Path='', Objects=objects, ModelAbsoluteTolerance=0.01,
             Layers=NS(CurrentLayer=NS(IsLocked=False, IsVisible=True, Index=0)),
             BeginUndoRecord=lambda name: 1, EndUndoRecord=lambda value: None)
    try:
        exec(source, {'__rhino_doc__': doc})
    except RuntimeError:
        assert mode != 'ok'
        assert list(objects.items) == ['original']
        assert objects.attempted == (['rim', 'sphere'] if mode == 'partial' else [])
        assert objects.removed == (['rim'] if mode == 'partial' else [])
    else:
        assert mode == 'ok'
        assert list(objects.items) == ['original', 'rim', 'sphere', 'spiral']
`;
  const check = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-B', '-c', stub],
    { input: program, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (check.error?.code === 'ENOENT') return t.skip('Python unavailable for isolated repair script test');
  assert.equal(check.status, 0, check.stderr);
  assert.equal(check.stdout.split('DRAWER_RHINO_REPAIR_V1 ').length, 2);
});
test('C# failures receive the same clean empty draft evidence without Python layer recovery', async t => {
  for (const dirtyAfter of [false, true]) {
    const { api, target } = await draft(t, { enableCSharp: true, emptyScript: true, dirtyAfter, memberFailure: 'Invalid profile.' });
    const reply = await api.call({ ...inspection(target), name: 'run_csharp', args: { script: 'Trial();' } });
    assert.equal(reply.emptyDraftUnchanged, dirtyAfter ? undefined : true);
    assert.equal(reply.emptyGeometryVerified, undefined);
    assert.equal(reply.checkpoint.readback.verified, true);
    assert.equal(reply.checkpoint.readback.objectCount, 0);
  }
});
test('an attempted mutation returning normally on an empty draft keeps independent readback', async t => {
  const { api, target } = await draft(t, { emptyScript: true });
  const reply = await api.call({ ...inspection(target), args: { script: 'if valid: doc.Objects.AddCurve(profile)' } });
  assert.equal(reply.emptyDraftUnchanged, true);
  assert.equal(reply.checkpoint.readback.verified, true);
  assert.equal(reply.checkpoint.readback.objectCount, 0);
});
test('only an unchanged, clean empty draft can skip an implicit run_python checkpoint', async t => {
  const { api, target, calls, directory } = await draft(t, { emptyScript: true });
  const reply = await api.call(inspection(target));
  assert.equal(reply.outcome, 'completed');
  assert.equal(reply.toolOutcome, 'completed');
  assert.equal(reply.operationId, 'inspect');
  assert.deepEqual(reply.target, target);
  assert.deepEqual(reply.beforeSnapshot, reply.afterSnapshot);
  assert.deepEqual(reply.beforeSnapshot.objects, []);
  assert.equal(JSON.parse(reply.result.content[0].text).payload.stdout, 'Fixture API response');
  assert.deepEqual(reply.checkpoint, { outcome: 'not_required', reason: 'unchanged_empty_draft', beforeModified: false, afterModified: false });
  for (const field of ['error', 'files', 'readback']) assert.equal(Object.hasOwn(reply, field), false);
  await assert.rejects(readFile(join(directory, 'working.3dm')), { code: 'ENOENT' });
  assert.deepEqual(await api.call(inspection(target)), reply);
  assert.deepEqual((await calls()).filter(c => ['user-script', 'checkpoint', 'snapshot'].includes(c.kind)).map(c => c.kind), ['snapshot', 'user-script', 'snapshot']);
  const modeled = await api.call({ operationId: 'model', target, name: 'make_surface' });
  assert.equal(modeled.readback.verified, true);
  assert.equal(modeled.readback.objectCount, 1);
  assert.equal((await calls()).filter(c => c.kind === 'checkpoint').length, 1);
});

test('brackets failed scripts with identity and geometry probes, even after saving an empty working file', async t => {
  const { api, target, calls } = await draft(t, { emptyScript: true, geometryFailure: true });
  for (const operationId of ['first', 'changed']) {
    const reply = await api.call({ ...inspection(target), operationId, args: { script: operationId } });
    assert.equal(reply.emptyDraftUnchanged, true);
    assert.equal(reply.checkpoint.operationId, operationId + ':checkpoint');
    assert.equal(reply.readback.verified, true);
    assert.equal(reply.readback.objectCount, 0);
    assert.equal(JSON.parse(reply.result.content[0].text).payload.error, 'Failed');
  }
  assert.deepEqual((await calls()).filter(c => ['user-script', 'checkpoint'].includes(c.kind)).map(c => c.kind),
    ['user-script', 'checkpoint', 'user-script', 'checkpoint']);
  for (const flags of [{ dirty: true }, { dirtyAfter: true }, { missingModified: true }, { changeTolerance: true },
    { documentPath: 'existing.3dm' }, { emptyScript: false }, { failCheckpoint: true }, { badCheckpointIdentity: true }]) {
    const other = await draft(t, { emptyScript: true, geometryFailure: true, ...flags });
    const reply = await other.api.call(inspection(other.target));
    assert.equal(reply.emptyDraftUnchanged, undefined, JSON.stringify(flags));
  }
});

const emptyMemberDraft = {
  emptyScript: true, dirtyAfter: true, repairCase: true,
  memberFailure: "type object 'Brep' has no attribute 'CreateFromExtrusion'",
};
test('read-only rebind after an empty checkpoint conflict supports the same and a restarted router', async t => {
  const { api, target, birthProof, connect } = await draft(t, emptyMemberDraft);
  const failed = await api.call(inspection(target));
  assert.equal(failed.afterSnapshot.objectCount, 0);
  const proof = { target, snapshot: failed.afterSnapshot, documentModified: true, recoverMismatchedCheckpoint: true, verifyOnly: true };
  const rebind = (router, change = {}) => router.bindTarget(target, undefined, birthProof, '1', undefined, { ...proof, ...change });
  assert.equal((await rebind(api, { documentModified: false })).outcome, 'rejected');
  assert.equal((await rebind(api, { verifyPublishedFile: { id: 'd'.repeat(64), size: 900 } })).outcome, 'rejected');
  assert.equal((await rebind(api)).resumedModelDraft, true);
  const fresh = await connect({ ...emptyMemberDraft, alreadySpawned: true, pid: target.pid, port: target.port,
    processToken: target.processToken, dirty: true });
  const bound = await rebind(fresh);
  assert.equal(bound.recoveredMismatchedCheckpoint, true);
  assert.equal(bound.identity.objectCount, 0);
  assert.equal(bound.publishedFile, undefined);
  assert.equal((await fresh.checkpoint(target, 'unsafe', undefined, true)).outcome, 'rejected');
  const context = await fresh.call({ operationId: 'read', target, name: 'get_context', args: {} });
  assert.equal(JSON.parse(context.result.content[0].text).payload.document.layerCount, 7);
});

test('terminal member failure can leave layers but no geometry, then one guarded corrected script can rebuild', async t => {
  const { api, target, calls } = await draft(t, emptyMemberDraft);
  assert.equal((await api.catalog()).emptyRetryVersion, 1);
  const failure = await api.call(inspection(target));
  assert.equal(failure.emptyDraftUnchanged, undefined);
  assert.equal(failure.emptyGeometryVerified, true);
  assert.equal(failure.emptyGeometryLayerCount, 7);
  assert.equal(failure.readback.objectCount, 0);
  const input = { operationId: 'correction', target, name: 'run_python', args: { script: 'build_with_correct_api()' },
    emptyRetry: { operationId: failure.operationId, snapshot: failure.afterSnapshot, layerCount: 7 } };
  const corrected = await api.call(input);
  assert.equal(corrected.emptyRetryVerified, true);
  assert.equal(corrected.emptyGeometryLayerCount, 7);
  assert.equal(corrected.beforeSnapshot.objectCount, 0);
  assert.equal(corrected.afterSnapshot.objectCount, 1);
  assert.equal(corrected.readback.objectCount, 1);
  assert.equal((await api.call({ ...input, operationId: 'again' })).outcome, 'rejected');
  assert.equal((await calls()).filter(c => c.kind === 'corrected').length, 1);
});
test('a new missing name on a rebound layer-only draft can be corrected once on the same target', async t => {
  const { api, target, calls, connect, birthProof } = await draft(t, emptyMemberDraft);
  const previous = await api.call(inspection(target));
  const resumed = await connect({ ...emptyMemberDraft, alreadySpawned: true, pid: target.pid, port: target.port,
    processToken: target.processToken, dirty: true, memberFailure: "name 'Brep' is not defined" });
  const binding = await resumed.bindTarget(target, undefined, birthProof, '1', {
    target, snapshot: previous.afterSnapshot, modifiedLayerCount: previous.emptyGeometryLayerCount,
  });
  assert.equal(binding.resumedLayerCount, 7);
  const failure = await resumed.call({ ...inspection(target), operationId: 'new-call', args: { script: 'body = Brep()' } });
  assert.equal(failure.emptyGeometryVerified, true);
  assert.equal(failure.emptyGeometryLayerCount, 7);
  assert.equal(failure.emptyDraftUnchanged, undefined);
  assert.deepEqual(failure.beforeSnapshot, failure.afterSnapshot);
  assert.equal(failure.readback.objectCount, 0);
  const read = await resumed.call({ operationId: 'read', target, name: 'get_context', args: {} });
  assert.deepEqual(JSON.parse(read.result.content[0].text).payload.document, { objectCount: 0, layerCount: 7 });
  const input = { operationId: 'correct', target, name: 'run_python',
    args: { script: 'import Rhino.Geometry as rg\ndoc.Objects.AddBrep(rg.Brep())' },
    emptyRetry: { operationId: failure.operationId, snapshot: failure.afterSnapshot, layerCount: 7 } };
  const result = await resumed.call(input);
  assert.equal(result.emptyRetryVerified, true);
  assert.equal(result.readback.objectCount, 1);
  assert.equal((await resumed.call({ ...input, operationId: 'twice' })).outcome, 'rejected');
  assert.equal((await calls()).filter(c => c.kind === 'corrected').length, 1);
});
test('a lookup error requires a single isolated Failed envelope and a verified empty document', async t => {
  const message = "name 'Brep' is not defined";
  for (const flags of [
    { lookupBlock: JSON.stringify({ payload: { stdout: message } }) },
    { lookupBlock: '{"payload":{"error":"Failed","message":"timeout","message":"name \'Brep\' is not defined"}}' },
    { memberFailure: message + '\ntimeout' }, { memberFailure: "name 'rg.Brep' is not defined" },
    { memberFailure: "name '9' is not defined" }, { memberFailure: "name '" + 'a'.repeat(65) + "' is not defined" },
    { emptyScript: false }, { badCheckpointIdentity: true }, { failCheckpoint: true },
  ]) {
    const { api, target } = await draft(t, { ...emptyMemberDraft, memberFailure: message, ...flags });
    assert.equal((await api.call(inspection(target))).emptyGeometryVerified, undefined, JSON.stringify(flags));
  }
});
test('an empty retry never broadens eligibility to unconfirmed or nonempty drafts', async t => {
  for (const flags of [{ memberFailure: 'timeout' }, { missingModified: true }, { changeTolerance: true },
    { documentPath: 'file.3dm' }, { emptyScript: false }, { failCheckpoint: true }, { badCheckpointIdentity: true }]) {
    const { api, target } = await draft(t, { ...emptyMemberDraft, ...flags });
    assert.equal((await api.call(inspection(target))).emptyGeometryVerified, undefined, JSON.stringify(flags));
  }
  const { api, target, calls } = await draft(t, { ...emptyMemberDraft, dirtyAfter: false,
    memberFailure: "type object 'Surface' has no attribute 'Unknown2'" });
  const failure = await api.call(inspection(target));
  assert.equal(failure.emptyDraftUnchanged, true);
  assert.equal(failure.emptyGeometryVerified, true);
  const changed = await api.call({ ...inspection(target), operationId: 'changed',
    emptyRetry: { operationId: failure.operationId, snapshot: failure.afterSnapshot, layerCount: 8 } });
  assert.equal(changed.outcome, 'rejected');
  assert.equal(changed.toolsNotDispatched, true);
  assert.equal((await calls()).filter(c => c.kind === 'corrected').length, 0);
});
test('a corrected script changing the layer count cannot claim a verified checkpoint', async t => {
  const { api, target } = await draft(t, { ...emptyMemberDraft, addedLayer: true });
  const failure = await api.call(inspection(target));
  const corrected = await api.call({ ...inspection(target), operationId: 'changed', args: { script: 'correct()' },
    emptyRetry: { operationId: failure.operationId, snapshot: failure.afterSnapshot, layerCount: 7 } });
  assert.equal(corrected.outcome, 'unknown');
  assert.equal(corrected.writeBlocked, true);
  assert.equal(corrected.emptyRetryVerified, undefined);
});

test('dirty state, missing evidence, changed units metadata, tool errors and existing files retain checkpoint checks', async t => {
  for (const flags of [{ dirty: true }, { dirtyAfter: true }, { missingModified: true }, { changeTolerance: true },
    { documentPath: 'existing.3dm' }, { toolError: true }, { existingFile: true }]) {
    const { api, target, directory, calls } = await draft(t, { emptyScript: true, failCheckpoint: true, ...flags });
    if (flags.existingFile) await writeFile(join(directory, 'working.3dm'), 'original');
    const reply = await api.call(inspection(target));
    assert.equal(reply.checkpoint?.checkpointFailed, true, JSON.stringify(flags));
    assert.equal((await calls()).filter(c => c.kind === 'checkpoint').length, 1);
    if (flags.existingFile) assert.equal(await readFile(join(directory, 'working.3dm'), 'utf8'), 'original');
  }
});

test('explicit export, live scripts and unknown writes never take the empty draft exception', async t => {
  const draftCase = await draft(t, { emptyScript: true, failCheckpoint: true });
  assert.equal((await draftCase.api.exportModel(draftCase.target, 'export')).checkpointFailed, true);
  const { api, calls } = await setup(t, { mode: 'live', emptyScript: true, failCheckpoint: true });
  const [slot] = (await api.listSlots(undefined, { identities: true })).slots;
  const { target } = await api.bindTarget({ ...slot, owned: false, transport: 'official-mcp' });
  assert.equal((await api.call(inspection(target))).checkpoint.checkpointFailed, true);
  assert.equal((await calls()).filter(c => c.kind === 'checkpoint').length, 1);
  const lost = await draft(t, { emptyScript: true, dropWrite: true, timeout: 160 });
  assert.equal((await lost.api.call(inspection(lost.target))).outcome, 'unknown');
  assert.equal((await lost.api.bindTarget(lost.target, undefined, lost.birthProof, '1')).error.code, 'RHINO_MCP_UNRESOLVED_WRITE');
  assert.equal((await lost.calls()).some(c => c.kind === 'checkpoint'), false);
});

test('a fresh router can recheck a native-verified empty checkpoint only on its original final endpoint', async t => {
  const { api, target, birthProof, directory, connect, calls } = await draft(t, { emptyScript: true, geometryFailure: true });
  const { afterSnapshot } = await api.call(inspection(target));
  const raw = globalThis.structuredClone(birthProof);
  // Rhino may move from its launch port to the stable endpoint before admission.
  const envelope = JSON.parse(raw.receipt.content[0].text);
  envelope.payload.port = --raw.originalPort;
  raw.receipt.content[0].text = JSON.stringify(envelope);
  const savedEmptyDraft = { target, snapshot: afterSnapshot };
  const binding = { action: 'bindTarget', target, originSpawn: raw, savedEmptyDraft, sessionKey: '1' };
  const restart = async (extra = {}) => {
    const handle = createRhinoNativeMcpHandler(() => connect({ alreadySpawned: true, pid: target.pid,
      port: target.port, processToken: target.processToken, ...extra }));
    const request = fields => handle(fields, { directory, conversationKey: 'fixture' });
    await request({ action: 'create', sessionKey: '1', mode: 'draft', routerPath: process.execPath, workingDirectory: directory, home: join(directory, 'home') });
    return request;
  };
  const fresh = await restart();
  const ordinary = await fresh({ action: 'bindTarget', sessionKey: '1', target });
  assert.equal(ordinary.error.code, 'RHINO_MCP_OWNERSHIP_UNPROVEN');
  assert.equal(ordinary.toolsNotDispatched, true);
  for (const patch of [{ target: { ...target, port: raw.originalPort } },
    { originSpawn: { ...raw, processToken: '639000000000000001' } },
    { savedEmptyDraft: { ...savedEmptyDraft, snapshot: { ...afterSnapshot, tolerance: 0.02 } } },
    { savedEmptyDraft: { ...savedEmptyDraft, target: { ...target, port: raw.originalPort } } }]) {
    assert.notEqual((await fresh({ ...binding, ...patch })).outcome, 'completed');
  }
  for (const flags of [{ count: 1 }, { dirty: true }, { documentPath: 'other.3dm' }, { missingModified: true }]) {
    assert.notEqual((await (await restart(flags))(binding)).outcome, 'completed');
  }
  const bound = await fresh(binding);
  assert.equal(bound.resumedEmptyDraft, true);
  assert.equal(bound.resumedLayerCount, undefined);
  assert.deepEqual(bound.target, target);
  assert.equal((await fresh({ action: 'identity', target, sessionKey: '1' })).outcome, 'completed');
  assert.deepEqual((await calls()).filter(c => ['user-script', 'checkpoint', 'spawn_slot'].includes(c.kind)).map(c => c.kind),
    ['spawn_slot', 'user-script', 'checkpoint']);
});

async function savedModelCase(t, dirty = true, repairCase = false) {
  const { api, target, birthProof, connect, directory, calls } = await draft(t, {
    port: 15050, moveAfterIdentity: 1, movePort: 15051, dirtyAfter: dirty, repairCase,
  });
  const write = await api.call(inspection(target));
  assert.equal(write.checkpoint.readback.verified, true);
  assert.equal(write.afterSnapshot.objectCount, 1);
  const savedModelDraft = { target, snapshot: write.afterSnapshot, documentModified: dirty };
  const binding = { action: 'bindTarget', target, originSpawn: birthProof, savedModelDraft };
  const restart = async (flags = {}, sessionKey = '1') => {
    const handle = createRhinoNativeMcpHandler(() => connect({ alreadySpawned: true, count: 1, dirty, repairCase,
      pid: target.pid, port: target.port, processToken: target.processToken, ...flags }));
    const request = fields => handle({ sessionKey, ...fields }, { directory, conversationKey: 'fixture' });
    const started = await request({ action: 'create', mode: 'draft', routerPath: process.execPath, workingDirectory: directory, home: join(directory, 'home') });
    assert.equal(started.outcome, 'completed');
    return request;
  };
  const baseline = (await calls()).length;
  const { id, size } = write.checkpoint.files[0];
  return { api, binding, directory, restart, expectedFile: { id, size }, probes: async () => (await calls()).slice(baseline) };
}

test('nonempty draft restart checks the exact saved model on its final granted endpoint with read-only probes', async t => {
  const { api, binding, restart, probes } = await savedModelCase(t);
  const { target, originSpawn, savedModelDraft } = binding;
  assert.notEqual(target.port, originSpawn.originalPort);
  const fresh = await restart({ signedZero: true, escapedStdout: true });
  assert.equal((await api.bindTarget(target, undefined, originSpawn, '1', undefined, savedModelDraft)).outcome, 'rejected');
  assert.equal((await fresh({ action: 'bindTarget', target, originSpawn })).outcome, 'rejected');
  const result = await fresh(JSON.parse(JSON.stringify(binding)));
  assert.equal(result.outcome, 'completed');
  assert.equal(result.resumedModelDraft, true);
  assert.equal(result.resumedEmptyDraft, undefined);
  assert.deepEqual(result.target, target);
  assert.deepEqual(result.birthProof, originSpawn);
  assert.equal(result.identity.documentModified, true);
  assert.equal(result.identity.documentPath, '');
  assert.equal(result.identity.objectCount, 1);
  assert.equal((await fresh(binding)).outcome, 'rejected');
  assert.deepEqual((await probes()).map(c => c.kind), ['list_slots', 'identity', 'snapshot', 'list_slots', 'identity']);
  assert.equal((await fresh({ action: 'identity', target })).outcome, 'completed');
  for (const field of ['savedEmptyDraft', 'savedModelDraft', 'recoverMismatchedCheckpoint', 'verifyPublishedFile', 'verifyDeliveryPath', 'verifiedDeliveryPath']) {
    const screened = await fresh({ action: 'call', target, operationId: 'spoof-' + field, name: 'run_python',
      args: { script: 'print(1)', [field]: savedModelDraft } });
    assert.equal(screened.error.code, 'RHINO_MCP_INVALID_ARGUMENTS');
  }
  assert.ok((await probes()).every(c => !c.slot || c.slot === target.slotId));
});

test('a mismatched checkpoint can be rechecked on the original router and re-saved once without replaying the model', async t => {
  const { api, target, birthProof, calls, transport } = await draft(t, { exportProof: true, repairCase: true });
  const written = await api.call(inspection(target));
  const proof = { target, snapshot: written.afterSnapshot, documentModified: false, recoverMismatchedCheckpoint: true };
  const rebind = (birth = birthProof, evidence = proof) => api.bindTarget(target, undefined, birth, '1', undefined, evidence);
  const start = (await calls()).length;
  const recoveryScripts = [];
  const send = transport.send.bind(transport);
  transport.send = (frame, ...rest) => {
    const script = frame.params?.arguments?.script;
    if (script?.includes('DRAWER_RHINO_CHECKPOINT_V1')) recoveryScripts.push(script);
    return send(frame, ...rest);
  };
  assert.equal((await api.checkpoint(target, 'early', undefined, true)).outcome, 'rejected');
  assert.equal((await rebind({ ...birthProof, baselinePids: [999] })).outcome, 'rejected');
  assert.equal((await rebind(birthProof, { ...proof, documentModified: true })).outcome, 'rejected');
  const rebound = await rebind();
  assert.equal(rebound.resumedModelDraft, true);
  assert.equal(rebound.recoveredMismatchedCheckpoint, true);
  assert.equal((await api.checkpoint(target, 'unguarded')).outcome, 'rejected');
  const receipt = await api.checkpoint(target, 'recover', undefined, true);
  assert.equal(receipt.recoveredMismatchedCheckpoint, true);
  assert.equal(receipt.readback.verified, true);
  assert.deepEqual(receipt.afterSnapshot, proof.snapshot);
  assert.deepEqual(await api.checkpoint(target, 'recover', undefined, true), receipt);
  assert.equal((await api.checkpoint(target, 'recover', undefined, false)).error.code, 'RHINO_MCP_OPERATION_ID_CONFLICT');
  assert.equal((await api.checkpoint(target, 'more', undefined, true)).outcome, 'rejected');
  const phases = (await calls()).slice(start).map(c => c.kind);
  assert.ok(phases.every(k => ['identity', 'list_slots', 'snapshot', 'checkpoint'].includes(k)));
  assert.equal(phases.filter(k => k === 'checkpoint').length, 1);
  assert.equal(recoveryScripts.length, 1);
  assert.match(recoveryScripts[0], /_guard_draft\(\)\nif bool\(_doc\.Modified\) != False[\s\S]*doc\.Write3dmFile/);
  assert.doesNotMatch(recoveryScripts[0], /Fixture API response/);
});

test('guarded recovery needs matching private flags, a fresh model baseline and a post-save readback', async t => {
  const { binding, restart, probes } = await savedModelCase(t, true, true);
  const proof = { ...binding.savedModelDraft, recoverMismatchedCheckpoint: true };
  const rebind = { ...binding, savedModelDraft: proof };
  const save = { action: 'checkpoint', target: binding.target, operationId: 'restore', recoverMismatchedCheckpoint: true };
  const request = await restart({ exportProof: true });
  for (const change of [{ recoverMismatchedCheckpoint: 1 }, { recoverMismatchedCheckpoint: false }, { legacyOmittedIds: [] }, { verifyOnly: 'yes' }]) {
    assert.equal((await request({ ...binding, savedModelDraft: { ...proof, ...change } })).outcome, 'rejected');
  }
  assert.equal((await request({ ...save, action: 'exportModel' })).outcome, 'rejected');
  assert.equal((await request({ ...save, recoverMismatchedCheckpoint: 'true' })).outcome, 'rejected');
  assert.equal((await request(rebind)).recoveredMismatchedCheckpoint, true);
  const saved = await request(save);
  assert.equal(saved.recoveredMismatchedCheckpoint, true);
  assert.deepEqual(saved.afterSnapshot, proof.snapshot);
  for (const [flags, writes] of [[{ changeSnapshot: 2 }, 0], [{ badSnapshot: 2 }, 0],
    [{ changeSnapshot: 3 }, 1], [{ exportReadObject: { name: 'wrong' } }, 1], [{ failCheckpoint: true }, 1]]) {
    const fresh = await restart({ exportProof: true, ...flags });
    assert.equal((await fresh(rebind)).recoveredMismatchedCheckpoint, true);
    const start = (await probes()).length;
    const result = await fresh(save);
    assert.equal(result.recoveredMismatchedCheckpoint, undefined);
    assert.equal(result.afterSnapshot, undefined);
    assert.deepEqual(await fresh(save), result);
    const phases = (await probes()).slice(start).map(c => c.kind);
    assert.ok(phases.every(k => ['identity', 'list_slots', 'snapshot', 'checkpoint'].includes(k)));
    assert.equal(phases.filter(k => k === 'checkpoint').length, writes, JSON.stringify(flags));
  }
});

test('reconciling an exact file digest is read only and does not reserve or block a later ordinary export', async t => {
  const { binding, restart, probes } = await savedModelCase(t);
  const request = await restart({ exportProof: true });
  const savedModelDraft = { ...binding.savedModelDraft, verifyOnly: true };
  assert.equal((await request({ ...binding, savedModelDraft })).outcome, 'rejected');
  const result = await request({ ...binding, savedModelDraft: { ...savedModelDraft, recoverMismatchedCheckpoint: true } });
  assert.equal(result.recoveredMismatchedCheckpoint, true);
  assert.equal(result.resumedModelDraft, true);
  const action = { action: 'checkpoint', target: binding.target, operationId: 'extra', recoverMismatchedCheckpoint: true };
  assert.equal((await request(action)).outcome, 'rejected');
  assert.ok((await probes()).every(c => ['list_slots', 'identity', 'snapshot'].includes(c.kind)));
  const receipt = await request({ action: 'exportModel', target: binding.target, operationId: 'user-export' });
  assert.equal(receipt.readback.verified, true);
  assert.equal(receipt.recoveredMismatchedCheckpoint, undefined);
  assert.equal((await probes()).filter(c => c.kind === 'checkpoint').length, 1);
});

test('a protected file can be reopened by Rhino on its original router without issuing another save', async t => {
  const { api, target, calls, birthProof } = await draft(t, { repairCase: true, exportProof: true });
  const built = await api.call(inspection(target));
  const { size, id } = built.files[0];
  const proof = { target, snapshot: built.afterSnapshot, documentModified: false, recoverMismatchedCheckpoint: true,
    verifyOnly: true, verifyPublishedFile: { size, id } };
  const offset = (await calls()).length;
  const bound = await api.bindTarget(target, undefined, birthProof, '1', undefined, proof);
  assert.equal(bound.recoveredMismatchedCheckpoint, true);
  assert.equal(bound.publishedReadback?.publishedVerified, true);
  assert.deepEqual(bound.publishedReadback, built.readback);
  assert.deepEqual(bound.publishedFile, proof.verifyPublishedFile);
  assert.equal((await api.checkpoint(target, 'unnecessary', undefined, true)).outcome, 'rejected');
  assert.deepEqual((await calls()).slice(offset).map(c => c.kind),
    ['list_slots', 'identity', 'snapshot', 'list_slots', 'identity', 'verify-published', 'snapshot', 'list_slots', 'identity']);
});

test('published checks require native readback, stable geometry, exact digest and exact length even with a 4096-byte difference', async t => {
  const { binding, expectedFile, restart, probes } = await savedModelCase(t, true, true);
  const verify = (verifyPublishedFile, verifyOnly = false) => ({ ...binding, savedModelDraft: {
    ...binding.savedModelDraft, recoverMismatchedCheckpoint: true, verifyPublishedFile, ...(verifyOnly && { verifyOnly }),
  } });
  const attempted = { action: 'checkpoint', operationId: 'extra', target: binding.target, recoverMismatchedCheckpoint: true };
  const request = await restart({ exportProof: true });
  for (const invalid of [null, {}, { size: 0 }, { size: 2 ** 30 }, { id: 'A'.repeat(64) }, { path: 'somewhere' }]) {
    const proof = invalid && Object.keys(invalid).length ? { ...expectedFile, ...invalid } : invalid;
    assert.equal((await request(verify(proof))).outcome, 'rejected');
  }
  assert.deepEqual(await probes(), []);
  const matched = await request(verify(expectedFile));
  assert.equal(matched.publishedReadback.publishedVerified, true);
  assert.deepEqual(matched.publishedFile, expectedFile);
  assert.equal((await request(attempted)).outcome, 'rejected');
  for (const [flags, change] of [[{ noPublishedProof: true }, {}], [{ exportReadObject: { name: 'changed' } }, {}],
    [{ changeSnapshot: 2 }, {}], [{ badCheckpointIdentity: true }, {}], [{ failCheckpoint: true }, {}],
    [{}, { id: 'a'.repeat(64) }], [{}, { size: expectedFile.size + 4096 }]]) {
    const fresh = await restart({ exportProof: true, ...flags });
    const response = await fresh(verify({ ...expectedFile, ...change }, true));
    assert.equal(response.publishedReadback, undefined);
    assert.equal(response.publishedFile, undefined);
    assert.equal((await fresh(attempted)).outcome, 'rejected');
  }
  assert.ok((await probes()).every(c => ['identity', 'snapshot', 'list_slots', 'verify-published'].includes(c.kind)));
  const historical = await restart({ exportProof: true });
  const unverified = await historical(verify({ ...expectedFile, id: 'a'.repeat(64) }));
  assert.equal(unverified.recoveredMismatchedCheckpoint, true);
  assert.equal(unverified.publishedFile, undefined);
  const refreshed = await historical(attempted);
  assert.equal(refreshed.recoveredMismatchedCheckpoint, true);
  assert.equal((await probes()).filter(c => c.kind === 'checkpoint').length, 1);
});

test('delivery verification reads only the final conversation copy, preserving both files and the bound document', async t => {
  const { binding, directory, expectedFile, restart, probes } = await savedModelCase(t, true, true);
  const conversationId = 'fixture';
  const folder = join(directory, "产品 John's", 'chat', conversationId, 'rhino-official', 'current-1');
  const deliveryPath = join(folder, 'a'.repeat(32) + '.3dm');
  const workingPath = join(directory, 'working.3dm');
  await mkdir(folder, { recursive: true });
  const original = await readFile(workingPath);
  await writeFile(deliveryPath, original);
  const request = await restart({ exportProof: true, deliveryPath });
  const verify = (changes = {}) => ({ ...binding, conversationId, savedModelDraft: {
    ...binding.savedModelDraft, recoverMismatchedCheckpoint: true, verifyOnly: true,
    verifyPublishedFile: expectedFile, verifyDeliveryPath: deliveryPath, ...changes,
  } });
  for (const invalid of [null, '', 'working.3dm', workingPath, deliveryPath + '.tmp',
    deliveryPath.replace('rhino-official', 'other-folder'), deliveryPath.replace('current-1', '..'),
    deliveryPath.replace('current-1', 'drive:part'), deliveryPath.replace('current-1', 'bad\npath')]) {
    assert.equal((await request(verify({ verifyDeliveryPath: invalid }))).outcome, 'rejected');
  }
  for (const bad of [{ verifyPublishedFile: null }, { verifyOnly: false }, { recoverMismatchedCheckpoint: false }]) {
    assert.equal((await request(verify(bad))).outcome, 'rejected');
  }
  assert.equal((await request({ ...verify(), conversationId: 'another' })).outcome, 'rejected');
  assert.equal((await request({ ...binding, verifyDeliveryPath: deliveryPath })).outcome, 'rejected');
  assert.deepEqual(await probes(), []);
  const checked = await request(verify());
  assert.equal(checked.outcome, 'completed', JSON.stringify(checked.error));
  assert.equal(checked.recoveredMismatchedCheckpoint, true);
  assert.equal(checked.verifiedDeliveryPath, deliveryPath);
  assert.deepEqual(checked.publishedFile, expectedFile);
  assert.equal(checked.publishedReadback.publishedVerified, true);
  assert.deepEqual(checked.target, binding.target);
  assert.equal(checked.sessionKey, '1');
  assert.deepEqual(await readFile(deliveryPath), original);
  for (const flags of [{ receiptPath: workingPath }, { exportReadObject: { name: 'other part' } },
    { noPublishedProof: true }, { changeSnapshot: 2 }]) {
    const other = await restart({ exportProof: true, deliveryPath, ...flags });
    const response = await other(verify());
    assert.equal(response.outcome, 'rejected');
    assert.equal(response.verifiedDeliveryPath, undefined);
    assert.equal(response.publishedFile, undefined);
  }
  // A matching working checkpoint must never vouch for a changed delivery.
  await writeFile(deliveryPath, Buffer.alloc(original.length, 0));
  assert.equal((await request(verify())).error.code, 'RHINO_MCP_DELIVERY_UNVERIFIED');
  assert.deepEqual(await readFile(workingPath), original);
  assert.ok((await probes()).every(c => ['identity', 'snapshot', 'list_slots', 'verify-published'].includes(c.kind)));
});

test('model resume rejects conflicting, stale and incomplete Native proofs even with the same object count', async t => {
  const { binding, restart, probes } = await savedModelCase(t);
  const { target, originSpawn, savedModelDraft } = binding;
  const { snapshot } = savedModelDraft;
  const fresh = await restart();
  assert.equal((await (await restart({}, 'other'))(binding)).outcome, 'rejected');
  for (const patch of [{ savedModelDraft: null }, { recoverEmptyDraft: true }, { savedEmptyDraft: savedModelDraft },
    { action: 'identity' }, { originSpawn: null }, { target: { ...target, owned: false } },
    { savedModelDraft: { ...savedModelDraft, documentModified: 1 } },
    ...[{ scopeHash: 'wrong' }, { pregrant: true }, { spawnOperationId: 'spawn-other' }, { receipt: {} },
      { pid: target.pid + 1 }, { baselinePids: [target.pid] }, { originalPort: target.port },
      { receipt: { ...originSpawn.receipt, isError: true } }].map(change => ({ originSpawn: { ...originSpawn, ...change } })),
    ...[{ slotId: 'other' }, { pid: target.pid + 1 }, { port: originSpawn.originalPort }, { transport: 'other' },
      { version: '8' }, { documentId: 8 }, { processToken: '639000000000000001' }].map(change => ({
      savedModelDraft: { ...savedModelDraft, target: { ...target, ...change } },
    })),
  ]) assert.equal((await fresh({ ...binding, ...patch })).outcome, 'rejected', JSON.stringify(patch));
  assert.deepEqual(await probes(), []);
  for (const delta of [{ units: 'Meters' }, { tolerance: 0.010000000000000002 }, { objects: [] },
    { objectCount: 0, objects: [] }, { documentId: 8 }, { readOnly: false }, { documentChanged: true },
    ...[{ fingerprint: 'different' }, { id: '22222222-2222-4222-8222-222222222222' },
      { valid: false }, { name: 'changed' }, { max: [9, 10, 0] }].map(change => ({ objects: [{ ...snapshot.objects[0], ...change }] })),
  ]) {
    const result = await fresh({ ...binding, savedModelDraft: { ...savedModelDraft, snapshot: { ...snapshot, ...delta } } });
    assert.equal(result.outcome, 'rejected', JSON.stringify(delta));
  }
  assert.equal((await fresh({ action: 'identity', target })).outcome, 'rejected');
  assert.ok((await probes()).every(c => ['identity', 'snapshot', 'list_slots'].includes(c.kind)));
});

test('model resume rejects any changed live document, endpoint, flag or probe without bootstrapping or writing', async t => {
  const { binding, restart, probes } = await savedModelCase(t, false);
  const { target } = binding;
  for (const flags of [{ dirty: true }, { missingModified: true }, { documentPath: 'saved.3dm' }, { dirtyAfter: true },
    { count: 0 }, { count: 2 }, { documentId: 8 }, { pid: target.pid + 1 }, { processToken: '639000000000000001' },
    { port: target.port + 1 }, { version: '8' }, { moveAfterIdentity: 1, movePort: target.port + 1 },
    { duplicateSlot: true }, { badSnapshot: 1 }, { errorSnapshot: true }, { duplicateSnapshot: true }, { repairCase: true }]) {
    const changed = await restart(flags);
    assert.equal((await changed(binding)).outcome, 'rejected', JSON.stringify(flags));
    assert.equal((await changed({ action: 'identity', target })).outcome, 'rejected');
  }
  const bound = await (await restart())(binding);
  assert.equal(bound.resumedModelDraft, true);
  assert.equal(bound.identity.documentModified, false);
  assert.ok((await probes()).every(c => ['identity', 'snapshot', 'list_slots'].includes(c.kind)));
});

test('an explicit draft checkpoint or export supplies a new restart proof only after matching both probes and file readback', async t => {
  for (const action of ['checkpoint', 'exportModel']) {
    const { binding, restart, probes } = await savedModelCase(t, action === 'exportModel', action === 'exportModel');
    const request = await restart({ exportProof: true, escapedStdout: true, signedZero: true });
    assert.equal((await request(binding)).resumedModelDraft, true);
    const before = (await probes()).length;
    const save = { action, operationId: 'save-model', target: binding.target };
    const receipt = await request(save);
    assert.equal(receipt.outcome, 'completed');
    // The live -0.0 is preserved for comparison and becomes 0 over Native JSON IPC.
    assert.deepEqual(JSON.parse(JSON.stringify(receipt.afterSnapshot)), binding.savedModelDraft.snapshot);
    assert.equal(receipt.beforeSnapshot, undefined);
    assert.equal(receipt.readback.verified, true);
    assert.equal(receipt.files[0].name, 'working.3dm');
    assert.deepEqual(await request(save), receipt);
    assert.deepEqual((await probes()).slice(before).map(c => c.kind),
      ['list_slots', 'identity', 'checkpoint', 'snapshot', 'list_slots', 'identity']);
    const resumed = await (await restart())({ ...binding, savedModelDraft: {
      target: receipt.target, snapshot: JSON.parse(JSON.stringify(receipt.afterSnapshot)), documentModified: receipt.sourceState.modifiedAfter,
    } });
    assert.equal(resumed.resumedModelDraft, true);
  }
});

test('published closed Brep bounds can drift within a capped millimeter tolerance only with matching volume and live geometry', async t => {
  // Observed difference between Rhino 9 and the reopened curved shell, in mm.
  const drift = 71.05055242989948 - 71.050453;
  const max = [8, 8, 21 + drift];
  for (const [expected, flags, read] of [
    [true, { snapshotTolerance: 0.001 }, { max }],
    [false, { snapshotTolerance: 0.00001 }, { max }],
    [false, { snapshotTolerance: 0.01 }, { max: [8, 8, 21.0011] }],
    [false, { snapshotUnits: 'Meters' }, { max }],
    [false, { noPublishedProof: true }, { max }],
    [false, { changeSnapshot: 3 }, { max }],
    [false, {}, { max, volume: 2.00001 }],
    [false, { repairCase: false }, { max: [10, 10, drift] }],
  ]) {
    const { api, target } = await draft(t, { exportProof: true, repairCase: true, ...flags, exportReadObject: read });
    const built = await api.call(inspection(target));
    const saved = await api.exportModel(target, 'export-curved');
    assert.equal(saved.readback.verified, true);
    assert.deepEqual(saved.afterSnapshot, expected ? built.afterSnapshot : undefined, JSON.stringify({ flags, read }));
  }
});

test('a verified write supplies a private baseline and leaves enough time for a slow geometry proof', async t => {
  const { api, target, calls } = await draft(t, { exportProof: true, repairCase: true });
  const built = await api.call(inspection(target));
  const expected = globalThis.structuredClone(built.afterSnapshot);
  built.afterSnapshot.objects[0].fingerprint = 'caller-mutation';
  const timeout = globalThis.AbortSignal.timeout, deadlines = [];
  t.mock.method(globalThis.AbortSignal, 'timeout', ms => { deadlines.push(ms); return timeout(ms); });
  const offset = (await calls()).length;
  const saved = await api.exportModel(target, 'save-after-build');
  assert.deepEqual(saved.afterSnapshot, expected);
  assert.deepEqual((await calls()).slice(offset).map(c => c.kind),
    ['list_slots', 'identity', 'checkpoint', 'snapshot', 'list_slots', 'identity']);
  assert.ok(deadlines.includes(600_000));
  assert.ok(!deadlines.includes(15_000));
});

test('a failed fresh proof discards the baseline, then a slow pre-save probe can rebuild it without repeating the save', async t => {
  const { api, target, calls } = await draft(t, { exportProof: true, changeSnapshot: 3 });
  const built = await api.call(inspection(target));
  const changed = await api.exportModel(target, 'save-after-external-edit');
  assert.equal(changed.readback.verified, true);
  assert.equal(changed.afterSnapshot, undefined);
  const timeout = globalThis.AbortSignal.timeout, deadlines = [];
  t.mock.method(globalThis.AbortSignal, 'timeout', ms => { deadlines.push(ms); return timeout(ms); });
  const offset = (await calls()).length;
  const fresh = await api.exportModel(target, 'save-verified-again');
  assert.deepEqual(fresh.afterSnapshot, built.afterSnapshot);
  assert.deepEqual((await calls()).slice(offset).map(c => c.kind),
    ['list_slots', 'identity', 'snapshot', 'checkpoint', 'snapshot', 'list_slots', 'identity']);
  assert.ok(deadlines.some(ms => ms > 70_000 && ms <= 150_000));
});

test('a failed optional baseline cannot consume the save or attach stale geometry', async t => {
  const { api, target, calls } = await draft(t, { badSnapshot: 3 });
  await api.call(inspection(target));
  const offset = (await calls()).length;
  const saved = await api.exportModel(target, 'save-anyway');
  assert.equal(saved.readback.verified, true);
  assert.equal(saved.afterSnapshot, undefined);
  assert.deepEqual((await calls()).slice(offset).map(c => c.kind), ['list_slots', 'identity', 'snapshot', 'checkpoint']);
});

test('optional restart evidence can fail after export without losing or repeating the verified save', async t => {
  const { binding, restart, probes } = await savedModelCase(t, true, true);
  // The first snapshot belongs to the successful restart and the second independently checks the export.
  for (const flags of [{ badSnapshot: 2 }, { dropSnapshot: 2 }, { changeSnapshot: 2 },
    { exportSource: { pathAfter: 'changed.3dm' } }, { exportSource: { modifiedBefore: false } },
    { moveAfterIdentity: 3, movePort: binding.target.port + 1 },
    ...[{ name: 'another' }, { id: 'other' }, { valid: false }, { type: 'Mesh' }, { max: [0, 0, 0] }, { closed: false }, { volume: 99 }]
      .map(exportReadObject => ({ exportReadObject }))]) {
    const request = await restart({ exportProof: true, ...flags });
    assert.equal((await request(binding)).resumedModelDraft, true);
    const before = (await probes()).length;
    const save = { action: 'exportModel', operationId: 'export-model', target: binding.target };
    const receipt = await request(save);
    assert.equal(receipt.outcome, 'completed', JSON.stringify(flags));
    assert.equal(receipt.afterSnapshot, undefined, JSON.stringify(flags));
    assert.equal(receipt.readback.verified, true);
    assert.equal(receipt.files[0].name, 'working.3dm');
    assert.deepEqual(await request(save), receipt);
    assert.equal((await probes()).slice(before).filter(c => c.kind === 'checkpoint').length, 1);
  }
});

test('explicit export retains failed and unknown save receipts and skips restart probes on live or empty documents', async t => {
  const { binding, restart } = await savedModelCase(t);
  for (const flags of [{ failCheckpoint: true }, { badCheckpointIdentity: true }, { dropCheckpoint: true }]) {
    const request = await restart({ exportProof: true, ...flags });
    assert.equal((await request(binding)).resumedModelDraft, true);
    const receipt = await request({ action: 'exportModel', operationId: 'export-model', target: binding.target });
    assert.equal(receipt.afterSnapshot, undefined);
    assert.equal(receipt.outcome, flags.dropCheckpoint ? 'unknown' : 'completed');
    assert.equal(receipt.error.code, flags.dropCheckpoint ? 'NATIVE_EXECUTION_OUTCOME_UNKNOWN'
      : flags.failCheckpoint ? 'RHINO_MCP_CHECKPOINT_FAILED' : 'RHINO_MCP_CHECKPOINT_UNVERIFIED');
  }
  const blank = await draft(t, { exportProof: true });
  const live = await setup(t, { mode: 'live', count: 1, exportProof: true });
  const [slot] = (await live.api.listSlots(undefined, { identities: true })).slots;
  const { target } = await live.api.bindTarget({ ...slot, owned: false, transport: 'official-mcp' });
  for (const item of [blank, { ...live, target }]) {
    const saved = await item.api.exportModel(item.target, 'export-model');
    assert.equal(saved.readback.verified, true);
    assert.equal(saved.afterSnapshot, undefined);
    assert.equal((await item.calls()).some(c => c.kind === 'snapshot'), false);
  }
});

test('a restarted router resumes a modified empty draft only after rechecking the pinned geometry, layers and identity', async t => {
  const { api, target, birthProof, connect, calls } = await draft(t, emptyMemberDraft);
  const failure = await api.call(inspection(target));
  const saved = { target, snapshot: failure.afterSnapshot, modifiedLayerCount: failure.emptyGeometryLayerCount };
  assert.equal(saved.modifiedLayerCount, 7);
  const restart = flags => connect({ alreadySpawned: true, pid: target.pid, port: target.port, processToken: target.processToken,
    memberFailure: emptyMemberDraft.memberFailure, dirty: true, ...flags });
  const resume = (router, proof = saved) => router.bindTarget(target, undefined, birthProof, '1', proof);
  const fresh = await restart();
  for (const modifiedLayerCount of [0, -1, 0.5, '7', null, true, 8]) {
    assert.equal((await resume(fresh, { ...saved, modifiedLayerCount })).outcome, 'rejected');
  }
  assert.equal((await resume(fresh, { target, snapshot: saved.snapshot })).outcome, 'rejected');
  assert.equal((await resume(fresh, { ...saved, snapshot: { ...saved.snapshot, tolerance: 0.02 } })).outcome, 'rejected');
  for (const flags of [{ dirty: false }, { missingModified: true }, { memberFailure: false }, { count: 1 }, { documentPath: 'other.3dm' }]) {
    assert.equal((await resume(await restart(flags))).outcome, 'rejected', JSON.stringify(flags));
  }
  for (const flags of [{ changeDocumentAtContext: true }, { processToken: '639000000000000001' }]) {
    await assert.rejects(resume(await restart(flags)), { code: 'RHINO_MCP_DOCUMENT_CHANGED' });
  }
  const bound = await resume(fresh);
  assert.equal(bound.resumedEmptyDraft, true);
  assert.equal(bound.identity.documentModified, true);
  assert.equal(bound.resumedLayerCount, 7);
  assert.deepEqual(bound.target, target);
  assert.equal((await resume(fresh)).outcome, 'rejected');
  const writes = (await calls()).filter(c => ['user-script', 'checkpoint', 'spawn_slot', 'close_slot', 'corrected'].includes(c.kind));
  assert.deepEqual(writes.map(c => c.kind), ['spawn_slot', 'user-script', 'checkpoint']);
});

test('private binding can inspect an old rejected empty checkpoint without replay or changing targets', async t => {
  const { api, target, birthProof, directory, connect, calls } = await draft(t, { emptyScript: true, legacyProbe: true, failCheckpoint: true });
  const old = await api.call(inspection(target));
  assert.equal(old.checkpoint.checkpointFailed, true);
  const binding = { action: 'bindTarget', target, originSpawn: JSON.parse(JSON.stringify(birthProof)), recoverEmptyDraft: true };
  const privateHost = async flags => {
    const handle = createRhinoNativeMcpHandler(() => flags
      ? connect({ alreadySpawned: true, pid: target.pid, port: target.port, processToken: target.processToken, ...flags }) : api);
    const request = fields => handle({ sessionKey: '1', ...fields }, { directory, conversationKey: 'fixture' });
    assert.equal((await request({ action: 'create', mode: 'draft', routerPath: process.execPath, workingDirectory: directory, home: join(directory, 'home') })).outcome, 'completed');
    return request;
  };
  const sameHost = await privateHost();
  assert.equal((await sameHost(binding)).recoveredEmptyDraft, true);
  assert.equal((await sameHost({ ...binding, target: { ...target, documentId: 8 } })).outcome, 'rejected');
  assert.equal((await api.call({ ...inspection(target), operationId: 'spoof', args: { recoverEmptyDraft: true } })).outcome, 'rejected');
  const restarted = await privateHost({});
  assert.equal((await restarted({ ...binding, recoverEmptyDraft: false })).outcome, 'rejected');
  for (const changes of [{ pregrant: true }, { scopeHash: 'mismatch' }, { spawnOperationId: 'spawn-other' },
    { originalPort: target.port + 1 }, { originalSlotId: 'different' }, { baselinePids: [target.pid] }, { receipt: {} }]) {
    const reply = await restarted({ ...binding, originSpawn: { ...birthProof, ...changes } });
    assert.equal(reply.outcome, 'rejected', JSON.stringify(changes));
  }
  for (const flags of [{ dirty: true }, { count: 1 }, { documentId: 8 }, { documentPath: 'other.3dm' },
    { processToken: '639000000000000001' }, { pid: target.pid + 1 }, { port: target.port + 1 }]) {
    const changed = await privateHost(flags);
    assert.equal((await changed(binding)).outcome, 'rejected', JSON.stringify(flags));
  }
  const recovered = await restarted(binding);
  assert.equal(recovered.outcome, 'completed');
  assert.deepEqual(recovered.target, target);
  assert.equal(recovered.identity.documentModified, false);
  assert.equal(recovered.identity.documentPath, '');
  assert.equal(recovered.identity.objectCount, 0);
  assert.equal(recovered.recoveredEmptyDraft, true);
  assert.equal((await restarted({ action: 'identity', target })).outcome, 'completed');
  await writeFile(join(directory, 'working.3dm'), 'original');
  assert.equal((await restarted(binding)).outcome, 'rejected');
  const writes = (await calls()).filter(c => ['spawn_slot', 'user-script', 'checkpoint', 'close_slot'].includes(c.kind));
  assert.deepEqual(writes.map(c => c.kind), ['spawn_slot', 'user-script', 'checkpoint']);
});

test('a cold router gets a full handshake window before any draft is spawned', async t => {
  const timers = t.mock.method(globalThis, 'setTimeout');
  const { api, calls } = await setup(t);
  const deadlines = timers.mock.calls.map(call => call.arguments[1]);
  timers.mock.restore();
  assert.ok(deadlines.includes(60_000), `unexpected handshake deadlines: ${deadlines.join(', ')}`);
  assert.deepEqual(await calls(), []);
  assert.equal((await api.dispose()).disposed, true);
});

test('features host drains the last write on stdin EOF and exits without closing the user draft', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(temporary, 'rhino-host-eof-'));
  const log = join(directory, 'calls.jsonl');
  const host = new URL('../../src-tauri/harness-host/features-host.mjs', import.meta.url);
  // Run the real JSON-lines host and SDK. Only substitute the offline router
  // executable in this isolated child, never launch Rhino or touch a user file.
  const start = `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = cp.spawn;
    cp.spawn = (command, args, options) => {
      if (command !== process.execPath || args[0] !== '--default-version') throw new Error('Expected offline router');
      return spawn(command, [process.argv[3]], {
        ...options, windowsHide: true, env: { ...options.env, DRAWER_RHINO_FIXTURE: process.argv[4] }
      });
    };
    syncBuiltinESMExports();
    await import(process.argv[1]);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', start, host.href, directory, fixture,
    JSON.stringify({ directory, log, writeDelayMs: 100 })], { windowsHide: true, cwd: directory });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  });
  const request = async (action, fields = {}) => {
    child.stdin.write(JSON.stringify({ id: action, sessionKey: 'eof', operation: 'rhino_native_mcp',
      conversationId: 'fixture', action, ...fields }) + '\n');
    const { value } = await lines.next();
    assert.ok(value, 'No response to ' + action);
    const frame = JSON.parse(value);
    assert.equal(frame.id, action);
    assert.equal(frame.error, undefined);
    return frame.result;
  };
  const created = await request('create', { mode: 'draft', routerPath: process.execPath, workingDirectory: directory, home: directory });
  assert.equal(created.outcome, 'completed');
  const { target } = await request('spawnDraft', { operationId: 'spawn' });
  assert.equal((await request('dispose')).error.code, 'RHINO_MCP_OWNED_SLOT_OPEN');
  assert.equal((await request('endOfInput')).error.code, 'RHINO_MCP_INVALID_REQUEST');
  const last = request('call', { operationId: 'write', target, name: 'make_surface' });
  child.stdin.end();
  const receipt = await last;
  assert.equal(receipt.outcome, 'completed');
  assert.equal(receipt.readback.verified, true);
  assert.equal(receipt.files[0].format, '3dm');
  assert.deepEqual(await closed, [0, null]);
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(calls.filter(call => call.name === 'make_surface').length, 1);
  assert.equal(calls.filter(call => call.kind === 'checkpoint').length, 1);
  assert.equal(calls.some(call => call.name === 'close_slot'), false);
});

test('EOF disconnects an idle router with an unresolved write without replaying or confirming it', async t => {
  const { api, target, calls } = await draft(t, { dropWrite: true, timeout: 200 });
  const handle = createRhinoNativeMcpHandler(async () => api);
  const request = (action, fields = {}) => handle({ sessionKey: 'eof', action, ...fields }, { directory: 'fixture', conversationKey: 'idle' });
  assert.equal((await request('create')).outcome, 'completed');
  const result = await request('call', { operationId: 'make', target, name: 'make_surface' });
  assert.equal(result.outcome, 'unknown');
  assert.equal((await request('dispose')).error.code, 'RHINO_MCP_UNRESOLVED_WRITE');
  const before = await calls();
  assert.equal(before.filter(call => call.name === 'make_surface').length, 1);
  const cleanup = handle.endOfInput();
  assert.equal(cleanup, handle.endOfInput());
  await cleanup;
  assert.equal((await request('create')).error.code, 'RHINO_MCP_SESSION_CLOSING');
  await assert.rejects(api.listSlots(), /disposed/);
  assert.deepEqual(await calls(), before);
});

test('35 successive draft sessions return their router slots after a confirmed close', async t => {
  const directory = await mkdtemp(join(temporary, 'rhino-session-reuse-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const log = join(directory, 'calls.jsonl');
  const transports = new Set();
  t.after(() => Promise.allSettled([...transports].map(transport => transport.close())));
  const handle = createRhinoNativeMcpHandler(options => createRhinoNativeMcp({ ...options, bootstrapDelayMs: 1 }, {
    transportFactory: () => {
      const transport = new StdioClientTransport({ command: process.execPath, args: [fixture], cwd: directory,
        env: { ...getDefaultEnvironment(), DRAWER_RHINO_FIXTURE: JSON.stringify({ directory, log }) }, stderr: 'pipe' });
      transports.add(transport);
      return transport;
    },
  }));
  const context = { directory, conversationKey: 'fixture' };
  for (let index = 0; index < 35; index++) {
    const sessionKey = 'draft-' + index;
    const request = (action, fields = {}) => handle({ action, sessionKey, ...fields }, context);
    const created = await request('create', { mode: 'draft', routerPath: process.execPath, workingDirectory: directory, home: directory });
    assert.equal(created.outcome, 'completed');
    const spawned = await request('spawnDraft', { operationId: 'spawn' });
    assert.equal(spawned.outcome, 'completed');
    const close = { target: spawned.target, operationId: 'close' };
    const receipt = await request('closeOwned', close);
    assert.equal(receipt.closed, true);
    assert.deepEqual(await request('closeOwned', close), receipt);
    assert.equal((await request('dispose')).disposed, true);
    assert.equal((await request('catalog')).error.code, 'RHINO_MCP_SESSION_NOT_FOUND');
  }
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(calls.filter(call => call.name === 'close_slot').length, 35);
  assert.equal(calls.filter(call => call.name === 'spawn_slot').length, 35);
});

test('a re-adopted draft retains its document binding without granting process close rights', async t => {
  for (const config of [{ adoptAfterSpawn: true }, { adoptDuringClose: true }]) {
    const { api, target, calls } = await draft(t, config);
    const result = await api.closeOwned(target, 'close');
    assert.equal(result.outcome, 'rejected');
    assert.equal(result.error.code, 'RHINO_MCP_CANNOT_CLOSE_ADOPTED');
    assert.deepEqual(await api.closeOwned(target, 'close'), result);
    assert.equal((await calls()).filter(call => call.name === 'close_slot').length, config.adoptAfterSpawn ? 0 : 1);
    assert.equal((await api.identity(target)).outcome, 'completed');
    assert.equal((await api.exportModel(target, 'export')).readback.verified, true);
  }
});

test('unconfirmed close keeps the original receipt and router and never repeats closure', async t => {
  const { api, target, calls } = await draft(t, { unconfirmedClose: true });
  const first = await api.closeOwned(target, 'close');
  assert.equal(first.outcome, 'unknown');
  assert.equal(first.receivedTerminalReceipt, true);
  assert.deepEqual(await api.closeOwned(target, 'close'), first);
  assert.equal((await api.dispose()).outcome, 'rejected');
  assert.equal((await calls()).filter(call => call.name === 'close_slot').length, 1);
});

test('official adapter uses SDK stdio, preserves native business schemas and keeps lifecycle private', async t => {
  const { api } = await setup(t);
  const { tools } = await api.catalog();
  assert.deepEqual(tools.map(t => t.name), ['get_context', 'run_python', 'make_surface']);
  const tool = tools.find(t => t.name === 'make_surface');
  assert.deepEqual(tool.inputSchema.$defs, { detail: { type: 'string' } });
  assert.deepEqual(tool.inputSchema.properties, { detail: { $ref: '#/$defs/detail' } });
  assert.equal(hasLocalFeature('rhino_native_mcp'), false);
});
test('combined output budgets retain known execution instead of throwing away a complete receipt', () => {
  const response = boundRhinoNativeReply({ outcome: 'completed', operationId: 'complete', result: { content: [{ type: 'text', text: 'x'.repeat(15 * 1024 * 1024) }] }, afterSnapshot: { padding: 'y'.repeat(2 * 1024 * 1024) } });
  assert.equal(response.outcome, 'completed'); assert.equal(response.resultOmitted, true);
  assert.ok(Buffer.byteLength(JSON.stringify(response)) < 16 * 1024 * 1024);
  assert.match(response.resultHash, /^[a-f0-9]{64}$/u);
});
test('new draft requires a fresh process, exact identity and empty document; never clears a nonempty document', async t => {
  const { api, calls } = await setup(t, { count: 1 });
  const result = await api.spawnDraft('spawn-1');
  assert.equal(result.outcome, 'unknown');
  assert.equal((await api.spawnDraft('spawn-2')).outcome, 'rejected');
  assert.equal((await api.dispose()).outcome, 'rejected');
  assert.equal((await calls()).filter(c => c.kind === 'spawn_slot').length, 1);
  assert.equal((await calls()).some(c => c.kind === 'close_slot'), false);
});
test('startup timeout reports only known router stages and never replays a failed spawn', async t => {
  const windowMessage = 'Rhino 9 (pid 4321) is running but never created a main window.';
  const listenerMessage = 'Rhino 9 (pid 4321) has a main window but did not bind port 9000 within 120s.';
  for (const [message, stage] of [
    ['Rhino 9 (pid 4321) exited with code 1 before binding port 9000. Possible causes: startup crash.', 'exited_before_bind'],
    [windowMessage, 'window_not_ready'],
    [listenerMessage, 'listener_not_ready'],
    ["Slot 'sample' was already being launched by another router but never became ready within 120s.", 'concurrent_launch'],
    ["Slot 'sample' waited 120s for a sibling Rhino 9 to become ready but none did.", 'concurrent_launch'],
    ['Rhino 9 did not bind port 9000.', undefined],
    ['Rhino 9 was still starting before binding port 9000.', undefined],
    [windowMessage + ' ' + listenerMessage, undefined],
    [listenerMessage + 'x'.repeat(16 * 1024), undefined],
    [{ detail: windowMessage }, undefined],
  ]) {
    const { api, calls, transport } = await setup(t, { startupTimeout: true });
    const receive = transport.onmessage;
    transport.onmessage = frame => {
      const block = frame.result?.content?.[0];
      if (block?.type === 'text' && block.text.includes('startup_timeout')) {
        block.text = JSON.stringify({ error: { code: 'startup_timeout', message,
          crashReportPath: 'D:/Private/CrashReport.txt', pid: 4321 }, privateNote: 'do-not-forward' });
      }
      receive(frame);
    };
    const receipt = await api.spawnDraft('pending');
    assert.equal(receipt.outcome, 'unknown');
    assert.equal(receipt.receivedTerminalReceipt, true);
    assert.equal(receipt.spawnFailure, 'startup_timeout');
    assert.equal(receipt.spawnDiagnostic, stage);
    assert.equal(receipt.resultOmitted, true);
    assert.equal(receipt.result, undefined);
    assert.match(receipt.resultHash, /^[a-f0-9]{64}$/u);
    assert.doesNotMatch(JSON.stringify(receipt), /Private|CrashReport|do-not-forward|main window|binding port|another router|sibling Rhino/);
    assert.deepEqual(await api.spawnDraft('pending'), receipt);
    assert.equal((await api.spawnDraft('retry')).error.code, 'RHINO_MCP_UNRESOLVED_WRITE');
    assert.deepEqual((await calls()).map(c => c.name), ['list_slots', 'spawn_slot']);
  }
});

test('preparation distinguishes router list failure, startup timeout and read-only document checks', async t => {
  const session = async flags => {
    const { api, calls } = await setup(t, flags);
    const dispatch = createRhinoNativeMcpHandler(async () => api);
    const request = (action, data = {}) => dispatch({ sessionKey: 'test', action, ...data }, { directory: 'fixture', conversationKey: 'probe' });
    assert.equal((await request('create')).outcome, 'completed');
    return { request, calls, spawn: await request('spawnDraft', { operationId: 'spawn-test' }) };
  };
  const list = await session({ invalidSlotList: true });
  assert.equal(list.spawn.error.code, 'RHINO_MCP_SLOT_LIST_FAILED');
  assert.equal(list.spawn.toolsNotDispatched, true);
  assert.deepEqual((await list.calls()).map(call => call.name), ['list_slots']);

  const timeout = await session({ startupTimeout: true });
  assert.equal(timeout.spawn.outcome, 'unknown');
  assert.equal(timeout.spawn.spawnFailure, 'startup_timeout');
  assert.equal(timeout.spawn.spawnDiagnostic, undefined);
  assert.ok(!JSON.stringify(timeout.spawn).includes('Private'));
  assert.equal((await timeout.request('spawnDraft', { operationId: 'retry' })).outcome, 'rejected');
  assert.equal((await timeout.calls()).filter(call => call.name === 'spawn_slot').length, 1);
  assert.ok(!timeout.spawn.error.message.includes('Private'));

  const changed = await session({ changeDocumentAtBind: true });
  const mismatch = await changed.request('bindTarget', { target: changed.spawn.target });
  assert.equal(mismatch.error.code, 'RHINO_MCP_DOCUMENT_CHANGED');
  const { request, calls, spawn } = await session({ failInitialBind: true });
  assert.equal(spawn.outcome, 'completed');
  const failed = await request('bindTarget', { target: spawn.target });
  assert.equal(failed.error.code, 'RHINO_MCP_IDENTITY_UNAVAILABLE');
  assert.ok(!JSON.stringify(failed).includes('Private'));
  const rebound = await request('bindTarget', { target: spawn.target });
  assert.equal(rebound.outcome, 'completed');
  assert.deepEqual(rebound.target, spawn.target);
  assert.deepEqual(rebound.birthProof, spawn.birthProof);
  assert.deepEqual((await calls()).filter(call => !['list_slots','identity'].includes(call.kind)).map(call => call.kind), ['spawn_slot']);
});
test('an explicit prelaunch installation failure retains its raw receipt without inventing an unknown write', async t => {
  const { api, calls } = await setup(t, { notInstalled: true });
  const result = await api.spawnDraft('spawn');
  assert.equal(result.outcome, 'rejected'); assert.equal(result.toolsNotDispatched, true);
  assert.equal(result.error.code, 'RHINO_MCP_RHINO_NOT_INSTALLED'); assert.match(result.result.content[0].text, /rhino_not_installed/u);
  assert.equal((await api.dispose()).outcome, 'completed'); assert.equal((await calls()).filter(c => c.name === 'spawn_slot').length, 1);
});
test('write stays pinned, carries actual before/after snapshots and checkpoints intentional open surfaces', async t => {
  const { api, target, calls } = await draft(t);
  const result = await api.call({ operationId: 'make-1', target, name: 'make_surface', args: { detail: 'open surface' } });
  assert.equal(result.outcome, 'completed');
  assert.equal(result.result.content[0].text, 'Native surface created');
  assert.equal(result.beforeSnapshot.objectCount, 0);
  assert.equal(result.afterSnapshot.objectCount, 1);
  assert.equal(result.readback.verified, true);
  assert.equal(result.readback.objects[0].closed, false);
  assert.equal(result.readback.objects[0].volume, null);
  assert.equal(result.files[0].format, '3dm');
  assert.equal((await api.call({ operationId: 'make-1', target, name: 'make_surface', args: { detail: 'open surface' } })).outcome, 'completed');
  assert.equal((await calls()).filter(c => c.name === 'make_surface').length, 1);
  assert.ok((await calls()).filter(c => c.name !== 'list_slots' && c.name !== 'spawn_slot').every(c => c.slot === target.slotId));
});
test('routing mismatch, changed operation identity and native file paths cannot be supplied by the model', async t => {
  const { api, target, calls } = await draft(t);
  for (const args of [{ slot: 'other' }, { pid: 1 }]) assert.equal((await api.call({ operationId: 'bad-' + JSON.stringify(args), target, name: 'make_surface', args })).outcome, 'rejected');
  assert.equal((await api.call({ operationId: 'save', target, name: 'save_doc', args: { path: 'C:/arbitrary.3dm' } })).outcome, 'rejected');
  await api.call({ operationId: 'same', target, name: 'get_context' });
  assert.equal((await api.call({ operationId: 'same', target, name: 'make_surface' })).outcome, 'rejected');
  assert.equal((await calls()).filter(c => c.name === 'make_surface').length, 0);
});
// Interpose on the fixture's replies so the SDK, real spawn receipt and
// operation ledger still run. Only fixed bootstrap probes are altered.
async function coldDraft(t, alter) {
  const { api, calls, transport } = await setup(t);
  const receive = transport.onmessage;
  let listed = 0, probed = 0;
  transport.onmessage = frame => {
    const block = frame.result?.content?.[0];
    if (block?.type === 'text') {
      const data = JSON.parse(block.text);
      if (Array.isArray(data.payload) && data.payload.length) alter(data, ++listed, 0);
      if (data.payload?.stdout?.startsWith('DRAWER_RHINO_IDENTITY_V1 ')) alter(data, listed, ++probed);
      block.text = JSON.stringify(data);
    }
    receive(frame);
  };
  return { api, calls };
}

test('one cold launch tolerates late slot, delayed Python and a gap between successive empty checks', async t => {
  const { api, calls } = await coldDraft(t, (data, listed, probed) => {
    if (!probed && listed <= 9) data.payload = [];
    if (probed && (probed <= 7 || probed === 9)) data.payload = { error: 'Private warming-up message' };
  });
  const spawned = await api.spawnDraft('cold');
  assert.equal(spawned.outcome, 'completed');
  assert.equal(spawned.target.pid, spawned.birthProof.pid);
  assert.equal(spawned.target.processToken, spawned.birthProof.processToken);
  assert.equal(spawned.identity.objectCount, 0);
  assert.deepEqual(await api.spawnDraft('cold'), spawned);
  const observed = await calls();
  assert.equal(observed.filter(c => c.kind === 'identity').length, 11);
  assert.deepEqual(observed.filter(c => !['list_slots','identity'].includes(c.kind)).map(c => c.kind), ['spawn_slot']);
});

test('a missing listener or cold probe timeout is distinct from conflicting identity, with no retry of spawn', async t => {
  for (const [reason, alter] of [
    ['slot_missing', (data, _n, probe) => { if (!probe) data.payload = []; }],
    ['probe_unavailable', (data, _n, probe) => { if (probe) data.payload = { error: 'Private details' }; }],
    ['endpoint_unstable', (data, n, probe) => { if (!probe && n % 2 === 0) data.payload[0].port++; }],
    ['identity_conflict', (data, _n, probe) => { if (!probe) data.payload[0].pid++; }],
    ['identity_conflict', (data, _n, probe) => { if (!probe) data.payload.push({ ...data.payload[0], port: 123 }); }],
    ['identity_conflict', (data, _n, probe) => { if (!probe) data.payload[0].port++; }],
    ...[{ documentId: 999 }, { processToken: '638000000000000001', processStartTimeUtcTicks: '638000000000000001' },
      { objectCount: 2 }].map(change => [change.objectCount ? 'document_occupied' : 'identity_conflict', (data, _n, probe) => {
      if (probe !== 2) return;
      const prefix = 'DRAWER_RHINO_IDENTITY_V1 ';
      data.payload.stdout = prefix + JSON.stringify({ ...JSON.parse(data.payload.stdout.slice(prefix.length)), ...change });
    }]),
  ]) {
    const { api, calls } = await coldDraft(t, alter);
    const spawn = await api.spawnDraft('initial');
    assert.equal(spawn.outcome, 'unknown', reason);
    assert.equal(spawn.spawnDiagnostic, reason);
    assert.ok(!JSON.stringify(spawn).includes('Private'));
    assert.equal((await api.spawnDraft('retry')).outcome, 'rejected');
    const observed = await calls();
    assert.deepEqual(observed.filter(c => !['list_slots','identity'].includes(c.kind)).map(c => c.kind), ['spawn_slot']);
    if (reason === 'identity_conflict' || reason === 'document_occupied') assert.ok(observed.filter(c => c.kind === 'identity').length <= 2);
  }
});

test('cancelling bootstrap stops probes and never launches a replacement', async t => {
  const controller = new globalThis.AbortController();
  const { api, calls } = await coldDraft(t, (_data, _listed, probe) => {
    if (probe === 1) controller.abort();
  });
  const spawn = await api.spawnDraft('initial', controller.signal);
  assert.equal(spawn.outcome, 'unknown');
  assert.equal((await api.spawnDraft('retry')).outcome, 'rejected');
  assert.deepEqual((await calls()).map(c => c.kind), ['list_slots', 'spawn_slot', 'list_slots', 'identity']);
});

test('a panel restart must stabilize on the same Rhino before grant, never re-route after grant', async t => {
  const { api, target, birthProof, calls } = await draft(t, { port: 10500, moveAfterIdentity: 1, movePort: 10501 });
  assert.equal(birthProof.originalPort, 10500);
  assert.equal(target.port, 10501);
  assert.equal(target.pid, birthProof.pid);
  assert.equal((await calls()).filter(c => c.kind === 'identity').length, 3);
  assert.equal((await api.bindTarget(target)).outcome, 'completed');
  const changed = await draft(t, { port: 10500, moveAfterIdentity: 2, movePort: 10501 });
  const result = await changed.api.call(inspection(changed.target));
  assert.equal(result.error.code, 'RHINO_MCP_ENDPOINT_CHANGED');
  assert.equal(result.toolsNotDispatched, true);
  assert.equal((await changed.calls()).some(c => c.kind === 'user-script'), false);
});
test('RhinoCode NuGet failure before dispatch is actionable without repeating a launch, user script or save', async t => {
  const blocked = await setup(t, { nugetEveryProbe: true });
  const spawn = await blocked.api.spawnDraft('spawn');
  assert.equal(spawn.spawnFailure, 'nuget_unavailable');
  assert.equal((await blocked.api.spawnDraft('again')).outcome, 'rejected');
  assert.equal((await blocked.calls()).filter(c => c.kind === 'spawn_slot').length, 1);
  for (const config of [{ nugetProbe: 3 }, { nugetSnapshot: true }]) {
    const { api, target, calls } = await draft(t, config);
    const result = await api.call(inspection(target));
    assert.equal(result.outcome, 'rejected');
    assert.equal(result.toolsNotDispatched, true);
    assert.deepEqual(result.target, target);
    assert.equal(result.error.code, 'RHINO_MCP_NUGET_UNAVAILABLE');
    assert.ok(!JSON.stringify(result).includes('private detail'));
    assert.deepEqual((await api.call(inspection(target))), result);
    assert.ok(!(await calls()).some(c => ['user-script', 'checkpoint'].includes(c.kind)));
  }
  const after = await draft(t, { nugetProbe: 4 });
  const receipt = await after.api.call(inspection(after.target));
  assert.equal(receipt.writeBlocked, true);
  assert.equal(receipt.error.code, 'RHINO_MCP_INSPECTION_FAILED');
  assert.equal((await after.calls()).filter(c => c.kind === 'user-script').length, 1);
});
test('baseline snapshot failure prevents write dispatch', async t => {
  const { api, target, calls } = await draft(t, { badSnapshot: 1 });
  assert.equal((await api.call({ operationId: 'make', target, name: 'make_surface' })).outcome, 'rejected');
  assert.equal((await calls()).filter(c => c.name === 'make_surface').length, 0);
});
test('known native tool failure with partial mutation retains raw failure and still checkpoints', async t => {
  const { api, target, calls } = await draft(t, { toolError: true });
  const result = await api.call({ operationId: 'make', target, name: 'make_surface' });
  assert.equal(result.outcome, 'completed'); assert.equal(result.result.isError, true);
  assert.equal(result.afterSnapshot.objectCount, 1); assert.equal(result.readback.verified, true);
  assert.equal((await calls()).filter(c => c.kind === 'checkpoint').length, 1);
});
test('script metadata cannot waive write snapshots or unknown quarantine', async t => {
  const { api, target, calls } = await draft(t, { scriptReadOnly: true });
  const result = await api.call({ operationId: 'script', target, name: 'run_python', args: { script: 'fixture modeling script' } });
  assert.equal(result.beforeSnapshot.objectCount, 0); assert.equal(result.afterSnapshot.objectCount, 1);
  assert.equal(result.readback.verified, true); assert.equal((await calls()).filter(c => c.kind === 'snapshot').length, 2);
});
test('get_context exposes bound units and tolerances through the existing read probes without a user script or save', async t => {
  const modelSettings = { units: 'Inches', absoluteTolerance: 0.0001, angleToleranceRadians: Math.PI / 360 };
  const { api, target, calls } = await draft(t, { modelSettings, escapedStdout: true });
  const context = (await api.catalog()).tools.find(tool => tool.name === 'get_context');
  assert.match(context.description, /modelSettings.*units.*absoluteTolerance.*angleToleranceRadians.*angleToleranceDegrees/);
  const offset = (await calls()).length;
  const reply = await api.call({ operationId: 'read', target, name: 'get_context' });
  assert.equal(reply.outcome, 'completed');
  assert.deepEqual(reply.result.modelSettings, { ...modelSettings, angleToleranceDegrees: 0.5 });
  assert.deepEqual(JSON.parse(reply.result.content[0].text), { payload: { count: 0 } });
  assert.deepEqual((await calls()).slice(offset).map(call => call.kind), ['list_slots', 'identity', 'get_context', 'list_slots', 'identity']);
});
test('get_context never assumes units when the bound settings changed, are missing or invalid', async t => {
  const modelSettings = { units: 'Inches', absoluteTolerance: 0.0001, angleToleranceRadians: Math.PI / 360 };
  for (const config of [{}, { modelSettings, changeUnitsAtContext: true }, { modelSettings: { ...modelSettings, absoluteTolerance: -1 } }]) {
    const { api, target } = await draft(t, config);
    const reply = await api.call({ operationId: 'read', target, name: 'get_context' });
    assert.equal(reply.outcome, 'completed');
    assert.equal(reply.result.modelSettings, null);
  }
});
test('diagnosing an uncertain write never saves a 3DM when the catalog omits readOnlyHint', async t => {
  const { api, target, calls } = await draft(t, { missingReadHint: true, dropWrite: true, timeout: 250 });
  assert.equal((await api.call({ operationId: 'make', target, name: 'make_surface' })).outcome, 'unknown');
  const read = await api.call({ operationId: 'inspect', target, name: 'get_context' });
  assert.equal(read.outcome, 'completed');
  assert.equal((await calls()).filter(c => c.kind === 'checkpoint').length, 0);
  assert.equal((await api.call({ operationId: 'another', target, name: 'make_surface' })).outcome, 'rejected');
});
test('modeling annotations cannot skip the checkpoint required by Native', async t => {
  const { api, target } = await draft(t, { surfaceReadHint: true });
  const result = await api.call({ operationId: 'make', target, name: 'make_surface' });
  assert.equal(result.afterSnapshot?.objectCount, 1);
  assert.equal(result.readback?.verified, true);
});
test('a 230-character scoped Rhino directory keeps its sibling checkpoint under the Windows path limit', () => {
  const directory = 'C:/'.padEnd(230, 'x');
  const script = checkpointScript(directory, '0123456789abcdef01234567', { pid: 7301, documentId: 7, processToken: '638000000000000001' });
  const target = JSON.parse(/^target = (.+)$/mu.exec(script)[1]);
  const staging = JSON.parse(/^temporary = (.+)$/mu.exec(script)[1]);
  assert.equal(target, join(directory, 'working.3dm'));
  assert.equal(staging, join(directory, '~0123456789ab.3dm'));
  assert.ok(staging.length < 260);
});
test('Rhino Brep readback only accepts the same native geometry and identical canonical bytes after reloading', t => {
  const program = checkpointScript('.', 'compare', { pid: 1, documentId: 1, processToken: '1' });
  const compare = program.slice(program.indexOf('def same_serialized_brep'), program.indexOf('def verified_inventory'));
  const stub = `import sys
from types import SimpleNamespace as NS
class Brep:
    IsValid = IsSolid = True
    def __init__(self, value, crc=1):
        self.value, self.crc = value, crc
    def DataCRC(self, seed): return self.crc
    def ToJSON(self, options):
        assert options.Version == 8 and not options.WriteUserData
        return self.value
    def Dispose(self): disposed.append(self)
disposed = []
sys.modules['Rhino.FileIO'] = NS(SerializationOptions=NS)
sys.modules['Rhino.Runtime'] = NS(CommonObject=NS(FromJSON=lambda value: Brep(value.split(':')[0])))
GeometryBase = NS(GeometryEquals=lambda a,b: True)
exec(sys.stdin.read())
a, b = Brep('shape:cached'), Brep('shape:disk')
assert same_serialized_brep(a,b)
assert len(disposed) == 2 and a not in disposed and b not in disposed
assert not same_serialized_brep(a,Brep('changed:disk'))
assert not same_serialized_brep(a,Brep('shape:disk',2))
GeometryBase.GeometryEquals = lambda a,b: False
assert not same_serialized_brep(a,b)
assert len(disposed) == 6
`;
  const check = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-B', '-c', stub],
    { input: compare, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (check.error?.code === 'ENOENT') return t.skip('Python unavailable for isolated checkpoint script test');
  assert.equal(check.status, 0, check.stderr);
});
test('checkpoint refuses a changed document or process before touching the file or document state', t => {
  const script = checkpointScript(temporary, 'test', { pid: 7301, documentId: 7, processToken: '638000000000000001' });
  const stub = `import sys
from types import SimpleNamespace as NS
sys.modules['Rhino.FileIO'] = NS(File3dm=None, FileWriteOptions=None)
sys.modules['Rhino.Geometry'] = NS(GeometryBase=None, Brep=None, SubD=None, VolumeMassProperties=None)
sys.modules['System.Diagnostics'] = NS(Process=NS(GetCurrentProcess=lambda: current))
source = sys.stdin.read()
for pid, token, doc_id in [(7301,638000000000000001,8),(7302,638000000000000001,7),(7301,638000000000000002,7)]:
    current = NS(Id=pid, StartTime=NS(ToUniversalTime=lambda: NS(Ticks=token)))
    try:
        exec(source, {'__rhino_doc__': NS(RuntimeSerialNumber=doc_id)})
    except RuntimeError as error:
        assert 'identity' in str(error)
    else:
        raise AssertionError('accepted changed Rhino binding')
`;
  const check = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-B', '-c', stub], { input: script, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (check.error?.code === 'ENOENT') return t.skip('Python unavailable for isolated checkpoint script test');
  assert.equal(check.status, 0, check.stderr);
});
test('identity, snapshots and saved copies include hidden, locked and block geometry and reject incomplete readback', async t => {
  const mirror = await readFile(new URL('../../src/features/rhino/modeling/document_geometry_snapshot.py', import.meta.url), 'utf8');
  assert.equal(snapshotProgram.replaceAll('\r\n', '\n'), mirror.replaceAll('\r\n', '\n'));
  const checkpoint = checkpointScript('.', 'inventory', { pid: 7301, documentId: 7, processToken: '638000000000000001' });
  const verify = verifyCheckpointScript('.', { pid: 7301, documentId: 7, processToken: '638000000000000001' });
  assert.doesNotMatch(verify, /Write3dmFile|FileWriteOptions|File\.Replace|os\.(?:remove|rename|replace)|doc\.Modified\s*=/u);
  const probe = fileURLToPath(new URL('./fixtures/rhino-native-inventory.py', import.meta.url));
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-B', probe], {
    input: JSON.stringify([IDENTITY_SCRIPT, snapshotProgram, checkpoint, verify]), encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  if (result.error?.code === 'ENOENT') return t.skip('Python unavailable for isolated Rhino inventory test');
  assert.equal(result.status, 0, result.stderr);
});
test('a receipt from a different document cannot verify the requested 3DM', async t => {
  const { api, target } = await draft(t, { badCheckpointIdentity: true });
  const result = await api.call({ operationId: 'make', target, name: 'make_surface' });
  assert.equal(result.result.content[0].text, 'Native surface created');
  assert.equal(result.files, undefined);
  assert.equal(result.checkpoint.error.code, 'RHINO_MCP_CHECKPOINT_UNVERIFIED');
});
test('unknown dispatched write is never retried or closed; read-only discovery remains available', async t => {
  const { api, target, calls } = await draft(t, { dropWrite: true, timeout: 150 });
  const result = await api.call({ operationId: 'make', target, name: 'make_surface' });
  assert.equal(result.outcome, 'unknown'); assert.equal(result.operationId, 'make');
  assert.equal((await api.call({ operationId: 'make', target, name: 'make_surface' })).outcome, 'unknown');
  assert.equal((await api.call({ operationId: 'next', target, name: 'make_surface' })).outcome, 'rejected');
  assert.equal((await api.closeOwned(target, 'close')).outcome, 'rejected');
  assert.equal((await api.bindTarget(target)).outcome, 'rejected');
  assert.equal((await api.identity(target)).outcome, 'completed');
  assert.equal((await api.listSlots()).outcome, 'completed');
  const seen = await calls(); assert.equal(seen.filter(c => c.name === 'make_surface').length, 1); assert.equal(seen.filter(c => c.kind === 'checkpoint').length, 0);
});
test('cancellation after dispatch preserves unknown without disposing the router', async t => {
  const { api, target, calls } = await draft(t, { dropWrite: true });
  const stop = new globalThis.AbortController(); const pending = api.call({ operationId: 'make', target, name: 'make_surface' }, stop.signal);
  for (let i = 0; i < 100 && !(await calls()).some(c => c.name === 'make_surface'); i++) await new Promise(r => globalThis.setTimeout(r, 5));
  stop.abort(); assert.equal((await pending).outcome, 'unknown');
  assert.equal((await api.listSlots()).outcome, 'completed');
  assert.equal((await calls()).filter(c => c.name === 'make_surface').length, 1);
});
test('post-inspection failure retains completed tool receipt and cannot replay it', async t => {
  const { api, target, calls } = await draft(t, { badSnapshot: 2 });
  const result = await api.call({ operationId: 'make', target, name: 'make_surface' });
  assert.equal(result.outcome, 'unknown'); assert.equal(result.toolOutcome, 'completed'); assert.equal(result.inspectionFailed, true);
  assert.equal(result.result.content[0].text, 'Native surface created');
  assert.equal(result.postIdentityVerified, true);
  assert.equal(result.writeBlocked, false);
  assert.deepEqual(await api.call({ operationId: 'make', target, name: 'make_surface' }), result);
  assert.equal((await calls()).filter(c => c.name === 'make_surface').length, 1);
  const changed = await api.call({ operationId: 'next', target, name: 'run_python', args: { script: 'correct()' } });
  assert.equal(changed.outcome, 'completed');
});
test('checkpoint unknown preserves the completed tool receipt and blocks later writes', async t => {
  const { api, target } = await draft(t, { dropCheckpoint: true, timeout: 150 });
  const result = await api.call({ operationId: 'make', target, name: 'make_surface' });
  assert.equal(result.outcome, 'unknown'); assert.equal(result.toolOutcome, 'completed'); assert.equal(result.checkpoint.outcome, 'unknown');
  assert.equal(result.result.content[0].text, 'Native surface created');
  assert.equal((await api.call({ operationId: 'next', target, name: 'make_surface' })).outcome, 'rejected');
});
test('oversize terminal tool results stay completed with a bounded hash receipt', async t => {
  const { api, target, calls } = await draft(t, { bigWrite: true });
  const result = await api.call({ operationId: 'make', target, name: 'make_surface' });
  assert.equal(result.outcome, 'completed'); assert.equal(result.resultOmitted, true); assert.match(result.resultHash, /^[a-f0-9]{64}$/u);
  assert.ok(result.resultBytes > 16 * 1024 * 1024); assert.equal(result.readback.verified, true);
  assert.equal((await calls()).filter(c => c.name === 'make_surface').length, 1);
});
test('live discovery binds explicit existing documents and never spawns or closes user targets', async t => {
  const { api, calls } = await setup(t, { mode: 'live' });
  const slots = await api.listSlots(undefined, { identities: true });
  assert.equal(slots.slots[0].documentId, 7); assert.equal(slots.slots[0].documentName, 'Fixture');
  const target = { transport: 'official-mcp', slotId: 'fixture-draft', pid: slots.slots[0].pid, port: slots.slots[0].port, processToken: slots.slots[0].processToken, documentId: 7, owned: false, version: '9' };
  assert.equal((await api.bindTarget(target)).outcome, 'completed');
  assert.equal((await api.spawnDraft('spawn')).outcome, 'rejected');
  assert.equal((await api.closeOwned(target, 'close')).outcome, 'rejected');
  assert.equal((await api.dispose()).outcome, 'completed');
  assert.equal((await calls()).some(c => ['spawn_slot', 'close_slot'].includes(c.name)), false);
});
test('receipt eviction retains a terminal marker and never replays the operation', async t => {
  const { api, target, calls } = await draft(t, { receiptBudgetBytes: 200 });
  const input = { operationId: 'make', target, name: 'make_surface' };
  assert.equal((await api.call(input)).outcome, 'completed');
  const again = await api.call(input);
  assert.equal(again.outcome, 'completed'); assert.equal(again.receiptEvicted, true); assert.equal(again.resultOmitted, true);
  assert.equal((await calls()).filter(c => c.name === 'make_surface').length, 1);
});
test('legacy official router escaped stdout is decoded only for fixed control markers', async t => {
  const { api, target } = await draft(t, { escapedStdout: true });
  const result = await api.call({ operationId: 'make', target, name: 'make_surface' });
  assert.equal(result.outcome, 'completed'); assert.equal(result.beforeSnapshot.objectCount, 0);
  assert.equal(result.afterSnapshot.objectCount, 1); assert.equal(result.readback.verified, true);
  assert.equal(result.result.content[0].text, 'Native surface created');
});
test('missing or changed process-start token cannot rebind a reused PID and endpoint', async t => {
  const { api } = await setup(t, { mode: 'live' });
  const row = (await api.listSlots(undefined, { identities: true })).slots[0];
  const target = { transport: 'official-mcp', slotId: row.slotId, pid: row.pid, port: row.port, processToken: row.processToken, documentId: row.documentId, owned: false, version: row.version };
  assert.equal((await api.bindTarget({ ...target, processToken: undefined })).outcome, 'rejected');
  await assert.rejects(api.bindTarget({ ...target, processToken: '638000000000000001' }), /process/u);
  assert.equal((await api.bindTarget(target)).outcome, 'completed');
  assert.equal((await api.bindTarget(target)).outcome, 'completed');
});
test('different live sessions serialize the complete before/tool/after/checkpoint cycle on one target', async t => {
  const pid = 700001;
  const left = await setup(t, { mode: 'live', pid, port: 14120, writeDelayMs: 60 });
  const right = await setup(t, { mode: 'live', pid, port: 14120 });
  const target = { transport: 'official-mcp', slotId: 'fixture-draft', pid, port: 14120, processToken: String(638000000000000000n + BigInt(pid)), documentId: 7, owned: false, version: '9' };
  await left.api.bindTarget(target); await right.api.bindTarget(target);
  const a = left.api.call({ operationId: 'left', target, name: 'make_surface' });
  const b = right.api.call({ operationId: 'right', target, name: 'make_surface' });
  assert.equal((await a).outcome, 'completed'); assert.equal((await b).outcome, 'completed');
  const leftSaved = (await left.calls()).find(c => c.kind === 'checkpoint').at;
  const rightWrote = (await right.calls()).find(c => c.name === 'make_surface').at;
  assert.ok(rightWrote >= leftSaved);
});
test('unknown quarantine spans different live sessions bound to the same process and endpoint', async t => {
  const pid = 700002;
  const left = await setup(t, { mode: 'live', pid, port: 14120, dropWrite: true, timeout: 150 });
  const right = await setup(t, { mode: 'live', pid, port: 14120 });
  const target = { transport: 'official-mcp', slotId: 'fixture-draft', pid, port: 14120, processToken: String(638000000000000000n + BigInt(pid)), documentId: 7, owned: false, version: '9' };
  await left.api.bindTarget(target); await right.api.bindTarget(target);
  assert.equal((await left.api.call({ operationId: 'left', target, name: 'make_surface' })).outcome, 'unknown');
  assert.equal((await right.api.call({ operationId: 'right', target, name: 'make_surface' })).outcome, 'rejected');
  assert.equal((await right.api.call({ operationId: 'diagnose', target, name: 'get_context' })).outcome, 'completed');
  assert.equal((await right.calls()).filter(c => c.name === 'make_surface').length, 0);
});
