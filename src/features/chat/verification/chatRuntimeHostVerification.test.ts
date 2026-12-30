import { expect, it, vi } from 'vitest';
import { ChatRuntimeHostVerification, chatRuntimeDeliveryCandidates, nativeChatRuntimeVerification, trustedProductExecutionUnknown, trustedProductExceptionUnknown, type ChatRuntimeVerificationDependencies } from './chatRuntimeHostVerification';
import type { ChatToolCall } from '../model/chatTypes';
import { presentDeliveryState } from '../runtime/chatDeliveryLedger';
import { summarizeCompletedVisibleToolCalls } from '../runtime/chatVisibleToolCompletion';
const ipc = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc }));
const call = (toolName = 'create_file', result: unknown = { files: [{ path: 'C:/output/report.pdf', format: 'pdf', id: 'file' }] }): ChatToolCall => ({
  id: 'host-call', messageId: 'run', toolName, argumentsJson: '{}', resultJson: JSON.stringify(result), status: 'completed', createdAt: 1,
});
const signal = () => new AbortController().signal;

it('leaves all confirmed ordinary files to the agent without losing scope or uncertain write protection', async () => {
  const dependencies = deps();
  dependencies.artifact = vi.fn(async () => { throw new Error('No second artifact read for ordinary files'); });
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const calls = ['桌面便签.pyw', '启动便签.bat', 'settings.json'].map(path => ({
    ...call('local_project', { path: 'Desktop/桌面便签/' + path, version: 'v1' }), id: path, argumentsJson: '{"operation":"write"}',
  }));
  calls.push({ ...call('write', { path: 'C:/workspace/demo.ts', source: 'dsh-native', nativeTool: 'write' }), id: 'native' });
  await verifier.record(calls, undefined, signal());
  expect((await verifier.verifyForFinish(calls, undefined, signal())).canClaimCompleted).toBe(true);
  expect(dependencies.artifact).not.toHaveBeenCalled();
  const unknown = { ...calls[0], id: 'lost', resultJson: '{"outcomeUnknown":true}' };
  expect((await verifier.verifyForFinish([...calls, unknown], undefined, signal())).blockers[0].checks[0].code)
    .toBe('NATIVE_EXECUTION_OUTCOME_UNKNOWN');
  dependencies.scope = async () => ({ accountId: 'other', conversationId: 'conversation' });
  expect((await verifier.verifyForFinish([], undefined, signal())).blockers[0].checks[0].code)
    .toBe('VERIFICATION_SCOPE_UNAVAILABLE');
});

it('still probes the specialized output of a mixed native present receipt', async () => {
  const dependencies = deps();
  const probe = vi.spyOn(dependencies, 'artifact');
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const receipt = call('present', { source: 'dsh-native', nativeTool: 'present', files: [
    { path: 'C:/out/app.py', name: 'app.py', format: 'py' }, { path: 'C:/out/manual.pdf', name: 'manual.pdf', format: 'pdf' },
  ] });
  expect((await verifier.verifyForFinish([receipt], undefined, signal())).canClaimCompleted).toBe(true);
  expect(probe.mock.calls.map(([file]) => file.reference)).toEqual(['C:/out/manual.pdf', 'C:/out/manual.pdf']);
});

it('independently rechecks every presented artifact including a changed eighth file', async () => {
  const dependencies = deps();
  const probe = vi.spyOn(dependencies, 'artifact');
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const files = Array.from({ length: 8 }, (_, i) => ({
    name: 'part-' + i + '.pdf', path: 'C:/out/part-' + i + '.pdf', format: 'pdf',
  }));
  const receipt = call('present', { source: 'dsh-native', nativeTool: 'present', files });
  await verifier.record([receipt], undefined, signal());
  expect(probe.mock.calls.map(([target]) => target.reference)).toEqual(files.map(file => file.path));
  probe.mockImplementation(async target => ({
    reference: target.reference, observedRevision: target.reference === files[7].path ? 'changed' : 'real-content-sha',
    exists: true, readable: true, format: target.format, parsed: true,
  }));
  const result = await verifier.verifyForFinish([receipt], undefined, signal());
  expect(probe).toHaveBeenCalledTimes(16);
  expect(result.canClaimCompleted).toBe(false);
  expect(result.blockers.map(item => item.targetId)).toEqual([chatRuntimeDeliveryCandidates([receipt])[7].id]);
});

