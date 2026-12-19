import { describe,expect,it } from 'vitest';
import type { ResolvedImageModelCapabilities } from '../aiModelCapabilities';
import { findCanvasImageModelChoice,resolveCanvasImageRequestSettings } from './canvasImageRequestSettings';

const image2Capabilities: ResolvedImageModelCapabilities = {
  source: 'server',
  supportedQualities: [], qualityParameter: 'quality', outputMode: 'single_asset', maxOutputImages: 1,
  resolutions: ['1K', '2K', '4K'],
  aspectRatios: ['1:1', '3:4', '4:3', '9:16', '16:9'],
  aspectRatiosByResolution: {
    '1k': ['1024x1024', '1280x720', '720x1280'],
    '2k': ['2048x2048', '1536x2048', '2048x1536', '1152x2048', '2048x1152'],
    '4k': ['2880x2880', '2400x3200', '3200x2400', '2160x3840', '3840x2160'],
  },
  referenceImageLimit: 9,
  minReferenceImages: 0,
  outputFormats: ['jpg', 'png'],
  maxOutputs: 4,
  supportsReferenceImages: true,
  supportsTransparentBackground: true,
};

const resolve = (resolution: string, aspectRatio: string) => resolveCanvasImageRequestSettings({
  provider: 'new-api',
  model: 'gpt-image-2.5',
  resolution,
  aspectRatio,
  capabilities: image2Capabilities,
});

describe('canvas image request settings', () => {
  it.each([
    ['gemini-nano-banana-3', undefined, undefined, '2K'],
    ['nano-banana-3', '1k', undefined, '2K'],
    ['Nano Banana3', '', '1K', '2K'],
    ['banana3', undefined, '4k', '4K'],
    ['nano-banana-3', '8k', '4k', '8K'],
  ] as const)('submits %s with saved %s and catalog default %s as %s', (model, resolution, defaultResolution, expected) => {
    expect(resolveCanvasImageRequestSettings({
      provider: 'new-api', model, resolution, aspectRatio: '16:9',
      capabilities: { ...image2Capabilities, resolutions: ['4K', '2K', '8K'], defaultResolution },
    }).resolution).toBe(expected);
  });

  it('preserves explicit 8K only when the configured route offers it', () => {
    expect(() => resolve('8K', '16:9')).toThrow(/8K/);
    expect(resolveCanvasImageRequestSettings({
      provider: 'new-api', model: 'nano-banana-3', resolution: '8K', aspectRatio: '16:9',
      capabilities: { ...image2Capabilities, resolutions: ['2k', '8k'] },
    }).resolution).toBe('8k');
  });
  it('resolves a saved Banana 3 workflow by its canonical model across configured providers', () => {
    const route = {source: 'wallet' as const, provider: 'custom' as const, model:'vendor-image',
      providerCandidates:[{source:'wallet' as const, provider:'custom' as const, model:'vendor-image', canonicalModelId:'nano-banana-3'}]};
    expect(findCanvasImageModelChoice([route], {provider:'new-api', model:'nano-banana-3'})).toBe(route);
    expect(findCanvasImageModelChoice([route], {provider:'new-api', model:'nano-banana-3',publicModel:'vendor-image'})).toBe(route);
    expect(findCanvasImageModelChoice([{...route,providerCandidates:[]}], {provider:'new-api', model:'nano-banana-3',publicModel:'vendor-image'})).toBeUndefined();
  });
  it('uses the latest visible 1K resolution and semantic ratio on first submit', () => {
    expect(resolve('1K', '16:9')).toEqual({ resolution: '1K', aspectRatio: '16:9' });
  });

  it('maps a saved semantic ratio to the correct Image2 exact dimensions', () => {
    expect(resolve('2K', '16:9')).toEqual({ resolution: '2K', aspectRatio: '2048x1152' });
    expect(resolve('4K', '16:9')).toEqual({ resolution: '4K', aspectRatio: '3840x2160' });
  });

  it('does not revive a stale 2K square dimension when an old node displays 1K 16:9', () => {
    expect(resolve('1K', '2048x2048')).toEqual({ resolution: '1K', aspectRatio: '16:9' });
  });
});

describe('canvas image model identity matching', () => {
  const banana = {
    source: 'wallet' as const,
    provider: 'new-api' as const,
    model: 'nano-banana-pro',
    providerCandidates: [{
      source: 'wallet' as const,
      provider: 'new-api' as const,
      model: 'gemini-3-pro-image',
      canonicalModelId: 'nano-banana-pro',
    }],
  };
  const image25 = {
    source: 'wallet' as const,
    provider: 'new-api' as const,
    model: 'gpt-image-medium',
    providerCandidates: [{
      source: 'wallet' as const,
      provider: 'new-api' as const,
      model: 'image2',
      canonicalModelId: 'gpt-image-medium',
    }],
  };

  it('keeps an explicit Image2.5 canonical identity', () => {
    expect(findCanvasImageModelChoice([banana, image25], {
      canonicalModelId: 'gpt-image-medium',
      provider: 'new-api',
      model: 'image2',
      publicModel: 'GPT Image 2.5',
    })).toBe(image25);
  });

  it('returns no match instead of falling back to Banana', () => {
    expect(findCanvasImageModelChoice([banana], {
      canonicalModelId: 'gpt-image-medium',
      provider: 'new-api',
      model: 'image2',
      publicModel: 'GPT Image 2.5',
    })).toBeUndefined();
  });
});
