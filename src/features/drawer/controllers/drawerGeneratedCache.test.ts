import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addGeneratedImagesToDrawerImpl, ensureCanvasAiGeneratedFolderImpl, persistFoldersSnapshotImpl } from './drawerCoreActions';
import { patchStoredGeneratedAsset } from '../../../hooks/useDrawerAssetCache';
import { CHAT_GENERATED_FOLDER_ID } from '../../../utils/canvasGeneratedFolders';
import type { CanvasImageItem } from '../../canvasModel';
import type { BufferItem, Folder } from '../../../types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => `asset://${path}` }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('persists a chat result independently of the canvas and reuses the download after switching folders', async () => {
  const source = 'https://api.unmind.art/v1/ai/image-results/large.png';
  const image: BufferItem = { id: 'large', type: 'image', content: 'image', createdAt: 1, url: source, sourceUrl: source };
  let folders: Folder[] = [];
  const foldersRef = { current: folders };
  const saved = vi.fn(async (_items: BufferItem[]) => {});
  const patch = vi.fn<NonNullable<Parameters<typeof addGeneratedImagesToDrawerImpl>[0]['patchGeneratedAsset']>>();
  const ctx: Parameters<typeof addGeneratedImagesToDrawerImpl>[0] = {
    GENERATED_IMAGE_CACHE_RETRY_DELAYS_MS: [], activeCanvasIdRef: { current: 'canvas' },
    canvasPanRef: { current: null }, isCanvasInteractingRef: { current: true }, isCanvasZoomingRef: { current: false },
    generatedImageCachePendingIdsRef: { current: new Set() }, generatedImageCachePromisesRef: { current: new Map() },
    webImageCacheDirRef: { current: '' }, ensureCanvasAiGeneratedFolder: (id, origin) => ensureCanvasAiGeneratedFolderImpl({
      canvasesRef: { current: [] }, foldersRef, persistFoldersSnapshot: vi.fn(),
      setFolders: updater => { folders = typeof updater === 'function' ? updater(folders) : updater; },
    }, id, origin),
    addGeneratedImagesToDrawer: vi.fn(), enqueueCanvasAiOutputThumbnailJob: vi.fn(),
    setActiveFolderId: vi.fn(), setActiveTab: vi.fn(), updateCanvasItemsImmediate: vi.fn(),
    updateDrawerItemsDeferred: vi.fn(), prependAssetsAndPersist: saved, patchGeneratedAsset: patch,
  };
  addGeneratedImagesToDrawerImpl(ctx, [image], { origin: 'chat', cachePath: Promise.resolve('large.png'), onOutputCachePatch: vi.fn() });
  expect(folders.map(folder => folder.name)).toEqual(['AI生图', '对话生图']);
  expect(saved).toHaveBeenCalledWith([{ ...image, folderId: CHAT_GENERATED_FOLDER_ID, isQuickAccess: false }]);
  expect(ctx.setActiveFolderId).not.toHaveBeenCalled();
  expect(ctx.setActiveTab).not.toHaveBeenCalled();
  expect(ctx.updateDrawerItemsDeferred).not.toHaveBeenCalled();
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  expect(invoke).not.toHaveBeenCalled();
  expect(patch).toHaveBeenCalledOnce();
  const [id, matches, fields] = patch.mock.calls[0];
  expect(fields).toMatchObject({ path: 'large.png', url: 'asset://large.png' });
  expect(fields).not.toHaveProperty('name');
  expect(fields).not.toHaveProperty('folderId');
  vi.mocked(invoke).mockResolvedValueOnce({ ...image, folderId: 'moved', name: 'renamed' });
  await patchStoredGeneratedAsset(id, matches, fields);
  expect(invoke).toHaveBeenLastCalledWith('update_asset', { id, patch: { metadata: fields } });
  vi.mocked(invoke).mockResolvedValueOnce(null).mockResolvedValueOnce({ ...image, sourceUrl: 'new-url' });
  await patchStoredGeneratedAsset(id, matches, fields);
  await patchStoredGeneratedAsset(id, matches, fields);
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'update_asset')).toHaveLength(1);
  vi.mocked(ctx.enqueueCanvasAiOutputThumbnailJob).mock.calls[0][0].onSettled?.({ thumbnail: 'thumb' });
  expect(patch).toHaveBeenLastCalledWith(id, expect.any(Function), { thumbnail: 'thumb' });
});