it('supersedes a failed immutable present artifact only with a new version of the same Native source', async () => {
  const dependencies=deps();
  dependencies.artifact=async target=>({reference:target.reference,observedRevision:target.reference,
    exists:true,readable:true,format:target.format,parsed:!target.reference.includes('bad')});
  const verifier=await ChatRuntimeHostVerification.create('conversation','run',dependencies);
  const present=(id:string,sourcePath:string,path:string)=>({...call('present',{source:'dsh-native',nativeTool:'present',
    files:[{id,name:'output.svg',path,format:'svg',sourcePath}]}),id});
  const badA=present('bad-A','C:/project/a.svg','C:/delivery/bad-a.svg');
  const goodB=present('good-B','C:/project/b.svg','C:/delivery/good-b.svg');
  expect((await verifier.verifyForFinish([badA,goodB],undefined,signal())).canClaimCompleted).toBe(false);
  const repairedA=present('fixed-A','c:\\PROJECT\\a.svg','C:/delivery/fixed-a.svg');
  expect((await verifier.verifyForFinish([badA,goodB,repairedA],undefined,signal())).canClaimCompleted).toBe(true);
});
const deps = (): ChatRuntimeVerificationDependencies => ({
  scope: async () => ({ accountId: 'account-A', conversationId: 'conversation' }),
  artifact: async target => ({ reference: target.reference, observedRevision: 'real-content-sha', exists: true, readable: true, format: target.format, parsed: true }),
  canvas: async () => null, workflow: async () => null,
});
it('accepts a cloud image as remote only, then independently verifies a late original on the same receipt', async () => {
  const dependencies = deps();
  const probe = vi.fn(async (target: { reference: string }) => ({
    reference: target.reference, observedRevision: 'a'.repeat(64), exists: true, readable: true, decodable: true,
  }));
  dependencies.artifact = probe;
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const image = { id: 'photo', type: 'image', assetId: 'asset', url: 'https://api.unmind.art/v1/ai/image-results/original.png' };
  const receipt = call('generate_image_variants', { results: [{ status: 'completed', media: [image] }] });
  const first = await verifier.verifyForFinish([receipt], undefined, signal());
  expect(first).toMatchObject({ canClaimCompleted: true, reports: [] });
  expect(verifier.presentedMediaCopies().size).toBe(0);
  expect(probe).not.toHaveBeenCalled();
  dependencies.scope = async () => ({ accountId: 'other', conversationId: 'conversation' });
  expect((await verifier.verifyForFinish([receipt], undefined, signal())).canClaimCompleted).toBe(false);
  dependencies.scope = deps().scope;
  const path = 'C:/cache/original.png';
  receipt.resultJson = JSON.stringify({ results: [{ status: 'completed', media: [{ ...image, path }] }] });
  const later = await verifier.verifyForFinish([receipt], undefined, signal());
  expect(later.reports).toMatchObject([{ kind: 'image', status: 'passed' }]);
  expect(probe.mock.calls.map(([target]) => target.reference)).toEqual([path, path]);
});

it('pins an initial real content revision and independently reads again before finish', async () => {
  const dependencies = deps(); const read = vi.fn(dependencies.artifact); dependencies.artifact = read;
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  await verifier.record([call()], undefined, signal());
  expect(read).toHaveBeenCalledTimes(1);
  expect((await verifier.verifyForFinish([call()], undefined, signal())).canClaimCompleted).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  dependencies.artifact = async target => ({ reference: target.reference, observedRevision: 'changed-content-sha', exists: true, readable: true, format: 'pdf', parsed: true });
  const gate = await verifier.verifyForFinish([call()], undefined, signal());
  expect(gate.canClaimCompleted).toBe(false); expect(gate.blockers[0].status).toBe('failed');
});
it('requires a real probe and same admitted account rather than a cached successful tool result', async () => {
  const dependencies = deps(); dependencies.artifact = async () => null;
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  expect((await verifier.verifyForFinish([call()], undefined, signal())).blockers[0].status).toBe('unverified');
  dependencies.scope = async () => ({ accountId: 'account-B', conversationId: 'conversation' });
  expect((await verifier.verifyForFinish([call()], undefined, signal())).blockers[0].nextAction).toBe('reconcile');
  expect((await verifier.verifyForFinish([], undefined, signal())).canClaimCompleted).toBe(false);
});
const archiveReceipt = call('present', { source: 'dsh-native', nativeTool: 'present', files: [
  { path: 'C:/out/model.3dm', sourcePath: 'C:/work/model.3dm', name: 'model.3dm' },
  { path: 'C:/out/check.png', sourcePath: 'C:/work/check.png', name: 'check.png' },
] });

