import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatToolCall } from '../chat/model/chatTypes';
import catalog from './rhinoAiToolCatalog.fixture.json';
import failedPlan from './modeling/profile_failure_fixture.json';
import correctedPlan from './modeling/profile_corrected_fixture.json';
import { acceptDshRhinoVisualReview, assessDshRhinoFinal, buildDshRhinoProductGuidance, DSH_RHINO_VISUAL_REVIEW_TOOL, dshRhinoTerminalRecoveryIssue,
  getDshRhinoReceiptAdvice, guardDshRhinoTool, hasVerifiedRhinoScriptRepair, isSupersededRhinoReviewRejection, pendingOfficialRhinoReview, pendingRhinoModelRepair,
  hasReplacedDraftCalculation, completedDraftWorkspaceStep, savedOfficialDraftCount, type DshRhinoTurn } from './dshRhinoAcceptance';
import { requestsRhinoAsIsDelivery } from './rhinoRequestIntent';
import { compareDocumentGeometrySnapshots, type DocumentGeometrySnapshot } from './rhinoDocumentGeometry';
import { geometryFailureReceipt } from './rhinoGeometryRecovery';
import { gh2ModelTools, GH2_VERIFY_MODEL_TOOL, GH2_MODEL_MARKER, GH2_REPAIR_OUTPUTS_TOOL } from './rhinoGh2Model';
import { ghVerificationTool, rhinoToolObservation, splitRhinoVisionObservation, VERIFY_GH_TOOL } from './rhinoGhSafety';
import { registerRhinoNativeTools, RHINO_REFERENCE_REVIEW_TOOL } from './rhinoProtocol';
import { GEOMETRY_PREFLIGHT_REJECTION, safeProfileTool, SAFE_PROFILE_TOOL } from './rhinoSafeModeling';
import { bindRhinoVisualFidelityAssessment, RHINO_REFERENCE_FIDELITY_ASSESSMENT_TOOL as quality } from './rhinoVisualFidelity';

const conversationId = 'rhino-acceptance-fixture', messageId = 'current';
const python = 'rhino_native_run_python', graph = 'rhino_native_g2_apply_graph', read = 'rhino_native_g2_get_canvas_graph';
const component = 'a1111111-1111-4111-8111-111111111111', output = 'b1111111-1111-4111-8111-111111111111';
const doc = 'c1111111-1111-4111-8111-111111111111';
const plan = { componentIds: [component], geometryOutputIds: [output] };
let sequence = 0;
function call(toolName: string, args: object = {}, status: ChatToolCall['status'] = 'pending', value?: unknown): ChatToolCall {
  return {id: String(++sequence), messageId, toolName, argumentsJson: JSON.stringify(args), resultJson: JSON.stringify(value), status, createdAt: 1};
}
const turn = (calls: ChatToolCall[], flags?: Partial<DshRhinoTurn>): DshRhinoTurn =>
  ({ conversationId, messageId, calls, userText: 'Build a Rhino model.', hasReferenceImage: false, ...flags });
const guard = (calls: ChatToolCall[], next: ChatToolCall, flags?: Partial<DshRhinoTurn>) => guardDshRhinoTool(turn([...calls,next],flags), next);
const final = (calls: ChatToolCall[], flags?: Partial<DshRhinoTurn>) => assessDshRhinoFinal(turn(calls,flags));
const snapshot = (objects: DocumentGeometrySnapshot['objects']): DocumentGeometrySnapshot => ({
  version:1, documentId:12, units:'Millimeters', tolerance:0.01, objectCount:objects.length, objects, documentChanged:false, readOnly:true,
});
const geometryVerification = compareDocumentGeometrySnapshots(snapshot([]), snapshot([{id:output,valid:true,isValid:true,isBrep:true,isSolid:true,solidOrientation:'Outward'}]),true);
const written = () => call(python, {script: 'doc.Objects.AddBrep(part)'}, 'completed', {source:'rhino', documentId:12, geometryVerification});
const native = {source:'rhino', documentId:12, content:'native tool completed'};
const builtGraph = () => call(graph, {operations:[{op:'update',id:component}]}, 'completed', native);
const good = {version:1, status:'passed', documentId:doc, componentIds:[component], graphChanged:false, previewAvailable:true, issues:[],
  outputs:[{id:output, items:1, validGeometryItems:1, invalidGeometryItems:0, rawItemTypes:{'Rhino.Geometry.Brep':1}}]};
const audit = (report: unknown = good, args = plan) => call(GH2_VERIFY_MODEL_TOOL,args,'completed',rhinoToolObservation(GH2_VERIFY_MODEL_TOOL,
  [{type:'text',text:JSON.stringify({stdout:GH2_MODEL_MARKER + JSON.stringify(report)})}],12));
const shot = (pixels = 'UElYRUxT') => call(RHINO_REFERENCE_REVIEW_TOOL,{},'completed',
  splitRhinoVisionObservation(RHINO_REFERENCE_REVIEW_TOOL,rhinoToolObservation(RHINO_REFERENCE_REVIEW_TOOL,[{type:'image',mimeType:'image/png',data:pixels}],12)).result);
const verdict = (writeId: string, issues: string[] = []) => call(quality,{},'completed',bindRhinoVisualFidelityAssessment({
  status:issues.length?'needs_improvement':'complete',issues,correctionPlan:issues.length?'调整握把':'',blockedReason:'',
},writeId));

it('keeps an actionable review when it omits the unused blocker field', () => {
  const assessment = { status: 'needs_improvement', issues: ['入口未贯通'], correctionPlan: '检查截面并延长刀具体' };
  expect(bindRhinoVisualFidelityAssessment(assessment, 'write-2')).toEqual({ ...assessment, blockedReason: '', reviewedWriteId: 'write-2' });
  expect(() => bindRhinoVisualFidelityAssessment({ status: 'blocked', issues: [] }, 'write-2')).toThrow('Blocked requires');
  expect(() => bindRhinoVisualFidelityAssessment({ status: 'needs_improvement', issues: ['入口未贯通'] }, 'write-2')).toThrow('correction plan');
});

beforeAll(() => registerRhinoNativeTools(conversationId, [
  ...catalog.map(t => ({name:'rhino_native_'+t.name, description:t.title, inputSchema:{}, readOnly:t.readOnlyHint, destructive:t.destructiveHint})),
  ...gh2ModelTools(), ghVerificationTool(), safeProfileTool(),
]));
afterAll(() => registerRhinoNativeTools(conversationId, []));

describe('strictly local Rhino script corrections', () => {
  const rejected = (script: string, overrides: object = {}) => call(python, { script }, 'error', {
    kind: 'rhino_native_script_preflight', toolName: python, correctionTool: python,
    scriptExecuted: false, dispatched: false, documentChanged: false, error: 'invalid API', ...overrides,
  });
  const changed = () => call(python, { script: 'doc.Objects.AddBrep(part)' });
  it('reports an unconfirmed save after correcting local layer names and permits inspection only', () => {
    const geometry = (layer: string) => ({ geometry: { parts: [{ layer }, { layer: '底座' }, { layer }] } });
    const invalid = call(python, geometry('主体/饰面'), 'error', {
      kind: 'rhino_native_argument_validation', stage: 'input_validation', toolName: python, correctionTool: python,
      dispatched: false, scriptExecuted: false, documentChanged: false, error: 'parts.0.layer、parts.2.layer 含斜杠',
    });
    const corrected = geometry('主体_饰面');
    const failed = call(python, corrected, 'error', { error: 'RHINO_NATIVE_OUTCOME_UNCONFIRMED: Rhino 保存文件大小无效' });
    const context = call('rhino_native_get_context', {}, 'completed', native);
    expect(final([invalid, context]).reason).toContain('parts.0.layer');
    expect(guard([invalid], call(python, corrected)).allow).toBe(true);
    expect(guard([invalid, failed], call(context.toolName)).allow).toBe(true);
    const calls = [invalid, failed, context];
    const result = final(calls);
    expect(result.canClaimCompleted).toBe(false);
    expect(result.reason).toContain('保存 3DM 草稿');
    expect(result.reason).toContain('文件大小');
    expect(result.reason).toContain('可能已写入');
    expect(result.reason).not.toMatch(/尚未修正|parts\.\d\.layer/);
    expect(pendingRhinoModelRepair(turn(calls))).toBeUndefined();
    for (const retry of [call(python, corrected), changed()]) {
      expect(guard(calls, retry)).toMatchObject({ allow: false, reason: result.reason });
    }
  });
  it('does not let a read, local denial, reused receipt or earlier turn supersede a local rejection', () => {
    const error = 'RHINO_NATIVE_OUTCOME_UNCONFIRMED: Rhino 保存文件大小无效';
    const invalid = rejected('oldApi()');
    for (const other of [
      call('rhino_native_get_context', {}, 'error', { error }),
      call(python, {}, 'error', { error, dispatched: false }),
      call(python, {}, 'error', { error, reusedCompletedReceipt: true }),
      { ...call(python, {}, 'error', { error }), messageId: 'previous' },
    ]) {
      expect(final([invalid, other]).reason).toContain('invalid API');
    }
  });
  it('keeps offering changed scripts after independent local rejections and requires a verified write', () => {
    const pair = [rejected('oldApi()'), rejected('otherApi()')];
    const checked = call('rhino_native_get_context', {}, 'completed', native);
    expect(guard([checked, ...pair], changed()).allow).toBe(true);
    expect(getDshRhinoReceiptAdvice(turn(pair), pair[1])?.nextTools).toEqual([python]);
    expect(final(pair).canClaimCompleted).toBe(false);
    expect(final([...pair, written()]).canClaimCompleted).toBe(true);
    const third = rejected('thirdApi()');
    const many = [...pair, third, ...Array.from({length: 6}, (_, i) => rejected('probe(' + i + ')'))];
    expect(guard(many, changed()).allow).toBe(true);
    expect(guard(many, call(python, {script: 'probe(2)'})).allow).toBe(false);
    expect(getDshRhinoReceiptAdvice(turn(many), many[many.length - 1])?.nextTools).toEqual([python]);
    expect(final(many).canClaimCompleted).toBe(false);
  });
  it('does not treat optional arguments, whitespace, comments or replaying the first script as changes', () => {
    const first = rejected('oldApi()'), second = rejected('otherApi()');
    const same = call(python, { script: 'oldApi( )\n# new comment', timeout: 50 });
    expect(guard([first], same).allow).toBe(false);
    expect(guard([first, second], same).allow).toBe(false);
    expect(guard([first, second], call(python, { script: 'otherApi()', timeout: 50 })).allow).toBe(false);
    expect(guard([first, rejected('oldApi( )')], changed()).allow).toBe(true);
    expect(guard([first, second], call(python, { script: '# no code' })).allow).toBe(false);
  });
  it.each([
    { kind: 'rhino_native_argument_validation' }, { kind: 'rhino_native_runtime_compatibility' },
    { dispatched: true }, { dispatched: undefined }, { documentChanged: true }, { documentChanged: undefined },
    { scriptExecuted: true }, { scriptExecuted: undefined }, { outcomeUnknown: true }, { cancelled: true },
    { error: 'RHINO_NATIVE_OUTCOME_UNCONFIRMED: timeout' }, { geometryVerification: { writeFailed: true } },
    { partialWriteEvidence: {} }, { correctionTool: read }, { reusedCompletedReceipt: true },
  ])('does not infer non-dispatch from an inconsistent receipt: %j', override => {
    expect(guard([rejected('oldApi()', override), rejected('otherApi()')], changed()).allow).toBe(false);
    expect(guard([rejected('oldApi()'), rejected('otherApi()', override)], changed()).allow).toBe(false);
  });
  it('allows changes after inspection or work on another part', () => {
    const first = rejected('oldApi()'), second = rejected('otherApi()');
    expect(guard([first, call('rhino_native_get_context', {}, 'completed', native), second], changed()).allow).toBe(true);
    expect(guard([written(), first, second], call(python, { script: 'buildOtherPart()' })).allow).toBe(true);
  });
});

