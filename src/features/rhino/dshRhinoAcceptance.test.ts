import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatToolCall } from '../chat/model/chatTypes';
import catalog from './rhinoAiToolCatalog.fixture.json';
import { acceptDshRhinoVisualReview, buildDshRhinoProductGuidance, DSH_RHINO_VISUAL_REVIEW_TOOL, guardDshRhinoTool, type DshRhinoTurn } from './dshRhinoAcceptance';
import { registerRhinoNativeTools, RHINO_REFERENCE_REVIEW_TOOL } from './rhinoProtocol';
import { rhinoToolObservation, splitRhinoVisionObservation } from './rhinoGhSafety';

const conversationId = 'rhino-acceptance-fixture', messageId = 'current';
const python = 'rhino_native_run_python', graph = 'rhino_native_g2_apply_graph', read = 'rhino_native_g2_get_canvas_graph';
let sequence = 0;
function call(toolName: string, args: object = {}, status: ChatToolCall['status'] = 'pending', value?: unknown): ChatToolCall {
  return {id: String(++sequence), messageId, toolName, argumentsJson: JSON.stringify(args), resultJson: JSON.stringify(value), status, createdAt: 1};
}
const turn = (calls: ChatToolCall[], flags?: Partial<DshRhinoTurn>): DshRhinoTurn =>
  ({ conversationId, messageId, calls, userText: 'Build a Rhino model.', hasReferenceImage: false, ...flags });
const guard = (calls: ChatToolCall[], next: ChatToolCall, flags?: Partial<DshRhinoTurn>) => guardDshRhinoTool(turn([...calls,next],flags), next);
const shot = (pixels = 'UElYRUxT') => call(RHINO_REFERENCE_REVIEW_TOOL,{},'completed',
  splitRhinoVisionObservation(RHINO_REFERENCE_REVIEW_TOOL,rhinoToolObservation(RHINO_REFERENCE_REVIEW_TOOL,[{type:'image',mimeType:'image/png',data:pixels}],12)).result);
beforeAll(() => registerRhinoNativeTools(conversationId, catalog.map(t => ({
  name: 'rhino_native_' + t.name, description: t.title, inputSchema: {}, readOnly: t.readOnlyHint, destructive: t.destructiveHint,
}))));
afterAll(() => registerRhinoNativeTools(conversationId, []));

describe('model-directed Rhino operations', () => {
  it.each(['use native Grasshopper components only', '只复核原稿', '做 NURBS 曲面', 'SubD', '按图修改，先看四个视角'])(
    'keeps the authorized catalog intact for %s', userText => {
      const offered = [python, graph, read, 'rhino_native_run_csharp', 'web_search'].map(name => ({ function: { name } }));
      const result = buildDshRhinoProductGuidance(turn([], { userText, hasReferenceImage: true }), offered);
      expect(result.tools).toEqual(offered);
      expect(result.instructions).not.toMatch(/four views|before another|permits only|USER REQUESTS NATIVE|必须|逐个获取/);
    },
  );
  it.each([
    { outcomeUnknown: true, dispatched: true }, { partialWriteEvidence: { addedCount: 2 } }, { dispatched: false },
    { inspectionFailed: true }, { writeBlocked: true }, { isError: true }, { error: 'Rhino failure' },
  ])('returns the decision to the model after %j', failure => {
    const failed = call(python, { script: 'build()' }, 'error', failure);
    for (const next of [call(read), call(graph), call(python, { script: 'changed()' }), call('web_search')]) {
      expect(guard([failed], next).allow).toBe(true);
    }
    expect(JSON.parse(failed.resultJson!)).toEqual(failure);
  });
  it('keeps duplicate effects distinct from revised writes', () => {
    for (const previous of [call(python,{script:'build()'},'completed',{}), call(python,{script:'build()'},'error',{outcomeUnknown:true})]) {
      const history = [previous, call(read, {}, 'completed', {})];
      expect(guard(history, call(python, { script: 'build()' })).allow).toBe(false);
      expect(guard(history, call(python, { script: 'fix()' })).allow).toBe(true);
    }
  });
  it('rejects unbound, duplicated or substituted pending calls', () => {
    const next = call(python);
    expect(guard([], call('rhino_native_unbound')).allow).toBe(false);
    expect(guard([next], next).allow).toBe(false);
    for (const change of [{ id: 'other' }, { messageId: 'other' }, { argumentsJson: '{"x":7}' }, { toolName: graph }]) {
      expect(guardDshRhinoTool(turn([next]), { ...next, ...change }).allow).toBe(false);
    }
  });
  it('binds an optional review to the actual pixels and keeps editing available after it', () => {
    const view = shot();
    const review = call(DSH_RHINO_VISUAL_REVIEW_TOOL, { status: 'complete', issues: [], correctionPlan: '', blockedReason: '' });
    const state = turn([view, review], { hasReferenceImage: true, officialDocumentId: 12 });
    const delivery = { conversationId, messageId, providerRound: 2, viewportRound: 1, viewportCallId: view.id,
      referenceImagesDelivered: true, viewportImagesDelivered: 1 };
    const submit = (patch: Partial<typeof delivery>) => acceptDshRhinoVisualReview(state, review,
      { round: 2, roundCallIds: [review.id], delivery: { ...delivery, ...patch } });
    expect(submit({}).accepted).toBe(true);
    for (const patch of [{ messageId: 'other' }, { conversationId: 'other' }, { referenceImagesDelivered: false },
      { viewportCallId: 'other' }, { viewportImagesDelivered: 0 }, { providerRound: 3 }]) expect(submit(patch).accepted).toBe(false);
    expect(guard([view], call(python, { script: 'edit()' }), { hasReferenceImage: true }).allow).toBe(true);
  });
});
