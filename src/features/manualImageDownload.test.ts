import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BufferItem } from '../types';
import type { CanvasImageItem } from './canvasModel';
import * as itemSelectors from '../utils/canvasItemSelectors';
import * as outputs from './canvasAiOutputs';
import { downloadBufferItemsImpl, exportFileNameForItemImpl, handleExportSelectedItemsImpl } from './drawer/controllers/drawerAssetActions';
import { imageDownloadName, manualSaveError, resolveOriginalImage, saveOriginalImageAs } from './manualImageDownload';
import { saveResultAs } from './settings/saveResultAs';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(), convertFileSrc: (path: string) => 'http://asset.localhost/' + encodeURIComponent(path),
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('./settings/saveResultAs', () => ({ saveResultAs: vi.fn() }));

const task = 'canvas_ai_default_0a9d28e8-e497-41df-baf9-e77f80a80fdf_z6et1-my3p1q07-360b21d6-bde8-4c40-a3d0-cc53f954b046';
const key = 'a'.repeat(64) + '.webp';
const stable = 'https://api.unmind.art/v1/ai/image-results/' + key;
const signed = 'https://example.cos.ap-singapore.myqcloud.com/generated-images/' + key + '?sign=expired';
const item: BufferItem = {
  id: 'canvas_ai_output_125abc', type: 'image', name: task, content: task,
  createdAt: new Date(2026, 11, 26, 15, 30, 12).getTime(), sourceUrl: signed,
};
const invokeNative = vi.mocked(invoke);
const save = vi.mocked(saveResultAs);
const exportFileNameForItem = (asset: BufferItem, index: number, used: Set<string>) => exportFileNameForItemImpl({
  extensionFromValue: value => value?.split('.').pop() || '', sanitizeExportFileName: name => name,
}, asset, index, used);
const ctx = { exportFileNameForItem, showToast: vi.fn(), webImageCacheDirRef: { current: 'D:/cache' } };

afterEach(() => { vi.resetAllMocks(); });