it.each(['帮我建一个有艺术感的杯子', '建个杯子', '做一款茶壶', 'Build an artistic cup'])(
  'requires a verified write on a new or resumed Rhino document for a direct build: %s', userText => {
    const inspection = call('rhino_native_get_context', {}, 'completed', native);
    expect(final([], { userText }).canClaimCompleted).toBe(false);
    expect(final([inspection], { userText }).canClaimCompleted).toBe(false);
    expect(final([inspection], { userText, resumedRevisionId: 'old' }).canClaimCompleted).toBe(false);
    expect(final([written()], { userText }).canClaimCompleted).toBe(true);
  });

it('continues a confirmed in-memory ring failure only after checking the same live document', () => {
  const failed = call(python, {script: 'ring=rg.Brep.CreateBooleanDifference(outer,inner,tol)\nif not ring or len(ring)!=1 or not ring[0].IsValid or not ring[0].IsSolid: raise Exception("ring")'}, 'error', {
    error: 'Traceback:\n  File "<drawer-user-script>", line 2\nException: 未保存自由文本。',
    geometryVerification: {version:1, structuralOnly:true, writeFailed:true, documentWriteWasDispatched:true,
      documentId:12, status:'no_geometry_change', documentChanged:false, afterObjectCount:0},
  });
  const inventory = (documentId: number) => call('rhino_list_objects', {}, 'completed', {source:'rhino',documentId,content:'{"objects":[]}'});
  expect(pendingRhinoModelRepair(turn([failed]))).toBeUndefined();
  expect(pendingRhinoModelRepair(turn([failed,inventory(18)]))).toBeUndefined();
  const read = inventory(12);
  expect(getDshRhinoReceiptAdvice(turn([failed,read]),read)?.nextTools).toEqual([python]);
  expect(pendingRhinoModelRepair(turn([failed,read,written()]))).toBeUndefined();
});

describe('headless inspect, four-view sheet and reference assessment', () => {
  const session = 'bound-headless-test', build = 'rhino_native_headless_build', inspect = 'rhino_native_headless_inspect';
  const flags = { conversationId: session, hasReferenceImage: true, canRefine: true };
  const resumed = { ...flags, resumedRevisionId: messageId + ':rhino-workspace' };
  const objects = [{ id: component, name: '夹具', valid: true, closed: true, geometryType: 'Brep' }];
  const readInventory = () => call(inspect, {}, 'completed', { objects });
  const view = (documentId = 0) => call(RHINO_REFERENCE_REVIEW_TOOL, {}, 'completed', { source: 'rhino', documentId, viewportImageCount: 1 });
  const committed = () => call(build, { operation: 'box', name: '夹具' }, 'completed', { operation: 'box', committed: true, objects });
  const pending = () => call(DSH_RHINO_VISUAL_REVIEW_TOOL, { status: 'complete', issues: [], correctionPlan: '', blockedReason: '' });
  const assess = (calls: ChatToolCall[], request: ChatToolCall, image: ChatToolCall, options: Partial<DshRhinoTurn>, delivered = session) =>
    acceptDshRhinoVisualReview(turn([...calls, request], options), request, { round: 3, roundCallIds: [request.id], delivery: {
      conversationId: delivered, messageId, providerRound: 3, viewportRound: 2, viewportCallId: image.id,
      viewportImagesDelivered: 1, referenceImagesDelivered: true,
    } });
  beforeAll(() => registerRhinoNativeTools(session, [
    { name: build, inputSchema: {}, description: '', readOnly: false, destructive: false, workflowPhase: 'build' },
    { name: inspect, inputSchema: {}, description: '', readOnly: true, destructive: false, workflowPhase: 'context' },
  ]));
  afterAll(() => registerRhinoNativeTools(session, []));

  it('finishes after an alternative construction supersedes an undispatched edit waiting for review', () => {
    const initial = committed();
    const rejected = call(build, {operation:'box',name:'unused cutter'}, 'error', {
      kind:'dsh_rhino_guard',dispatched:false,waitingForVisualReview:initial.id,error:'Awaiting current review',
    });
    const changed = call(build,{operation:'extrude',name:'alternate seat'},'completed', {operation:'extrude',committed:true,objects:[{...objects[0],name:'alternate seat'}]});
    const image = view();
    const calls = [initial,rejected,changed,image];
    const request = pending();
    const review = assess(calls,request,image,flags);
    expect(review.accepted).toBe(true);
    if (!review.accepted) throw new Error(review.reason);
    const accepted = {...flags,referenceReview:review.referenceReview};
    expect(final([...calls,review.call],accepted).canClaimCompleted).toBe(true);
    expect(final([...calls,review.call],{...accepted,referenceReview:undefined}).canClaimCompleted).toBe(false);
    const dispatched = {...rejected,resultJson:JSON.stringify({error:'Unconfirmed dispatched write',dispatched:true})};
    expect(final([initial,dispatched,changed,image,review.call],accepted).canClaimCompleted).toBe(false);
  });

  it('allows a measured, additive cutter repair after conflicting preservation and keeps the original cut pending', () => {
    const failed = call(build,{operation:'difference',name:'Body seat',ids:[component,output],preserveIds:[output]},'error',{
      kind:'rhino_headless_geometry_rejection',documentChanged:false,dispatched:false,reason:'conflicting_preserve_ids',error:'Conflict',
    });
    const candidate = call(build,{operation:'loft',name:'separate cutter'});
    const local = {...flags,hasReferenceImage:false};
    expect(guard([failed],candidate,local).allow).toBe(false);
    expect(guard([failed,readInventory()],candidate,local).allow).toBe(true);
    expect(guard([failed,readInventory()],call(build,{operation:'remove',ids:[component]}),local).allow).toBe(false);
    const cutter = call(build,{operation:'loft',name:'separate cutter'},'completed',{committed:true,operation:'loft',objects:[{...objects[0],name:'separate cutter'}]});
    expect(final([failed,readInventory(),cutter],local).canClaimCompleted).toBe(false);
    expect(guard([failed,readInventory(),cutter],call(build,{operation:'difference',name:'Body seat',ids:[component,doc],preserveIds:[output]}),flags).allow).toBe(true);
    expect(guard([failed,readInventory(),cutter],call(build,{operation:'difference',name:'Body seat',ids:[component,doc],preserveIds:[output]}),local).allow).toBe(true);
  });

  it('uses the inspected inventory to correct a mixed-up object ID before reviewing or finishing', () => {
    const missing = call(build,{operation:'difference',ids:[output],name:'Body'},'error',{
      kind:'rhino_headless_geometry_rejection',documentChanged:false,error:'Object '+output+' does not exist. Inspect current geometry.',
    });
    const inventory = readInventory();
    expect(getDshRhinoReceiptAdvice(turn([missing],flags),missing)?.nextTools).toEqual([inspect]);
    const repair = pendingRhinoModelRepair(turn([missing,inventory],flags));
    expect(repair?.instruction).toContain(component);
    expect(repair?.nextTools).toEqual([build]);
    expect(pendingRhinoModelRepair(turn([missing,inventory,committed()],flags))).toBeUndefined();
  });

  it('keeps cavity witnesses and requires a changed cut after an empty difference', () => {
    const operands = {operation:'difference',name:'Hollow container',ids:[component,output],preserveIds:[doc],removedMaterialPoints:[[10,10,10]]};
    const rejected = call(build, operands, 'error', {kind:'rhino_headless_geometry_rejection', correctionTool:build,
      operation:'difference',part:operands.name,documentChanged:false,error:'The operation produced no usable solids or exceeded the document limit.'});
    const correction = {...operands,cutterExtension:{direction:'+Z',distance:5}};
    expect(guard([rejected],call(build,{...operands,removedMaterialPoints:[]}),flags).allow).toBe(false);
    expect(guard([rejected],call(build,{...correction,preserveIds:[]}),flags).allow).toBe(false);
    expect(guard([rejected],call(build,correction),flags).allow).toBe(true);
    const outcome = final([rejected],flags);
    expect(outcome.canClaimCompleted).toBe(false);
    expect(outcome.reason).toContain('切除前的形状');
  });

  it('guides a new task to its first commit and recovers from a premature assessment only after fresh proof', () => {
    const inventory = readInventory(), image = view(), request = pending(), calls = [inventory, image];
    for (const item of calls) expect(getDshRhinoReceiptAdvice(turn(calls, flags), item)?.nextTools).toEqual([build]);
    expect(getDshRhinoReceiptAdvice(turn(calls, { ...flags, canRefine: false }), image)?.nextTools).toEqual([]);
    const early = assess(calls, request, image, flags);
    expect(early).toMatchObject({ accepted: false, receipt: { dispatched: false, nextTools: [build] } });
    if (early.accepted) throw Error('expected a rejection');
    calls.push({ ...request, status: 'error', resultJson: JSON.stringify(early.receipt) });
    expect(final(calls, flags).canClaimCompleted).toBe(false);
    const write = committed();
    expect(guard(calls, { ...write, status: 'pending' }, flags).allow).toBe(true);
    calls.push(write);
    expect(assess(calls, pending(), image, flags).accepted).toBe(false);
    const current = view(); calls.push(current);
    expect(getDshRhinoReceiptAdvice(turn(calls, flags), current)?.nextTools).toEqual([DSH_RHINO_VISUAL_REVIEW_TOOL]);
    const review = assess(calls, pending(), current, flags);
    if (!review.accepted) throw Error(review.reason);
    expect(review.referenceReview.writeId).toBe(write.id);
    expect(final([...calls, review.call], { ...flags, referenceReview: review.referenceReview }).canClaimCompleted).toBe(true);
  });

  it('binds a resumed review to the reopened revision without treating inspection as the requested geometry change', () => {
    const inventory = readInventory(), image = view(), calls = [inventory, image];
    expect(getDshRhinoReceiptAdvice(turn(calls, resumed), inventory)?.nextTools).toEqual([RHINO_REFERENCE_REVIEW_TOOL]);
    expect(getDshRhinoReceiptAdvice(turn(calls, resumed), image)?.nextTools).toEqual([DSH_RHINO_VISUAL_REVIEW_TOOL]);
    expect(guard(calls, call(build, { operation: 'box' }), resumed).allow).toBe(false);
    const review = assess(calls, pending(), image, resumed);
    if (!review.accepted) throw Error(review.reason);
    expect(review.referenceReview.writeId).toBe(resumed.resumedRevisionId);
    const verified = { ...resumed, referenceReview: review.referenceReview };
    calls.push(review.call);
    expect(final(calls, { ...verified, userText: '只复评现有工作件并导出 .3dm' }).canClaimCompleted).toBe(true);
    for (const userText of ['请修改现有模型', '请根据原图新建一个模型，然后导出 .3dm']) {
      expect(final(calls, { ...verified, userText }).canClaimCompleted).toBe(false);
    }
    expect(final(calls, { ...verified, resumedRevisionId: 'another-revision' }).canClaimCompleted).toBe(false);
    expect(guard(calls, call(build, { operation: 'rotate' }), { ...verified, userText: '只复评现有工作件' }).allow).toBe(false);
  });

  it('rejects a stale sheet, wrong document, foreign delivery, uncertain write and model-authored revision', () => {
    const inventory = readInventory(), image = view();
    for (const stale of [view(12), { ...image, messageId: 'older' }, { ...image, resultJson: JSON.stringify({
      source: 'rhino', documentId: 0, viewportImageCount: 1, reusedCompletedReceipt: true }) }]) {
      expect(assess([inventory, stale], pending(), stale, resumed).accepted).toBe(false);
    }
    expect(assess([inventory, image], pending(), image, resumed, 'foreign').accepted).toBe(false);
    expect(assess([inventory, call(build, {}, 'error', { error: 'uncertain outcome' }), image], pending(), image, resumed).accepted).toBe(false);
    const spoofed = { ...pending(), argumentsJson: JSON.stringify({ ...JSON.parse(pending().argumentsJson), reviewedWriteId: resumed.resumedRevisionId }) };
    expect(assess([inventory, image], spoofed, image, resumed).accepted).toBe(false);
  });

  const reviewOnly = '用 Rhino 9 对照这三张图，检查搭扣外形。';
  const issues = ['俯视参考图多出两个孔。', '侧视图的轮廓也有差异。'];
  function assessedTurn(status: 'needs_improvement' | 'blocked' | 'complete', write?: ChatToolCall) {
    const image = view(), calls = [write ?? readInventory(), image];
    const assessment = call(DSH_RHINO_VISUAL_REVIEW_TOOL, {
      status, issues: status === 'needs_improvement' ? issues : [],
      correctionPlan: status === 'needs_improvement' ? '调整孔位后再核对。' : '',
      blockedReason: status === 'blocked' ? '侧视图被遮挡，无法判断轮廓。' : '',
    });
    const review = assess(calls, assessment, image, resumed);
    if (!review.accepted) throw Error(review.reason);
    return { calls: [...calls, review.call], options: { ...resumed, referenceReview: review.referenceReview, userText: reviewOnly } };
  }

  it('finishes a review-only inspection of a reopened workpiece by reporting its accepted issues verbatim', () => {
    const { calls, options } = assessedTurn('needs_improvement');
    for (const userText of [reviewOnly, '只复核当前工作件，不修改，也不导出。', '帮我复查一下上一轮的模型，列出差异。',
      '请只复核刚才的 Rhino 9 定位座工作件，不要修改现有几何。对照这次附上的三张零件参考图逐图检查，说明底座、凸台和孔位哪些相符，哪些看得到差异。']) {
      expect(final(calls, { ...options, userText })).toEqual({
        applies: true, canClaimCompleted: true, reason: '',
        reviewSummary: '本轮仅复核了已恢复的工作件，对照参考图发现以下差异。\n\n- ' + issues.join('\n- '),
      });
    }
    for (const userText of ['只复核当前工作件并导出 .3dm', '只复核，不修改但另存一份', '请修改后复核',
      '用 Rhino 9 对照这三张图，检查搭扣外形并删除两个孔', '只复核后把两个孔往外挪一点', '继续完善现有工作件']) {
      const result = final(calls, { ...options, userText });
      expect(result.canClaimCompleted, userText).toBe(false);
      expect(result.reviewSummary).toBeUndefined();
    }
    for (const referenceReview of [undefined, { ...options.referenceReview, writeId: 'older-revision' }]) {
      const result = final(calls, { ...options, referenceReview });
      expect(result.canClaimCompleted).toBe(false);
      expect(result.reviewSummary).toBeUndefined();
    }
    const emptyIssues = calls.map(c => c.toolName === quality
      ? { ...c, resultJson: JSON.stringify({ ...JSON.parse(c.resultJson!), issues: [] }) } : c);
    for (const invalid of [emptyIssues, [...calls, call('write_file', {}, 'completed')]]) {
      const result = final(invalid, options);
      expect(result.canClaimCompleted).toBe(false);
      expect(result.reviewSummary).toBeUndefined();
    }
  });

  it('retains existing acceptance after a write, a blocked comparison, or a passing review', () => {
    for (const [status, write] of [['needs_improvement', committed()], ['blocked', undefined], ['complete', undefined]] as const) {
      const { calls, options } = assessedTurn(status, write);
      const result = final(calls, options);
      expect(result.canClaimCompleted).toBe(status === 'complete');
      expect(result.reviewSummary).toBeUndefined();
    }
  });
});

