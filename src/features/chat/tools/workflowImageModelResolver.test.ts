import { describe, expect, it } from 'vitest';
import type { AiCatalogModel, CloudImageModelsResult } from '../../../types/license';
import { canvasAiGroupedModelChoiceValue } from '../../../utils/canvasAiConfig';
import type { CanvasAiModelCandidate } from '../../canvasModel';
import { listWorkflowImageModelLabels, resolveWorkflowImageModel } from './workflowImageModelResolver';

// Public identity fields observed from the wallet image catalog on 2026-12-03.
const banana21: AiCatalogModel = {
  id: 'gemini-nano-banana-2-1',
  displayName: 'Nano Banana 2.1',
  aliases: ['gemini-nano-banana-2.1', 'nano-banana-2.1'],
  modality: 'image',
  enabled: true,
  visible: true,
};
const bananaFast: AiCatalogModel = {
  id: 'nano-banana-2-fast',
  displayName: 'Nano Banana 2 Fast',
  modality: 'image',
  enabled: true,
  visible: true,
};
const bananaPro: AiCatalogModel = {
  id: 'nano-banana-pro',
  displayName: 'Nano Banana Pro',
  modality: 'image',
  enabled: true,
  visible: true,
};

const snapshot: CloudImageModelsResult = {
  provider: 'NEW_API',
  defaultImageModel: banana21.id,
  models: [banana21.id, bananaPro.id, bananaFast.id],
  catalog: [banana21, bananaPro, bananaFast],
};

const optionFor = (model: AiCatalogModel) => {
  const primary: CanvasAiModelCandidate = {
    source: 'wallet',
    provider: 'new-api',
    model: model.id,
    canonicalModelId: model.id,
    displayName: model.displayName,
    providerChannelId: `fixture-${model.id}`,
  };
  const routes = model === banana21 ? [primary, {
    ...primary,
    provider: 'mikoto' as const,
    providerChannelId: 'fixture-mikoto-banana-2-1',
  }] : [primary];
  return { label: model.displayName, value: canvasAiGroupedModelChoiceValue('wallet', primary, routes) };
};

const options = [banana21, bananaPro, bananaFast].map(optionFor);

