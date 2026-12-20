export type VerificationScope = { accountId: string; conversationId: string; runId: string };
type ArtifactBase = { id: string; revision: string; reference: string };
export type RuntimeVerificationTarget =
  | (ArtifactBase & { kind: 'file'; format: string; requireParse?: boolean })
  | (ArtifactBase & { kind: 'image' | 'video' })
  | (ArtifactBase & { kind: 'rhino'; purpose: 'final' | 'draft' })
  | (ArtifactBase & { kind: 'canvas'; canvasId: string; nodeIds: string[]; absentNodeIds?: string[] })
  | (ArtifactBase & { kind: 'workflow'; workflowId: string; nodeIds: string[]; edgeIds: string[]; absentNodeIds?: string[]; absentEdgeIds?: string[] });

export type RuntimeVerificationStatus = 'passed' | 'failed' | 'unverified';
export type RuntimeVerificationCheck = { name: string; status: RuntimeVerificationStatus; code?: string };
export type RuntimeVerificationReport = {
  version: 1;
  scope: VerificationScope;
  targetId: string;
  targetRevision: string;
  kind: RuntimeVerificationTarget['kind'];
  status: RuntimeVerificationStatus;
  checks: RuntimeVerificationCheck[];
  nextAction: 'none' | 'repair' | 'readback' | 'reconcile';
};

/** Implementations must query the host's actual file/scene state. A model-authored
 * `verified:true`, generated URL, or tool success string is never an input receipt.
 * All probes return unknown so the verifier validates their concrete evidence.
 */
export type RuntimeVerificationProbes = Partial<Record<RuntimeVerificationTarget['kind'],
  (target: Readonly<RuntimeVerificationTarget>, signal: AbortSignal) => Promise<unknown>>>;

const plain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
  && value.length <= 2_048 && !/\p{Cc}/u.test(value);
const parseable = new Set(['pdf', 'docx', 'pptx', 'xlsx', '3dm', 'stp', 'step', 'glb', 'gltf',
  'png', 'jpg', 'jpeg', 'webp', 'gif',
  'mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus']);
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

function validateTarget(target: RuntimeVerificationTarget) {
  if (!plain(target) || !id(target.id) || !id(target.revision) || !id(target.reference)
    || !['file', 'image', 'video', 'rhino', 'canvas', 'workflow'].includes(target.kind)) throw new Error('Invalid verification target');
  if (target.kind === 'file' && (!id(target.format) || target.format.length > 16)) throw new Error('Invalid file format');
  if (target.kind === 'rhino' && !['final', 'draft'].includes(target.purpose)) throw new Error('Invalid Rhino verification purpose');
  if (target.kind === 'canvas' && (!id(target.canvasId) || !validIds(target.nodeIds))) throw new Error('Invalid Canvas verification target');
  if (target.kind === 'workflow' && (!id(target.workflowId) || !validIds(target.nodeIds) || !validIds(target.edgeIds))) throw new Error('Invalid Workflow verification target');
  if ((target.kind === 'canvas' || target.kind === 'workflow') && target.absentNodeIds !== undefined && !validIds(target.absentNodeIds)) throw new Error('Invalid absent node list');
  if (target.kind === 'workflow' && target.absentEdgeIds !== undefined && !validIds(target.absentEdgeIds)) throw new Error('Invalid absent edge list');
}
function validIds(values: unknown): values is string[] {
  return Array.isArray(values) && values.length <= 1_000 && values.every(id) && new Set(values).size === values.length;
}

function check(name: string, actual: unknown): RuntimeVerificationCheck {
  return actual === true ? { name, status: 'passed' }
    : actual === false ? { name, status: 'failed', code: 'CHECK_FAILED' }
    : { name, status: 'unverified', code: 'EVIDENCE_MISSING' };
}

function decodeCheck(name: string, actual: unknown, probeCode: unknown): RuntimeVerificationCheck {
  if (actual !== false && (probeCode === 'IMAGE_DECODE_LIMIT' || probeCode === 'IMAGE_DECODER_UNSUPPORTED')) {
    return { name, status: 'unverified', code: probeCode };
  }
  return check(name, actual);
}

