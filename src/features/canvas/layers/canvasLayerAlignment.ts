import { layerAssetUrl, loadLayerImage, makeLayerCanvas, orderedLayers } from './canvasLayerAssets';
import type { CanvasLayer, CanvasLayerGroup } from './canvasLayerTypes';
import type { LayerRaster } from './canvasLayerMatcher';
import type { RegistrationInput, RegistrationResult } from './canvasLayerRegistration';

export const isLocalLayerSource = (src: string) =>
  /^(?:asset:|https?:\/\/asset\.localhost\/|data:image\/|blob:)/i.test(src);

export function layerOriginal(group: CanvasLayerGroup, layer: CanvasLayer): NonNullable<CanvasLayer['original']> {
  const { x, y, width, height, order } = layer;
  const full = group.width === width && group.height === height;
  return layer.original ?? { x: full ? 0 : x, y: full ? 0 : y, width, height, order };
}

export function maxLayerScale(width: number, height: number) {
  return Math.min(4, 16384 / Math.max(width, height), 8192 / Math.sqrt(width * height));
}

function register(input: RegistrationInput, timeout: number): Promise<RegistrationResult> {
  const worker = new Worker(new URL('./canvasLayerRegistrationWorker.ts', import.meta.url), { type: 'module' });
  return new Promise<RegistrationResult>((resolve, reject) => {
    const fail = () => reject(new Error('本地对齐未完成，请重试或手动调整图层'));
    const timer = setTimeout(fail, timeout);
    worker.onmessage = (event: MessageEvent<RegistrationResult>) => {
      clearTimeout(timer);
      resolve(event.data);
    };
    worker.onmessageerror = worker.onerror = () => { clearTimeout(timer); fail(); };
    const images = [input.source, input.base, ...input.layers.map(layer => layer.image)];
    worker.postMessage(input, images.map(image => image.data.buffer));
  }).finally(() => worker.terminate());
}

// Do not fetch remote URLs, send image data to an API or overwrite the user's
// source PNGs. All placement decisions run on bounded thumbnails off the UI thread.
export async function alignCanvasLayers(group: CanvasLayerGroup, source: string): Promise<CanvasLayerGroup> {
  if (!isLocalLayerSource(source) || !group.layers.length || group.layers.length > 24
    || typeof Worker === 'undefined') return group;
  const ratio = Math.min(1, 384 / Math.max(group.width, group.height));
  const width = Math.round(group.width * ratio), height = Math.round(group.height * ratio);
  if (Math.min(width, height) < 32) return group;
  const deadline = performance.now() + 8000;
  const { context } = makeLayerCanvas(width, height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  const read = async (url: string, checkAspect = false): Promise<LayerRaster> => {
    if (!isLocalLayerSource(url)) throw new Error('仅支持本地素材对齐');
    const left = deadline - performance.now();
    if (left <= 0) throw new Error('本地对齐超时');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const image = await Promise.race([
      loadLayerImage(url),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('读取对齐素材超时')), left); }),
    ]).finally(() => clearTimeout(timer));
    if (checkAspect && Math.abs(image.naturalWidth * group.height / (image.naturalHeight * group.width) - 1) > 0.035) {
      throw new Error('原图与拆层画幅比例不同，请手动调整图层');
    }
    context.clearRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    return { width, height, data: context.getImageData(0, 0, width, height).data };
  };
  const ordered = orderedLayers(group).filter(layer => !layer.hidden && layer.opacity > 0);
  if (!ordered.length) return group;
  const input: RegistrationInput = { width: group.width, height: group.height,
    source: await read(source, true), base: await read(layerAssetUrl(group.base.path), true), layers: [] };
  for (const layer of ordered) {
    const initial = layerOriginal(group, layer);
    const { width, height, x, y, opacity } = layer;
    input.layers.push({ width, height, x, y, opacity,
      // Only whole-canvas PNGs share the source's coordinate frame. Cropped
      // layers still participate in the compositing and occlusion checks.
      eligible: initial.width === group.width && initial.height === group.height && layer.transparent,
      image: await read(layerAssetUrl(layer.path)) });
  }
  const result = await register(input, Math.max(0, deadline - performance.now()));
  if (!result) return group;
  const updates = new Map<CanvasLayer, CanvasLayer>();
  result.forEach(({ index, ...box }, slot) => {
    const layer = ordered[index], order = ordered[slot].order;
    if (order === layer.order && box.x === layer.x && box.y === layer.y && box.width === layer.width && box.height === layer.height) return;
    updates.set(layer, { ...layer, original: layerOriginal(group, layer), ...box, order });
  });
  return updates.size ? { ...group, layers: group.layers.map(layer => updates.get(layer) ?? layer) } : group;
}