it.each(['identical', 'different', 'ambiguous', 'unknown', 'changed', 'missing', 'foreign'])(
  'reconciles a rejected generation cache path only with an unambiguous verified copy (%s)', async scenario => {
    const source = 'C:/cache/output.png', copy = 'C:/out/海报.png';
    const generated = call(scenario === 'foreign' ? 'arbitrary_plugin' : 'generate_image', { media: [{ path: source, type: 'image' },
      ...(scenario === 'ambiguous' ? [{ path: 'C:/cache/other.png', type: 'image' }] : [])] });
    const present = (id: string, path: string, result: object, status: ChatToolCall['status']): ChatToolCall => ({
      ...call('present', { source: 'dsh-native', nativeTool: 'present', ...result }), id, status,
      argumentsJson: JSON.stringify({ files: [{ path }] }),
    });
    const rejected = present('cache', source, {
      error: 'Office requires a regular file inside the bound project or this conversation’s deliverables.',
      ...(scenario === 'unknown' && { outcomeUnknown: true }),
    }, 'error');
    const published = present('copy', 'C:/workspace/海报.png', { files: [
      { path: copy, sourcePath: 'C:/workspace/海报.png', name: '海报.png', sha256: 'a'.repeat(64) },
    ] }, 'completed');
    const calls = [generated, rejected, published];
    const dependencies = deps();
    dependencies.artifact = async (target, pinned) => {
      const different = scenario === 'different' || (scenario === 'changed' && pinned);
      return { reference: target.reference, observedRevision: (target.reference === copy && different ? 'b' : 'a').repeat(64),
        exists: true, readable: true, parsed: true, decodable: true, format: target.format };
    };
    const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
    const gate = await verifier.verifyForFinish(calls, undefined, signal());
    const mediaCopies = verifier.presentedMediaCopies();
    const state = presentDeliveryState(calls, mediaCopies);
    if (scenario === 'changed') {
      expect(gate.canClaimCompleted).toBe(false);
      expect(gate.blockers[0].checks[0].name).toBe('current_revision');
    } else if (scenario === 'identical') {
      expect(gate.canClaimCompleted).toBe(true);
      expect(state.repaired(rejected.id)).toBe(true);
      expect(state.missing).toEqual([]);
      const summary = (text: string) => summarizeCompletedVisibleToolCalls(calls, text, true, { mediaCopies });
      expect(summary('生成一张海报')?.incomplete).toBeFalsy();
      expect(summary('交付两份独立文件')?.incomplete).toBe(true);
      expect(summary('交付指定文件.png')?.incomplete).toBe(true);
    } else if (scenario === 'missing') {
      expect(presentDeliveryState([generated, rejected], mediaCopies).missing).toEqual(['output.png']);
    } else {
      expect(state.repaired(rejected.id)).toBe(false);
      expect(state.missing).toEqual(['output.png']);
    }
  });

it('checks a standalone 3DM and its preview twice without requiring a nonexistent bound scene', async () => {
  const dependencies = deps();
  const read = vi.fn(async (target: Parameters<typeof dependencies.artifact>[0]) => ({
    reference: target.reference, observedRevision: 'sha', exists: true, readable: true, format: target.format,
    parsed: true, readbackVerified: true, readbackRevision: 'sha', geometryValid: true,
  }));
  dependencies.artifact = read;
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  await verifier.record([archiveReceipt], undefined, signal());
  const gate = await verifier.verifyForFinish([archiveReceipt], undefined, signal());
  expect(gate.canClaimCompleted).toBe(true);
  expect(read.mock.calls.map(([file]) => file.format)).toEqual(['3dm', 'png', '3dm', 'png']);
  expect(gate.reports[0].checks.map(c => c.name)).toEqual(expect.arrayContaining(['3dm_readback', 'readback_revision', 'geometry_valid']));
});

it.each([
  ['3dm', { geometryValid: false }, 'geometry_valid'],
  ['3dm', { readbackVerified: false }, '3dm_readback'],
  ['3dm', { readbackRevision: 'other' }, 'readback_revision'],
  ['3dm', { parsed: false }, 'format_parsed'],
  ['3dm', { observedRevision: 'other' }, 'current_revision'],
  ['png', { parsed: false }, 'format_parsed'],
  ['png', { readable: false }, 'readable'],
] as const)('does not accept invalid %s evidence %j alongside a good second file', async (format, defect, check) => {
  const dependencies = deps();
  dependencies.artifact = async (target, pinned) => ({
    reference: target.reference, observedRevision: 'sha', exists: true, readable: true, format: target.format,
    parsed: true, readbackVerified: true, readbackRevision: 'sha', geometryValid: true,
    ...(pinned && target.format === format && defect),
  });
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const gate = await verifier.verifyForFinish([archiveReceipt], undefined, signal());
  expect(gate.canClaimCompleted).toBe(false);
  expect(gate.blockers[0].checks).toContainEqual(expect.objectContaining({ name: check, status: 'failed' }));
});

