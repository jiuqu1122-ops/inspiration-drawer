import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CanvasImageItem } from '../../canvasModel';
import type { CanvasWorkflowTemplate } from '../../canvasTemplates';
import { getCanvasWorkflowGroup } from '../../../utils/canvasWorkflowRuntime';
import { getCanvasWorkflowTemplateFromNode } from '../../../utils/canvasItemSelectors';
import { validateCanvasWorkflowTemplate } from '../../../utils/canvasWorkflowDefinitions';
import { CANVAS_AI_DEFAULT_ASPECT_RATIO } from '../../../utils/canvasAiAspectRatio';
import { CANVAS_AI_DEFAULT_COUNT, CANVAS_AI_DEFAULT_OUTPUT_FORMAT } from '../../../utils/canvasAiConfig';
import { buildCanvasWorkflowModuleNodeImpl, instantiateCanvasWorkflowTemplateItemsImpl } from './canvasInputActions';
import { pasteCanvasItemsImpl } from './canvasMediaActions';
import {
  buildCanvasWorkflowTemplateFromExpandedGroupImpl, collapseCanvasWorkflowGroupNowImpl, expandCanvasWorkflowModuleForEditImpl,
} from './canvasWorkflowEditorActions';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => path }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function workflowEditor() {
  let sequence = 0;
  const template: CanvasWorkflowTemplate = {
    id: 'custom', label: '我的工作流', hint: '',
    nodes: ['root', 'branch'].map((id, i) => ({
      id, item: { id, type: 'text', content: '', name: i ? '细节' : '主图' },
      ai: { type: 'image-generator', aspectRatio: '1:1', outputFormat: 'png', count: 1, presetPrompt: i ? '细化' : '生成主图' },
      inputs: i ? ['root'] : [], x: i * 480, y: 0, width: 400, height: 310,
    })),
  };
  const bounds = { x: 100, y: 100, width: 950, height: 1200 };
  const canvasItemsRef = { current: [] as CanvasImageItem[] };
  const ids = {
    createAssetId: () => `${++sequence}-0-0-0-0` as const,
    makeCanvasNodeId: (seed: string) => 'node-' + seed,
  };
  const base = { ...ids, canvasItemsRef, canvasAiProvider: 'new-api' as const };
  const buildModule = buildCanvasWorkflowModuleNodeImpl.bind(null, base);
  const initial = buildModule(template, bounds)!;
  canvasItemsRef.current = [initial];
  const state = {
    canvasItemsRef, showToast: vi.fn(), pushCanvasUndoSnapshot: vi.fn(), updateCanvasSelection: vi.fn(),
    updateCanvasItemsImmediate: (update: (items: CanvasImageItem[]) => CanvasImageItem[]) =>
      (canvasItemsRef.current = update(canvasItemsRef.current)),
    getCanvasBoundsFromItems: () => bounds,
  };
  const expand = () => expandCanvasWorkflowModuleForEditImpl({
    ...state, commitCanvasAiPromptDraft: vi.fn(), hydrateCanvasWorkflowSlotAssetsFromDrawer: items => items,
    instantiateCanvasWorkflowTemplateItems: (workflow, pos, external) =>
      instantiateCanvasWorkflowTemplateItemsImpl(base, workflow, pos, external),
  }, initial.id);
  expand();
  const group = getCanvasWorkflowGroup(canvasItemsRef.current[0])!;
  const copy = (source: CanvasImageItem[]) => pasteCanvasItemsImpl({
    ...ids, ...state, CANVAS_PASTE_OFFSET: 54, isCanvasModeRef: { current: true },
    canvasClipboardRef: { current: source }, getCanvasPointFromClient: () => bounds,
    appendCanvasItems: items => { canvasItemsRef.current.push(...items); return items.length; },
  });
  const save = vi.fn();
  const collapse = (persist = true) => collapseCanvasWorkflowGroupNowImpl({
    ...state, customCanvasWorkflows: [template], setCustomCanvasWorkflows: save,
    buildCanvasWorkflowModuleNode: buildModule, canvasWorkflowSingleEditGroupIdsRef: { current: new Set() },
    setCanvasWorkflowSingleEditGroupIds: vi.fn(),
    getCanvasWorkflowExpandedGroupItems: id => canvasItemsRef.current.filter(item => getCanvasWorkflowGroup(item)?.groupId === id),
    buildCanvasWorkflowTemplateFromExpandedGroup: (items, owner) => buildCanvasWorkflowTemplateFromExpandedGroupImpl(state, items, owner),
  }, group, persist, true);
  return { ...state, save, copy, collapse, expand, template };
}