it('keeps saving the folder tree and drops the stale cache priority when WebView storage is full', () => {
  const removeItem = vi.fn();
  vi.stubGlobal('localStorage', { removeItem, setItem: () => { throw new DOMException('full', 'QuotaExceededError'); } });
  vi.mocked(invoke).mockResolvedValue(undefined);
  const folders = [{ id: 'work', name: 'work', color: 'blue' }];
  persistFoldersSnapshotImpl({
    FOLDERS_CACHE_UPDATED_AT_STORAGE_KEY: 'drawer_folders_cache_updated_at',
    hasRestoredNonEmptyFoldersRef: { current: false },
  }, folders);
  expect(removeItem).toHaveBeenCalledWith('drawer_folders_cache_updated_at');
  expect(invoke).toHaveBeenCalledWith('save_folders', expect.objectContaining({ folders }));
});

it.each(['same', 'new-source', 'old-download-fails'] as const)(
  'applies a delayed drawer image cache result only to its source (%s)', async change => {
    const oldSource = 'https://api.unmind.art/v1/ai/image-results/old.png';
    const newSource = 'https://api.unmind.art/v1/ai/image-results/new.png';
    const image: BufferItem = { id: 'slot', type: 'image', content: '', createdAt: 0, url: oldSource, sourceUrl: oldSource };
    let nodes: CanvasImageItem[] = [{ id: 'node', x: 0, y: 0, width: 320, height: 300,
      item: { ...image, id: 'node-item' }, ai: { type: 'image-generator', outputs: [
        { id: 'slot', clientRequestId: 'old-request', status: 'success', url: oldSource, sourceUrl: oldSource },
      ] } }];
    let drawer: BufferItem[] = [];
    let finish!: (path: string) => void;
    let reject!: (reason: Error) => void;
    vi.mocked(invoke).mockImplementation(() => new Promise((resolve, fail) => { finish = resolve; reject = fail; }));
    const ctx: Parameters<typeof addGeneratedImagesToDrawerImpl>[0] = {
      GENERATED_IMAGE_CACHE_RETRY_DELAYS_MS: [], activeCanvasIdRef: { current: 'canvas' },
      canvasPanRef: { current: null }, isCanvasInteractingRef: { current: false }, isCanvasZoomingRef: { current: false },
      generatedImageCachePendingIdsRef: { current: new Set() }, generatedImageCachePromisesRef: { current: new Map() },
      webImageCacheDirRef: { current: '' }, ensureCanvasAiGeneratedFolder: () => 'generated',
      addGeneratedImagesToDrawer: vi.fn(), enqueueCanvasAiOutputThumbnailJob: vi.fn(),
      setActiveFolderId: vi.fn(), setActiveTab: vi.fn(),
      updateCanvasItemsImmediate: updater => { nodes = updater(nodes); return nodes; },
      updateDrawerItemsDeferred: updater => { drawer = updater(drawer); },
    };
    addGeneratedImagesToDrawerImpl(ctx, [image], { canvasOutputClientRequestId: 'old-request' });
    expect(invoke).toHaveBeenCalledOnce();
    if (change !== 'same') {
      drawer = [{ ...image, url: newSource, sourceUrl: newSource }];
      nodes[0].ai!.outputs = [{ id: 'slot', clientRequestId: 'new-request', status: 'success', url: newSource, sourceUrl: newSource }];
    }
    if (change === 'old-download-fails') reject(new Error('old download failed'));
    else finish('old.png');
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    if (change === 'same') {
      expect(drawer[0].path).toBe('old.png');
      expect(nodes[0].ai?.outputs?.[0].path).toBe('old.png');
    } else {
      expect(drawer[0]).toMatchObject({ url: newSource, sourceUrl: newSource });
      expect(drawer[0].path).toBeUndefined();
      expect(nodes[0].ai?.outputs?.[0]).toMatchObject({ clientRequestId: 'new-request', url: newSource, sourceUrl: newSource });
      expect(nodes[0].ai?.outputs?.[0].path).toBeUndefined();
    }
  },
);
