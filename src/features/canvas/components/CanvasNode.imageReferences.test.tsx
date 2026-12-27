import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startCanvasReferenceLongPressImpl } from '../controllers/canvasGenerationActions';
import { getCanvasAgentVisualReferencesForNodeInputsImpl, getCanvasAgentVisualReferencesImpl } from '../../appAgent/inspirationAgentActions';
import { buildCanvasTextAgentUserContentImpl } from '../../chat/runtime/chatCanvasActions';
import { CanvasGeneratorControls } from '../../../components/CanvasGeneratorControls';
import { canvasAiGroupedModelChoiceValue, canvasAiModelChoiceValue } from '../../../utils/canvasAiConfig';
import { CanvasNode } from './CanvasNode';
import { buildCanvasNodeViewModel } from '../canvasNodeViewModel';
import type { CanvasImageItem } from '../../canvasModel';
import type { AiModelCapabilities } from '../../../types/license';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => `asset://${path}` }));

function scenario(capabilities: AiModelCapabilities = {}, options: { route?: AiModelCapabilities; local?: boolean; history?: boolean; model?: string } = {}) {
  const model = options.model || 'configured-image';
  const target: CanvasImageItem = { id: 'generator', x: 0, y: 0, width: 600, height: 500,
    item: { id: 'generator-asset', type: 'image', content: 'A landscape', createdAt: 1 },
    ai: { type: 'image-generator', provider: 'new-api', credentialSource: options.local ? 'local' : 'wallet', model,
      count: 1, aspectRatio: '1:1', resolution: '1k', outputFormat: 'jpg', status: 'idle',
      providerCandidates: [{ source: options.local ? 'local' : 'wallet', provider: 'new-api', model,
        canonicalModelId: model, providerChannelId: 'channel', modelCapabilities: options.route }] } };
  const image: CanvasImageItem = { id: 'reference', x: 700, y: 0, width: 100, height: 100,
    item: { id: 'reference-asset', type: 'image', content: '', name: 'Existing image', url: 'https://images.example.test/reference.png', thumbnail: 'https://images.example.test/reference.png', createdAt: 1 } };
  const text: CanvasImageItem = { id: 'text-input', x: 700, y: 200, width: 100, height: 100,
    item: { id: 'text-asset', type: 'text', content: 'Existing text input', createdAt: 1 } };
  if (options.history) target.inputs = [image.id, text.id];
  const items = [target, image, text];
  const scope = {
    canvasAgent: { settings: { apiProvider: 'unmind-wallet', apiCredentialSource: 'cloud_wallet' } },
    canvasAiCloudImageModels: { provider: 'new-api', models: [model],
      catalog: [{ id: model, displayName: 'Configured image', modality: 'image', capabilities }] },
    canvasAiCredentialSource: 'wallet', canvasAiProvider: 'new-api', canvasAiUnifiedImageModelOptions: [],
    canvasAiExpandedOutputNodeIds: new Set(), canvasAiPromptEditingId: null,
    canvasItems: items, canvasItemsRef: { current: items }, canvasItemsById: new Map(items.map(item => [item.id, item])), canvasRenderScale: 1,
    canvasSelectedIdsSet: new Set(), canvasSelectedIdsRef: { current: [] }, canvasTextAgentRunningIds: [], cloudAccount: null,
    getCanvasAiNodeDesignSizeForItem: () => ({ width: 600, height: 500 }),
    getCanvasAiResolvedModel: (_provider: string, saved?: string) => saved || model,
    getCanvasAiUnifiedImageModelValue: () => model, getCanvasImageInputBufferItemsForNode: () => [], getStableCanvasImageSource: () => '',
    canvasHoveredItemIdRef: { current: '' }, canvasReferenceSuppressClickRef: { current: null },
    canvasConnectionDraft: null as { sourceId: string } | null,
    activeThreeSceneIdRef: { current: null }, threeSceneAnalyzingIds: [],
    openCanvasReferenceAddMenu: vi.fn(), openCanvasReferenceReplaceMenu: vi.fn(), startCanvasReferenceLongPress: vi.fn(), disconnectCanvasInput: vi.fn(),
  };
  const element = () => CanvasNode({ scope, canvasItem: target, canvasItemsRef: scope.canvasItemsRef });
  return { target, scope, element, html: () => renderToStaticMarkup(element()) };
}

function findElement(element: ReactElement, matches: (element: ReactElement) => boolean): ReactElement<Record<string, any>> | undefined {
  if (matches(element)) return element as ReactElement<Record<string, any>>;
  for (const child of Children.toArray((element.props as { children?: ReactNode }).children)) {
    if (!isValidElement(child)) continue;
    const found = findElement(child, matches);
    if (found) return found;
  }
  return undefined;
}