function assessEvidence(target: RuntimeVerificationTarget, evidence: unknown): RuntimeVerificationCheck[] {
  if (!plain(evidence)) return [{ name: 'host_readback', status: 'unverified', code: 'INVALID_HOST_EVIDENCE' }];
  const nodes = validIds(evidence.nodeIds) ? evidence.nodeIds : undefined;
  const edges = validIds(evidence.edgeIds) ? evidence.edgeIds : undefined;
  const checks: RuntimeVerificationCheck[] = [check('same_reference', typeof evidence.reference === 'string'
    ? evidence.reference === target.reference : undefined), check('current_revision', typeof evidence.observedRevision === 'string'
    ? evidence.observedRevision === target.revision : undefined)];
  if (['file', 'image', 'video', 'rhino'].includes(target.kind)) {
    checks.push(check('exists', evidence.exists), check('readable', evidence.readable));
  }
  if (target.kind === 'file') {
    if (target.requireParse || parseable.has(target.format.toLowerCase()) || evidence.parsed !== undefined) {
      checks.push(decodeCheck('format_parsed', evidence.parsed, evidence.imageProbeCode));
    }
    checks.push(check('requested_format', typeof evidence.format === 'string' ? evidence.format.toLowerCase() === target.format.toLowerCase() : undefined));
  } else if (target.kind === 'image') {
    checks.push(decodeCheck('image_decodable', evidence.decodable, evidence.imageProbeCode));
  } else if (target.kind === 'video') {
    checks.push(check('video_playable', evidence.playable));
  } else if (target.kind === 'canvas') {
    checks.push(check('same_canvas', typeof evidence.canvasId === 'string' ? evidence.canvasId === target.canvasId : undefined),
      check('nodes_created', nodes ? target.nodeIds.every(node => nodes.includes(node)) : undefined));
    if (target.absentNodeIds) checks.push(check('nodes_removed', nodes ? target.absentNodeIds.every(node => !nodes.includes(node)) : undefined));
  } else if (target.kind === 'workflow') {
    checks.push(check('same_workflow', typeof evidence.workflowId === 'string' ? evidence.workflowId === target.workflowId : undefined),
      check('nodes_created', nodes ? target.nodeIds.every(node => nodes.includes(node)) : undefined),
      check('edges_created', edges ? target.edgeIds.every(edge => edges.includes(edge)) : undefined),
      check('workflow_valid', evidence.valid));
    if (target.absentNodeIds) checks.push(check('nodes_removed', nodes ? target.absentNodeIds.every(node => !nodes.includes(node)) : undefined));
    if (target.absentEdgeIds) checks.push(check('edges_removed', edges ? target.absentEdgeIds.every(edge => !edges.includes(edge)) : undefined));
  }
  if (target.kind === 'rhino' || (target.kind === 'file' && target.format.toLowerCase() === '3dm')) {
    checks.push(check('3dm_readback', evidence.readbackVerified), check('readback_revision', typeof evidence.readbackRevision === 'string'
      ? evidence.readbackRevision === target.revision : undefined));
    if (target.kind === 'file' || target.purpose === 'final') checks.push(check('geometry_valid', evidence.geometryValid));
    if (target.kind === 'rhino' && target.purpose === 'final') {
      checks.push(check('business_acceptance', evidence.businessAccepted),
        check('acceptance_revision', typeof evidence.acceptanceRevision === 'string' ? evidence.acceptanceRevision === target.revision : undefined));
    }
  }
  return checks;
}

function report(scope: VerificationScope, target: RuntimeVerificationTarget, checks: RuntimeVerificationCheck[], reconcile = false): RuntimeVerificationReport {
  const status = checks.some(item => item.status === 'failed') ? 'failed'
    : checks.some(item => item.status === 'unverified') ? 'unverified' : 'passed';
  return { version: 1, scope: clone(scope), targetId: target.id, targetRevision: target.revision, kind: target.kind, status,
    checks, nextAction: status === 'passed' ? 'none' : reconcile ? 'reconcile' : status === 'failed' ? 'repair' : 'readback' };
}

/** The finish gate reads this private ledger, never reports supplied by a model.
 * Revisions and in-flight generations prevent a late old readback authorizing a newer artifact.
 * Business adapters (notably Rhino) keep their existing visual/revision/15-round policies.
 */