it('checks the exported 3dm without a separate design verdict', async () => {
  const dependencies = deps(); dependencies.artifact = async target => ({ reference: target.reference, observedRevision: 'file-sha', exists: true, readable: true,
    format: target.format, parsed: true, decodable: true, readbackVerified: true, readbackRevision: 'file-sha', geometryValid: true });
  const final = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  expect((await final.verifyForFinish([call('rhino_headless_export', { readback: { verified: true }, files: [{ path: 'C:/out.3dm', format: '3dm' }] })], undefined, signal())).canClaimCompleted).toBe(true);
  const bound = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const gate = await bound.verifyForFinish([archiveReceipt], undefined, signal());
  expect(gate.canClaimCompleted).toBe(true);
  const draft = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  expect((await draft.verifyForFinish([call('rhino_headless_export', { draft: true, readback: { verified: true }, files: [{ path: 'C:/out.3dm', format: '3dm' }] })], undefined, signal())).canClaimCompleted).toBe(true);
});
it('reads actual bound Canvas IDs and rejects partial snapshots instead of guessing missing nodes', async () => {
  const dependencies = deps(); dependencies.canvas = async () => ({ canvasId: 'canvas-A', nodeCount: 2, nodes: [{ id: 'new-node', inputs: [] }] });
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const created = call('canvas_create_text_agent', { nodeId: 'new-node' });
  expect((await verifier.verifyForFinish([created], 'canvas-A', signal())).canClaimCompleted).toBe(true);
  dependencies.canvas = async () => ({ canvasId: 'canvas-A', nodeCount: 2, nodes: [{ id: 'other-node' }] });
  expect((await verifier.verifyForFinish([created], 'canvas-A', signal())).blockers[0].status).toBe('unverified');
});
it('keeps editable drafts separate from the saved template and its canvas module', async () => {
  const dependencies = deps();
  const nodeId = 'module', workflowId = 'template', draftId = 'draft';
  const draft = { draftId, workflowDraft: { id: draftId, metadata: { workflowId, nodeId }, outputs: [] } };
  const create = call('canvas_create_workflow_draft', draft);
  const update = { ...call('canvas_update_workflow_draft', { ...draft, workflowId, nodeId }), id: 'edit',
    argumentsJson: JSON.stringify({ action: 'set_language' }) };
  expect(chatRuntimeDeliveryCandidates([create, update], 'canvas-A')).toEqual([]);
  const save = { ...call('canvas_update_workflow_draft', { draftId, workflowId, nodeId }), id: 'save',
    argumentsJson: JSON.stringify({ action: 'save_draft_as_workflow' }) };
  dependencies.canvas = async () => ({ canvasId: 'canvas-A', nodes: [{ id: nodeId, inputs: [] }] });
  dependencies.workflow = async id => id === workflowId ? { workflowId, nodes: [{ id: 'step', inputs: [] }] } : null;
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const check = () => verifier.verifyForFinish([create, update, save], 'canvas-A', signal());
  expect((await check()).reports).toMatchObject([
    { targetId: 'save:canvas', status: 'passed' }, { targetId: 'save:workflow', status: 'passed' },
  ]);
  dependencies.workflow = async () => null;
  expect((await check()).blockers).toMatchObject([{ targetId: 'save:workflow', status: 'unverified' }]);
});

const canvasCall = (id: string, name: string, receipt: Record<string, unknown>) => ({
  ...call(name, receipt), id, argumentsJson: JSON.stringify({ action: receipt.action }),
});
const saveModule = canvasCall('save', 'canvas_update_workflow_draft', {
  action: 'save_draft_as_workflow', workflowId: 'template', nodeId: 'module',
});

async function canvasHarness() {
  const nodes = new Map<string, Record<string, unknown>>([
    ['source', { id: 'source', name: '图片' }],
    ['module', { id: 'module', name: '工作流', inputs: [] }],
  ]);
  const dependencies = deps();
  dependencies.canvas = async (canvasId, _signal, requested) => ({
    canvasId, nodes: [...nodes.values()].filter(node => requested.includes(String(node.id))),
  });
  dependencies.workflow = async workflowId => ({ workflowId, nodes: [{ id: 'step', inputs: [] }] });
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const history: ChatToolCall[] = [];
  const write = async (receipt: ChatToolCall) => {
    history.push(receipt);
    await verifier.record([receipt], 'canvas-A', signal());
  };
  const finish = () => verifier.verifyForFinish(history, 'canvas-A', signal());
  return { nodes, write, finish, dependencies };
}

it('follows confirmed connection, rename, disconnect and undo receipts without resetting unrelated node versions', async () => {
  const { nodes, write, finish } = await canvasHarness();
  const module = nodes.get('module')!;
  await write(canvasCall('source', 'canvas_add_text', { nodeId: 'source' }));
  await write(saveModule);
  module.inputs = ['source'];
  const edge = { sourceId: 'source', targetId: 'module' };
  await write(canvasCall('connect', 'canvas_connect_nodes', edge));
  expect((await finish()).canClaimCompleted).toBe(true);
  module.name = '改名';
  await write(canvasCall('rename', 'canvas_manage', { action: 'update_node', updatedNodeIds: ['module'] }));
  expect((await finish()).canClaimCompleted).toBe(true);
  module.inputs = [];
  await write(canvasCall('disconnect', 'canvas_manage', { action: 'disconnect_nodes', ...edge }));
  expect((await finish()).canClaimCompleted).toBe(true);
  nodes.get('source')!.name = '外部编辑';
  module.inputs = ['source'];
  await write(canvasCall('undo', 'canvas_manage', { action: 'undo', updatedNodeIds: ['module'] }));
  expect((await finish()).blockers).toMatchObject([{ targetId: 'undo:canvas', checks: [{ name: 'current_revision' }] }]);
});