const findButton = (element: ReactElement, label: string) => findElement(element, child => (
  child.type === 'button' && (child.props as Record<string, unknown>)['aria-label'] === label
));

it('offers recovery instead of a new paid run and lets the user stop only the unresolved image', () => {
  const state = scenario();
  const saved = { id: 'first', clientRequestId: 'a', status: 'success' as const, url: 'https://images.example.test/first.png' };
  state.target.ai = { ...state.target.ai!, count: 2, imageClientRequestId: 'batch', status: 'recovery',
    outputs: [saved, { id: 'second', clientRequestId: 'b', status: 'recovery' }] };
  const persist = vi.fn();
  Object.assign(state.scope, { updateCanvasAiGeneratorData: persist, showToast: vi.fn() });
  const html = state.html();
  expect(html).toContain('恢复原任务');
  expect(html).not.toContain('再次生成');
  expect(findButton(state.element(), '停止跟踪第 1 张图片')).toBeUndefined();
  const stop = findButton(state.element(), '停止跟踪第 2 张图片');
  expect(stop).toBeDefined();
  stop!.props.onClick({ preventDefault: vi.fn(), stopPropagation: vi.fn() });
  expect(persist.mock.calls[0][1].outputs).toMatchObject([saved, { clientRequestId: 'b', imageRecoveryClosed: 'stopped' }]);
});

describe('image resolution controls', () => {
  it.each([
    ['1k', undefined, '2k'],
    ['1k', '4k', '4k'],
    ['8k', '4k', '8k'],
  ] as const)('switches to Banana 3 from %s with default %s and persists %s', (saved, defaultResolution, resolution) => {
    const state = scenario({ resolutions: ['1k', '8k'] });
    state.target.ai!.resolution = saved;
    const candidate = {
      source: 'wallet' as const, provider: 'new-api' as const, model: 'vendor-model',
      canonicalModelId: 'gemini-nano-banana-3',
      modelCapabilities: { resolutions: ['4k', '2k', '8k'], defaultResolution },
    };
    const choice = canvasAiGroupedModelChoiceValue('wallet', candidate, [candidate]);
    const persist = vi.fn();
    Object.assign(state.scope, {
      canvasAiUnifiedImageModelOptions: [{ value: choice, label: 'Nano Banana3' }],
      updateCanvasAiGeneratorData: persist,
    });
    const controls = findElement(state.element(), child => child.type === CanvasGeneratorControls);
    controls!.props.onModelChange(choice);
    expect(persist).toHaveBeenCalledWith(state.target.id, expect.objectContaining({ resolution }));
  });
});

describe('image output format controls', () => {
  it('offers GIF only for a public model that lists it and preserves an existing GIF selection', () => {
    const state = scenario({ supportedOutputFormats: ['jpg', 'png', 'gif'] });
    state.target.ai!.outputFormat = 'gif';
    const view = buildCanvasNodeViewModel(state.scope, state.target);
    expect(view.canvasAiOutputFormat).toBe('gif');
    const controls = findElement(state.element(), child => child.type === CanvasGeneratorControls);
    expect(controls?.props.outputFormatOptions).toEqual([
      { value: 'jpg', label: 'JPG' }, { value: 'png', label: 'PNG' }, { value: 'gif', label: 'GIF' },
    ]);
    const still = scenario({ supportedOutputFormats: ['jpg', 'png'] });
    expect(buildCanvasNodeViewModel(still.scope, still.target).canvasAiOutputFormatOptions.map(option => option.value)).toEqual(['jpg', 'png']);
  });
});

