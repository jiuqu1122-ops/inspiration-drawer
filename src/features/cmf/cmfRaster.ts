import { loadLayerImage, makeLayerCanvas } from '../canvas/layers/canvasLayerAssets';
import type { CmfPoint, CmfView } from './cmfProject';

const readDataUrl = (file: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});

export async function readCmfImage(file: Blob) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 32 * 1024 ** 2) throw new Error('请选择 32 MB 以内的 PNG、JPG 或 WebP。');
  const image = await readDataUrl(file);
  const decoded = await loadLayerImage(image);
  const width = decoded.naturalWidth, height = decoded.naturalHeight;
  if (width * height > 24_000_000) throw new Error('产品图最大支持 2400 万像素。');
  return { image, width, height };
}

export function maskDataUrl(alpha: Uint8ClampedArray, width: number, height: number) {
  if (!alpha.some(Boolean)) throw new Error('当前点没有得到部件区域，请换一个位置。');
  const { canvas, context } = makeLayerCanvas(width, height);
  const pixels = context.createImageData(width, height);
  for (let index = 0; index < alpha.length; index++) pixels.data[index * 4 + 3] = alpha[index];
  context.putImageData(pixels, 0, 0);
  return canvas.toDataURL('image/png');
}

export async function maskFromIdImage(view: CmfView, point: CmfPoint) {
  if (!view.idImage) throw new Error('请先导入该视图的 ID 色图。');
  const picture = await loadLayerImage(view.idImage);
  const width = picture.naturalWidth, height = picture.naturalHeight;
  if (width !== view.width || height !== view.height) throw new Error('ID 色图尺寸和产品图不一致。');
  const { context } = makeLayerCanvas(width, height);
  context.drawImage(picture, 0, 0);
  const rgba = context.getImageData(0, 0, width, height).data;
  const start = 4 * (Math.min(height - 1, Math.floor(point.y * height)) * width + Math.min(width - 1, Math.floor(point.x * width)));
  if (rgba[start + 3] < 128) throw new Error('这里是透明背景，请点击部件色块。');
  const alpha = new Uint8ClampedArray(width * height);
  const [r, g, b] = rgba.subarray(start, start + 3);
  for (let i = 0; i < alpha.length; i++) {
    const pixel = i * 4;
    if (rgba[pixel + 3] > 127 && Math.abs(rgba[pixel] - r) + Math.abs(rgba[pixel + 1] - g) + Math.abs(rgba[pixel + 2] - b) <= 16) alpha[i] = 255;
  }
  return maskDataUrl(alpha, width, height);
}