it.each(['delete_nodes', 'clear_canvas', 'undo'])('requires actual disappearance after %s and checks restored IDs', async action => {
  const { nodes, write, finish } = await canvasHarness();
  const module = nodes.get('module')!;
  await write(saveModule);
  nodes.delete('module');
  expect((await finish()).canClaimCompleted).toBe(false);
  await write(canvasCall('count', 'canvas_manage', { action, removed: 1 }));
  expect((await finish()).canClaimCompleted).toBe(false);
  await write(canvasCall('delete', 'canvas_manage', { action, removedIds: ['module'] }));
  expect((await finish()).canClaimCompleted).toBe(true);
  nodes.set('module', module);
  expect((await finish()).blockers[0].checks).toContainEqual(expect.objectContaining({ name: 'nodes_removed' }));
  await write(canvasCall('restore', 'canvas_manage', { action: 'undo', createdNodeIds: ['module'] }));
  expect((await finish()).canClaimCompleted).toBe(true);
  nodes.delete('module');
  expect((await finish()).canClaimCompleted).toBe(false);
});

it('retries an initially missing node without repinning nodes already observed', async () => {
  const { nodes, write, finish } = await canvasHarness();
  const module = nodes.get('module')!;
  nodes.delete('module');
  await write(canvasCall('source', 'canvas_add_text', { nodeId: 'source' }));
  await write(saveModule);
  expect((await finish()).canClaimCompleted).toBe(false);
  nodes.get('source')!.name = '外部编辑';
  nodes.set('module', module);
  expect((await finish()).canClaimCompleted).toBe(false);
  nodes.get('source')!.name = '图片';
  expect((await finish()).canClaimCompleted).toBe(true);
  module.name = '外部改名';
  expect((await finish()).canClaimCompleted).toBe(false);
});

it('ignores runtime and serialization changes but verifies the saved definition and ordered inputs', async () => {
  const { nodes, write, finish, dependencies } = await canvasHarness();
  const step = { id: 'render', inputs: ['text'], ai: { prompt: '完整提示词', status: 'idle', outputs: [] } };
  const text = { id: 'text', inputs: [] };
  const workflow = { id: 'template', label: '产品图', userInput: { required: true }, nodes: [text, step] };
  dependencies.workflow = async workflowId => ({ workflowId, nodes: workflow.nodes });
  nodes.set('module', { id: 'module', inputs: ['a', 'b'], status: 'idle', workflow });
  await write(canvasCall('batch', 'canvas_create_design_pipeline', { createdNodeIds: ['module', 'source'] }));
  await write(saveModule);
  nodes.delete('module');
  const reloaded = { ai: { outputs: [{ url: 'result' }], status: 'success', prompt: '完整提示词' }, inputs: ['text'], id: 'render' };
  const latest = { ...workflow, nodes: [text, reloaded] };
  dependencies.workflow = async workflowId => ({ workflowId, nodes: latest.nodes });
  nodes.set('module', { status: 'working', workflow: latest, inputs: ['a', 'b'], id: 'module' });
  expect((await finish()).canClaimCompleted).toBe(true);
  for (const changed of [
    { inputs: ['b', 'a'] }, { workflow: { ...latest, userInput: { required: false } } },
    { workflow: { ...latest, label: '已改名' } }, { workflow: { ...latest, nodes: [reloaded, text] } },
    { workflow: { ...latest, nodes: [text, { ...reloaded, inputs: [] }] } },
  ]) {
    nodes.set('module', { id: 'module', workflow: latest, inputs: ['a', 'b'], ...changed });
    expect((await finish()).blockers).toMatchObject([{ targetId: 'save:canvas', checks: [{ name: 'current_revision' }] }]);
  }
  reloaded.ai.prompt = '另一个提示词';
  expect((await finish()).blockers).toMatchObject([{ targetId: 'save:canvas' }, { targetId: 'save:workflow' }]);
});

it.each([{ draftId: 'draft' }, { nodeId: 'node' }, { workflowId: 'template' }])('requires both identities on a completed draft save (%o)', async receipt => {
  const save = { ...call('canvas_update_workflow_draft', receipt), argumentsJson: '{"action":"save_draft_as_workflow"}' };
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', {
    ...deps(), canvas: async () => ({ canvasId: 'canvas-A', nodes: [{ id: 'node' }] }),
    workflow: async () => ({ workflowId: 'template', nodes: [{ id: 'step', inputs: [] }] }),
  });
  expect((await verifier.verifyForFinish([save], 'canvas-A', signal())).blockers)
    .toMatchObject([{ targetId: save.id, status: 'unverified', nextAction: 'reconcile' }]);
});
it('checks a catalog-only save in main chat even when no canvas is open', async () => {
  const dependencies = deps();
  let prompt = 'original';
  dependencies.workflow = async workflowId => ({ workflowId, nodes: [{ id: 'a', inputs: [], prompt }] });
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const saved = call('derive_workflow', { workflowId: 'workflow-A' });
  expect((await verifier.verifyForFinish([saved], undefined, signal())).reports).toMatchObject([{ kind: 'workflow', status: 'passed' }]);
  prompt = 'changed';
  expect((await verifier.verifyForFinish([saved], undefined, signal())).blockers).toMatchObject([{ checks: [{ name: 'current_revision' }] }]);
});