describe('same-turn pre-dispatch guard against the installed Rhino catalog', () => {
  it.each(['error','pending','running','awaiting-approval','declined','cancelled'] as const)('locks writes after %s, including a changed call after inspection', status => {
    const failed = call(python,{script:'build()'},status,{error:'host connection lost'});
    const inspected = call(read,{},'completed',native);
    expect(guard([failed],call(read)).allow).toBe(true);
    for (const next of [call(python,{script:'build()'}),call(python,{script:'changed()'}),call(graph),call('generate_image')]) {
      expect(guard([failed,inspected],next)).toMatchObject({allow:false,receipt:{dispatched:false}});
    }
    expect(final([failed,inspected,written()]).canClaimCompleted).toBe(false);
  });
  it('keeps a rejected native inspection terminal without misreporting an uncertain write', () => {
    const error = '建模操作未派发。';
    const failed = call(python, {}, 'error', { kind: 'rhino_mcp_inspection_failure', error, code: 'RHINO_MCP_BASELINE_INSPECTION_FAILED',
      toolsNotDispatched: true, dispatched: false });
    expect(final([failed])).toMatchObject({ canClaimCompleted: false, reason: error });
    expect(getDshRhinoReceiptAdvice(turn([failed]), failed)).toMatchObject({ instruction: error, nextTools: [] });
    for (const tool of [python, read]) expect(guard([failed], call(tool))).toMatchObject({ allow: false, reason: error });
  });
  it('uses every original native readOnly/destructive hint during uncertain dispatch', () => {
    const failure = call(python,{},'error',{error:'RHINO_NATIVE_OUTCOME_UNCONFIRMED: connection lost'});
    for (const tool of catalog) {
      const decision = guard([failure],call('rhino_native_'+tool.name));
      expect(decision.allow,tool.name).toBe(tool.readOnlyHint && !tool.destructiveHint);
    }
    expect(guard([failure],call(RHINO_REFERENCE_REVIEW_TOOL)).allow).toBe(true);
  });
  it('checks local identity, status, message, conversation and order before invoking the router', () => {
    const next = call(graph);
    for (const forged of [{...next,messageId:'older'},{...next,status:'running' as const},{...next,argumentsJson:'{"wrong":true}'},{...next,toolName:read}]) {
      expect(guardDshRhinoTool(turn([next]),forged).allow).toBe(false);
    }
    expect(guard([],next,{conversationId:'unbound'}).allow).toBe(false);
    expect(guardDshRhinoTool(turn([next,next]),next).allow).toBe(false);
    expect(guardDshRhinoTool(turn([next,call(graph)]),next).allow).toBe(true);
    expect(guardDshRhinoTool(turn([next,written()]),next).allow).toBe(false);
    expect(guard([{...call(python,{},'error'),messageId:'older'}],next).allow).toBe(true);
  });
  it('retains an unreadable or null write receipt as uncertain', () => {
    for (const resultJson of [null, '', 'not-json', 'null']) {
      const missing = {...written(),resultJson};
      expect(guard([missing],call(graph)).allow).toBe(false);
      expect(final([missing]).canClaimCompleted).toBe(false);
    }
  });
  it('continues a live modeling request after a measured query without counting the query as a model revision', () => {
    const proof = compareDocumentGeometrySnapshots(snapshot([]), snapshot([]));
    const query = call(python, {script:'print(doc.Objects.Count)'}, 'completed', {...native, geometryVerification:proof});
    const build = written();
    expect(guard([query],call(python, {script:'doc.Objects.AddBrep(part)'})).allow).toBe(true);
    expect(final([query]).canClaimCompleted).toBe(false);
    expect(final([build, query]).canClaimCompleted).toBe(true);
    expect(guard([{...query,resultJson:JSON.stringify({...native,documentId:24,geometryVerification:proof})}],call(graph)).allow).toBe(false);
  });
  it('vetoes canonical duplicates, including a new provider ID, while keeping subsequent distinct graph edits eligible', () => {
    const built = call(graph,{x:1,y:[2]},'completed',native);
    expect(guard([built],call(graph,{y:[2],x:1})).allow).toBe(false);
    expect(guard([built],call(graph,{x:2,y:[2]})).allow).toBe(true);
    expect(guard([],call(python),{userText:'Please build this with native GH components, no code.'}).allow).toBe(false);
  });
  it('requires actual snapshot evidence, rejects cached/failed snapshots and preserves a postprocess failure', () => {
    const built = written();
    expect(final([built])).toMatchObject({applies:true,canClaimCompleted:true});
    for (const result of [native, {reusedCompletedReceipt:true,geometryVerification}, {documentId:27,geometryVerification},
      {geometryVerification:{...geometryVerification,writeFailed:true}}, {geometryVerification:{...geometryVerification,status:'no_geometry_change'}}]) {
      const unchecked = {...built,resultJson:JSON.stringify(result)};
      expect(final([unchecked]).canClaimCompleted).toBe(false);
      expect(guard([unchecked],call(graph)).allow).toBe(false);
    }
    expect(final([built,call('rhino_native_zoom_to_layer',{},'error',{error:'zoom failed'})]).reason).toContain('几何已写入');
  });
});

describe('typed zero-write repair with original profile plans', () => {
  const rejected = () => call(SAFE_PROFILE_TOOL,failedPlan,'error',{kind:GEOMETRY_PREFLIGHT_REJECTION,
    ...geometryFailureReceipt({version:1,status:'rejected',stage:'preflight',documentChanged:false,
      issues:[{code:'hole_outside_or_crossing',part:failedPlan.parts[0].name,holeIndex:12}]},failedPlan)});
  it('requires a material correction to the reported boundary and preserves existing holes', () => {
    const failed = rejected();
    expect(guard([failed],call(SAFE_PROFILE_TOOL,failedPlan)).allow).toBe(false);
    const removed = structuredClone(failedPlan);
    removed.parts[0].holes.splice(12,1);
    expect(guard([failed],call(SAFE_PROFILE_TOOL,removed)).allow).toBe(false);
    expect(guard([failed],call(SAFE_PROFILE_TOOL,correctedPlan)).allow).toBe(true);
    expect(guard([failed],call(python,{script:'try_other_route()'})).allow).toBe(false);
    expect(final([failed]).reason).toContain('孔 13');
  });
  it('cannot use validation mode, a different tool, or a forged commit failure as a completed model', () => {
    const failed = rejected(), fixed = call(SAFE_PROFILE_TOOL,correctedPlan,'completed',
      {version:1,status:'validated',stage:'preflight',documentChanged:false,valid:true,solid:true});
    expect(final([failed,fixed]).canClaimCompleted).toBe(false);
    expect(final([failed,written()]).canClaimCompleted).toBe(false);
    expect(guard([{...failed,resultJson:JSON.stringify({kind:GEOMETRY_PREFLIGHT_REJECTION,stage:'commit',documentChanged:false})}],call(SAFE_PROFILE_TOOL,correctedPlan)).allow).toBe(false);
    const objectIds = correctedPlan.parts.map((_,i) => 'a1111111-1111-4111-8111-' + String(i+1).padStart(12,'0'));
    const committed = call(SAFE_PROFILE_TOOL,{...correctedPlan,mode:'commit'},'completed',
      {version:1,status:'committed',stage:'commit',documentChanged:true,valid:true,solid:true,partCount:objectIds.length,objectIds});
    expect(final([failed,fixed,committed]).canClaimCompleted).toBe(true);
  });
});

