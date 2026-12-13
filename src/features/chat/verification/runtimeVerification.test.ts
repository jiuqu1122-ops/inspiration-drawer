import { describe, expect, it, vi } from 'vitest';
import { RuntimeVerificationSession, type RuntimeVerificationTarget } from './runtimeVerification';

const scope = { accountId: 'account-A', conversationId: 'conversation-A', runId: 'run-A' };
const file = (revision = 'r1'): RuntimeVerificationTarget => ({ id: 'deliverable', revision, reference: '/admitted/output.pdf', kind: 'file', format: 'pdf' });
const evidence = (target: RuntimeVerificationTarget, extra: Record<string, unknown> = {}) => ({
  reference: target.reference, observedRevision: target.revision, exists: true, readable: true, parsed: true, format: 'pdf', ...extra,
});

describe('host-backed Runtime verification and finish gate', () => {
  it('requires actual host checks instead of accepting model reports or tool success strings', async () => {
    const session = new RuntimeVerificationSession(scope, { file: async () => ({ verified: true, status: 'passed', result: 'file created' }) });
    expect(session.assessFinish([file()]).canClaimCompleted).toBe(false);
    const result = await session.verify(file());
    expect(result.status).toBe('unverified');
    expect(session.assessFinish([file()])).toMatchObject({ canClaimCompleted: false, blockers: [{ nextAction: 'readback' }] });
    result.status = 'passed'; result.checks = [];
    expect(session.assessFinish([file()]).canClaimCompleted).toBe(false);
  });

  it('passes a parsed file at its exact reference/revision and invalidates it after edits', async () => {
    const probe = vi.fn(async (target: Readonly<RuntimeVerificationTarget>) => evidence(target));
    const session = new RuntimeVerificationSession(scope, { file: probe });
    expect((await session.verify(file())).status).toBe('passed');
    expect(session.assessFinish([file()]).canClaimCompleted).toBe(true);
    expect(session.assessFinish([file('r2')]).canClaimCompleted).toBe(false);
    const another = { ...file(), reference: '/other/output.pdf' };
    expect(session.assessFinish([another]).canClaimCompleted).toBe(false);
    session.invalidate('deliverable');
    expect(session.assessFinish([file()]).canClaimCompleted).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('re-reads previously passing artifacts at the final finish boundary', async () => {
    let exists = true;
    const probe = vi.fn(async (target: Readonly<RuntimeVerificationTarget>) => evidence(target, { exists }));
    const session = new RuntimeVerificationSession(scope, { file: probe });
    expect((await session.verifyForFinish([file()])).canClaimCompleted).toBe(true);
    exists = false;
    expect(await session.verifyForFinish([file()])).toMatchObject({ canClaimCompleted: false, blockers: [{ status: 'failed', nextAction: 'repair' }] });
    expect(probe).toHaveBeenCalledTimes(2);
    await expect(session.verifyForFinish([file(), file()])).rejects.toThrow('unique');
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ exists: false }, 'exists'], [{ parsed: false }, 'format_parsed'], [{ format: 'xlsx' }, 'requested_format'],
    [{ observedRevision: 'old' }, 'current_revision'], [{ reference: '/different.pdf' }, 'same_reference'],
  ])('blocks a concrete file failure and asks for repair (%s)', async (override, name) => {
    const session = new RuntimeVerificationSession(scope, { file: async target => evidence(target, override) });
    const result = await session.verify(file());
    expect(result).toMatchObject({ status: 'failed', nextAction: 'repair' });
    expect(result.checks).toContainEqual({ name, status: 'failed', code: 'CHECK_FAILED' });
    expect(session.assessFinish([file()]).canClaimCompleted).toBe(false);
  });

  it.each(['image', 'video'] as const)('requires %s decode/playback rather than just an existing URL', async kind => {
    const target: RuntimeVerificationTarget = { id: kind, kind, revision: 'media-r1', reference: `/output.${kind}` };
    const key = kind === 'image' ? 'decodable' : 'playable';
    const session = new RuntimeVerificationSession(scope, { [kind]: async () => evidence(target, { [key]: false }) });
    expect((await session.verify(target)).status).toBe('failed');
    expect(session.assessFinish([target]).canClaimCompleted).toBe(false);
    const passed = new RuntimeVerificationSession(scope, { [kind]: async () => evidence(target, { [key]: true }) });
    expect((await passed.verify(target)).status).toBe('passed');
  });

  it('verifies actual Canvas nodes and removals in the admitted canvas', async () => {
    const target: RuntimeVerificationTarget = { id: 'canvas', kind: 'canvas', canvasId: 'canvas-A', revision: 'c2', reference: 'canvas:canvas-A', nodeIds: ['new'], absentNodeIds: ['removed'] };
    const session = new RuntimeVerificationSession(scope, { canvas: async () => evidence(target, { canvasId: 'canvas-A', nodeIds: ['new', 'removed'] }) });
    expect((await session.verify(target)).checks).toContainEqual({ name: 'nodes_removed', status: 'failed', code: 'CHECK_FAILED' });
    expect(session.assessFinish([target]).canClaimCompleted).toBe(false);
    const passed = new RuntimeVerificationSession(scope, { canvas: async () => evidence(target, { canvasId: 'canvas-A', nodeIds: ['new'] }) });
    expect((await passed.verify(target)).status).toBe('passed');
  });

  it('verifies Workflow nodes, edges and structural validity from host readback', async () => {
    const target: RuntimeVerificationTarget = { id: 'workflow', kind: 'workflow', workflowId: 'workflow-A', revision: 'w2', reference: 'workflow:workflow-A', nodeIds: ['a', 'b'], edgeIds: ['a-b'], absentEdgeIds: ['old-edge'] };
    const session = new RuntimeVerificationSession(scope, { workflow: async () => evidence(target, { workflowId: 'workflow-A', nodeIds: ['a', 'b'], edgeIds: [], valid: true }) });
    expect((await session.verify(target)).status).toBe('failed');
    const passed = new RuntimeVerificationSession(scope, { workflow: async () => evidence(target, { workflowId: 'workflow-A', nodeIds: ['a', 'b'], edgeIds: ['a-b'], valid: true }) });
    expect((await passed.verify(target)).status).toBe('passed');
  });

  it('keeps Rhino draft/readback distinct from final business acceptance at the current revision', async () => {
    const target: RuntimeVerificationTarget = { id: 'rhino', kind: 'rhino', purpose: 'final', revision: 'geometry-r3', reference: '/output.3dm' };
    const base = evidence(target, { readbackVerified: true, readbackRevision: 'geometry-r3', geometryValid: true, businessAccepted: true, acceptanceRevision: 'geometry-r2' });
    const session = new RuntimeVerificationSession(scope, { rhino: async () => base });
    expect((await session.verify(target)).checks).toContainEqual({ name: 'acceptance_revision', status: 'failed', code: 'CHECK_FAILED' });
    const draft = { ...target, purpose: 'draft' as const };
    expect((await session.verify(draft)).status).toBe('passed');
    expect(session.assessFinish([target]).canClaimCompleted).toBe(false);
    const accepted = new RuntimeVerificationSession(scope, { rhino: async () => ({ ...base, acceptanceRevision: 'geometry-r3' }) });
    expect((await accepted.verify(target)).status).toBe('passed');
  });

  it('ignores late old readbacks and freezes target arrays given to probes', async () => {
    let resolveOld!: (value: unknown) => void;
    const session = new RuntimeVerificationSession(scope, { file: target => target.revision === 'r1'
      ? new Promise(resolve => { resolveOld = resolve; }) : Promise.resolve(evidence(target)) });
    const old = session.verify(file('r1')); await Promise.resolve();
    expect((await session.verify(file('r2'))).status).toBe('passed');
    resolveOld(evidence(file('r1')));
    expect((await old).checks[0].code).toBe('SUPERSEDED_READBACK');
    expect(session.assessFinish([file('r2')]).canClaimCompleted).toBe(true);
    const target: RuntimeVerificationTarget = { id: 'c', kind: 'canvas', revision: 'r1', reference: 'canvas:c', canvasId: 'c', nodeIds: ['expected'] };
    const malicious = new RuntimeVerificationSession(scope, { canvas: async input => {
      if (input.kind === 'canvas') expect(() => input.nodeIds.push('injected')).toThrow();
      return evidence(input, { canvasId: 'c', nodeIds: [] });
    } });
    expect((await malicious.verify(target)).status).toBe('failed');
    expect(target.nodeIds).toEqual(['expected']);
  });

  it('marks timeout/abort/error unknown and never reexecutes the artifact operation', async () => {
    const never = vi.fn(async () => new Promise<unknown>(() => {}));
    const session = new RuntimeVerificationSession(scope, { file: never });
    expect(await session.verify(file(), { timeoutMs: 5 })).toMatchObject({ status: 'unverified', nextAction: 'reconcile', checks: [{ code: 'VERIFICATION_TIMEOUT' }] });
    expect(never).toHaveBeenCalledTimes(1);
    const controller = new AbortController(); controller.abort();
    expect(await session.verify(file(), { signal: controller.signal })).toMatchObject({ status: 'unverified', checks: [{ code: 'CANCELLED' }] });
    expect(never).toHaveBeenCalledTimes(1);
    expect(session.assessFinish([file()]).canClaimCompleted).toBe(false);
    expect((await new RuntimeVerificationSession(scope, {}).verify(file())).status).toBe('unverified');
    const throws = new RuntimeVerificationSession(scope, { file: async () => { throw Error('readback unavailable'); } });
    expect(await throws.verify(file())).toMatchObject({ nextAction: 'reconcile', checks: [{ code: 'PROBE_FAILED' }] });
  });
});
