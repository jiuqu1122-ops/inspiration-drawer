import { expect, it, vi } from 'vitest';
import { ChatRuntimeHostVerification, chatRuntimeDeliveryCandidates, nativeChatRuntimeVerification, trustedProductExecutionUnknown, trustedProductExceptionUnknown, type ChatRuntimeVerificationDependencies } from './chatRuntimeHostVerification';
import type { ChatToolCall } from '../model/chatTypes';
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
it('requires native 3dm parsing and the existing Rhino business acceptance for final, retaining draft policy', async () => {
  const dependencies = deps(); dependencies.artifact = async target => ({ reference: target.reference, observedRevision: 'file-sha', exists: true, readable: true,
    readbackVerified: true, readbackRevision: 'file-sha', geometryValid: true });
  dependencies.rhinoAcceptance = async () => false;
  const final = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  expect((await final.verifyForFinish([call('rhino_headless_export', { readback: { verified: true }, files: [{ path: 'C:/out.3dm', format: '3dm' }] })], undefined, signal())).canClaimCompleted).toBe(false);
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
it('reads actual Workflow graph structure and rejects cycles', async () => {
  const dependencies = deps(); let cycle = false;
  dependencies.workflow = async () => ({ workflowId: 'workflow-A', nodes: [{ id: 'a', inputs: cycle ? ['b'] : [] }, { id: 'b', inputs: ['a'] }] });
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', dependencies);
  const saved = call('derive_workflow', { workflowId: 'workflow-A' });
  expect((await verifier.verifyForFinish([saved], 'canvas-A', signal())).canClaimCompleted).toBe(true);
  cycle = true;
  expect((await verifier.verifyForFinish([saved], 'canvas-A', signal())).blockers[0].status).toBe('failed');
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
  expect(trustedProductExecutionUnknown('local_project', { operation: 'run' }, { outcomeUnknown: true }, false)).toBe(false);
  expect(trustedProductExecutionUnknown('local_project', { operation: 'run' }, { outcomeUnknown: true, dispatched: false }, true)).toBe(false);
  expect(trustedProductExecutionUnknown('local_project', { operation: 'read' }, { timedOut: true, exitCode: null }, true)).toBe(false);
  expect(trustedProductExecutionUnknown('local_project', { operation: 'run' }, { timedOut: true, exitCode: null, sandbox: { denied: true } }, true)).toBe(false);
  expect(trustedProductExecutionUnknown('rhino_native_run_python', {}, { source: 'rhino', documentId: 12, outcomeUnknown: true }, true)).toBe(true);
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
