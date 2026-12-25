import { convertFileSrc, invoke, isTauri } from '@tauri-apps/api/core';
import { blobToDataUrl } from '../../../utils/canvasImageData';
import type { CanvasLayerGroup, LayerAsset, LayerOutput } from './canvasLayerTypes';
import { canvasLayerMockUrl, layerImageByteLength, maximumReferenceBytes } from './canvasLayerApi';

export const layerAssetUrl = (path: string) => /^https?:\/\//.test(path) ? path : convertFileSrc(path);
export const orderedLayers = (group: CanvasLayerGroup) => [...group.layers].sort((a, b) => a.order - b.order);
const maxLayerEdge = 8192;

// Allow a scaled layer to extend beyond the document, but bound each RGBA
// surface to the same pixel budget as the largest supported input.
export function checkLayerCanvasSize(width: number, height: number) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1
    || Math.max(width, height) > maxLayerEdge * 2 || width * height > maxLayerEdge ** 2) {
    throw new Error('图层像素尺寸超出范围，请缩小图层后重试。');
  }
}

export function loadLayerImage(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    if (/^(https?:\/\/|asset:)/i.test(src)) image.crossOrigin = 'anonymous';
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('无法读取图层素材'));
    image.src = src;
  });
}
export const makeLayerCanvas = (width: number, height: number) => {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法创建图层画布');
  return { canvas, context };
};
export async function drawLayerAsset(context: CanvasRenderingContext2D, asset: LayerAsset, x = 0, y = 0) {
  const image = await loadLayerImage(layerAssetUrl(asset.path));
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, x, y, asset.width, asset.height);
}
export async function composeLayerGroup(group: CanvasLayerGroup, maxEdge = Infinity) {
  const scale = Math.min(1, maxEdge / Math.max(group.width, group.height));
  const width = Math.max(1, Math.round(group.width * scale)), height = Math.max(1, Math.round(group.height * scale));
  checkLayerCanvasSize(width, height);
  const { canvas, context } = makeLayerCanvas(width, height);
  context.scale(canvas.width / group.width, canvas.height / group.height);
  await drawLayerAsset(context, group.base);
  for (const layer of orderedLayers(group)) {
    if (layer.hidden) continue;
    context.globalAlpha = layer.opacity;
    await drawLayerAsset(context, layer, layer.x, layer.y);
  }
  return canvas;
}
export async function saveLayerPng(dataUrl: string, name: string) {
  if (canvasLayerMockUrl && !isTauri()) {
    const response = await fetch(canvasLayerMockUrl + '/fixture/cache', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ image: dataUrl }) });
    if (!response.ok) throw new Error('无法保存本地图层缓存');
    return (await response.json() as { url: string }).url;
  }
  return invoke<string>('save_dropped_file', { fileName: name + '.png', dataUrl, generatedResult: true });
}
export async function cacheLayerComposite(group: CanvasLayerGroup, name: string) {
  const full = await composeLayerGroup(group);
  const scale = Math.min(1, 640 / Math.max(group.width, group.height));
  const thumb = makeLayerCanvas(Math.max(1, Math.round(group.width * scale)), Math.max(1, Math.round(group.height * scale)));
  try {
    thumb.context.imageSmoothingQuality = 'high';
    thumb.context.drawImage(full, 0, 0, thumb.canvas.width, thumb.canvas.height);
    const [path, thumbnail] = await Promise.all([
      saveLayerPng(full.toDataURL('image/png'), name),
      saveLayerPng(thumb.canvas.toDataURL('image/png'), name + '-preview'),
    ]);
    return { path, url: layerAssetUrl(path), thumbnail: layerAssetUrl(thumbnail) };
  } finally {
    full.width = full.height = thumb.canvas.width = thumb.canvas.height = 0;
  }
}
export async function cacheLayerResult(output: LayerOutput, name: string, cacheImage: (source: string, name: string) => Promise<string>) {
  const paths: string[] = [];
  for (const [index, asset] of output.assets.entries()) {
    if (!/^https?:\/\//.test(asset)) throw new Error('图层素材链接无效');
    if (!isTauri()) { paths.push(asset); continue; }
    const fileName = name + '-' + index;
    // Retry only the failed download. Earlier layers and the paid job stay intact.
    let cachedPath = '';
    for (let attempt = 0; ; attempt++) {
      try {
        cachedPath = await cacheImage(asset, fileName + '.png');
        if (!cachedPath) throw new Error('图层素材未保存到本地');
        break;
      } catch (error) {
        if (attempt >= 2) throw error;
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }
    // Read through the native command and keep the original PNG in canvas storage.
    const dataUrl = await invoke<string>('read_local_image_data_url', { path: cachedPath });
    paths.push(await saveLayerPng(dataUrl, fileName));
  }
  const resolve = <T extends Omit<LayerAsset, 'path'> & { asset: number }>(input: T) => {
    const { asset, ...metadata } = input;
    const path = paths[asset];
    if (!path) throw new Error('图层素材不完整');
    return { ...metadata, path };
  };
  return output.operation === 'split'
    ? { group: { width: output.width, height: output.height, base: resolve(output.base), layers: output.layers.map(resolve) } }
    : { asset: resolve(output.image) };
}
// The layer endpoint caps each side independently of the output model's
// resolution. Limit only the request copy, never the canvas asset.
const maxInlineBytes = 20 * 1024 ** 2;
function encodeLayerInput(canvas: HTMLCanvasElement, type: string, quality?: number) {
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
    if (!blob?.size || blob.type !== type) reject(new Error('图层输入图片编码失败，请检查原图或换一张图片。'));
    else resolve(blob);
  }, type, quality));
}

export async function normalizeLayerInput(dataUrl: string, referenceUpload = false) {
  // Decode to the same visible orientation as the selection preview, including EXIF-rotated photos.
  const source = await loadLayerImage(dataUrl);
  const { naturalWidth: width, naturalHeight: height } = source;
  if (!width || !height) throw new Error('图层输入图片尺寸无效。');
  let scale = Math.min(1, maxLayerEdge / Math.max(width, height));
  const maxBytes = referenceUpload ? maximumReferenceBytes : maxInlineBytes;
  if (scale === 1 && dataUrl.startsWith('data:image/png;base64,') && layerImageByteLength(dataUrl) <= maxBytes) return dataUrl;
  const jpeg = /^data:image\/jpe?g;base64,/i.test(dataUrl);
  const { canvas, context } = makeLayerCanvas(1, 1);
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = 'high';
      context.drawImage(source, 0, 0, canvas.width, canvas.height);
      let size = 0;
      for (const quality of jpeg ? [0.92, 0.85, 0.76] : [undefined]) {
        const blob = await encodeLayerInput(canvas, jpeg ? 'image/jpeg' : 'image/png', quality);
        if (blob.size <= maxBytes) return await blobToDataUrl(blob);
        size = blob.size;
      }
      // Retry from the original to avoid repeated resampling or lost alpha.
      scale *= 0.95 * Math.sqrt(maxBytes / size);
    }
    throw new Error('图层输入图片压缩后仍超出大小限制，请缩小原图后再试。');
  } finally {
    canvas.width = canvas.height = 0;
  }
}