export class RuntimeVerificationSession {
  private readonly scope: VerificationScope;
  private readonly records = new Map<string, { target: RuntimeVerificationTarget; report: RuntimeVerificationReport }>();
  private readonly generations = new Map<string, number>();
  constructor(scope: VerificationScope, private readonly probes: RuntimeVerificationProbes) {
    if (!plain(scope) || !id(scope.accountId) || !id(scope.conversationId) || !id(scope.runId)) throw new Error('Verification requires an admitted Runtime scope');
    this.scope = clone(scope);
  }

  invalidate(targetId: string) {
    this.generations.set(targetId, (this.generations.get(targetId) ?? 0) + 1);
    this.records.delete(targetId);
  }

  async verify(input: RuntimeVerificationTarget, options: { signal?: AbortSignal; timeoutMs?: number } = {}) {
    validateTarget(input);
    if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) throw new Error('Invalid verification timeout');
    const target = freeze(clone(input));
    const generation = (this.generations.get(target.id) ?? 0) + 1;
    this.generations.set(target.id, generation);
    this.records.delete(target.id);
    const probe = this.probes[target.kind];
    let result: RuntimeVerificationReport;
    if (!probe) result = report(this.scope, target, [{ name: 'host_probe', status: 'unverified', code: 'PROBE_UNAVAILABLE' }]);
    else {
      const controller = new AbortController();
      const abort = () => controller.abort(options.signal?.reason);
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
      const timeoutMs = Math.min(120_000, Math.max(1, options.timeoutMs ?? 15_000));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const interrupted = new Promise<never>((_, reject) => {
          const stop = () => reject(new Error('Verification interrupted'));
          controller.signal.addEventListener('abort', stop, { once: true });
          if (controller.signal.aborted) stop();
          timer = setTimeout(() => controller.abort(new Error('Verification timeout')), timeoutMs);
        });
        const evidence = await Promise.race([Promise.resolve().then(() => {
          if (controller.signal.aborted) throw new Error('Verification interrupted');
          return probe(target, controller.signal);
        }), interrupted]);
        result = report(this.scope, target, assessEvidence(target, evidence));
      } catch {
        result = report(this.scope, target, [{ name: 'host_readback', status: 'unverified',
          code: options.signal?.aborted ? 'CANCELLED' : controller.signal.aborted ? 'VERIFICATION_TIMEOUT' : 'PROBE_FAILED' }], true);
      } finally {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
      }
    }
    if (this.generations.get(target.id) !== generation) return report(this.scope, target,
      [{ name: 'current_generation', status: 'unverified', code: 'SUPERSEDED_READBACK' }]);
    this.records.set(target.id, { target, report: clone(result) });
    return clone(result);
  }

  assessFinish(targets: readonly RuntimeVerificationTarget[]) {
    const ids = new Set<string>();
    const results = targets.map(target => {
      validateTarget(target);
      if (ids.has(target.id)) throw new Error('Finish verification targets must be unique');
      ids.add(target.id);
      const record = this.records.get(target.id);
      return record && JSON.stringify(record.target) === JSON.stringify(target) ? clone(record.report)
        : report(this.scope, target, [{ name: 'current_readback', status: 'unverified', code: 'VERIFICATION_REQUIRED' }]);
    });
    const blockers = results.filter(result => result.status !== 'passed');
    return { version: 1 as const, canClaimCompleted: blockers.length === 0, reports: results,
      blockers: blockers.map(result => ({ targetId: result.targetId, revision: result.targetRevision, status: result.status,
        nextAction: result.nextAction, checks: result.checks.filter(item => item.status !== 'passed') })) };
  }

  /** The finish path re-reads all host-derived targets, including ones that passed
   * earlier. Never populate this list from a model's optional finish arguments.
   */
  async verifyForFinish(targets: readonly RuntimeVerificationTarget[], options: { signal?: AbortSignal; timeoutMs?: number } = {}) {
    this.assessFinish(targets); // Validate every identity before starting any host read.
    for (const target of targets) await this.verify(target, options);
    return this.assessFinish(targets);
  }
}
