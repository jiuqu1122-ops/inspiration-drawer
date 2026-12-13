import { isTauri } from '@tauri-apps/api/core';
import { saveResultAs as save } from '../../settings/saveResultAs';
import { writeFile } from '@tauri-apps/plugin-fs';
import { checkLayerCanvasSize, composeLayerGroup, drawLayerAsset, makeLayerCanvas, orderedLayers } from './canvasLayerAssets';
import type { CanvasLayerGroup, LayerAsset, LayerPlacement } from './canvasLayerTypes';

function checkExportSize(group: CanvasLayerGroup, psd: boolean) {
  checkLayerCanvasSize(group.width, group.height);
  let pixels = 0;
  for (const asset of [group.base, ...group.layers]) {
    checkLayerCanvasSize(asset.width, asset.height);
    pixels += asset.width * asset.height;
  }
  // ag-psd retains all RGBA buffers at once. Match the layer service's largest
  // allowed split, including existing 8K groups. ZIP encodes one PNG at a time.
  if (psd && pixels > 512_000_000) throw new Error('图层总像素过大，请缩小图层或导出 PNG 图层组 ZIP。');
}

async function renderAsset<T>(asset: LayerAsset, encode: (context: CanvasRenderingContext2D) => T | Promise<T>) {
  const { canvas, context } = makeLayerCanvas(asset.width, asset.height);
  try {
    // Store the complete scaled layer. Its offsets and opacity belong to the
    // PSD/ZIP metadata, even if part of the layer lies outside the document.
    await drawLayerAsset(context, asset);
    return await encode(context);
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function pixels(asset: LayerAsset) {
  return renderAsset(asset, context => context.getImageData(0, 0, asset.width, asset.height));
}

export async function buildLayerPsd(group: CanvasLayerGroup) {
  checkExportSize(group, true);
  const { writePsdUint8Array } = await import('ag-psd');
  const composite = await composeLayerGroup(group);
  const imageData = composite.getContext('2d')!.getImageData(0, 0, group.width, group.height);
  composite.width = composite.height = 0;
  const children = [{ name: '底图', left: 0, top: 0, opacity: 1, hidden: false, imageData: await pixels(group.base) }];
  for (const layer of orderedLayers(group)) {
    children.push({ name: layer.name, left: layer.x, top: layer.y, opacity: layer.opacity,
      hidden: !!layer.hidden, imageData: await pixels(layer) });
  }
  return writePsdUint8Array({ width: group.width, height: group.height, children, imageData }, { trimImageData: false });
}

export async function buildLayerPngZip(group: CanvasLayerGroup) {
  checkExportSize(group, false);
  const { zipSync, strToU8 } = await import('fflate');
  const files: Record<string, Uint8Array> = {};
  const read = (asset: LayerAsset) => renderAsset(asset, async ({ canvas }) => {
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('无法导出 PNG');
    return new Uint8Array(await blob.arrayBuffer());
  });
  files['base.png'] = await read(group.base);
  const layers: (LayerPlacement & { file: string })[] = [];
  for (const layer of orderedLayers(group)) {
    const { id, name, order, x, y, width, height, opacity, hidden, alpha, transparent } = layer;
    const file = `layer-${String(order + 1).padStart(2, '0')}.png`;
    files[file] = await read(layer);
    layers.push({ id, name, order, x, y, width, height, opacity, hidden, alpha, transparent, file });
  }
  files['layers.json'] = strToU8(JSON.stringify({ version: 1, width: group.width, height: group.height,
    base: { file: 'base.png', x: 0, y: 0, width: group.width, height: group.height }, order: 'bottom-to-top', layers }, null, 2));
  return zipSync(files, { level: 0 });
}

export async function exportLayerGroup(group: CanvasLayerGroup, format: 'psd' | 'zip') {
  const filename = '图层组.' + format;
  const path = isTauri() ? await save({ defaultPath: filename, filters: [{ name: format === 'psd' ? 'Photoshop PSD' : 'PNG 图层组 ZIP', extensions: [format] }] }) : null;
  if (isTauri() && !path) return;
  const bytes = format === 'psd' ? await buildLayerPsd(group) : await buildLayerPngZip(group);
  if (path) { await writeFile(path, bytes); return; }
  const href = URL.createObjectURL(new Blob([new Uint8Array(bytes).buffer]));
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}