describe('official MCP reference review', () => {
  const viewport = 'rhino_native_get_viewport_image';
  const modes = ['draft', 'live'] as const;
  const options = (mode: typeof modes[number]) => ({ conversationId: 'official-' + mode, hasReferenceImage: true,
    canRefine: true, officialDocumentId: 12 });
  beforeAll(() => {
    for (const targetMode of modes) registerRhinoNativeTools(options(targetMode).conversationId,
      [python, viewport, 'rhino_native_get_context', 'rhino_native_list_objects'].map(name => ({ name, transport: 'official-mcp', targetMode, description: name,
        inputSchema: {}, readOnly: name !== python, destructive: false })));
  });
  afterAll(() => {
    for (const mode of modes) registerRhinoNativeTools(options(mode).conversationId, []);
  });
  const captured = (documentId = 12) => call(viewport, {}, 'completed', { source: 'rhino', documentId, viewportImageCount: 1 });
  const built = (part: string, owned = true) => call(python, { script: part }, 'completed',
    { source: 'rhino', documentId: 12, officialMcp: true, officialTarget: { owned, documentId: 12 }, geometryVerification });
  const edit = () => call(python, { script: 'add_detail()' });
  const target = { transport: 'official-mcp', slotId: 'one', version: '9.1', pid: 1234, processToken: '638000000000000000', port: 12345, documentId: 12, owned: true };
  const draft = { outcome: 'completed', mode: 'draft', target, operationId: 'write:checkpoint', readback: { verified: true, objectCount: 1 } };
  const verified = (props: object = {}) => call(python, { script: 'build()' }, 'completed', {
    ...native, officialMcp: true, officialTarget: target, operationId: 'write', checkpoint: draft, geometryVerification, ...props,
  });
  const failedView = (error = 'Rhino 目标和保存路径只能由原生工作件绑定') =>
    call(viewport, { view: 'perspective', target: {x: 0, y: 0, z: 0} }, 'error', { error });
  const image = (props: object = {}, view = 'perspective') => call(viewport, { view }, 'completed',
    { ...native, officialMcp: true, officialTarget: target, viewportImageCount: 1, ...props });
  const modeling = { ...options('draft'), hasReferenceImage: false, fullAccess: true, userText: '调用犀牛9帮我建模一个充电宝，要有设计感一点' };
  it('allows a build after a verified empty draft query without treating the query as a save or a build', () => {
    const checkpoint = { outcome: 'not_required', reason: 'unchanged_empty_draft', beforeModified: false, afterModified: false };
    const proof = { version: 1, structuralOnly: true, documentId: 12, status: 'no_geometry_change',
      documentChanged: false, beforeObjectCount: 0, afterObjectCount: 0, addedCount: 0, changedCount: 0, deletedCount: 0 };
    const query = (props: object = {}, args: object = { inspectMethods: ['Brep.JoinBreps'] }) =>
      call(python, args, 'completed', { ...native, officialMcp: true, officialTarget: target, operationId: 'inspect',
        checkpoint, geometryVerification: proof, ...props });
    for (const probe of [query(), query({}, { script: 'print(sc.doc.ModelAbsoluteTolerance)' })]) {
      expect(guard([probe], edit(), modeling).allow).toBe(true);
      expect(assessDshRhinoFinal(turn([probe], modeling)).canClaimCompleted).toBe(false);
      expect(guard([probe], edit(), { ...modeling, officialDocumentId: 14 }).allow).toBe(false);
    }
    for (const bad of [
      query({ checkpoint: { ...checkpoint, afterModified: true } }),
      query({ checkpoint: { ...checkpoint, reason: 'unknown' } }),
      query({ checkpoint: { ...checkpoint, checkpointFailed: true } }),
      query({ geometryVerification: { ...proof, beforeObjectCount: 1, afterObjectCount: 1 } }),
      query({ geometryVerification: { ...proof, addedCount: 1 } }),
      query({ officialTarget: { ...target, owned: false } }), query({ outcomeUnknown: true }),
      query({}, { script: 'sc.doc.Objects.AddPoint(1, 2, 3)' }),
    ]) expect(guard([bad], edit(), modeling).allow).toBe(false);
  });
  it.each([5, 37])('lets the model adapt after repeated verified errors with %i live objects', count => {
    const live = { ...target, owned: false }, flags = { ...modeling, ...options('live'), hasReferenceImage: false };
    const unchanged = { ...geometryVerification, status: 'no_geometry_change', writeFailed: true, documentWriteWasDispatched: true,
      documentChanged: false, beforeObjectCount: count, afterObjectCount: count, addedCount: 0, changedCount: 0,
      deletedCount: 0, unchangedCount: count, unchangedLiveTarget: live };
    const failures = Array.from({length: 7}, (_, i) => call(python, { script: 'inspect' + i + '()' }, 'error',
      { error: 'AttributeError: missing property', geometryVerification: unchanged }));
    expect(guard(failures, edit(), flags).allow).toBe(true);
    expect(guard(failures, call(python, {script:'inspect1()'}), flags).allow).toBe(false);
    expect(guard(failures, edit(), { ...flags, officialDocumentId: 42 }).allow).toBe(false);
    const changed = call(python, { script: 'add_detail()' }, 'completed', {
      ...native, officialMcp: true, officialTarget: live,
      geometryVerification: { ...geometryVerification, beforeObjectCount: count, afterObjectCount: count + 1, unchangedCount: count },
    });
    const checked = call('rhino_native_get_context', {}, 'completed', { ...native, officialMcp: true, officialTarget: live,
      content: JSON.stringify({payload: {document: {objectCount: count + 1}}}) });
    expect(hasVerifiedRhinoScriptRepair(turn([...failures, changed], flags), failures[0].id)).toBe(false);
    expect(hasVerifiedRhinoScriptRepair(turn([...failures, changed, checked], flags), failures[0].id)).toBe(true);
    const noProof = call(python, { script: 'inspect()' }, 'error', { error: 'AttributeError: missing property' });
    expect(guard([noProof, checked], edit(), flags).allow).toBe(false);
  });
  describe('resuming an owned draft after a missing API member', () => {
    const scope = { ...modeling, userText: '继续修改本对话的模型，保留已有零件。', resumedRevisionId: 'original' };
    const list = 'rhino_native_list_objects', context = 'rhino_native_get_context';
    const failed = () => call(python, { script: 'print(obj.OptionalProperty)' }, 'error', {
      error: "RhinoNativeMcpToolError: 'Layer' object has no attribute 'OptionalProperty'",
      geometryVerification: { ...geometryVerification, writeFailed: true, documentWriteWasDispatched: true,
        status: 'no_geometry_change', documentChanged: false, beforeObjectCount: 1, afterObjectCount: 1,
        addedCount: 0, changedCount: 0, deletedCount: 0, unchangedCount: 1, unchangedDraftTarget: target },
    });
    const inventory = (payload: object, extra: object = {}) => ({ ...native, officialMcp: true, officialTarget: target,
      content: JSON.stringify({payload}), ...extra });
    const checked = (objectCount = 1) => call(context, {}, 'completed', inventory({document: {objectCount}}));
    const page = (args: object = {}, extra: object = {}) => call(list,
      { includeHidden: true, includeLocked: true, limit: 200, offset: 0, ...args }, 'completed',
      inventory({objects: [{id: component}], count: 1, truncated: false}, extra));
    const repaired = () => verified({geometryVerification: { ...geometryVerification, beforeObjectCount: 1,
      addedCount: 0, changedCount: 1, afterObjectCount: 1 }});
    it('uses a complete list, then requires a fresh bound count after a filtered post-edit read', () => {
      const first = failed(), before = [first, page()];
      expect(guard(before, edit(), scope).allow).toBe(true);
      expect(pendingRhinoModelRepair(turn(before, scope))?.instruction).toContain('查询实际接口');
      expect(guard(before, call(python, JSON.parse(first.argumentsJson)), scope).allow).toBe(false);
      const after = [...before, repaired(), page({layer: 'Housing'})];
      expect(dshRhinoTerminalRecoveryIssue(turn(after, scope))).toBeUndefined();
      expect(pendingRhinoModelRepair(turn(after, scope))?.nextTools).toEqual([context]);
      expect(pendingRhinoModelRepair(turn(after, scope))?.failedCallId)
        .not.toBe(pendingRhinoModelRepair(turn(after.slice(0, -1), scope))?.failedCallId);
      expect(hasVerifiedRhinoScriptRepair(turn(after, scope), first.id)).toBe(false);
      expect(guard(after, edit(), scope).allow).toBe(false);
      expect(hasVerifiedRhinoScriptRepair(turn([...after, checked()], scope), first.id)).toBe(true);
      expect(hasVerifiedRhinoScriptRepair(turn([...after, checked(2)], scope), first.id)).toBe(false);
    });
    it('keeps a verified recovery available across filtered pages without restarting it', () => {
      const old = { ...failed(), messageId: 'previous' };
      const before = [old, failed(), page({includeLocked: false}), page({offset: 1})];
      const step = pendingRhinoModelRepair(turn(before, scope));
      expect(step).toMatchObject({automatic: true, nextTools: [python]});
      expect(step?.failedCallId).toBe(pendingRhinoModelRepair(turn(before.slice(0, 2), scope))?.failedCallId);
      expect(step?.failedCallId).toBe(pendingRhinoModelRepair(turn(before.slice(0, 3), scope))?.failedCallId);
      const info = getDshRhinoReceiptAdvice(turn(before, scope), before[3]);
      expect(info?.nextTools).toContain(python);
      expect(guard(before, edit(), scope).allow).toBe(true);
      expect(guard([...before, checked()], edit(), scope).allow).toBe(true);
      expect(guard([...before, checked()], edit(), {...scope, fullAccess: false}).allow).toBe(false);
      expect(guard([...before, checked()], edit(), {...scope, userText: '只检查，不要修改模型。'}).allow).toBe(false);
    });
    it('does not let a later context hide invalid or stale inspection evidence', () => {
      for (const bad of [{cancelled: true}, {outcomeUnknown: true}, {officialTargetMismatch: true}, {resultOmitted: true},
        {inspectionFailed: true}, {officialMcp: false}, {officialTarget: {...target, processToken: '638000000000000001'}},
        {content: JSON.stringify({payload: {isError: true, truncated: true}})}]) {
        const before = [failed(), page({layer: 'Assembly'}, bad), checked()];
        expect(guard(before, edit(), scope).allow, JSON.stringify(bad)).toBe(false);
      }
      const partial = page({layer: 'Assembly'});
      expect(guard([failed(), partial, repaired(), checked()], edit(), scope).allow).toBe(true);
      expect(guard([failed(), checked(), checked(2)], edit(), scope).allow).toBe(false);
    });
  });
  it('offers only the last verified draft after an interrupted review, never a stale, empty or unconfirmed write', () => {
    const saved = (calls: ChatToolCall[]) => savedOfficialDraftCount(calls, modeling.conversationId, 12);
    expect(saved([verified(), failedView()])).toBe(1);
    const unchangedError = (count: number, pid: number) => call(python, {}, 'error', { error: 'script failed', geometryVerification: {
      ...geometryVerification, writeFailed: true, documentWriteWasDispatched: true, unchangedDraftTarget: { ...target, pid },
      status: 'no_geometry_change', documentChanged: false, beforeObjectCount: count, afterObjectCount: count,
      addedCount: 0, changedCount: 0, deletedCount: 0, unchangedCount: count,
    } });
    expect(saved([unchangedError(1, target.pid)])).toBeUndefined();
    expect(saved([verified(), unchangedError(1, target.pid)])).toBe(1);
    expect(saved([verified(), unchangedError(2, target.pid)])).toBeUndefined();
    expect(saved([verified(), unchangedError(1, 4567)])).toBeUndefined();
    expect(saved([verified(), image(), call(DSH_RHINO_VISUAL_REVIEW_TOOL, {}, 'error', { error: 'invalid review' })])).toBe(1);
    for (const next of [
      image({ officialTarget: { ...target, pid: 9001 } }), failedView('RHINO_NATIVE_OUTCOME_UNCONFIRMED: timeout'),
      call(python, {}, 'error', { error: 'unverified' }), verified({ checkpoint: { ...draft, readback: { verified: true, objectCount: 0 } } }),
      verified({ checkpoint: { ...draft, operationId: 'older:checkpoint' } }), verified({ officialTarget: { ...target, owned: false } }),
      verified({ geometryVerification: { ...geometryVerification, invalidCount: 1 } }),
    ]) expect(saved([verified(), next])).toBeUndefined();
  });
  it('retains the verified draft when only an optional viewport failed, without treating context as an image', () => {
    const failure = failedView();
    const context = call('rhino_native_get_context', {}, 'completed', { ...native, officialMcp: true, officialTarget: target });
    const outcome = final([context, verified(), failure, { ...context, id: 'inspect' }], modeling);
    expect(outcome).toMatchObject({canClaimCompleted: true, reason: '', nonBlockingViewportIds: [failure.id]});
    expect(outcome.reviewSummary).toContain('几何已写入');
    expect(outcome.reviewSummary).toContain('共 1 个对象');
    expect(outcome.reviewSummary).toContain('外观尚未核验');
    expect(outcome.reviewSummary).not.toContain('已导出');
  });
  it('reports an in-document edit without promising a file for a live target', () => {
    const live = verified({ officialTarget: { ...target, owned: false }, checkpoint: undefined });
    const outcome = final([live,failedView()], { ...modeling, ...options('live'), hasReferenceImage: false });
    expect(outcome.canClaimCompleted).toBe(true);
    expect(outcome.reviewSummary).toContain('外观尚未核验');
    expect(outcome.reviewSummary).not.toMatch(/草稿|保存|导出/);
  });
  it.each(['请提供预览图', '请截图', '输出透视图', '对照参考图验收', 'render the result', 'show me a preview'])(
    'does not mark required visual work complete: %s', visual => {
      const outcome = final([verified(),failedView()], { ...modeling, userText: modeling.userText + '，' + visual });
      expect(outcome.canClaimCompleted).toBe(false);
      expect(outcome.reason).toContain('几何已写入');
      expect(outcome.reason).toContain('外观尚未核验');
      expect(outcome.nonBlockingViewportIds).toBeUndefined();
    });
  it('keeps reference reviews mandatory even after a corrected capture', () => {
    const flags = options('draft');
    expect(final([verified(), failedView()], flags).reason).toContain('几何已写入');
    expect(final([verified(), failedView(), image()], flags).canClaimCompleted).toBe(false);
  });
  it('requires a new image of the same target and requested view to supersede a failure', () => {
    const flags = { ...modeling, userText: '用犀牛建模并截图，给我透视图' };
    const failure = failedView();
    for (const bad of [image({ viewportImageCount: 0 }), image({ reusedCompletedReceipt: true }), image({documentId: 29}),
      image({ officialTarget: { ...target, pid: 77 } }), image({}, 'top'), image({ resultOmitted: true })]) {
      expect(final([verified(), failure, bad], flags).canClaimCompleted).toBe(false);
    }
    const outcome = final([verified(), failure, image()], flags);
    expect(outcome).toMatchObject({ canClaimCompleted: true, nonBlockingViewportIds: [failure.id] });
    expect(outcome.reviewSummary).toBeUndefined();
    expect(final([verified(), failure, image(), verified()], flags).canClaimCompleted).toBe(false);
  });
  it('never uses a stale or unverifiable write, a missing checkpoint, or a failed non-viewport tool as an optional image', () => {
    for (const broken of [{ checkpoint: undefined }, { checkpoint: {...draft, outcome: 'unknown'} }, { reusedCompletedReceipt: true },
      { checkpoint: {...draft, target: {...target, documentId: 721}} }, { checkpoint: {...draft, operationId: 'old:checkpoint'} },
      { checkpoint: {...draft, readback: { verified: true, objectCount: 2 } } }, { officialTarget: { ...target, owned: false } },
      { geometryVerification: {...geometryVerification, writeFailed: true} }]) {
      expect(final([verified(), verified(broken), failedView()], modeling).canClaimCompleted).toBe(false);
    }
    expect(final([{ ...verified(), messageId: 'older' }, failedView()], modeling).canClaimCompleted).toBe(false);
    expect(final([verified(), failedView('RHINO_NATIVE_OUTCOME_UNCONFIRMED: unknown')], modeling).canClaimCompleted).toBe(false);
    const failedContext = call('rhino_native_get_context', {}, 'error', {error: 'get_context rejected'});
    expect(final([verified(), failedView(), failedContext], modeling).reason).toContain('get_context rejected');
    const changed = call('rhino_native_get_context', {}, 'completed', { ...native, officialMcp: true, officialTarget: { ...target, pid: 9 } });
    expect(final([verified(), failedView(), changed], modeling).canClaimCompleted).toBe(false);
    expect(final([verified(), { ...failedView(), status: 'cancelled' }], modeling).canClaimCompleted).toBe(false);
    expect(final([verified(), failedView(), image({reusedCompletedReceipt: true})], modeling).canClaimCompleted).toBe(false);
    expect(final([verified(), failedView('RHINO_VIEWPORT_RETRY_EXHAUSTED')], modeling).reviewSummary).toContain('外观尚未核验');
  });
  it('accepts changed viewport parameters after failed reads but never treats an uncertain target as available', () => {
    const failure = failedView();
    const advice = getDshRhinoReceiptAdvice(turn([failure], modeling),failure);
    expect(advice?.nextTools).toEqual([viewport]);
    expect(advice?.instruction).toContain('不要重新建模');
    const retry = call(viewport, {view: 'perspective'});
    expect(guard([failure], retry, modeling).allow).toBe(true);
    expect(guard([failure], call(viewport, JSON.parse(failure.argumentsJson)), modeling).allow).toBe(false);
    const exhausted = failedView('RHINO_VIEWPORT_RETRY_EXHAUSTED');
    for (const prior of [[exhausted], [failure, failedView()]]) {
      expect(guard(prior, retry, modeling).allow).toBe(true);
      expect(guard(prior, call(viewport, JSON.parse(failure.argumentsJson)), modeling).allow).toBe(false);
      expect(getDshRhinoReceiptAdvice(turn(prior, modeling),prior[prior.length - 1])?.nextTools).toEqual([viewport]);
    }
    expect(guard([failedView('RHINO_NATIVE_OUTCOME_UNCONFIRMED: timeout')], retry, modeling).allow).toBe(false);
  });
  const assess = (prior: ChatToolCall[], image: ChatToolCall, flags: Partial<DshRhinoTurn>, refine = false) => {
    const candidate = call(DSH_RHINO_VISUAL_REVIEW_TOOL, refine
      ? { status: 'needs_improvement', issues: ['Missing grip'], correctionPlan: 'Add grip' }
      : { status: 'complete', issues: [] });
    const bound = turn([...prior, candidate], flags);
    return acceptDshRhinoVisualReview(bound, candidate, { round: 3, roundCallIds: [candidate.id],
      delivery: { conversationId: bound.conversationId, messageId, providerRound: 3, viewportRound: 2,
        viewportCallId: image.id, referenceImagesDelivered: true, viewportImagesDelivered: 1 } });
  };
  const preflight = (script: string) => call(python, { script }, 'error', {
    kind: 'rhino_native_script_preflight', toolName: python, correctionTool: python,
    dispatched: false, documentChanged: false, scriptExecuted: false, error: 'invalid API',
  });
  it('renews local correction attempts after verified writes, retaining review and replay guards', () => {
    const flags = { ...modeling, hasReferenceImage: true };
    const first = preflight('oldApi()'), built = verified(), front = image();
    const prior = [first, built, front];
    const firstReview = assess(prior, front, flags, true);
    if (!firstReview.accepted) throw Error(firstReview.reason);
    const changed = { ...verified(), argumentsJson: JSON.stringify({script:'refine()'}) };
    const top = image({}, 'top');
    const revised = [...prior, firstReview.call, changed, top];
    const nextReview = assess(revised, top, flags, true);
    if (!nextReview.accepted) throw Error(nextReview.reason);
    const checked = { ...flags, referenceReview: nextReview.referenceReview };
    const next = preflight('wrongScale()');
    const calls = [...revised, nextReview.call, next];
    expect(getDshRhinoReceiptAdvice(turn(calls, checked), next)?.nextTools).toEqual([python]);
    expect(pendingRhinoModelRepair(turn(calls, checked))).toMatchObject({ automatic:true, failedCallId:next.id });
    expect(guard(calls, edit(), checked).allow).toBe(true);
    expect(guard(calls, edit(), flags).allow).toBe(false);
    for (const script of ['oldApi( )', 'wrongScale()', 'refine()', 'build()'])
      expect(guard(calls, call(python, { script }), checked).allow).toBe(false);
    const last = preflight('secondScale()');
    expect(guard([...calls, last], edit(), checked).allow).toBe(true);
    expect(guard([...calls, last, preflight('thirdScale()')], edit(), checked).allow).toBe(true);
  });
  it('allows inspection but never lets a local rejection mask an ambiguous save or unrelated draft', () => {
    const first = preflight('oldApi()'), last = preflight('wrongScale()');
    expect(guard([first, image(), last], edit(), modeling).allow).toBe(true);
    for (const between of [verified({ reusedCompletedReceipt:true }), verified({ outcomeUnknown:true }),
      verified({ checkpoint:{ ...draft, outcome:'unknown' } }), verified({ officialTarget:{ ...target, pid:4444 } }),
      verified({ documentId:13 }), verified({ geometryVerification:{ ...geometryVerification, status:'no_geometry_change', documentChanged:false } })]) {
      const prior = [first, between, last];
      expect(getDshRhinoReceiptAdvice(turn(prior, modeling), last)?.nextTools).toEqual([]);
      expect(pendingRhinoModelRepair(turn(prior, modeling))).toBeUndefined();
      expect(guard(prior, edit(), modeling).allow).toBe(false);
    }
  });
  it('keeps a completed draft review after undispatched script guards before and after the bound image', () => {
    const flags = { ...modeling, hasReferenceImage: true };
    const first = verified(), front = image();
    const initial = assess([first, front], front, flags, true);
    if (!initial.accepted) throw Error(initial.reason);
    const revised = { ...verified(), argumentsJson: JSON.stringify({script:'refine()'}) };
    const before = [first, front, initial.call, revised];
    const inspect = () => call(python, { script:'print(mesh.Vertices.Count)' });
    const denied = guard(before, inspect(), { ...flags, referenceReview:initial.referenceReview });
    if (denied.allow) throw Error('must still require a review');
    const early = { ...inspect(), status:'error' as const, resultJson:JSON.stringify(denied.receipt) };
    const view = image();
    const prior = [...before, early, view];
    const review = assess(prior, view, flags);
    if (!review.accepted) throw Error(review.reason);
    const checked = { ...flags, referenceReview:review.referenceReview };
    const after = [...prior, review.call, image({}, 'top')];
    const skipped = guard(after, inspect(), checked);
    if (skipped.allow) throw Error('must not execute another write');
    expect(skipped.reason).toContain('已通过');
    const late = { ...inspect(), status:'error' as const, resultJson:JSON.stringify(skipped.receipt) };
    expect(final([...after, late], checked).canClaimCompleted).toBe(true);
    const legacy = { ...late, resultJson:JSON.stringify({ kind:'dsh_rhino_guard', dispatched:false, error:denied.reason }) };
    expect(final([...after, legacy], checked).canClaimCompleted).toBe(true);
    for (const extra of [{ dispatched:true }, { outcomeUnknown:true }, { error:'different error' }, { reviewGuardRevision:first.id }]) {
      const uncertain = { ...late, resultJson:JSON.stringify({ ...skipped.receipt, ...extra }) };
      expect(final([...after, uncertain], checked).canClaimCompleted).toBe(false);
    }
    expect(final([...after, late, verified()], checked).canClaimCompleted).toBe(false);
    expect(final([...after, late], { ...checked, referenceReview:initial.referenceReview }).canClaimCompleted).toBe(false);
    const wrongView = { ...image({ officialTarget:{ ...target, pid:4444 } }), id:view.id };
    expect(final([...after.map(c => c === view ? wrongView : c), late], checked).canClaimCompleted).toBe(false);
  });
  it('accepts a different camera only after reviewing the new capture when the user did not specify a view', () => {
    const flags = { ...options('draft'), userText: '用 Rhino 根据两张参考图建模剃须刀' };
    const failure = failedView(), top = image({}, 'top');
    const prior = [verified(), failure, top];
    expect(final(prior, flags).canClaimCompleted).toBe(false);
    const review = assess(prior, top, flags);
    if (!review.accepted) throw Error(review.reason);
    const checked = { ...flags, referenceReview: review.referenceReview };
    expect(final([...prior, review.call], checked)).toMatchObject({ canClaimCompleted: true, nonBlockingViewportIds: [failure.id] });
    expect(final([...prior, review.call], { ...checked, userText: flags.userText + '，用透视图复核' }).canClaimCompleted).toBe(false);
  });
  it('requires both requested cameras after the final write and recovers a premature reference pass', () => {
    const flags = { ...options('draft'), userText: '用 Rhino 按参考图建模一盏灯。用透视图和侧视图对照原图验收。' };
    const first = verified(), perspective = image(), side = image({}, 'right');
    const prior = [first, perspective];
    const advice = getDshRhinoReceiptAdvice(turn(prior, flags), perspective);
    expect(advice?.instruction).toContain('侧视图');
    expect(advice?.nextTools).toContain(viewport);
    const early = assess(prior, perspective, flags);
    if (early.accepted) throw Error('early reference pass');
    expect(early.reason).toContain('侧视图');
    const rejected = call(DSH_RHINO_VISUAL_REVIEW_TOOL, {}, 'error', early.receipt);
    expect(pendingOfficialRhinoReview(turn([...prior, rejected], flags))?.nextTools).toEqual([viewport]);
    const ready = [...prior, rejected, side];
    const valid = assess(ready, side, flags);
    if (!valid.accepted) throw Error(valid.reason);
    const completed = [...ready, valid.call];
    const checked = { ...flags, referenceReview: valid.referenceReview };
    expect(final(completed, checked).canClaimCompleted).toBe(true);
    expect(final([...completed, verified(), image()], checked).canClaimCompleted).toBe(false);
    expect(assess([first, side, verified(), perspective], perspective, flags).accepted).toBe(false);
  });
  it('continues to review after a corrected foreground calculation and a verified native write', () => {
    const flags = { ...options('draft'), fullAccess: true, userText: '用 Rhino 根据参考图建模，交付 3DM。' };
    const receipt = { source: 'dsh-native', nativeTool: 'run_command', kind: 'foreground', cwd: 'work', exitCode: 0 };
    const failed = (extra = {}) => call('run_command', { command: 'a' }, 'error', { ...receipt, exitCode: 1, ...extra });
    const ok = call('run_command', { command: 'b' }, 'completed', receipt);
    const first = failed(), build = verified();
    const run = turn([first, ok, build], flags);
    expect(completedDraftWorkspaceStep(ok)).toBe(true);
    expect(hasReplacedDraftCalculation(run, first)).toBe(true);
    expect(pendingOfficialRhinoReview(run)?.nextTools).toEqual([viewport]);
    for (const bad of [{ timedOut: true }, { outcomeUnknown: true }, { cancelled: true }, { sandbox: { denied: true } },
      { executionConfirmedStopped: false }, { cwd: 'elsewhere' }, { pending: true }]) {
      expect(pendingOfficialRhinoReview(turn([failed(bad), ok, build], flags))).toBeUndefined();
    }
    expect(hasReplacedDraftCalculation({ ...run, fullAccess: false }, first)).toBe(false);
    expect(hasReplacedDraftCalculation({ ...run, officialDocumentId: 55 }, first)).toBe(false);
    expect(hasReplacedDraftCalculation(turn([first, ok], flags), first)).toBe(false);
    expect(hasReplacedDraftCalculation(turn([first, build, ok], flags), first)).toBe(false);
    expect(pendingOfficialRhinoReview(turn([first, build], flags))).toBeUndefined();
  });
  it('prompts only for missing views and still permits a correction after the read-only review', () => {
    const flags = { ...options('draft'), userText: '用 Rhino 根据参考图建模。检查正视图和俯视图。' };
    const build = verified(), front = image({}, 'front'), top = image({}, 'top');
    const initial = pendingOfficialRhinoReview(turn([build], flags));
    expect(initial?.instruction).toContain('正视图');
    const reminder = call('finish_task', {}, 'error', { kind: 'awaiting_rhino_model_repair', repairFor: initial?.failedCallId });
    expect(pendingOfficialRhinoReview(turn([build, reminder], flags))).toBeUndefined();
    const after = [build, reminder, front];
    expect(getDshRhinoReceiptAdvice(turn(after, flags), front)?.nextTools).toEqual([viewport]);
    const next = pendingOfficialRhinoReview(turn(after, flags), front.id);
    expect(next?.nextTools).toEqual([viewport]);
    expect(next?.instruction).toContain('俯视图');
    expect(next?.instruction).not.toContain('正视图');
    expect(next?.failedCallId).not.toBe(initial?.failedCallId);
    const ready = [...after, top];
    expect(pendingOfficialRhinoReview(turn(ready, flags), top.id)?.nextTools).toEqual([DSH_RHINO_VISUAL_REVIEW_TOOL]);
    expect(guard(ready, edit(), flags).allow).toBe(false);
    const review = assess(ready, top, flags, true);
    if (!review.accepted) throw Error(review.reason);
    expect(guard([...ready, review.call], edit(), { ...flags, referenceReview: review.referenceReview }).allow).toBe(true);
  });
  it('clears only resolved camera failures before asking for remaining views', () => {
    const flags = { ...options('draft'), userText: '用 Rhino 建模。用透视图和侧视图复核。' };
    const build = verified(), failure = failedView();
    expect(pendingOfficialRhinoReview(turn([build, failure], flags))).toBeUndefined();
    const resumed = [build, failure, image()];
    expect(pendingOfficialRhinoReview(turn(resumed, flags))?.instruction).toContain('侧视图');
    const leftFailure = call(viewport, { view: 'left' }, 'error', { error: 'invalid framing' });
    const right = image({}, 'right');
    const ready = [...resumed, leftFailure, right];
    expect(pendingOfficialRhinoReview(turn(ready, flags), right.id)?.nextTools).toEqual([DSH_RHINO_VISUAL_REVIEW_TOOL]);
    expect(pendingOfficialRhinoReview(turn(ready, { ...flags, userText: '用 Rhino 建模后请给我左视图' }))).toBeUndefined();
  });
  it.each([
    '按提供的正视图和侧视图生成模型', '用 Rhino 建模，不需要看俯视图', '请展示模型，不要截图',
    '请用 Rhino 建模，不要再给我三视图', '请用 Rhino 建模，无需输出正视图，俯视图，侧视图',
    '只讨论如何生成三视图', '正视图，侧视图，俯视图有什么区别', '如何提供正视图，侧视图，俯视图',
    'Build a Rhino part using the provided side view.', '建模即可\n\n[Rhino 只读上下文]\n请给我透视图',
  ])('does not impose camera checks from a source drawing, negation or scene context (%s)', userText => {
    const flags = { ...modeling, userText };
    expect(final([verified()], flags).canClaimCompleted).toBe(true);
    expect(pendingOfficialRhinoReview(turn([verified()], flags))).toBeUndefined();
  });
  it.each(['请提供正视图，俯视图，侧视图', '用正视图，俯视图，侧视图检查', '请给我三视图'])(
    'requires front, top and one supported side capture without a source drawing (%s)', instruction => {
      const flags = { ...modeling, userText: '用 Rhino 建模后' + instruction };
      const build = verified(), front = image({}, 'front'), top = image({}, 'top');
      const pending = pendingOfficialRhinoReview(turn([build, front, top], flags));
      expect(pending?.nextTools).toEqual([viewport]);
      expect(pending?.instruction).toContain('view=right 或 left');
      expect(final([build, front, top, image()], flags).canClaimCompleted).toBe(false);
      for (const side of ['left', 'right']) {
        expect(final([build, front, top, image({}, side)], flags).canClaimCompleted).toBe(true);
      }
    },
  );
  it('keeps a specific side requirement and does not add negated views in comma lists', () => {
    const flags = { ...modeling, userText: '请用 Rhino 建模后输出正视图，右视图，不要俯视图' };
    const calls = [verified(), image({}, 'front')];
    expect(final([...calls, image({}, 'left')], flags).canClaimCompleted).toBe(false);
    expect(final([...calls, image({}, 'right')], flags).canClaimCompleted).toBe(true);
  });
  it('requires requested views without references and only counts fresh same-process image receipts', () => {
    const flags = { ...modeling, userText: 'Build a Rhino model and show perspective and side views.' };
    const build = verified(), perspective = image();
    expect(final([build], flags).canClaimCompleted).toBe(false);
    expect(pendingOfficialRhinoReview(turn([build, perspective], flags))?.nextTools).toEqual([viewport]);
    for (const wrong of [image({}, 'top'), image({ officialTarget: { ...target, port: 10112 } }, 'right'),
      image({ viewportImageCount: 0 }, 'left'), image({ reusedCompletedReceipt: true }, 'left'),
      image({ content: JSON.stringify({ metadata: { viewport: { name: 'Perspective' } } }) }, 'left')]) {
      expect(final([build, perspective, wrong], flags).canClaimCompleted).toBe(false);
    }
    const valid = [build, perspective, image({ content: JSON.stringify({ metadata: { viewport: { name: 'Left' } } }) }, 'active')];
    expect(final(valid, flags).canClaimCompleted).toBe(true);
    expect(pendingOfficialRhinoReview(turn(valid, flags))).toBeUndefined();
    expect(final(valid, { ...flags, userText: '用 Rhino 建模然后输出右视图' }).canClaimCompleted).toBe(false);
  });
  it('allows the requested edit of a reopened full-access draft after context inspection but still requires final review', () => {
    const flags = { ...options('draft'), resumedRevisionId: 'reopened', fullAccess: true,
      userText: '继续修改 Rhino 9 独立草稿里的剃须刀，改好后再对照参考图检查' };
    const read = call('rhino_native_get_context', {}, 'completed', {
      ...native, officialMcp: true, officialTarget: target, content: JSON.stringify({payload: {document: {objectCount: 33}}}),
    });
    expect(guard([], edit(), flags).allow).toBe(false);
    expect(guard([read], edit(), flags).allow).toBe(true);
    expect(final([read, verified()], flags).canClaimCompleted).toBe(false);
    expect(guard([read], edit(), { ...flags, fullAccess: false }).allow).toBe(false);
    expect(guard([read], edit(), { ...flags, officialDocumentId: 18 }).allow).toBe(false);
    expect(guard([read], edit(), { ...flags, ...options('live') }).allow).toBe(false);
    expect(guard([read], edit(), { ...flags, userText: '仅核对当前模型，不要修改' }).allow).toBe(false);
  });
  describe('review and hand off an unchanged draft', () => {
    const userText = '继续用 Rhino 9 官方 MCP 验收本会话的原独立草稿。上轮已加入的部件不要重复建，先用完整对象清单核对原稿（含隐藏、锁定对象），保留归档图层。'
      + '用渲染透视图和侧视图对照原来的两张参考图检查。无需再加新造型，按当前实际状态交付可编辑、分层的 3DM，说明已完成和未通过的部分。不改动其他文档。';
    const scope = { ...options('draft'), userText, resumedRevisionId: 'reopened', fullAccess: true };
    const list = call('rhino_native_list_objects', {limit:200,includeHidden:true,includeLocked:true}, 'completed', {
      ...native, officialMcp:true, officialTarget:target, content:JSON.stringify({payload:{objects:[{id:component}],count:1,truncated:false}}),
    });
    const blockedScript = () => {
      const probe = call(python, {script:'print(doc.Objects.Count)'});
      const rejection = guard([list], probe, scope);
      if (rejection.allow) throw Error('Script should be withheld');
      return {...probe, status:'error' as const, resultJson:JSON.stringify(rejection.receipt)};
    };
    it('separates file properties from requested edits and withholds arbitrary scripts', () => {
      for (const text of [userText, '复核，按现状导出模型', '对照参考图，以当前版本交付。', 'Review and export the model as-is.'])
        expect(requestsRhinoAsIsDelivery(text), text).toBe(true);
      for (const text of ['先修改模型，按现状导出', '按现状交付并补齐孔位', '不按现状交付', '不要按现状交付', '只复核，导出 3DM', '按原样导出后移动支架', '按现状交付并改个颜色'])
        expect(requestsRhinoAsIsDelivery(text), text).toBe(false);
      const tools = [python, viewport, 'rhino_native_list_objects', DSH_RHINO_VISUAL_REVIEW_TOOL].map(name => ({function:{name}}));
      const guidance = buildDshRhinoProductGuidance(scope, tools);
      expect(guidance.tools).toEqual(tools.slice(1));
      expect(guard([list], edit(), scope).allow).toBe(false);
    });
    it('only marks a passed, unchanged draft after the bound review and never treats an unknown operation as a denial', () => {
      const denied = blockedScript(), front = image(), side = image({}, 'left');
      const before = [list, denied, front, side];
      const review = assess(before, side, scope);
      if (!review.accepted) throw Error(review.reason);
      const checked = {...scope, referenceReview:review.referenceReview};
      expect(final([...before, review.call], checked)).toMatchObject({canClaimCompleted:true, reviewedExistingDraft:true,
        reviewSummary:expect.stringContaining('外观验收通过')});
      const unknown = {...denied, resultJson:JSON.stringify({...JSON.parse(denied.resultJson!), outcomeUnknown:true})};
      expect(final([list, unknown, front, side, review.call], checked).canClaimCompleted).toBe(false);
    });
    it.each([false,true])('uses the later viewport review for a rejected script, including historical receipts (legacy=%s)', legacy => {
      const denied = blockedScript(), front = image(), side = image({}, 'right');
      if (legacy) denied.resultJson = JSON.stringify({kind:'dsh_rhino_guard',dispatched:false,
        error:'当前几何版本尚未通过参考图外观验收，需要该版本的新视口图像及对应的只读评审。'});
      const before = [list, denied, front, side];
      const review = assess(before, side, scope, true);
      if (!review.accepted) throw Error(review.reason);
      expect(review.correction).toBeUndefined();
      const calls = [...before, review.call], checked = {...scope, referenceReview:review.referenceReview};
      expect(isSupersededRhinoReviewRejection(turn(calls, checked), denied)).toBe(true);
      expect(guard(calls, edit(), checked).allow).toBe(false);
      expect(pendingRhinoModelRepair(turn(calls, checked))).toBeUndefined();
      const outcome = final(calls, checked);
      expect(outcome).toMatchObject({canClaimCompleted:true, reviewedExistingDraft:true, reason:''});
      expect(outcome.reviewSummary).toContain('Missing grip');
      expect(outcome.reviewSummary).toContain('外观验收未通过');
      expect(outcome.reviewSummary).not.toMatch(/需要该版本的新视口|已导出|已交付/);
      for (const invalid of [before, [denied, side, review.call], [front, side, denied, review.call],
        [list, denied, front, verified(), side, review.call],
        [list, denied, image({officialTarget:{...target,pid:9999}}), side, review.call],
        [{...denied, resultJson: JSON.stringify({...JSON.parse(denied.resultJson!), dispatched:true})}, front, side, review.call]]) {
        expect(final(invalid, checked).canClaimCompleted).toBe(false);
      }
      expect(final(calls, {...checked, resumedRevisionId:'other'}).canClaimCompleted).toBe(false);
    });
    it('does not pass an unfinished modeling request or ask for another capture after a valid review', () => {
      const view = image(), flags = {...options('draft'),userText:'修改模型以后对照参考图验收'};
      const before = [verified(), view];
      const review = assess(before, view, flags, true);
      if (!review.accepted) throw Error(review.reason);
      const outcome = final([...before,review.call], {...flags, referenceReview:review.referenceReview});
      expect(outcome.canClaimCompleted).toBe(false);
      expect(outcome.reason).toContain('Missing grip');
      expect(outcome.reason).not.toContain('需要该版本的新视口');
    });
  });
  it.each(modes)('reviews the actual bound document after reopening %s', mode => {
    const flags = { ...options(mode), resumedRevisionId: 'reopened' };
    expect(guard([], edit(), flags).allow).toBe(false);
    for (const wrong of [captured(0), captured(13)]) {
      expect(assess([wrong], wrong, flags).accepted).toBe(false);
      expect(getDshRhinoReceiptAdvice(turn([wrong], flags), wrong)?.nextTools).toEqual([viewport]);
    }
    const image = captured();
    const review = assess([image], image, flags, true);
    if (!review.accepted) throw Error(review.reason);
    expect(review.referenceReview.writeId).toBe('reopened');
    const checked = { ...flags, referenceReview: review.referenceReview };
    expect(guard([image,review.call], edit(), checked).allow).toBe(true);
    expect(guard([image,review.call], edit(), { ...checked, userText: '仅复核，不要修改模型' }).allow).toBe(false);
    expect(final([image,review.call,built('add_detail()', mode === 'draft')], checked).canClaimCompleted).toBe(false);
  });
  it('allows a staged draft with intermediate views and requires reviewing the last write', () => {
    const flags = options('draft');
    const first = built('base()'), view = captured(), second = built('grip()');
    expect(getDshRhinoReceiptAdvice(turn([first], flags), first)?.nextTools).toEqual([python, viewport]);
    expect(getDshRhinoReceiptAdvice(turn([first,view], flags), view)?.nextTools).toContain(python);
    expect(guard([first,view], edit(), flags).allow).toBe(true);
    expect(guard([first,view], call(python, { script: 'base()' }), flags).allow).toBe(false);
    const stages = [first,view,second];
    expect(final(stages, flags).canClaimCompleted).toBe(false);
    expect(assess(stages, view, flags).accepted).toBe(false);
    const latest = captured();
    const review = assess([...stages,latest], latest, flags);
    if (!review.accepted) throw Error(review.reason);
    const checked = { ...flags, referenceReview: review.referenceReview };
    expect(review.referenceReview.writeId).toBe(second.id);
    expect(final([...stages,latest,review.call], checked).canClaimCompleted).toBe(true);
    expect(guard([...stages,latest,review.call], edit(), checked).allow).toBe(false);
    const improve = assess([...stages,latest], latest, flags, true);
    if (!improve.accepted) throw Error(improve.reason);
    expect(guard([...stages,latest,improve.call,built('fix()')], edit(),
      { ...flags, referenceReview: improve.referenceReview }).allow).toBe(false);
  });
  it('keeps the initial assembly exception scoped to verified new editable drafts', () => {
    const flags = options('draft'), first = built('base()');
    expect(guard([built('base()', false)], edit(), options('live')).allow).toBe(false);
    expect(guard([built('base()', false)], edit(), flags).allow).toBe(false);
    expect(guard([first], edit(), { ...flags, officialDocumentId: 13 }).allow).toBe(false);
    expect(guard([first], edit(), { ...flags, canRefine: false }).allow).toBe(false);
    expect(guard([first], edit(), { ...flags, userText: '只复核，不修改模型' }).allow).toBe(false);
    expect(guard([first], edit(), { ...flags, resumedRevisionId: 'saved' }).allow).toBe(false);
    const unknown = call(python, { script: 'change()' }, 'error', { error: 'RHINO_NATIVE_OUTCOME_UNCONFIRMED: unknown' });
    expect(guard([first,unknown], edit(), flags).allow).toBe(false);
  });
});

