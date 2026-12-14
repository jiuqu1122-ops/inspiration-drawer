import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { discoverDshOfficeTools, executeDshOfficeTool, dshNativeCommandOutcomeUnknown, dshNativeSandboxPreparationFailure, isDshOfficeTool } from './dshWorkspaceTools';
import { withDesktopToolUsage } from '../runtime/desktopChatInstructions';
import { ChatRuntimeHostVerification, chatRuntimeDeliveryCandidates, trustedProductExceptionUnknown } from '../verification/chatRuntimeHostVerification';
import { getGeneratedFilesFromToolCall, getGeneratedMediaFromToolCall, type ChatToolCall } from '../model/chatTypes';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const accountId = 'a'.repeat(64);
const names = ['read', 'write', 'edit', 'run_command', 'job_list', 'job_output', 'job_kill', 'load_workspace_dependencies', 'document_convert', 'document_recalculate', 'document_render', 'present'];
const reads = new Set(['read', 'load_workspace_dependencies', 'document_render', 'present']);
const schema = { type: 'object', additionalProperties: false, required: ['files'], properties: {
  files: { type: 'array', items: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } } },
} };
const catalog = () => ({ accountId, projectRevision: 'account-and-root-revision', tools: names.map(name => ({
  name, description: `Native ${name}`, parameters: schema, provider: 'dsh-native', requiredLevel: reads.has(name) ? 'read' : 'write',
})) });
const receipt = (toolName: string, result: unknown): ChatToolCall => ({ id: toolName, messageId: 'run', toolName, argumentsJson: '{}',
  resultJson: JSON.stringify(result), status: 'completed', createdAt: 1 });
const execute = (name: string) => executeDshOfficeTool({ name, args: { input: 'source.docx' }, conversationId: 'conversation',
  callId: 'call', round: 1, signal: new AbortController().signal, projectRevision: 'account-and-root-revision' });
beforeEach(() => { vi.mocked(invoke).mockReset(); });