describe('manual Save As', () => {
  it('shortens task names without changing the recovery ID and keeps the actual image extension', () => {
    expect(imageDownloadName(item)).toBe('生成图片-20261226-153012-125abc.webp');
    expect(imageDownloadName({ ...item, name: task + '_2.png' }, 'D:/cache/verified.avif'))
      .toBe('生成图片-20261226-153012-125abc.avif');
    expect(item.name).toBe(task);
    expect(imageDownloadName({ ...item, name: '零件草图.v2.png' }, 'D:/cache/verified.jpg')).toBe('零件草图.v2.jpg');
    expect(imageDownloadName({ ...item, name: '海报/终稿:*?  ' })).toBe('海报_终稿___.webp');
    expect(imageDownloadName({ ...item, name: 'CON.png' })).toBe('_CON.webp');
    expect(imageDownloadName({ id: 'local', name: '手稿 #2', path: 'E:/作品 #2.avif' })).toBe('手稿 #2.avif');
    expect(imageDownloadName({ id: item.id, path: 'C:/cache/17777777777777777_' + task + '.jpg', createdAt: item.createdAt }))
      .toBe('生成图片-20261226-153012-125abc.jpg');
    expect(imageDownloadName({ ...item, name: '甲'.repeat(400) + '.png' }).length).toBeLessThan(110);
    expect(imageDownloadName({ id: 'original', name: '透明图', url: 'data:image/svg+xml;base64,AAAA' })).toBe('透明图.svg');
  });

  it.each([itemSelectors, outputs])('keeps the original URL on local and source-only successful outputs (%#)', selector => {
    const canvas = { item, ai: { type: 'image-generator' } } as CanvasImageItem;
    const result = { id: item.id, name: task, sourceUrl: stable, status: 'success' as const, mediaType: 'image' as const };
    const local = selector.createCanvasAiOutputBufferItem(canvas, { ...result, path: 'D:/old.webp', url: 'asset:old' }, 0);
    expect(local).toMatchObject({ name: task, path: 'D:/old.webp', sourceUrl: stable, originalUrl: stable });
    expect(selector.createCanvasAiOutputBufferItem(canvas, result, 0)).toMatchObject({ url: stable, sourceUrl: stable });
    expect(selector.getCanvasAiOutputDisplaySource({ ...result, status: 'working' })).toBe('');
  });

  it('recovers a stale canvas path, then saves the verified cache file under the selected name', async () => {
    const path = 'D:/old.png';
    const url = 'http://asset.localhost/' + encodeURIComponent(path);
    invokeNative.mockImplementation(async (command, args) => command === 'generated_image_file_mime'
      ? (args as { path: string }).path === path ? null : 'image/webp'
      : command === 'cache_web_image' ? 'D:/cache/original.webp' : undefined);
    save.mockResolvedValueOnce('C:/Desktop/我命名的图.webp');
    await downloadBufferItemsImpl(ctx, [{ ...item, path, url, thumbnail: 'asset:thumb.jpg' }], { feature: 'commercial_export' });
    expect(invokeNative).toHaveBeenNthCalledWith(1, 'generated_image_file_mime', { path });
    expect(invokeNative).toHaveBeenNthCalledWith(2, 'cache_web_image', {
      generatedResult: true, url: stable, dir: 'D:/cache', name: '生成图片-20261226-153012-125abc.webp',
    });
    expect(save).toHaveBeenCalledWith({ defaultPath: '生成图片-20261226-153012-125abc.webp',
      filters: [{ name: 'WEBP 图片', extensions: ['webp'] }] });
    expect(invokeNative).toHaveBeenNthCalledWith(3, 'generated_image_file_mime', { path: 'D:/cache/original.webp' });
    expect(invokeNative).toHaveBeenNthCalledWith(4, 'save_item_source_as', {
      source: 'D:/cache/original.webp', dest: 'C:/Desktop/我命名的图.webp', itemType: 'image', feature: 'commercial_export',
    });
    expect(ctx.showToast).toHaveBeenLastCalledWith('已下载');
  });

  it('uses an existing local file offline and never saves after cancellation', async () => {
    invokeNative.mockResolvedValue('image/webp');
    save.mockResolvedValueOnce(null);
    expect(await saveOriginalImageAs({ ...item, name: '封面 #1', path: 'D:/local #1.webp' })).toBe(false);
    expect(save).toHaveBeenCalledWith({ defaultPath: '封面 #1.webp', filters: [{ name: 'WEBP 图片', extensions: ['webp'] }] });
    expect(invokeNative).toHaveBeenCalledExactlyOnceWith('generated_image_file_mime', { path: 'D:/local #1.webp' });
  });

  it('keeps non-generated SVG files on the normal local path and skips the generated-format check', async () => {
    invokeNative.mockResolvedValueOnce('file');
    await expect(resolveOriginalImage({ id: 'vector', name: '矢量图', path: 'D:/vector.svg' }))
      .resolves.toEqual({ source: 'D:/vector.svg', name: '矢量图.svg' });
    expect(invokeNative).toHaveBeenCalledExactlyOnceWith('path_kind', { path: 'D:/vector.svg' });
  });

  it('uses native image bytes for the extension even if both the cached file and URL say otherwise', async () => {
    invokeNative.mockResolvedValueOnce('image/jpeg');
    save.mockResolvedValueOnce('E:/原图.jpg');
    await saveOriginalImageAs({ ...item, name: '原图.png', path: 'D:/old.png' });
    expect(save).toHaveBeenCalledWith({ defaultPath: '原图.jpg', filters: [{ name: 'JPG 图片', extensions: ['jpg'] }] });
    expect(invokeNative).toHaveBeenLastCalledWith('save_item_source_as', expect.objectContaining({ source: 'D:/old.png' }));
  });

  it('does not copy a damaged cache even if a shared transfer returns the same path', async () => {
    const path = 'D:/empty.png';
    invokeNative.mockResolvedValue(null);
    save.mockResolvedValueOnce('E:/saved.webp');
    await saveOriginalImageAs({ ...item, path }, { restore: async () => path });
    expect(invokeNative).toHaveBeenLastCalledWith('save_item_source_as', expect.objectContaining({ source: stable }));
  });

  it('retries a vanished source once using the same destination and feature without re-opening Save As', async () => {
    const path = 'D:/cleaned.webp';
    const dest = 'E:/新名字.webp';
    const feature = 'commercial_export';
    invokeNative.mockResolvedValueOnce('image/webp').mockRejectedValueOnce('unsupported source: ' + path)
      .mockResolvedValueOnce(null).mockRejectedValueOnce('unsupported source: ' + stable);
    save.mockResolvedValueOnce(dest);
    await expect(saveOriginalImageAs({ ...item, path }, { feature })).rejects.toContain(stable);
    expect(save).toHaveBeenCalledTimes(1);
    expect(invokeNative.mock.calls).toEqual([
      ['generated_image_file_mime', { path }],
      ['save_item_source_as', { source: path, dest, itemType: 'image', feature }],
      ['generated_image_file_mime', { path }],
      ['save_item_source_as', { source: stable, dest, itemType: 'image', feature }],
    ]);
  });

  it.each(['feature_not_licensed: 未授权', 'expired: 已过期', 'Access denied (os error 5)', 'disk full (os error 112)',
    'path not found (os error 3)', 'io_error: no file (os error 2)'])('never retries a permission or destination failure: %s', async error => {
    invokeNative.mockResolvedValueOnce('image/webp').mockRejectedValueOnce(error);
    save.mockResolvedValueOnce('E:/saved.webp');
    await expect(saveOriginalImageAs({ ...item, path: 'D:/source.webp' })).rejects.toBe(error);
    expect(invokeNative).toHaveBeenCalledTimes(2);
  });

  it.each(['image/webp', undefined])('does not retry an ambiguous OS error unless a second probe confirms loss (%s)', async mime => {
    const error = 'file not found (os error 2)';
    invokeNative.mockResolvedValueOnce('image/webp').mockRejectedValueOnce(error);
    if (mime) invokeNative.mockResolvedValueOnce(mime);
    else invokeNative.mockRejectedValueOnce(new Error('probe unavailable'));
    save.mockResolvedValueOnce('E:/saved.webp');
    await expect(saveOriginalImageAs({ ...item, path: 'D:/valid.webp' })).rejects.toBe(error);
    expect(invokeNative).toHaveBeenCalledTimes(3);
  });

  it('can save to another disk when the local result cache is unavailable', async () => {
    invokeNative.mockRejectedValueOnce(new Error('cache full')).mockResolvedValue(undefined);
    save.mockResolvedValueOnce('E:/saved.webp');
    expect(await saveOriginalImageAs(item)).toBe(true);
    expect(invokeNative).toHaveBeenLastCalledWith('save_item_source_as', expect.objectContaining({
      source: stable, dest: 'E:/saved.webp', itemType: 'image',
    }));
  });

  it('never exports a preview or an image label as the original', async () => {
    const path = 'D:/previews/small.png';
    const thumbnail = 'https://asset.localhost/' + encodeURIComponent(path);
    for (const input of [
      { id: 'a', thumbnail, path, url: thumbnail, content: '图片' },
      { id: 'b', url: 'D:/cache/thumbs/512/abc.alpha-v2.jpg' },
      { id: 'c', path: '', url: '', content: '图片' },
    ]) {
      await expect(resolveOriginalImage(input)).rejects.toThrow('original_image_missing');
    }
    expect(invokeNative).not.toHaveBeenCalled();
    await downloadBufferItemsImpl(ctx, [{ ...item, path, url: thumbnail, thumbnail, sourceUrl: undefined }]);
    expect(ctx.showToast).toHaveBeenCalledWith(expect.stringContaining('找不到原图'));
    expect(save).not.toHaveBeenCalled();
  });

  it.each(['export', 'download'])('deduplicates batch names and checks the original source in %s', async method => {
    const items = [
      { ...item, name: 'Scene.png', path: 'D:/lost.png' },
      { ...item, name: 'scene.jpg', id: 'other', path: 'D:/actual.jpg' },
    ];
    vi.mocked(open).mockResolvedValueOnce('C:\\Desktop');
    invokeNative.mockImplementation(async (command, args) => command === 'cache_web_image' ? 'D:/cache/result.webp'
      : (args as { path: string }).path === 'D:/lost.png' ? null : 'image/webp');
    if (method === 'export') await handleExportSelectedItemsImpl({
      ...ctx, items, selectedIds: items.map(asset => asset.id), setSelectedIds: vi.fn(), setIsSelectMode: vi.fn(),
    });
    else await downloadBufferItemsImpl(ctx, items);
    expect(invokeNative.mock.calls.filter(([command]) => command === 'save_item_source_as').map(([, args]) => args))
      .toMatchObject([
        { source: 'D:/cache/result.webp', dest: 'C:\\Desktop\\Scene.webp', feature: 'batch_render' },
        { source: 'D:/actual.jpg', dest: 'C:\\Desktop\\scene_2.webp', feature: 'batch_render' },
      ]);
  });

  it('distinguishes entitlement, destination and expiry problems without exposing a signed URL', () => {
    expect(manualSaveError('feature_not_licensed: 授权未包含商业导出')).toContain('授权未包含商业导出');
    expect(manualSaveError('Access is denied. (os error 5)')).toContain('不可写');
    expect(manualSaveError('系统找不到指定的路径。 (os error 3)')).toContain('其他保存位置');
    expect(manualSaveError('file not found (os error 2)')).toContain('找不到原图');
    expect(manualSaveError('file locked (os error 32)')).toContain('占用');
    expect(manualSaveError('path too long (os error 206)')).toContain('路径太长');
    expect(manualSaveError('HTTP 状态码：410 ' + signed)).toContain('已失效');
    expect(manualSaveError('HTTP 状态码：410 ' + signed)).not.toContain('sign=');
  });
});