describe('image reference capability controls', () => {
  it.each([
    { supportsReferenceImages: false, maxReferenceImages: 5 },
    { supportsReferenceImages: true, maxReferenceImages: 0 },
    { maxReferenceImages: 0 },
  ])('hides the add reference entry when the published model disables references: %j', capabilities => {
    const state = scenario(capabilities);
    expect(buildCanvasNodeViewModel(state.scope, state.target).showCanvasAiAttachmentControl).toBe(false);
    const html = state.html();
    expect(html).not.toContain('aria-label="添加参考图"');
    expect(html).not.toContain('title="添加或管理参考图"');
  });

  it('honors a route-level false when canonical reference support is unspecified', () => {
    const state = scenario({}, { route: { supportsReferenceImages: false, maxReferenceImages: 5 } });
    expect(state.html()).not.toContain('aria-label="添加参考图"');
  });

  it('keeps the canonical promise ahead of stale route reference settings', () => {
    const state = scenario({ supportsReferenceImages: true, maxReferenceImages: 5 }, { route: { supportsReferenceImages: false, maxReferenceImages: 0 } });
    expect(state.html()).toContain('aria-label="添加参考图"');
  });

  it.each(['configured-image', 'midjourney-v7'])('restores the normal add entry when %s explicitly allows five references', model => {
    const state = scenario({ supportsReferenceImages: true, maxReferenceImages: 5 }, { model });
    expect(state.html()).toContain('aria-label="添加参考图"');
    const add = findButton(state.element(), '添加参考图');
    expect(add).toBeDefined();
    add!.props.onClick({ preventDefault: vi.fn(), stopPropagation: vi.fn() });
    expect(state.scope.openCanvasReferenceAddMenu).toHaveBeenCalledExactlyOnceWith('generator');
  });

  it('keeps existing references editable and requires a new wallet selection for historical routes', () => {
    expect(scenario().html()).toContain('aria-label="添加参考图"');
    const history = scenario({ supportsReferenceImages: false, maxReferenceImages: 0 }, { local: true });
    expect(history.html()).toContain('aria-label="添加参考图"');
    expect(history.html()).toContain('请选择钱包模型');
    expect(history.html()).toMatch(/<button[^>]*data-canvas-run-control="true"[^>]* disabled(?:=""| )/u);
    history.target.ai!.credentialSource = 'wallet';
    expect(history.html()).toContain('请选择钱包模型');
    const walletChoice = canvasAiModelChoiceValue('wallet', 'new-api', 'configured-image');
    const persistChoice = vi.fn((_id: string, patch: Partial<NonNullable<CanvasImageItem['ai']>>) => {
      Object.assign(history.target.ai!, patch);
    });
    Object.assign(history.scope, {
      canvasAiUnifiedImageModelOptions: [{ value: walletChoice, label: 'Wallet image model' }],
      updateCanvasAiGeneratorData: persistChoice,
    });
    const selector = findElement(history.element(), element => element.type === CanvasGeneratorControls);
    expect(selector?.props.modelValue).toBe('');
    selector!.props.onModelChange(walletChoice);
    expect(persistChoice).toHaveBeenCalledOnce();
    expect(history.target.ai).toMatchObject({ model: 'configured-image', credentialSource: 'wallet' });
    expect(history.html()).not.toContain('请选择钱包模型');
    expect(history.html()).not.toMatch(/<button[^>]*data-canvas-run-control="true"[^>]* disabled(?:=""| )/u);
  });

  it('restores the entry on the same node when the refreshed catalog enables five references', () => {
    const state = scenario({ supportsReferenceImages: false, maxReferenceImages: 0 }, { model: 'midjourney-v7' });
    expect(state.html()).not.toContain('aria-label="添加参考图"');
    state.scope.canvasAiCloudImageModels.catalog[0].capabilities = { supportsReferenceImages: true, maxReferenceImages: 5 };
    expect(state.html()).toContain('aria-label="添加参考图"');
  });

  it('does not expose fusion slot add or replace controls for a disabled model', () => {
    const state = scenario({ supportsReferenceImages: false, maxReferenceImages: 5 }, { history: true });
    state.target.ai!.imageFusion = { enabled: true, baseNodeId: 'reference' };
    const html = state.html();
    expect(html).not.toContain('data-canvas-fusion-slot');
    expect(html).not.toContain('aria-label="添加参考图"');
    expect(html).toContain('aria-label="移除参考图 1"');
  });

  it('preserves historical inputs and removal without retaining add, replace or long-press entry points', () => {
    const state = scenario({ supportsReferenceImages: false, maxReferenceImages: 5 }, { history: true });
    state.scope.canvasConnectionDraft = { sourceId: 'text-input' };
    const html = state.html();
    expect(html).toContain('reference.png');
    expect(html).toContain('data-canvas-ai-input-id="generator"');
    expect(html).toContain('aria-label="管理输入 2"');
    expect(html).toContain('aria-label="移除参考图 1"');
    expect(html).not.toContain('aria-label="添加参考图"');
    expect(html).not.toContain('aria-label="替换参考图');
    expect(html).not.toContain('data-canvas-reference-target-id');
    const preview = findButton(state.element(), '已连接参考图 1')!;
    expect(preview.props.disabled).toBe(true);
    const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
    preview.props.onClick(event);
    preview.props.onPointerDown(event);
    expect(state.scope.openCanvasReferenceAddMenu).not.toHaveBeenCalled();
    expect(state.scope.openCanvasReferenceReplaceMenu).not.toHaveBeenCalled();
    expect(state.scope.startCanvasReferenceLongPress).not.toHaveBeenCalled();
    findButton(state.element(), '移除参考图 1')!.props.onClick(event);
    expect(state.scope.disconnectCanvasInput).toHaveBeenCalledExactlyOnceWith('generator', 'reference');
    expect(state.target.inputs).toEqual(['reference', 'text-input']);
  });
});

