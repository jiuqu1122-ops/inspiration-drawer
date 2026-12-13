import { describe, expect, it } from 'vitest';
import { sanitizeCanvasPersistedState } from '../../utils/canvasSerialization';
import { getCanvasWorkflowTemplateFromNode } from '../../utils/canvasItemSelectors';
import { normalizeCanvasWorkflowRuntimeSnapshots } from '../../utils/canvasWorkflowRuntime';
import { hasHistoricalLocalMediaRoute, type CanvasImageItem } from '../canvasModel';
import { getCanvasNodeRenderDependencies } from './canvasNodeRenderDependencies';

const candidate = { source: 'local', provider: 'new-api', model: 'saved' };
const success = { id: 'good', status: 'success', path: 'kept.png', clientRequestId: 'request' };
const node = {
  id: 'render', x: 0, y: 0, width: 320, height: 200,
  item: { id: 'asset', type: 'text', content: 'test', createdAt: 0 },
};

describe('stored workflow and canvas data', () => {
  it.each([[candidate], [[null, candidate]]])('preserves legacy local routes when opening a folded workflow with malformed candidate data %j', providerCandidates => {
    const workflow = { id: 'flow', label: 'old', nodes: [{ ...node,
      ai: { type: 'image-generator', providerCandidates, referenceRoles: [null] } }] };
    const before = JSON.stringify(workflow);
    const module = { ...node, ai: { type: 'workflow', workflow } } as unknown as CanvasImageItem;
    const ai = getCanvasWorkflowTemplateFromNode(module)?.nodes[0].ai;
    expect(ai?.providerCandidates).toEqual([candidate]);
    expect(hasHistoricalLocalMediaRoute(ai)).toBe(true);
    expect(ai?.referenceRoles).toEqual([]);
    expect(JSON.stringify(workflow)).toBe(before);
  });

  it('does not discard a canvas or shift a successful receipt when a previous slot is null', () => {
    const bad = { ...node, inputs: 'other', ai: { type: 'image-generator', outputs: [null, success],
      providerCandidates: [null, candidate] } };
    const other = { ...node, id: 'other' };
    const [restored, sibling] = sanitizeCanvasPersistedState({ items: [bad, other] }).items;
    expect(sibling).toBe(other);
    expect(restored.inputs).toEqual(['other']);
    expect(restored.ai?.providerCandidates).toEqual([candidate]);
    expect(restored.ai?.outputs?.[0]).toMatchObject({ status: 'error' });
    expect(restored.ai?.outputs?.[1]).toEqual(success);
    expect(bad.ai.outputs[0]).toBeNull();
    expect(() => getCanvasNodeRenderDependencies({
      canvasAiExpandedOutputNodeIds: new Set(), canvasAgent: { settings: {} },
      canvasTextAgentRunningIds: [], threeSceneAnalyzingIds: [], canvasItemsById: new Map(),
    }, restored)).not.toThrow();
  });

  it('keeps result indices when expanding an imported workflow snapshot', () => {
    const snapshot = { templateId: 'render', ai: { outputs: [null, success] } };
    for (const runtime of [[snapshot], { nodeSnapshots: { render: snapshot } }]) {
      const [restored] = normalizeCanvasWorkflowRuntimeSnapshots(runtime);
      expect(restored.ai?.outputs?.[0]).toMatchObject({ status: 'error' });
      expect(restored.ai?.outputs?.[1]).toEqual(success);
    }
    expect(snapshot.ai.outputs[0]).toBeNull();
  });
});
