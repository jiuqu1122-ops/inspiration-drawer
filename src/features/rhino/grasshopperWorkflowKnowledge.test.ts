import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GRASSHOPPER_WORKFLOW_KNOWLEDGE, GRASSHOPPER_WORKFLOW_SOURCES } from './grasshopperWorkflowKnowledge';
import { buildRhinoWorkflowInstruction, describeRhinoNativeTool } from './rhinoWorkflow';
import { guardDshRhinoTool } from './dshRhinoAcceptance';
import { rhinoArgumentRejection, RhinoNativeArgumentError } from './rhinoArgumentRecovery';
import { registerRhinoNativeTools, type RhinoNativeTool } from './rhinoProtocol';
import type { ChatToolCall } from '../chat/model/chatTypes';
const name='rhino_native_g1_search_components';
const tool:RhinoNativeTool={name,description:'search',readOnly:true,destructive:false,inputSchema:{required:['query'],properties:{query:{type:'string'}}}};
const conversationId = 'grasshopper-query-recovery', messageId = 'current';
const canvas = { ...tool, name: 'rhino_native_g1_get_canvas_graph', inputSchema: {} };
const write = { ...tool, name: 'rhino_native_g1_apply_graph', readOnly: false, inputSchema: {} };
function call(id: string, args: object, status: ChatToolCall['status'] = 'pending', value?: unknown, toolName = name): ChatToolCall {
  return { id, messageId, toolName, argumentsJson: JSON.stringify(args), resultJson: JSON.stringify(value), status, createdAt: 1 };
}
const rejected = (id: string, args: object) => call(id, args, 'error',
  rhinoArgumentRejection(tool, new RhinoNativeArgumentError('query must be a string')));
const guard = (prior: ChatToolCall[], next: ChatToolCall) => guardDshRhinoTool({
  conversationId, messageId, calls: [...prior, next], userText: 'Build a Grasshopper definition.', hasReferenceImage: false,
}, next);
beforeAll(() => registerRhinoNativeTools(conversationId, [tool, canvas, write]));
afterAll(() => registerRhinoNativeTools(conversationId, []));
describe('grounded, general Grasshopper workflow rather than a pattern-specific template',()=>{
 it('uses a bounded original runbook and cites genuine primer, primary docs and source samples',()=>{
  expect(GRASSHOPPER_WORKFLOW_KNOWLEDGE.length).toBeLessThan(5000);
  expect(GRASSHOPPER_WORKFLOW_SOURCES).toHaveLength(4);
  expect(buildRhinoWorkflowInstruction()).toContain(GRASSHOPPER_WORKFLOW_KNOWLEDGE);
  for(const concept of ['opaque script','preserve','query STRING','item/list/tree','GH_Path','Flatten/Graft','missing external source','after solve','do not bake automatically'])expect(GRASSHOPPER_WORKFLOW_KNOWLEDGE.toLowerCase()).toContain(concept.toLowerCase());
 });
 it('adds exact query/port guidance to discovered search tools',()=>{
  const description=describeRhinoNativeTool(tool);expect(description).toContain('non-empty query string');expect(description).toContain('schema');expect(description).toContain('ports');
 });
 it('allows distinct read-only search corrections throughout the same Grasshopper turn', () => {
  const prior: ChatToolCall[] = [];
  for (const query of ['Loft', 'Divide Curve', 'Move', 'Graph Mapper', 'Boundary Surfaces', 'Join Curves']) {
    const invalid = { query: [query] };
    prior.push(rejected('invalid-' + query, invalid));
    expect(guard(prior, call('repeat-' + query, invalid)).allow).toBe(false);
    expect(guard(prior, call('repair-' + query, { query })).allow).toBe(true);
    prior.push(call('success-' + query, { query }, 'completed', { hits: [] }));
  }
 });
 it('allows changed arguments even after consecutive local rejections and blocks unchanged input after an unrelated read', () => {
  const prior = [rejected('missing', {}), rejected('list', { query: ['Loft'] }), rejected('number', { query: 42 }),
    call('canvas', {}, 'completed', { components: [] }, canvas.name)];
  expect(guard(prior, call('unchanged', { query: 42 })).allow).toBe(false);
  expect(guard(prior, call('corrected', { query: 'Loft' })).allow).toBe(true);
 });
 it('does not let a read correction replay a completed graph write', () => {
  const args = { operations: [{ op: 'add', name: 'Loft' }] };
  expect(guard([], call('first-write', args, 'pending', undefined, write.name)).allow).toBe(true);
  const prior = [call('written', args, 'completed', { source: 'rhino', documentId: 12 }, write.name),
    rejected('bad-query', { query: [] }), call('found', { query: 'Loft' }, 'completed', { hits: [] })];
  expect(guard(prior, call('repeat-write', args, 'pending', undefined, write.name)).allow).toBe(false);
 });
});