describe('text agent reference order', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function textScenario() {
    const { scope, target } = scenario({}, { history: true });
    delete target.ai;
    target.item.type = 'text';
    const first = scope.canvasItems[1];
    const second = { ...first, id: 'second', item: { ...first.item, id: 'second-asset', url: 'https://images.example.test/second.png' } };
    scope.canvasItems.push(second);
    scope.canvasItemsById.set(second.id, second);
    target.inputs = [first.id, 'text-input', second.id];
    const ref = scope.canvasItemsRef;
    const current = () => ref.current[0];
    const button = (index: number) => findButton(CanvasNode({ scope, canvasItem: current(), canvasItemsRef: ref }), `上游产物 ${index}`)!;
    const undo = vi.fn();
    const ctx: Parameters<typeof startCanvasReferenceLongPressImpl>[0] = {
      canReplaceCanvasImageReferenceForTarget: () => false,
      canvasItemsRef: ref, canvasReferenceLongPressRef: { current: null },
      canvasReferenceSuppressClickRef: scope.canvasReferenceSuppressClickRef, pushCanvasUndoSnapshot: undo,
      setCanvasInputMenuForId: vi.fn(), setCanvasReferenceDragState: vi.fn(), setCanvasReferenceReplacement: vi.fn(), showToast: vi.fn(),
      updateCanvasItemsImmediate: update => (ref.current = update(ref.current)),
    };
    scope.startCanvasReferenceLongPress.mockImplementation((event, id, inputId, src, index, rotation) => (
      startCanvasReferenceLongPressImpl(ctx, event, id, inputId, src, index, rotation)
    ));
    vi.useFakeTimers();
    vi.stubGlobal('window', globalThis);
    const listeners = new Map<string, (event: unknown) => void>();
    const over = button(2).props;
    vi.stubGlobal('document', {
      body: { style: { cursor: '' } },
      addEventListener: (key: string, handler: (event: unknown) => void) => listeners.set(key, handler),
      removeEventListener: (key: string) => listeners.delete(key),
      elementFromPoint: () => ({ closest: () => ({ dataset: {
        canvasReferenceTargetId: over['data-canvas-reference-target-id'],
        canvasReferenceInputId: over['data-canvas-reference-input-id'],
      } }) }),
    });
    const pointer = { button: 0, pointerId: 1, clientX: 5, clientY: 5, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    function drag(delay: number, end = 'pointerup') {
      button(1).props.onPointerDown(pointer);
      vi.advanceTimersByTime(delay);
      listeners.get('pointermove')!({ ...pointer, clientX: 65 });
      listeners.get(end)!({ ...pointer, type: end });
      expect(listeners.size).toBe(0);
    }
    return { current, ref, undo, drag, button, pointer, scope };
  }

  it('reorders connections, previews and outgoing images together without replacing or disconnecting a source', () => {
    const { current, ref, undo, drag, button, pointer, scope } = textScenario();
    drag(300);
    expect(current().inputs).toEqual(['text-input', 'second', 'reference']);
    expect(undo).toHaveBeenCalledExactlyOnceWith('调整参考图顺序');
    expect(button(1).props['data-canvas-reference-input-id']).toBe('second');
    const references = getCanvasAgentVisualReferencesForNodeInputsImpl({
      getCanvasInputItemsForNode: node => (node.inputs || []).map(id => scope.canvasItemsById.get(id)!),
      getCanvasAgentVisualReferences: node => getCanvasAgentVisualReferencesImpl({}, node),
    }, current(), ref.current);
    const content = buildCanvasTextAgentUserContentImpl({}, 'compare', references);
    expect(Array.isArray(content) && content.flatMap(part => 'image_url' in part ? [part.image_url.url] : []))
      .toEqual(['https://images.example.test/second.png', 'https://images.example.test/reference.png']);
    button(1).props.onDoubleClick(pointer);
    expect(scope.disconnectCanvasInput).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    button(1).props.onDoubleClick(pointer);
    expect(scope.disconnectCanvasInput).toHaveBeenCalledExactlyOnceWith(current().id, 'second');
    expect(scope.openCanvasReferenceReplaceMenu).not.toHaveBeenCalled();
  });

  it('ignores a short drag and a cancelled long press', () => {
    const { current, undo, drag } = textScenario();
    drag(100);
    drag(300, 'pointercancel');
    expect(current().inputs).toEqual(['reference', 'text-input', 'second']);
    expect(undo).not.toHaveBeenCalled();
  });
});