describe('resolveWorkflowImageModel', () => {
  it('resolves version-specific names through the enabled catalog and preserves distinct SKUs', () => {
    const names = [
      'banana2.1',
      ' Banana 2.1 ',
      'Nano Banana 2.1',
      'gemini-nano-banana-2-1',
      'gemini-nano-banana-2.1',
      'nano-banana-2.1',
      'nano-banana-2-fast',
      'nano-banana-2',
      'gemini-3.1-flash-image',
    ];
    const resolved = names.map(name => {
      const result = resolveWorkflowImageModel(name, options, snapshot);
      return [name, result.ok ? result.patch.model : null];
    });
    expect(resolved).toMatchInlineSnapshot(`
      [
        [
          "banana2.1",
          "gemini-nano-banana-2-1",
        ],
        [
          " Banana 2.1 ",
          "gemini-nano-banana-2-1",
        ],
        [
          "Nano Banana 2.1",
          "gemini-nano-banana-2-1",
        ],
        [
          "gemini-nano-banana-2-1",
          "gemini-nano-banana-2-1",
        ],
        [
          "gemini-nano-banana-2.1",
          "gemini-nano-banana-2-1",
        ],
        [
          "nano-banana-2.1",
          "gemini-nano-banana-2-1",
        ],
        [
          "nano-banana-2-fast",
          "nano-banana-2-fast",
        ],
        [
          "nano-banana-2",
          null,
        ],
        [
          "gemini-3.1-flash-image",
          null,
        ],
      ]
    `);
  });

  it('returns the runtime fields from the encoded menu option', () => {
    expect(resolveWorkflowImageModel('banana2.1', options, snapshot)).toMatchInlineSnapshot(`
      {
        "label": "Nano Banana 2.1",
        "ok": true,
        "patch": {
          "credentialSource": "wallet",
          "imageProtocol": undefined,
          "model": "gemini-nano-banana-2-1",
          "provider": "new-api",
          "providerCandidates": [
            {
              "canonicalModelId": "gemini-nano-banana-2-1",
              "capabilities": undefined,
              "displayName": "Nano Banana 2.1",
              "model": "gemini-nano-banana-2-1",
              "modelCapabilities": undefined,
              "provider": "new-api",
              "providerChannelId": "fixture-gemini-nano-banana-2-1",
              "providerChannelName": undefined,
              "source": "wallet",
            },
            {
              "canonicalModelId": "gemini-nano-banana-2-1",
              "capabilities": undefined,
              "displayName": "Nano Banana 2.1",
              "model": "gemini-nano-banana-2-1",
              "modelCapabilities": undefined,
              "provider": "mikoto",
              "providerChannelId": "fixture-mikoto-banana-2-1",
              "providerChannelName": undefined,
              "source": "wallet",
            },
          ],
          "providerChannelId": "fixture-gemini-nano-banana-2-1",
        },
      }
    `);
  });

  it.each([
    ['the exact catalog display name', { ...banana21, id: 'fixture-banana-2-1', aliases: [] }],
    ['the confirmed catalog ID', { ...banana21, displayName: 'Localized image model', aliases: [] }],
  ])('accepts banana2.1 using %s', (_evidence, model) => {
    const catalog = [model, bananaFast];
    const result = resolveWorkflowImageModel('banana2.1', catalog.map(optionFor), { ...snapshot, catalog });
    expect(result).toMatchObject({ ok: true, label: model.displayName, patch: { model: model.id } });
  });

  it('reports Nano Banana 2 as a choice when banana2.1 has no confirmed match', () => {
    const banana2: AiCatalogModel = {
      ...banana21,
      id: 'nano-banana-2',
      displayName: 'Nano Banana 2',
      aliases: ['banana2.1'],
    };
    const catalog = [banana2, bananaFast];
    expect(resolveWorkflowImageModel('banana2.1', catalog.map(optionFor), { ...snapshot, catalog }))
      .toEqual({ ok: false, availableModels: ['Nano Banana 2', 'Nano Banana 2 Fast'] });
  });

  it.each([
    { enabled: false },
    { visible: false },
    null,
  ])('lists enabled menu choices if the 2.1 entry is unavailable (%j)', catalogFlags => {
    const catalog = [bananaPro, bananaFast, ...(catalogFlags ? [{ ...banana21, ...catalogFlags }] : [])];
    const unavailableOptions = [options[0], { ...options[1], disabled: true }, options[2]];
    expect(resolveWorkflowImageModel('banana2.1', unavailableOptions, { ...snapshot, catalog }))
      .toEqual({ ok: false, availableModels: ['Nano Banana 2 Fast'] });
  });

  it('uses the enabled menu and explicit catalog together', () => {
    expect(resolveWorkflowImageModel('banana2.1', [{ ...options[0], disabled: true }, ...options.slice(1)], snapshot))
      .toEqual({ ok: false, availableModels: ['Nano Banana Pro', 'Nano Banana 2 Fast'] });
    expect(resolveWorkflowImageModel('banana2.1', options, { ...snapshot, catalog: undefined }))
      .toEqual({ ok: false, availableModels: [] });
  });
});

describe('listWorkflowImageModelLabels', () => {
  it('lists only enabled catalog options with valid menu values, in menu order', () => {
    expect(listWorkflowImageModelLabels(options, snapshot)).toMatchInlineSnapshot(`
      [
        "Nano Banana 2.1",
        "Nano Banana Pro",
        "Nano Banana 2 Fast",
      ]
    `);
    const menu = [options[0], { ...options[1], disabled: true }, { ...options[2], value: 'invalid' }];
    expect(listWorkflowImageModelLabels(menu, snapshot)).toEqual(['Nano Banana 2.1']);
    expect(listWorkflowImageModelLabels(menu, { ...snapshot, catalog: [bananaPro, bananaFast] })).toEqual([]);
    expect(listWorkflowImageModelLabels(menu, null)).toEqual([]);
  });
});
