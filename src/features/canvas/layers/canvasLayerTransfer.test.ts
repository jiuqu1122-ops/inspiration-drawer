import { invoke, isTauri } from '@tauri-apps/api/core';
import { afterEach, expect, it, vi } from 'vitest';
import { getLayerCatalog, prepareLayerRequestImage, submitLayer } from './canvasLayerApi';
import { cacheLayerResult, normalizeLayerInput } from './canvasLayerAssets';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: vi.fn(() => true) }));

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('uploads the exact normalized bytes before submitting only the image reference', async () => {
  const native = vi.mocked(invoke);
  const image = 'data:image/png;base64,AAAA';
  const key = 'reference-images/input.png';
  vi.mocked(isTauri).mockReturnValue(true);
  native.mockResolvedValueOnce({ edit: [], referenceUpload: true })
    .mockResolvedValueOnce([key]).mockResolvedValueOnce({ status: 'processing' });

  const catalog = await getLayerCatalog();
  const source = await prepareLayerRequestImage(image, catalog.referenceUpload === true);
  const request = { operation: 'split' as const, clientRequestId: 'canvas-layer-test', image: source, prompt: '', expectedCredits: '35' };
  await submitLayer(request);

  expect(native.mock.calls).toEqual([
    ['cloud_canvas_layer_catalog'],
    ['upload_wallet_reference_images', { sources: [image], preserveImage: true }],
    ['submit_cloud_canvas_layer', { request: { ...request, image: key } }],
  ]);
});

it('keeps the original inline request for older servers and images larger than the signed upload limit', async () => {
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(invoke).mockResolvedValueOnce({ split: [], edit: [] });
  const catalog = await getLayerCatalog();
  const smallImage = 'data:image/jpeg;base64,AAAA';
  const largeImage = 'data:image/png;base64,' + 'A'.repeat(4 * Math.ceil((10 * 1024 * 1024 + 1) / 3));
  expect(await prepareLayerRequestImage(smallImage, catalog.referenceUpload === true)).toBe(smallImage);
  expect(await prepareLayerRequestImage(largeImage, true)).toBe(largeImage);
  expect(invoke).toHaveBeenCalledExactlyOnceWith('cloud_canvas_layer_catalog');
});

it('keeps a failed signed upload separate from the layer task submission', async () => {
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(invoke).mockRejectedValueOnce('上传图片文件失败：连接超时');
  await expect(prepareLayerRequestImage('data:image/jpeg;base64,AAAA', true)).rejects.toThrow('上传图片文件失败：连接超时');
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('persists the original layer PNG through native file commands without a WebView fetch', async () => {
  vi.mocked(isTauri).mockReturnValue(true);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const resultUrl = 'https://api.unmind.art/v1/ai/image-results/fixture';
  const cachedPath = 'C:/cache/alpha.png';
  const savedPath = 'C:/uploads/edit-result.png';
  const image = 'data:image/png;base64,AAAA';
  const cacheImage = vi.fn().mockResolvedValue(cachedPath);
  vi.mocked(invoke).mockResolvedValueOnce(image).mockResolvedValueOnce(savedPath);
  const dimensions = { width: 640, height: 480, alpha: true, transparent: true };
  const result = await cacheLayerResult({ operation: 'edit', assets: [resultUrl], image: { asset: 0, ...dimensions } }, 'edit-result', cacheImage);

  expect(result).toEqual({ asset: { path: savedPath, ...dimensions } });
  expect(cacheImage).toHaveBeenCalledExactlyOnceWith(resultUrl, 'edit-result-0.png');
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ['read_local_image_data_url', { path: cachedPath }],
    ['save_dropped_file', { fileName: 'edit-result-0.png', dataUrl: image, generatedResult: true }],
  ]);
  expect(fetch).not.toHaveBeenCalled();
});

it('retries just the interrupted layer without downloading the base again', async () => {
  vi.useFakeTimers();
  vi.mocked(isTauri).mockReturnValue(true);
  const cacheImage = vi.fn().mockResolvedValueOnce('base.png')
    .mockRejectedValueOnce(new Error('connection reset')).mockResolvedValueOnce('top.png');
  vi.mocked(invoke).mockResolvedValueOnce('data:image/png;base64,AAAA').mockResolvedValueOnce('saved-base.png')
    .mockResolvedValueOnce('data:image/png;base64,BBBB').mockResolvedValueOnce('saved-top.png');
  const assets = ['https://example.test/base', 'https://example.test/top'];
  const dimensions = { width: 40, height: 40, alpha: true, transparent: true };
  const result = cacheLayerResult({ operation: 'split', ...dimensions, assets, base: { asset: 0, ...dimensions },
    layers: [{ ...dimensions, asset: 1, x: 0, y: 0, name: 'top', id: 'top', opacity: 1, order: 0 }],
  }, 'existing', cacheImage);
  await vi.runAllTimersAsync();
  expect((await result).group?.layers[0].path).toBe('saved-top.png');
  expect(cacheImage.mock.calls.map(args => args[0])).toEqual([assets[0], assets[1], assets[1]]);
});