describe('native GH and reference acceptance', () => {
  it('requires the selected GH2 outputs after the last write and invalidates an older pass', () => {
    const built = builtGraph();
    expect(final([built]).canClaimCompleted).toBe(false);
    expect(final([built,audit()]).canClaimCompleted).toBe(true);
    expect(guard([built],call('generate_image')).allow).toBe(false);
    for (const check of [audit({...good,issues:[{code:'preview_cache_empty'}]}),audit({...good,outputs:[]}),audit(good,{...plan,geometryOutputIds:[doc]})]) {
      expect(final([built,check]).canClaimCompleted).toBe(false);
    }
    expect(final([built,audit(),builtGraph()]).canClaimCompleted).toBe(false);
    expect(final([built,audit(),call(GH2_VERIFY_MODEL_TOOL,plan,'error')]).canClaimCompleted).toBe(false);
    const stale = audit();
    stale.resultJson = JSON.stringify({...JSON.parse(stale.resultJson!),reusedCompletedReceipt:true});
    expect(final([built,audit(),stale]).canClaimCompleted).toBe(false);
    expect(final([audit({...good,status:'needs_attention',issues:[null]})],{userText:'Inspect the graph.'}).canClaimCompleted).toBe(false);
    expect(final([call(read,{},'completed',native)],{userText:'Inspect the graph.'})).toMatchObject({applies:false});
  });
  it('limits a failed GH2 audit to its diagnosed conversion and a subsequent solve', () => {
    const bad = audit({...good,status:'needs_attention',issues:[{code:'python_output_not_marshaled'}]});
    const prior = [builtGraph(),bad], args = {...plan,expectedDocumentId:doc};
    expect(guard(prior,call(GH2_REPAIR_OUTPUTS_TOOL,args)).allow).toBe(true);
    expect(guard(prior,call(GH2_REPAIR_OUTPUTS_TOOL,{...args,expectedDocumentId:component})).allow).toBe(false);
    expect(guard(prior,call(graph)).allow).toBe(false);
    const repaired = call(GH2_REPAIR_OUTPUTS_TOOL,args,'completed',native);
    expect(guard([...prior,repaired],call('rhino_native_g2_solve_canvas')).allow).toBe(true);
    expect(final([...prior,repaired]).canClaimCompleted).toBe(false);
    expect(final([...prior,repaired,audit()]).canClaimCompleted).toBe(false);
    expect(final([...prior,repaired,call('rhino_native_g2_solve_canvas',{},'completed',native),audit()]).canClaimCompleted).toBe(true);
  });
  it('requires fresh GH1 component evidence and rejects an older document or an unrelated component', () => {
    const changed = call(python,{script:'component.Code = text'},'completed',{...native,
      ghVerification:{version:1,grasshopperCodeChanged:true,components:[{componentId:component}]}});
    const confirm = (id: string, documentId = 12) => call(VERIFY_GH_TOOL,{componentIds:[id]},'completed',{...native,documentId,
      ghVerification:{version:1,documentWrites:false,status:'passed',components:[{componentId:id,status:'passed',phase:'Computed',
        errors:[],guard:{status:'passed'},geometry:[{valid:true,solid:true,orientation:'Outward'}]}]}});
    expect(final([changed]).canClaimCompleted).toBe(false);
    expect(final([changed,confirm(component)]).canClaimCompleted).toBe(true);
    expect(final([changed,confirm(output)]).canClaimCompleted).toBe(false);
    expect(final([changed,confirm(component,13)]).canClaimCompleted).toBe(false);
    expect(final([changed,confirm(component),written()]).canClaimCompleted).toBe(false);
  });
  it('keeps structured solver diagnostics even when the transport marked the call completed', () => {
    const solve = call('rhino_native_g1_solve_graph',{},'completed',{source:'rhino',content:JSON.stringify({
      solved:false,statuses:[{name:'IronPython 2 Script',messages:[{level:'Error',text:'Guid has no X'}]}],
    })});
    expect(final([solve])).toMatchObject({canClaimCompleted:false,reason:expect.stringContaining('Guid has no X')});
    expect(guard([solve],call(graph)).allow).toBe(false);
  });
  it('requires a fresh bound graph read before one edit and one corrective solve', () => {
    const solve = 'rhino_native_g1_solve_graph', graphRead = 'rhino_native_g1_get_canvas_graph';
    const failed = call(solve, {}, 'error', { documentId: 12, statuses: [{ name: 'Curve', messages: ['Invalid loop'] }] });
    const snapshot = (documentId: number, result = { objects: [{ id: component }], wires: [] }) =>
      call(graphRead, {}, 'completed', { ...native, documentId, content: JSON.stringify(result) });
    const edit = (status: ChatToolCall['status'] = 'pending') =>
      call('rhino_native_g1_apply_graph', { operations: [{ op: 'update', id: component }] }, status, native);
    expect(guard([failed, snapshot(13)], edit()).allow).toBe(false);
    expect(guard([failed, snapshot(12)], call(solve)).allow).toBe(false);
    expect(guard([failed, snapshot(12)], edit()).allow).toBe(true);
    const repaired = [failed, snapshot(12), edit('completed')];
    expect(guard(repaired, edit()).allow).toBe(false);
    expect(guard(repaired, call(solve)).allow).toBe(true);
    const solved = [...repaired, call(solve, {}, 'completed', { ...native, solved: true })];
    expect(final(solved).canClaimCompleted).toBe(false);
    expect(guard(solved, call(solve)).allow).toBe(false);
    expect(final([...solved, snapshot(12)]).canClaimCompleted).toBe(true);
  });
  it('requires an image after the current revision and a host-bound assessment after the image', () => {
    const built = written(), ok = verdict(built.id), fail = verdict(built.id,['握把偏粗']), view = shot();
    const binding = { writeId:built.id, viewportCallId:view.id, assessmentCallId:ok.id };
    const ref = {hasReferenceImage:true, referenceReview:binding};
    for (const calls of [[built], [view,built,ok], [built,shot(''),ok], [built,ok,view], [built,view,verdict('old')], [built,view,fail,ok]]) {
      expect(final(calls,ref).canClaimCompleted).toBe(false);
    }
    expect(final([built,view,ok],ref).canClaimCompleted).toBe(true);
    expect(final([built,view,ok],{hasReferenceImage:true}).canClaimCompleted).toBe(false);
    for (const key of ['writeId','viewportCallId','assessmentCallId']) {
      expect(final([built,view,ok],{...ref,referenceReview:{...binding,[key]:'foreign'}}).canClaimCompleted).toBe(false);
    }
    expect(guard([built,view],call(quality),ref).allow).toBe(false);
    expect(guard([built,view],call(python,{script:'different()'}),ref).allow).toBe(false);
    expect(guard([built,view,fail],call(python,{script:'different()'}),{...ref,referenceReview:{...binding,assessmentCallId:fail.id}}).allow).toBe(true);
    expect(final([built,view,ok,written()],ref).canClaimCompleted).toBe(false);
  });
});

