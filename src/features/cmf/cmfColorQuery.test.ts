import { invoke } from '@tauri-apps/api/core';
import { describe, expect, it, vi } from 'vitest';
import { previewCmfPixel, queryCmfColors, type CmfColorQuery } from './cmfColorQuery';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

describe('CMF product image sampling', () => {
  const image = { naturalWidth: 1800, naturalHeight: 960 } as HTMLImageElement;

  it('clips edge points and samples only the center of a small magnifier', () => {
    const ctx = {
      clearRect: vi.fn(), drawImage: vi.fn(),
      getImageData: vi.fn().mockReturnValue({ data: [0, 14, 195, 255] }),
    };
    const canvas = { width: 11, getContext: () => ctx } as unknown as HTMLCanvasElement;
    expect(previewCmfPixel(image, canvas, 1800, -1)).toEqual({ x: 1799, y: 0, hex: '#000EC3' });
    expect(ctx.drawImage).toHaveBeenCalledWith(image, 1794, -5, 11, 11, 0, 0, 11, 11);
    expect(ctx.getImageData).toHaveBeenCalledWith(5, 5, 1, 1);
    ctx.getImageData.mockReturnValueOnce({ data: [0, 0, 0, 0] });
    expect(previewCmfPixel(image, canvas, 10.7, 25.9)).toEqual({ x: 10, y: 25, hex: '' });
    expect(ctx.clearRect).toHaveBeenCalledTimes(2);
  });
});

describe('ColorKit query isolation', () => {
  const query: CmfColorQuery = { mode: 'nearest', hex: '40688a', text: '  深蓝 ', library: 'demo', section: 'coated' };
  const color = { id: 'demo:002', library: 'demo', code: '002', hex: '#40688A' };
  const request = vi.mocked(invoke);

  it('sends just the sampled HEX and active filters when matching', async () => {
    const results = [{ color, distance: { de2000: 0 } }];
    request.mockResolvedValueOnce({ structuredContent: { result: JSON.stringify({ results }) } });
    expect(await queryCmfColors(query)).toEqual(results);
    expect(request).toHaveBeenLastCalledWith('desktop_harness_capability', {
      request: { operation: 'mcp_reference', source: 'colorkit', action: 'nearest', value: '#40688A', library: 'demo', section: 'coated' },
    });
  });

  it('searches by keyword without passing the old HEX or section, and accepts results without distance', async () => {
    request.mockResolvedValueOnce({ content: [{ type: 'text', text: JSON.stringify({ items: [color] }) }] });
    expect(await queryCmfColors({ ...query, mode: 'colorSearch' })).toEqual([{ color }]);
    expect(request).toHaveBeenLastCalledWith('desktop_harness_capability', {
      request: { operation: 'mcp_reference', source: 'colorkit', action: 'colorSearch', value: '深蓝', library: 'demo' },
    });
  });

  it('rejects blank keywords and invalid samples before querying the service', async () => {
    request.mockClear();
    await expect(queryCmfColors({ ...query, mode: 'colorSearch', text: ' ' })).rejects.toThrow('色号');
    await expect(queryCmfColors({ ...query, hex: 'bad' })).rejects.toThrow('HEX');
    expect(request).not.toHaveBeenCalled();
  });

  it('surfaces service failures and leaves retry available without old filters', async () => {
    request.mockResolvedValueOnce({ isError: true }).mockResolvedValueOnce({ structuredContent: { result: '{"results":[]}' } });
    await expect(queryCmfColors(query)).rejects.toThrow('重试');
    expect(await queryCmfColors({ ...query, library: '' })).toEqual([]);
    expect(request).toHaveBeenLastCalledWith('desktop_harness_capability', {
      request: { operation: 'mcp_reference', source: 'colorkit', action: 'nearest', value: '#40688A' },
    });
  });
});
