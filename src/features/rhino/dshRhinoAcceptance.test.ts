import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatToolCall } from '../chat/model/chatTypes';
import catalog from './rhinoAiToolCatalog.fixture.json';
import failedPlan from './modeling/profile_failure_fixture.json';
import correctedPlan from './modeling/profile_corrected_fixture.json';
import { assessDshRhinoFinal, guardDshRhinoTool, type DshRhinoTurn } from './dshRhinoAcceptance';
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

beforeAll(() => registerRhinoNativeTools(conversationId, [
  ...catalog.map(t => ({name:'rhino_native_'+t.name, description:t.title, inputSchema:{}, readOnly:t.readOnlyHint, destructive:t.destructiveHint})),
  ...gh2ModelTools(), ghVerificationTool(), safeProfileTool(),
]));
afterAll(() => registerRhinoNativeTools(conversationId, []));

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