it('follows a confirmed selection replacement and rewired consumers without dropping unrelated nodes', async () => {
  const dependencies = deps();
  let nodes = [{ id: 'inner' }, { id: 'consumer', inputs: ['inner'] }, { id: 'other' }];
  dependencies.canvas = async canvasId => ({ canvasId, nodes });
  dependencies.workflow = async workflowId => ({ workflowId, nodes: [{ id: 'a', inputs: [] }] });
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const create = call('canvas_create_text_agent', { createdNodeIds: nodes.map(n => n.id) });
  await verifier.record([create], 'canvas-A', signal());
  nodes = [{ id: 'wrapper' }, { id: 'consumer', inputs: ['wrapper'] }, { id: 'other' }];
  const seal = { ...call('canvas_create_workflow', { nodeId: 'wrapper', workflowId: 'template', sealedSelectedNodes: 1,
    removedIds: ['inner'], updatedNodeIds: ['consumer'] }), id: 'seal' };
  const check = () => verifier.verifyForFinish([create, seal], 'canvas-A', signal());
  expect((await check()).canClaimCompleted).toBe(true);
  nodes.pop();
  expect((await check()).blockers[0].checks.map(c => c.name)).toContain('nodes_created');
  nodes.push({ id: 'other' }, { id: 'inner' });
  expect((await check()).blockers[0].checks.map(c => c.name)).toContain('nodes_removed');
});

it('counts active deliverables rather than charging each revision against the target limit', async () => {
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', deps());
  const edits = Array.from({ length: 300 }, (_, i) => ({
    ...call('write', { source: 'dsh-native', nativeTool: 'write', path: 'C:/project/report.svg' }), id: 'r' + i,
  }));
  const result = await verifier.verifyForFinish(edits, undefined, signal());
  expect(result.reports).toMatchObject([{ targetId: 'r299:native-file', status: 'passed' }]);
});

