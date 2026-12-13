import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CANVAS_AI_IMAGE_RESOLUTIONS,
  canvasAiGatewayKindForProvider,
  canvasAiGroupedModelChoiceValue,
  canvasAiProviderForCloudKind,
  canvasAiProviderForGateway,
  getCanvasAiDefaultModel,
  getCanvasAiEndpointForModels,
  getCanvasAiEndpointForRequest,
  getCanvasAiRemoteStorageKey,
  isCanvasAiEndpointVisible,
  isCanvasAiRemoteModelProvider,
  normalizeCanvasAiProvider,
  parseCanvasAiModelChoiceValue,
  readStoredCanvasAiNewApiModels,
} from './canvasAiConfig';

const createMemoryStorage = (): Storage => {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: key => values.get(key) ?? null,
    key: index => [...values.keys()][index] ?? null,
    removeItem: key => values.delete(key),
    setItem: (key, value) => values.set(key, String(value)),
  };
};

beforeEach(() => {
  vi.stubGlobal('localStorage', createMemoryStorage());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('canvas AI config', () => {
  it('keeps active resolutions and provider-specific default models', () => {
    expect(CANVAS_AI_IMAGE_RESOLUTIONS).toEqual(['1k', '2k', '4k', '8k']);
    expect(getCanvasAiDefaultModel('xais-chat')).toBe('Xais Nano Pro_2K');
    expect(getCanvasAiDefaultModel('new-api')).toBe('gpt-image-1');
    expect(getCanvasAiDefaultModel('new-api', 'video')).toBe('veo-3.1');
    expect(getCanvasAiDefaultModel('custom', 'video')).toBe('');
    expect(getCanvasAiDefaultModel('mikoto')).toBe('');
    expect(getCanvasAiDefaultModel('bigmodel')).toBe('gemini-3-pro-image-preview');
  });

  it('keeps XAIS remote-model support without exposing its endpoint field', () => {
    expect(isCanvasAiEndpointVisible('xais-chat')).toBe(false);
    expect(isCanvasAiRemoteModelProvider('xais-chat')).toBe(true);
    expect(getCanvasAiEndpointForRequest('xais-chat', 'https://api.openai.com/v1')).toBe('https://xais.dchai.cn');
    expect(getCanvasAiEndpointForModels('xais-chat', 'https://xais.dchai.cn')).toBe('https://xais.dchai.cn/v1');
  });

  it('preserves provider and gateway mappings', () => {
    expect(normalizeCanvasAiProvider('unknown')).toBe('xais-chat');
    expect(canvasAiGatewayKindForProvider('custom')).toBe('custom');
    expect(canvasAiProviderForGateway('new_api')).toBe('new-api');
    expect(canvasAiProviderForGateway('custom', 'openai-compatible')).toBe('openai-compatible');
    expect(canvasAiProviderForCloudKind('XAIS')).toBe('xais-chat');
    expect(canvasAiProviderForCloudKind('OPENAI_COMPATIBLE')).toBe('openai-compatible');
    expect(canvasAiProviderForCloudKind('MIKOTO')).toBe('mikoto');
    expect(canvasAiProviderForCloudKind('Bigmodel')).toBe('bigmodel');
    expect(normalizeCanvasAiProvider('bigmodel')).toBe('bigmodel');
    expect(getCanvasAiRemoteStorageKey('mikoto')).toBe('drawer_canvas_ai_mikoto_models');
  });

  it('round-trips grouped model choices and candidate channels', () => {
    const candidates = [
      {
        source: 'wallet' as const,
        provider: 'xais-chat' as const,
        model: 'Xais Nano Pro_2K',
        providerChannelId: 'xais-main',
      },
      {
        source: 'wallet' as const,
        provider: 'new-api' as const,
        model: 'gpt-image-1',
        providerChannelId: 'new-api-main',
      },
    ];
    const encoded = canvasAiGroupedModelChoiceValue('wallet', candidates[0], candidates);

    expect(parseCanvasAiModelChoiceValue(encoded)).toEqual({
      source: 'wallet',
      provider: 'xais-chat',
      model: 'Xais Nano Pro_2K',
      providerChannelId: 'xais-main',
      providerCandidates: candidates,
    });
  });

  it('excludes legacy personal channels when opening saved model choices', () => {
    const personal = { source: 'local', provider: 'new-api', model: 'old-model', providerChannelId: 'old-channel' };
    const wallet = { source: 'wallet', provider: 'new-api', model: 'wallet-model', providerChannelId: 'account-channel' };
    expect(parseCanvasAiModelChoiceValue(JSON.stringify(['local', personal.provider, personal.model]))).toBeNull();
    const mixed = JSON.stringify(['wallet', wallet.provider, wallet.model, wallet.providerChannelId, [personal, wallet]]);
    expect(parseCanvasAiModelChoiceValue(mixed)?.providerCandidates).toMatchObject([wallet]);
  });

  it('filters stored model lists', () => {
    localStorage.setItem('drawer_canvas_ai_new_api_models', JSON.stringify(['model-b', '', 42, 'model-a']));
    expect(readStoredCanvasAiNewApiModels()).toEqual(['model-b', 'model-a']);
  });
});
