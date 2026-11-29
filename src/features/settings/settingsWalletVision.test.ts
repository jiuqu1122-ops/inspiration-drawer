import { invoke } from '@tauri-apps/api/core';
import { afterEach, expect, it, vi } from 'vitest';
import { describeReferenceImageForSearchImpl, normalizeRemoteImageSearchDescriptionImpl } from './settingsActions';

vi.mock('@tauri-apps/api/core', async original => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

const picture = 'data:image/png;base64,aW1hZ2U=';
const reference = { itemId: 'existing-reference', name: 'reference', source: 'file.png' };
const normalize = (value: unknown) => normalizeRemoteImageSearchDescriptionImpl({
  normalizeWebImageCollectorTag: tag => tag.trim(),
  normalizeWebImageCollectorTags: tags => [...new Set(tags.filter(Boolean))],
  splitWebImageTagsFromQuery: query => query.split(' '),
}, value);
const context = (signedIn: boolean) => ({
  hasRemoteImageSearch: () => signedIn, imageSourceToModelDataUrl: async () => picture,
  localVisionModelReadyRef: { current: false }, getStoredLocalVisionModel: () => 'local',
  normalizeRemoteImageSearchDescription: normalize,
  normalizeLocalVlmImageSearchDescription: vi.fn(), remoteImageSearchLabel: () => '钱包视觉模型',
  setWebImageCollectorStatus: vi.fn(), showLocalVisionModelError: vi.fn(),
});

it('derives the search terms from one metered wallet analysis of the selected reference', async () => {
  vi.mocked(invoke).mockResolvedValue({ category: 'desk lamp', objects: ['desk lamp'], style: ['modern'] });
  const result = await describeReferenceImageForSearchImpl(context(true), reference, 'a reading room');
  expect(result.source).toBe('wallet');
  expect(result.tags).toContain('desk lamp');
  expect(vi.mocked(invoke).mock.calls).toEqual([['agent_analyze_inspiration', { request: {
    itemId: reference.itemId, imageSource: picture, userNotes: ['a reading room'], userTags: [], existingProfile: undefined,
  } }]]);
});

it('cannot submit an external model request when signed out with no offline model', async () => {
  await expect(describeReferenceImageForSearchImpl(context(false), reference, '')).rejects.toThrow('登录钱包');
  expect(invoke).not.toHaveBeenCalled();
});