it('reads actual Workflow graph structure and rejects cycles', async () => {
  const dependencies = deps(); let cycle = false;
  dependencies.workflow = async () => ({ workflowId: 'workflow-A', nodes: [{ id: 'a', inputs: cycle ? ['b'] : [] }, { id: 'b', inputs: ['a'] }] });
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const saved = call('derive_workflow', { workflowId: 'workflow-A' });
  expect((await verifier.verifyForFinish([saved], 'canvas-A', signal())).canClaimCompleted).toBe(true);
  cycle = true;
  expect((await verifier.verifyForFinish([saved], 'canvas-A', signal())).blockers[0].status).toBe('failed');
});
it('verifies the saved catalog label and input requirements independently of an unchanged graph', async () => {
  const original = { label: '产品图', userInput: { enabled: true, required: true } };
  let metadata = original;
  const native = nativeChatRuntimeVerification({
    conversationId: 'conversation', runId: 'run', recentMessages: () => [],
    executeTool: async () => ({ ...metadata, workflowId: 'template', totalNodes: 1, nodes: [{ id: 'step', inputs: [] }] }),
  });
  native.scope = deps().scope;
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', native);
  const saved = call('derive_workflow', { workflowId: 'template' });
  const verify = () => verifier.verifyForFinish([saved], 'canvas-A', signal());
  await verifier.record([saved], 'canvas-A', signal());
  metadata = { ...original, userInput: { required: true, enabled: true } };
  expect((await verify()).canClaimCompleted).toBe(true);
  for (const changed of [{ ...original, label: '已改名' }, { ...original, userInput: { enabled: true, required: false } }]) {
    metadata = changed;
    expect((await verify()).blockers).toMatchObject([
      { targetId: 'host-call:workflow', status: 'failed', checks: [{ name: 'current_revision' }] },
    ]);
  }
});
it('verifies every workflow page and rejects a missing, mismatched or repeated page', async () => {
  const workflowId = 'saved-copy';
  const nodes = Array.from({ length: 21 }, (_, i) => ({ id: 'step-' + i, inputs: i ? ['step-' + (i - 1)] : [] }));
  let last = { workflowId, offset: 20, nodes: nodes.slice(20), totalNodes: 21 };
  const native = nativeChatRuntimeVerification({
    conversationId: 'conversation', runId: 'run', recentMessages: () => [],
    executeTool: async (_name, args) => args.offset === 0 ? { workflowId, offset: 0, totalNodes: 21, nodes: nodes.slice(0, 20) } : last,
  });
  native.scope = deps().scope;
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', native);
  const verify = () => verifier.verifyForFinish([call('create_workflow', { workflowId })], 'canvas-A', signal());
  expect((await verify()).canClaimCompleted).toBe(true);
  const complete = last;
  for (const mismatch of [{ workflowId: 'source' }, { offset: 0 }, { nodes: [] }, { totalNodes: 20 },
    { label: 'changed during readback' }, { userInput: { required: true } }]) {
    last = { ...complete, ...mismatch };
    expect((await verify()).blockers).toMatchObject([{ status: 'unverified', nextAction: 'reconcile' }]);
  }
});
it('does not claim an unknown workflow write based on a matching catalog entry', async () => {
  const dependencies = deps();
  dependencies.workflow = async () => ({ workflowId: 'saved-copy', nodes: [{ id: 'n', inputs: [] }] });
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const unknown = call('derive_workflow', { workflowId: 'saved-copy', outcomeUnknown: true });
  expect((await verifier.verifyForFinish([unknown], 'canvas-A', signal())).blockers)
    .toMatchObject([{ status: 'unverified', nextAction: 'reconcile', checks: [{ code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN' }] }]);
});
it('verifies structured Native project writes and refreshes the pinned revision after a real repair write', async () => {
  const dependencies = deps(); let revision = 'actual-file-v1'; let parsed = false;
  dependencies.artifact = async target => ({ reference: target.reference, observedRevision: revision, exists: true, readable: true, format: target.format, parsed });
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const written = { ...call('local_project', { path: 'src/config.svg', operation: 'created', version: 'fs-v1' }), argumentsJson: '{"operation":"write","path":"src/config.svg","content":"{"}' };
  expect(chatRuntimeDeliveryCandidates([written])).toMatchObject([{ reference: 'src/config.svg', kind: 'file', format: 'svg' }]);
  expect((await verifier.verifyForFinish([written], undefined, signal())).canClaimCompleted).toBe(false);
  revision = 'actual-file-v2'; parsed = true;
  const repaired = { ...written, id: 'repair-call', argumentsJson: '{"operation":"replace","path":"src/config.svg"}',
    resultJson: '{"path":"src/config.svg","operation":"update","version":"fs-v2"}' };
  expect((await verifier.verifyForFinish([written, repaired], undefined, signal())).canClaimCompleted).toBe(true);
  const read = { ...written, argumentsJson: '{"operation":"read","path":"src/config.svg"}' };
  expect(chatRuntimeDeliveryCandidates([read])).toEqual([]);
  expect(chatRuntimeDeliveryCandidates([{ ...written, toolName: 'arbitrary_plugin' }])).toEqual([]);
});
it('uses the host local_project binding on initial and final relative file probes without taking a root from tool arguments', async () => {
  const bindings = new Map([['Desktop/notes.pdf', 'a'.repeat(64)], ['Desktop/start.svg', 'b'.repeat(64)]]);
  const writes = [...bindings].map(([path, localProjectRevision]) => ({
    ...call('local_project', { path: '.\\' + path.replace('/', '\\'), version: 'v1', localProjectRevision }), id: path,
    argumentsJson: JSON.stringify({ operation: 'write', path, localProjectRevision: 'untrusted' }),
  }));
  const observed = new Map<string, unknown[]>();
  let switched = false;
  ipc.mockImplementation(async (command, args) => {
    if (command === 'desktop_runtime_verification_scope') return { accountId: 'account-A', conversationId: 'conversation' };
    if (command !== 'desktop_runtime_verify_artifact' || !bindings.has(args.reference)
      || bindings.get(args.reference) !== args.localProjectRevision || switched) throw new Error('Unbound file');
    observed.set(args.reference, [...(observed.get(args.reference) ?? []), args.expectedRevision]);
    return { reference: args.reference, observedRevision: 'sha', exists: true, readable: true, format: args.format, parsed: true };
  });
  const native = nativeChatRuntimeVerification({ conversationId: 'conversation', runId: 'run', executeTool: vi.fn(), recentMessages: () => [] });
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', native);
  const calls = [...writes, { ...call('local_project', { exitCode: 0 }), id: 'compile', argumentsJson: '{"operation":"run"}' },
    { ...call('local_project', { entries: [] }), id: 'list', argumentsJson: '{"operation":"list"}' }];
  expect((await verifier.verifyForFinish(calls, undefined, signal())).canClaimCompleted).toBe(true);
  for (const path of bindings.keys()) expect(observed.get(path)).toEqual([undefined, 'sha']);
  switched = true;
  expect((await verifier.verifyForFinish(calls, undefined, signal())).canClaimCompleted).toBe(false);
  const legacy = { ...writes[0], resultJson: JSON.stringify({ path: 'Desktop/notes.pdf', version: 'v1' }) };
  expect(chatRuntimeDeliveryCandidates([legacy])[0]).not.toHaveProperty('localProjectRevision');
});
it('does not treat arbitrary model/plugin output as a deliverable or authoritative unknown', () => {
  expect(chatRuntimeDeliveryCandidates([call('web_search', { verified: true, files: [{ path: 'C:/fake.pdf', format: 'pdf' }] })])).toEqual([]);
  expect(trustedProductExecutionUnknown('arbitrary_plugin', {}, { timedOut: true, outcomeUnknown: true }, true)).toBe(false);
  expect(trustedProductExecutionUnknown('local_project', { operation: 'run' }, { timedOut: true, exitCode: null }, true)).toBe(true);
  expect(trustedProductExecutionUnknown('local_computer', { operation: 'run_command' }, { timedOut: true, exitCode: null }, true)).toBe(true);
  expect(trustedProductExecutionUnknown('local_computer', { operation: 'run_command' }, { timedOut: true, exitCode: 1, executionConfirmedStopped: true }, true)).toBe(false);
  expect(trustedProductExecutionUnknown('local_project', { operation: 'run' }, { outcomeUnknown: true }, false)).toBe(false);
  expect(trustedProductExecutionUnknown('local_project', { operation: 'run' }, { outcomeUnknown: true, dispatched: false }, true)).toBe(false);
  expect(trustedProductExecutionUnknown('local_project', { operation: 'read' }, { timedOut: true, exitCode: null }, true)).toBe(false);
  expect(trustedProductExecutionUnknown('local_project', { operation: 'run' }, { timedOut: true, exitCode: null, sandbox: { denied: true } }, true)).toBe(false);
  expect(trustedProductExecutionUnknown('rhino_native_run_python', {}, { source: 'rhino', documentId: 12, outcomeUnknown: true }, true)).toBe(true);
});
it('allows only a confirmed local stop, not a lost exit, cancellation, remote timeout or unknown effect', () => {
  const unknown = (output: object, operation = 'run') => trustedProductExecutionUnknown('local_project', { operation }, output, true);
  const stopped = { timedOut: true, executionConfirmedStopped: true, exitCode: 1 };
  expect(unknown(stopped)).toBe(false);
  expect(unknown({ ...stopped, executionConfirmedStopped: false })).toBe(true);
  expect(unknown({ ...stopped, exitCode: null })).toBe(true);
  expect(unknown({ ...stopped, outcomeUnknown: true })).toBe(true);
  expect(unknown({ ...stopped, aborted: true })).toBe(true);
  expect(unknown(stopped, 'ssh')).toBe(true);
});

it('uses the admitted tool and operation to classify transport loss across task types', () => {
  const lost = (name: string, args = {}) => trustedProductExceptionUnknown(name, args, { code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN' }, true);
  for (const name of ['read', 'read_image', 'read_media', 'load_workspace_dependencies', 'list_workflows', 'app_get_context', 'job_list']) {
    expect(lost(name), name).toBe(false);
  }
  expect(lost('local_project', { operation: 'read', path: 'notes.txt' })).toBe(false);
  expect(lost('local_project', { operation: 'list' })).toBe(false);
  expect(lost('local_project', { operation: 'read', command: 'unexpected' })).toBe(true);
  expect(lost('desktop_control', { operation: 'list_apps' })).toBe(false);
  for (const name of ['write', 'edit', 'run_command', 'present', 'document_render', 'job_kill', 'generate_image',
    'canvas_run_workflow', 'local_project', 'mcp__custom__read', 'dsh_plugin__arbitrary_read']) {
    expect(lost(name, { operation: 'write' }), name).toBe(true);
  }
});

it('does not block delivery on legacy public read failures or excuse a mixed-in write', async () => {
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', deps());
  const failed = (name: string) => ({ ...call(name, { code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN' }), id: name, status: 'error' as const });
  const reads = [failed('web_fetch'), failed('web_search')];
  expect((await verifier.verifyForFinish(reads, undefined, signal())).canClaimCompleted).toBe(true);
  const mixed = await verifier.verifyForFinish([...reads, failed('write')], undefined, signal());
  expect(mixed.blockers.map(blocker => blocker.targetId)).toEqual(['write']);
});

it('quarantines explicit dispatched Native transport loss while excluding preflight and confirmed no-write failures', () => {
  expect(trustedProductExceptionUnknown('dsh_plugin__fixture_execute', {}, new Error('NATIVE_EXECUTION_OUTCOME_UNKNOWN: capability host closed'), true)).toBe(true);
  expect(trustedProductExceptionUnknown('dsh_plugin__fixture_execute', {}, { code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN' }, true)).toBe(true);
  expect(trustedProductExceptionUnknown('dsh_plugin__fixture_execute', {}, { stdout: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN: user text' }, true)).toBe(false);
  expect(trustedProductExecutionUnknown('dsh_plugin__fixture_execute', {}, { code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN' }, true)).toBe(false);
  expect(trustedProductExceptionUnknown('local_project', { operation: 'ssh' }, new Error('DeepSeek Harness 响应超时'), true)).toBe(true);
  expect(trustedProductExceptionUnknown('rhino_native_run_python', {}, 'Rhino 本机连接中断或正忙，请检查面板和文档', true)).toBe(true);
  expect(trustedProductExceptionUnknown('local_project', { operation: 'ssh' }, new Error('DeepSeek Harness 响应超时'), false)).toBe(false);
  expect(trustedProductExceptionUnknown('local_project', { operation: 'run' }, new Error('DeepSeek Harness 响应超时'), true, true)).toBe(false);
  expect(trustedProductExceptionUnknown('local_project', { operation: 'run' }, { code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN', dispatched: false }, true)).toBe(false);
  expect(trustedProductExceptionUnknown('local_project', { operation: 'read' }, new Error('DeepSeek Harness 响应超时'), true)).toBe(false);
  expect(trustedProductExceptionUnknown('plugin', {}, new Error('DeepSeek Harness 响应超时'), true)).toBe(false);
  expect(trustedProductExceptionUnknown('local_project', { operation: 'run' }, new Error('Command returned a timeout string'), true)).toBe(false);
  expect(trustedProductExceptionUnknown('local_project', { operation: 'run' }, new Error('DSH 没能启用 Windows 沙盒，命令未执行。'), true)).toBe(false);
});