describe.each(['draft', 'live'] as const)('recovering an official %s reference review', mode => {
  const viewport = 'rhino_native_get_viewport_image';
  const flags = { conversationId: 'review-recovery-' + mode, hasReferenceImage: true, officialDocumentId: 12 };
  const target = { transport: 'official-mcp', slotId: 'one', version: '9.1', pid: 1234, processToken: '638000000000000000',
    port: 12345, documentId: 12, owned: mode === 'draft' };
  const bound = { ...native, officialTarget: target, officialMcp: true };
  const build = () => call(python, { script: 'add_body()' }, 'completed', { ...bound, geometryVerification, operationId: 'build',
    ...(target.owned && { checkpoint: { outcome: 'completed', mode, target, operationId: 'build:checkpoint',
      readback: { verified: true, objectCount: 1 } } }) });
  const capture = () => call(viewport, {}, 'completed', { ...bound, viewportImageCount: 1 });
  beforeAll(() => registerRhinoNativeTools(flags.conversationId, [python, viewport].map(name => ({
    name, transport: 'official-mcp', targetMode: mode, description: name, inputSchema: {}, readOnly: name === viewport, destructive: false,
  }))));
  afterAll(() => registerRhinoNativeTools(flags.conversationId, []));

  function submitReview(calls: ChatToolCall[], args: object, options: Partial<DshRhinoTurn> = {}) {
    const request = call(DSH_RHINO_VISUAL_REVIEW_TOOL, args);
    return acceptDshRhinoVisualReview(turn([...calls, request], { ...flags, fullAccess: true, canRefine: true, ...options }), request, {
      round: 3, roundCallIds: [request.id],
      delivery: { conversationId: flags.conversationId, messageId, providerRound: 3, viewportRound: 2,
        viewportCallId: calls[calls.length - 1].id, referenceImagesDelivered: true, viewportImagesDelivered: 1 },
    });
  }

  it('keeps the shaver revision editable after a contradictory pass and requires another verified write and review', () => {
    const original = build(), first = capture();
    const issues = ['已核实 33 个闭合实体', '面板侧面不贴合手柄', '防滑纹理偏疏'];
    const args = { status: 'complete', issues };
    const review = submitReview([original, first], args);
    if (!review.accepted) throw Error(review.reason);
    expect(JSON.parse(review.call.argumentsJson)).toEqual(args);
    expect(JSON.parse(review.call.resultJson!)).toMatchObject({
      status: 'needs_improvement', issues, reviewedWriteId: original.id, correctionPlan: expect.stringContaining('局部修改'),
    });
    expect(review.correction).toContain('面板侧面不贴合手柄');
    const before = [original, first, review.call];
    const active = { ...flags, fullAccess: true, canRefine: true, referenceReview: review.referenceReview };
    expect(final(before, active)).toMatchObject({ canClaimCompleted: false, reason: expect.stringContaining('防滑纹理偏疏') });
    expect(guard(before, call(python, { script: 'fit_panel()' }), active).allow).toBe(true);
    const pass = { status: 'complete', issues: [] };
    expect(submitReview([...before, capture()], pass, active).accepted).toBe(false);
    const fixed = { ...build(), argumentsJson: JSON.stringify({ script: 'fit_panel()' }) };
    expect(final([...before, fixed], active).canClaimCompleted).toBe(false);
    const after = [...before, fixed, capture()];
    const checked = submitReview(after, pass, active);
    if (!checked.accepted) throw Error(checked.reason);
    expect(final([...after, checked.call], { ...active, referenceReview: checked.referenceReview }).canClaimCompleted).toBe(true);
  });

  it('preserves concrete correction plans and does not invent a pass, clear blockers or broaden review-only requests', () => {
    const calls = [build(), capture()];
    const conflict = { status: 'complete', issues: ['防滑纹间距偏宽'] };
    const correctionPlan = '沿握把侧壁加密纹理';
    const review = submitReview(calls, { ...conflict, correctionPlan });
    if (!review.accepted) throw Error(review.reason);
    expect(JSON.parse(review.call.resultJson!)).toMatchObject({ status: 'needs_improvement', correctionPlan });
    for (const options of [{ fullAccess: false }, { canRefine: false }, { userText: '仅复核当前模型，不要修改' }]) {
      expect(submitReview(calls, conflict, options)).toMatchObject({ accepted: false, reason: expect.stringContaining('重新取景') });
    }
    for (const malformed of [{ ...conflict, blockedReason: '缺少背面照片' }, { ...conflict, issues: ['x'.repeat(501)] },
      { ...conflict, correctionPlan: 2 }, { ...conflict, issues: [], correctionPlan }, { ...conflict, status: 'unknown' }]) {
      expect(submitReview(calls, malformed).accepted).toBe(false);
    }
    expect(() => bindRhinoVisualFidelityAssessment(conflict, 'stale')).toThrow('cannot pass');
  });

  function sequenceWithRetry(kind: 'format' | 'batch' | 'delivery') {
    const write = build(), first = capture(), next = capture();
    const args = { status: 'complete', issues: [] };
    const request = call(DSH_RHINO_VISUAL_REVIEW_TOOL, kind === 'format' ? { ...args, extra: true } : args);
    const review = (calls: ChatToolCall[], image: ChatToolCall, candidate: ChatToolCall, round: number) =>
      acceptDshRhinoVisualReview(turn([...calls, candidate], flags), candidate, {
        round, roundCallIds: round === 3 && kind === 'batch' ? [candidate.id, 'other'] : [candidate.id],
        delivery: { conversationId: flags.conversationId, messageId, providerRound: round, viewportRound: round - 1,
          viewportCallId: image.id, referenceImagesDelivered: round !== 3 || kind !== 'delivery', viewportImagesDelivered: 1 },
      });
    const failed = review([write, first], first, request, 3);
    if (failed.accepted) throw Error('Expected the first review to be rejected');
    const rejected: ChatToolCall = { ...request, status: 'error', resultJson: JSON.stringify(failed.receipt) };
    const prior = [write, first, rejected, next];
    const accepted = review(prior, next, call(DSH_RHINO_VISUAL_REVIEW_TOOL, args), 5);
    if (!accepted.accepted) throw Error(accepted.reason);
    return { write, first, rejected, next, assessment: accepted.call, checked: { ...flags, referenceReview: accepted.referenceReview } };
  }

  it.each(['format', 'batch', 'delivery'] as const)('clears a rejected %s only after a fresh image and a complete bound review', kind => {
    const { write, first, rejected, next, assessment, checked } = sequenceWithRetry(kind);
    const prior = [write, first, rejected, next];
    expect(final(prior, flags).canClaimCompleted).toBe(false);
    expect(final([...prior, assessment], checked)).toMatchObject({ canClaimCompleted: true, reason: '' });
  });

  it('retires an earlier refused review only after the repaired geometry passes its own bound assessment', () => {
    const original = build(), first = capture();
    const review = submitReview([original, first], { status: 'needs_improvement', issues: ['轮廓偏差'], correctionPlan: '修改截面' });
    if (!review.accepted) throw Error(review.reason);
    const denial = call(DSH_RHINO_VISUAL_REVIEW_TOOL, {}, 'error',
      { kind: 'dsh_rhino_guard', dispatched: false, error: '当前版本已评审' });
    const replacement = { ...build(), argumentsJson: JSON.stringify({script: 'rebuild()'}) };
    const next = capture();
    const before = [original, first, review.call, capture(), denial, replacement, next];
    const accepted = submitReview(before, { status: 'complete', issues: [] });
    if (!accepted.accepted) throw Error(accepted.reason);
    const checked = { ...flags, referenceReview: accepted.referenceReview };
    const calls = [...before, accepted.call, capture()];
    expect(final(calls, checked).canClaimCompleted).toBe(true);
    expect(isSupersededRhinoReviewRejection(turn(calls, checked), denial)).toBe(true);
    const other = { ...original, resultJson: JSON.stringify({ ...JSON.parse(original.resultJson!),
      officialTarget: { ...target, processToken: '638000000000000123' } }) };
    for (const bad of [before, [other, ...calls.slice(1)], [...calls, build()], calls.filter(c => c !== next)]) {
      expect(isSupersededRhinoReviewRejection(turn(bad, checked), denial)).toBe(false);
    }
  });

  it('keeps a stale, unrelated or incomplete retry from releasing the original rejection', () => {
    const { write, first, rejected, next, assessment, checked } = sequenceWithRetry('format');
    const before = [write, first, rejected];
    const report = (props: object) => ({ ...next, resultJson: JSON.stringify({ ...bound, viewportImageCount: 1, ...props }) });
    for (const image of [report({ officialTarget: { ...target, pid: 2222 } }), report({ documentId: 17 }),
      report({ reusedCompletedReceipt: true }), report({ resultOmitted: true }), report({ viewportImageCount: 0 }),
      { ...next, messageId: 'other' }]) {
      expect(final([...before, image, assessment], checked).canClaimCompleted).toBe(false);
    }
    expect(final([write, next, rejected, assessment], checked).canClaimCompleted).toBe(false);
    expect(final([...before, build(), next, assessment], checked).canClaimCompleted).toBe(false);
    expect(final([rejected, write, next, assessment], checked).canClaimCompleted).toBe(false);
    expect(final([...before, next, { ...verdict(write.id, ['握把偏粗']), id: assessment.id }], checked).canClaimCompleted).toBe(false);
    expect(final([write, first, { ...rejected, toolName: python }, next, assessment], checked).canClaimCompleted).toBe(false);
  });
});