function inputFixture(width: number, height: number, sizes: (number | null)[] = []) {
  const drawImage = vi.fn();
  const toBlob = vi.fn((finish: BlobCallback, type: string) => {
    const size = sizes.length ? sizes.shift() : 3;
    finish(size === null ? null : { size, type } as Blob);
  });
  const canvas = { width: 0, height: 0, getContext: () => ({ drawImage }), toBlob };
  vi.stubGlobal('document', { createElement: () => canvas });
  vi.stubGlobal('FileReader', class {
    result = '';
    onload?: () => void;
    readAsDataURL(blob: Blob) { this.result = 'data:' + blob.type + ';base64,BAAA'; this.onload?.(); }
  });
  vi.stubGlobal('Image', class MockImage {
    naturalWidth = width;
    naturalHeight = height;
    onload?: () => void;
    set src(_value: string) { this.onload?.(); }
  });
  return { drawImage, toBlob, canvas };
}

it('preserves the visible JPEG dimensions and passes transparent PNG through unchanged', async () => {
  const { drawImage, toBlob } = inputFixture(2752, 1536);
  const png = 'data:image/png;base64,AAAA';
  expect(await normalizeLayerInput(png)).toBe(png);
  expect(drawImage).not.toHaveBeenCalled();
  expect(await normalizeLayerInput('data:image/jpeg;base64,AAAA')).toBe('data:image/jpeg;base64,BAAA');
  expect(drawImage).toHaveBeenCalledExactlyOnceWith(expect.anything(), 0, 0, 2752, 1536);
  expect(toBlob).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 'image/jpeg', 0.92);
});

function pngDataUrl(bytes: number) {
  const padding = (3 - bytes % 3) % 3;
  return 'data:image/png;base64,' + 'A'.repeat(4 * Math.ceil(bytes / 3) - padding) + '='.repeat(padding);
}

it.each([[true, 10], [false, 20]] as const)('keeps exact PNG bytes for referenceUpload=%s up to %d MiB and re-encodes one byte over', async (referenceUpload, limitMiB) => {
  const { toBlob } = inputFixture(8192, 4608);
  const limit = limitMiB * 1024 ** 2;
  const exact = pngDataUrl(limit);
  const over = pngDataUrl(limit + 1);
  expect(await normalizeLayerInput(exact, referenceUpload) === exact).toBe(true);
  expect(toBlob).not.toHaveBeenCalled();
  expect(await normalizeLayerInput(over, referenceUpload)).toBe('data:image/png;base64,BAAA');
  expect(toBlob).toHaveBeenCalledTimes(1);
  if (referenceUpload) {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(invoke).mockResolvedValueOnce(['reference-images/exact.png']);
    expect(await prepareLayerRequestImage(exact, true)).toBe('reference-images/exact.png');
    expect(await prepareLayerRequestImage(over, true) === over).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
  }
});

it.each([[true, 10], [false, 20]] as const)('checks JPEG blob sizes against the referenceUpload=%s limit of %d MiB', async (referenceUpload, limitMiB) => {
  const limit = limitMiB * 1024 ** 2;
  const { toBlob, drawImage } = inputFixture(8192, 4608, [limit + 1, limit]);
  await normalizeLayerInput('data:image/jpeg;base64,AAAA', referenceUpload);
  expect(toBlob).toHaveBeenCalledTimes(2);
  expect(drawImage).toHaveBeenCalledTimes(1);
});

it.each([
  ['jpeg', 10880, 6120, 8192, 4608],
  ['png', 6120, 10880, 4608, 8192],
  ['png', 8193, 10, 8192, 10],
] as const)('scales %s %d × %d to the server edge limit even if the file is tiny', async (type, width, height, w, h) => {
  const { drawImage, canvas } = inputFixture(width, height);
  expect(await normalizeLayerInput('data:image/' + type + ';base64,AAAA')).toBe('data:image/' + type + ';base64,BAAA');
  expect(drawImage).toHaveBeenCalledExactlyOnceWith(expect.anything(), 0, 0, w, h);
  expect([canvas.width, canvas.height]).toEqual([0, 0]);
});

it('checks encoded JPEG bytes before uploading and lowers quality before shrinking again', async () => {
  const { toBlob, drawImage } = inputFixture(10880, 6120, [21 * 1024 ** 2, 3]);
  const normalized = await normalizeLayerInput('data:image/jpeg;base64,AAAA');
  expect(drawImage).toHaveBeenCalledTimes(1);
  expect(toBlob).toHaveBeenCalledTimes(2);
  expect(toBlob).toHaveBeenLastCalledWith(expect.any(Function), 'image/jpeg', expect.any(Number));
  vi.mocked(invoke).mockResolvedValueOnce(['reference-images/resized.jpg']);
  await expect(prepareLayerRequestImage(normalized, true)).resolves.toBe('reference-images/resized.jpg');
  expect(invoke).toHaveBeenCalledExactlyOnceWith('upload_wallet_reference_images', { sources: [normalized], preserveImage: true });
});

it('scales a byte-heavy PNG again without flattening its alpha', async () => {
  const { toBlob, drawImage } = inputFixture(9216, 4608, [26 * 1024 ** 2, 3]);
  await expect(normalizeLayerInput('data:image/png;base64,AAAA')).resolves.toContain('data:image/png;');
  expect(drawImage).toHaveBeenCalledTimes(2);
  expect(toBlob.mock.calls.every(([, type]) => type === 'image/png')).toBe(true);
});

it('does not submit the oversized original after an encoding failure', async () => {
  const { canvas } = inputFixture(10880, 6120, [null]);
  await expect(normalizeLayerInput('data:image/jpeg;base64,AAAA')).rejects.toThrow('编码');
  expect([canvas.width, canvas.height]).toEqual([0, 0]);
  expect(invoke).not.toHaveBeenCalled();
});
