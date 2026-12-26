import { afterEach, expect, it, vi } from 'vitest';
import { cmfModelSelection, cmfUsageLabel, prepareCmfVisionImage } from './cmfAiFlow';
import { loadLayerImage, makeLayerCanvas } from '../canvas/layers/canvasLayerAssets';

vi.mock('../canvas/layers/canvasLayerAssets', () => ({ loadLayerImage: vi.fn(), makeLayerCanvas: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('uses the last available chat model without changing chat or exposing aliases', () => {
  vi.stubGlobal('localStorage', { getItem: () => 'vision-b' });
  const options = ['auto', 'vision-a', 'Vision-B', 'vision-b', 'recommended'];
  expect(cmfModelSelection(options, 'vision-a', '')).toEqual({ models: ['vision-a', 'Vision-B'], model: 'Vision-B' });
  expect(cmfModelSelection(options, 'Vision-B', 'VISION-A').model).toBe('vision-a');
  expect(cmfModelSelection(['vision-c'], 'vision-a', 'vision-b').model).toBe('vision-c');
  expect(cmfModelSelection(['default'], 'default', 'auto').model).toBe('');
});

it('does not estimate charges or count cache hits twice', () => {
  const usage = { requestId: 'cmf', text: '' };
  expect(cmfUsageLabel(usage)).toBe('');
  expect(cmfUsageLabel({ ...usage, inputTokens: 1000, outputTokens: 40, cachedTokens: 900, settledCredits: '0' }))
    .toBe('1,040 token · 已结算 0 积分');
  expect(cmfUsageLabel({ ...usage, inputTokens: 15, outputTokens: 4, totalTokens: 22 })).toBe('22 token');
});

it.each([[3600, 1800, 1800, 900], [300, 480, 300, 480], [1000, 4000, 450, 1800]])(
  'keeps anchors in the original %i × %i image coordinate system', async (w, h, width, height) => {
    const image = { naturalWidth: w, naturalHeight: h } as HTMLImageElement;
    const canvas = { width, height, toDataURL: () => 'data:image/jpeg;base64,AAAA' };
    const context = { drawImage: vi.fn(), fillRect: vi.fn() };
    vi.mocked(loadLayerImage).mockResolvedValueOnce(image);
    vi.mocked(makeLayerCanvas).mockReturnValueOnce({ canvas, context } as unknown as ReturnType<typeof makeLayerCanvas>);
    await prepareCmfVisionImage('data:image/png;base64,AAAA', new AbortController().signal);
    expect(makeLayerCanvas).toHaveBeenCalledWith(width, height);
    expect(context.drawImage).toHaveBeenCalledWith(image, 0, 0, width, height);
    expect(canvas.width).toBe(0);
  },
);

it('does not read external sources or cancelled images', async () => {
  const task = new AbortController();
  await expect(prepareCmfVisionImage('https://example.test/x.jpg', task.signal)).rejects.toThrow();
  task.abort();
  await expect(prepareCmfVisionImage('data:image/png;base64,AAAA', task.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(loadLayerImage).not.toHaveBeenCalled();
});