it('round-trips copied branches with independent links, preset prompts and generated previews', () => {
  const { canvasItemsRef, copy, collapse, save, template, expand } = workflowEditor();
  const [root, branch] = canvasItemsRef.current;
  copy([branch]);
  copy([branch]);
  const [, , second, third] = canvasItemsRef.current;
  second.inputs = [root.id];
  third.inputs = [root.id, second.id];
  for (const [i, node] of [branch, second, third].entries()) {
    node.y = 100 + 360 * i;
    node.ai!.outputs = [{ id: 'result-' + i, status: 'success', path: i + '.png' }];
    node.item.content = '补充' + i;
  }
  collapse();
  expect(canvasItemsRef.current).toHaveLength(1);
  const collapsed = getCanvasWorkflowTemplateFromNode(canvasItemsRef.current[0])!;
  expect(validateCanvasWorkflowTemplate(collapsed).errors).toEqual([]);
  expect(collapsed.nodes).toHaveLength(4);
  expect(collapsed.nodes[3].inputs).toEqual(['root', collapsed.nodes[2].id]);
  expect(save.mock.calls[0][0]([template])[0].nodes).toEqual(collapsed.nodes);
  expand();
  const [top, ...branches] = canvasItemsRef.current;
  expect(branches.map(node => node.ai?.outputs?.[0]?.path)).toEqual(['0.png', '1.png', '2.png']);
  expect(branches.map(node => node.item.content)).toEqual(['补充0', '补充1', '补充2']);
  expect(branches[2].inputs).toEqual([top.id, branches[1].id]);
});

it('restores omitted image controls from the template or canvas defaults when collapsing', () => {
  const { canvasItemsRef, collapse, save } = workflowEditor();
  const [root, branch] = canvasItemsRef.current;
  Object.assign(branch.ai!, { aspectRatio: undefined, outputFormat: undefined, count: undefined });
  Object.assign(root.ai!, { aspectRatio: undefined, outputFormat: undefined, count: undefined });
  const original = getCanvasWorkflowTemplateFromNode(getCanvasWorkflowGroup(root)!.module)!;
  Object.assign(original.nodes[0].ai!, { aspectRatio: undefined, outputFormat: undefined, count: undefined });
  collapse(false);
  const workflow = getCanvasWorkflowTemplateFromNode(canvasItemsRef.current[0])!;
  expect(workflow.nodes[0].ai).toMatchObject({
    aspectRatio: CANVAS_AI_DEFAULT_ASPECT_RATIO, outputFormat: CANVAS_AI_DEFAULT_OUTPUT_FORMAT, count: CANVAS_AI_DEFAULT_COUNT,
  });
  expect(workflow.nodes[1].ai).toMatchObject({ aspectRatio: '1:1', outputFormat: 'png', count: 1 });
  expect(save).not.toHaveBeenCalled();
});

it('keeps a pasted whole workflow separate when the original group collapses', () => {
  const { canvasItemsRef, copy, collapse } = workflowEditor();
  copy(canvasItemsRef.current);
  const [root, , otherRoot, otherBranch] = canvasItemsRef.current;
  const original = getCanvasWorkflowGroup(root)!;
  const other = getCanvasWorkflowGroup(otherRoot)!;
  expect(other.groupId).not.toEqual(original.groupId);
  expect(other.module.id).not.toEqual(original.module.id);
  expect(getCanvasWorkflowGroup(otherBranch)?.groupId).toBe(other.groupId);
  expect(otherBranch.inputs).toEqual([otherRoot.id]);
  collapse();
  expect(canvasItemsRef.current.map(node => node.id)).toEqual([otherRoot.id, otherBranch.id, original.module.id]);
});

it.each(['缺少提示词', '循环', '生成数量'])('leaves the preset and expanded edits intact on %s', issue => {
  const { canvasItemsRef, collapse, save, showToast, pushCanvasUndoSnapshot } = workflowEditor();
  const nodes = canvasItemsRef.current;
  if (issue === '缺少提示词') nodes[1].ai!.presetPrompt = '';
  if (issue === '循环') nodes[0].inputs = [nodes[1].id];
  if (issue === '生成数量') nodes[1].ai!.count = 0;
  const before = structuredClone(nodes);
  pushCanvasUndoSnapshot.mockClear();
  collapse();
  expect(save).not.toHaveBeenCalled();
  expect(canvasItemsRef.current).toEqual(before);
  expect(pushCanvasUndoSnapshot).not.toHaveBeenCalled();
  expect(showToast).toHaveBeenLastCalledWith(expect.stringContaining(issue));
});