describe('alpha.4 Native file tool contract', () => {
  it.each(['background', 'promoted'])('tracks a %s handoff without marking the process complete or replaying it', async kind => {
    vi.mocked(invoke).mockResolvedValue({ kind, jobId: 'pwsh-123', cwd: 'C:/workspace' });
    const accepted = await execute('run_command');
    expect(accepted).toMatchObject({ kind, jobId: 'pwsh-123', pending: true });
    expect(accepted).not.toHaveProperty('exitCode');
    expect(dshNativeCommandOutcomeUnknown('run_command', accepted)).toBe(false);
    expect(chatRuntimeDeliveryCandidates([receipt('run_command', accepted)])).toEqual([]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it('requires matching job receipts and keeps running and stopping states pending', async () => {
    const readJob = () => executeDshOfficeTool({ name: 'job_output', args: { job_id: 'pwsh-123' }, conversationId: 'conversation',
      callId: 'call', round: 1, signal: new AbortController().signal, projectRevision: 'revision' });
    vi.mocked(invoke).mockResolvedValue({ job: { id: 'wrong-job', status: 'completed' } });
    await expect(readJob()).rejects.toThrow(/不匹配/);
    for (const status of ['running', 'stopping', 'failed', 'killed', 'completed']) {
      vi.mocked(invoke).mockResolvedValue({ job: { id: 'pwsh-123', status } });
      expect(await readJob()).toMatchObject({ job: { status }, pending: ['running', 'stopping'].includes(status), commandFailed: status === 'failed' });
    }
    vi.mocked(invoke).mockResolvedValue({ job: { id: 'pwsh-123', status: 'completed', exitCode: 15 } });
    expect(await readJob()).toMatchObject({ pending: false, commandFailed: true });
  });
  it.each(['read_image', 'view_image'])('keeps %s scoped to image-capable turns with write access, even for a stale catalog', async name => {
    const value = catalog();
    value.tools.push({ ...value.tools[0], name, requiredLevel: 'read' });
    vi.mocked(invoke).mockResolvedValue(value);
    const hasImage = async (permission: 'workspace' | 'read_only' | 'full', allowed: boolean) =>
      (await discoverDshOfficeTools('conversation', permission, accountId, allowed))?.tools.some(t => t.function.name === name);
    expect(await hasImage('read_only', true)).toBe(false);
    expect(await hasImage('workspace', false)).toBe(false);
    expect(await hasImage('full', false)).toBe(false);
    expect(await hasImage('workspace', true)).toBe(true);
    expect(await hasImage('full', true)).toBe(true);
  });
  it('exposes the official image reader alone when a mixed catalog includes the legacy alias', async () => {
    const value = catalog();
    for (const name of ['view_image', 'read_image']) value.tools.push({ ...value.tools[0], name, requiredLevel: 'read' });
    vi.mocked(invoke).mockResolvedValue(value);
    const tools = await discoverDshOfficeTools('conversation', 'full', accountId, true);
    expect(tools?.tools.map(t => t.function.name)).toEqual([...names, 'read_image']);
  });
  it('offers the official catalog without requiring a project and preserves complete nested JSON schemas', async () => {
    vi.mocked(invoke).mockResolvedValue(catalog());
    const found = await discoverDshOfficeTools('conversation', 'workspace', accountId);
    expect(found?.tools.map(t => t.function.name)).toEqual(names);
    expect(found?.tools[0].function.parameters).toEqual(schema);
    expect(invoke).toHaveBeenCalledWith('desktop_harness_capability', { conversationId: 'conversation',
      request: { operation: 'product_office_catalog', supportsImages: true } });
    expect(isDshOfficeTool('office_convert')).toBe(false);
    expect(isDshOfficeTool('create_file')).toBe(false);
    const definitions = found!.tools.map(withDesktopToolUsage);
    expect(definitions.find(t => t.function.name === 'load_workspace_dependencies')?.function.description).toContain('office Skill');
    expect(definitions.find(t => t.function.name === 'read')?.function.description).toBe('Native read');
    expect(JSON.stringify(definitions)).not.toMatch(/presentation 创建|content 使用 Markdown|create_file/);
  });
  it('narrows planning/read-only catalog, rejects wrong provider and mismatched permission metadata', async () => {
    const value = catalog(); value.tools.push({ ...value.tools[0], name: 'write', requiredLevel: 'read' },
      { ...value.tools[0], provider: 'untrusted-plugin' }, { ...value.tools[0], name: 'arbitrary_tool' });
    vi.mocked(invoke).mockResolvedValue(value);
    const found = await discoverDshOfficeTools('conversation', 'read_only', accountId);
    expect(found?.tools.map(t => t.function.name)).toEqual(names.filter(name => reads.has(name)));
  });
  it('fails closed on account changes or absent Native catalog instead of restoring legacy templates', async () => {
    vi.mocked(invoke).mockResolvedValue(catalog());
    await expect(discoverDshOfficeTools('conversation', 'workspace', 'b'.repeat(64))).rejects.toThrow('账户');
    vi.mocked(invoke).mockRejectedValue(new Error('Native unavailable'));
    expect(await discoverDshOfficeTools('conversation')).toBeUndefined();
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['read', { path: 'C:/workspace/file.txt', offset: 1, lines: [{ number: 1, text: 'actual' }], totalLines: 1 }],
    ['write', { path: 'C:/workspace/file.txt', operation: 'create', before: null, after: 'actual full text' }],
    ['edit', { path: 'C:/workspace/file.txt', before: 'old text', after: 'new text' }],
    ['load_workspace_dependencies', { python: 'C:/runtime/python.exe', pythonPackages: ['docx', 'pptx', 'openpyxl'] }],
    ['run_command', { cwd: 'C:/workspace', kind: 'foreground', exitCode: 0, timedOut: false, aborted: false,
      stdout: { text: 'actual', truncated: false }, stderr: { text: '', truncated: false } }],
  ])('keeps the SDK %s result without inventing a files array', async (name, raw) => {
    vi.mocked(invoke).mockResolvedValue(raw);
    const result = await execute(name);
    expect(result).toMatchObject({ ...raw, source: 'dsh-native', nativeTool: name });
    expect(result).not.toHaveProperty('files');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it('normalizes actual conversion, presentation and render files without treating attachment metadata as image proof', async () => {
    const raw = { sourceInput: 'C:/workspace/report.docx', operation: 'render', imageCount: 1,
      images: [{ attachmentId: 'page-1', mediaType: 'image/png', width: 120, height: 80, bytes: 512 }],
      files: [{ path: 'C:/delivery/page-1.png', name: 'page-1.png', mediaType: 'image/png', attachmentId: 'page-1', bytes: 512 }] };
    vi.mocked(invoke).mockResolvedValue(raw);
    const result = await execute('document_render');
    expect(result).toMatchObject({ sourceInput: raw.sourceInput, images: raw.images });
    expect(result).toMatchObject({ media: [{ type: 'image', path: raw.files[0].path }] });
    expect(getGeneratedMediaFromToolCall(receipt('document_render', result))).toEqual([]);
    expect(getGeneratedFilesFromToolCall(receipt('document_render', result))).toMatchObject([{ path: raw.files[0].path, size: 512 }]);
    const candidates = chatRuntimeDeliveryCandidates([receipt('document_render', result)]);
    expect(candidates).toEqual([]);
  });
  it('sends only the admitted call ID to Native while keeping scoped UI artifact IDs across reused provider IDs', async () => {
    vi.mocked(invoke).mockResolvedValue({ files: [{ path:'C:/delivery/report.txt',name:'report.txt',bytes:12 }] });
    const results = [];
    for (const displayCallId of ['ui-first-run', 'ui-second-run']) {
      results.push(await executeDshOfficeTool({ name:'present', args:{ files:[{path:'report.txt'}] }, round:1,
        callId:'provider-reused-id', displayCallId, conversationId:'conversation', signal:new AbortController().signal,
        projectRevision:'account-and-root-revision' }));
    }
    expect(results).toMatchObject([{files:[{id:'ui-first-run-file-1'}]},{files:[{id:'ui-second-run-file-1'}]}]);
    for (const [, args] of vi.mocked(invoke).mock.calls) {
      expect(args).toEqual({ conversationId:'conversation', request:{ operation:'product_office_execute',name:'present',
        args:{files:[{path:'report.txt'}]},round:1,callId:'provider-reused-id',projectRevision:'account-and-root-revision',supportsImages:true } });
    }
  });
  it.each(['present', 'document_convert', 'document_recalculate', 'document_render'])('rejects %s without a real file receipt', async name => {
    vi.mocked(invoke).mockResolvedValue({ verified: true, text: 'model claim' });
    await expect(execute(name)).rejects.toThrow('文件回执');
  });
  it('quarantines only actual Native foreground unknown outcomes and retains denied/preflight failures', () => {
    const raw = { cwd: 'C:/workspace', kind: 'foreground', source: 'dsh-native', nativeTool: 'run_command', timedOut: true };
    expect(dshNativeCommandOutcomeUnknown('run_command', raw)).toBe(true);
    expect(dshNativeCommandOutcomeUnknown('run_command', { ...raw, timedOut: false, aborted: true })).toBe(true);
    expect(dshNativeCommandOutcomeUnknown('run_command', { ...raw, sandbox: { denied: true } })).toBe(false);
    expect(dshNativeCommandOutcomeUnknown('read', raw)).toBe(false);
    expect(dshNativeCommandOutcomeUnknown('run_command', { ...raw, source: 'model' })).toBe(false);
    expect(dshNativeCommandOutcomeUnknown('run_command', { ...raw, timedOut: false, stdout: { text: 'timedOut:true' } })).toBe(false);
    expect(trustedProductExceptionUnknown('run_command', {}, new Error('NATIVE_EXECUTION_OUTCOME_UNKNOWN: response lost'), true)).toBe(true);
    expect(trustedProductExceptionUnknown('run_command', {}, new Error('NATIVE_EXECUTION_OUTCOME_UNKNOWN: response lost'), false)).toBe(false);
  });
  it('recognizes only trusted Native sandbox preparation codes and narrowly supports old SDK exceptions', () => {
    const native = { source: 'dsh-native', nativeTool: 'run_command', code: 'SANDBOX_PREPARATION_FAILED' };
    const legacy = 'sandbox-local: windows-acl temp directory ACL grant: Win32 5. The command did not run; check permissions.';
    expect(dshNativeSandboxPreparationFailure('run_command', native)).toBe('SANDBOX_PREPARATION_FAILED');
    expect(dshNativeSandboxPreparationFailure('run_command', Object.assign(new Error(legacy), { code: 'SANDBOX_PREPARATION_FAILED' }), true)).toBe('SANDBOX_PREPARATION_FAILED');
    expect(dshNativeSandboxPreparationFailure('run_command', new Error(legacy), true)).toBe('SANDBOX_PREPARATION_FAILED');
    expect(dshNativeSandboxPreparationFailure('run_command', legacy, true)).toBe('SANDBOX_PREPARATION_FAILED');
    expect(dshNativeSandboxPreparationFailure('run_command', new Error('SANDBOX_INVALID_TEMP_ROOT: invalid temp directory'), true)).toBe('SANDBOX_INVALID_TEMP_ROOT');
    expect(dshNativeSandboxPreparationFailure('run_command', new Error('sandbox-local: windows-acl temp root must be outside the workspace. The command did not run.'), true)).toBe('SANDBOX_INVALID_TEMP_ROOT');
    expect(dshNativeSandboxPreparationFailure('run_command', { ...native, source: 'model' })).toBeUndefined();
    expect(dshNativeSandboxPreparationFailure('read', native)).toBeUndefined();
    expect(dshNativeSandboxPreparationFailure('read', new Error(legacy), true)).toBeUndefined();
    expect(dshNativeSandboxPreparationFailure('run_command', new Error(legacy))).toBeUndefined();
    expect(dshNativeSandboxPreparationFailure('run_command', { ...native, code: undefined, stdout: { text: 'SANDBOX_PREPARATION_FAILED' }, stderr: { text: legacy } })).toBeUndefined();
    expect(dshNativeSandboxPreparationFailure('run_command', { ...native, code: undefined, exitCode: 2, sandbox: { runnerFailed: true } })).toBeUndefined();
    expect(dshNativeSandboxPreparationFailure('run_command', new Error('Win32 5: command failed'), true)).toBeUndefined();
    expect(dshNativeSandboxPreparationFailure('run_command', new Error('sandbox-local: windows-acl permission denied'), true)).toBeUndefined();
    expect(dshNativeSandboxPreparationFailure('run_command', new Error(`tool output: ${legacy}`), true)).toBeUndefined();
    for (const unknown of [{ outcomeUnknown: true }, { timedOut: true }, { aborted: true }]) {
      expect(dshNativeSandboxPreparationFailure('run_command', { ...native, ...unknown })).toBeUndefined();
    }
    expect(dshNativeSandboxPreparationFailure('run_command', new Error(`NATIVE_EXECUTION_OUTCOME_UNKNOWN: ${legacy}`), true)).toBeUndefined();
  });
  it('pins a fresh file revision from Native mutation path and re-reads it before finish', async () => {
    const output = { path: 'C:/workspace/report.svg', operation: 'create', before: null, after: 'not a version' };
    vi.mocked(invoke).mockResolvedValue(output);
    const call = receipt('write', await execute('write'));
    call.argumentsJson = JSON.stringify({ file_path: 'C:/model-fake.txt', content: 'not proof' });
    let revision = 'actual-file-hash';
    const probe = vi.fn(async (target: { reference: string; format?: string }) => ({ reference: target.reference,
      observedRevision: revision, exists: true, readable: true, format: target.format, parsed: true }));
    const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', {
      scope: async () => ({ conversationId: 'conversation', accountId }), artifact: probe, canvas: vi.fn(), workflow: vi.fn(),
    });
    await verifier.record([call], undefined, new AbortController().signal);
    expect(probe.mock.calls[0][0].reference).toBe(output.path);
    expect((await verifier.verifyForFinish([call], undefined, new AbortController().signal)).canClaimCompleted).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
    revision = 'external-change';
    expect((await verifier.verifyForFinish([call], undefined, new AbortController().signal)).canClaimCompleted).toBe(false);
  });
});
