import { fetchCmfReference, normalizeReferenceHex, readColorMatches, readColorSearch } from './cmfReference';

export type CmfColorQuery = {
  mode: 'nearest' | 'colorSearch';
  hex: string;
  text: string;
  library: string;
  section: string;
};

export async function queryCmfColors({ mode, hex, text, library, section }: CmfColorQuery) {
  const nearest = mode === 'nearest';
  const value = nearest ? normalizeReferenceHex(hex) : text.trim();
  if (!value) throw new Error(nearest ? '请输入六位 HEX 颜色。' : '请输入色号或名称。');
  const response = await fetchCmfReference('colorkit', mode, {
    value,
    ...(library && { library }),
    ...(nearest && library && section && { section }),
  });
  return nearest ? readColorMatches(response) : readColorSearch(response);
}

/** Only the original pixel is read. The surrounding pixels are for the magnifier. */
export function previewCmfPixel(
  image: HTMLImageElement, canvas: HTMLCanvasElement, x: number, y: number,
) {
  const { naturalWidth: width, naturalHeight: height } = image;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || !width || !height) throw new Error('无法读取产品图，请重新打开视图。');
  x = Math.max(0, Math.min(width - 1, Math.floor(x)));
  y = Math.max(0, Math.min(height - 1, Math.floor(y)));
  const size = canvas.width, center = Math.floor(size / 2);
  ctx.clearRect(0, 0, size, size);
  ctx.drawImage(image, x - center, y - center, size, size, 0, 0, size, size);
  const [r, g, b, a] = ctx.getImageData(center, center, 1, 1).data;
  const hex = a ? '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase() : '';
  return { x, y, hex };
}
