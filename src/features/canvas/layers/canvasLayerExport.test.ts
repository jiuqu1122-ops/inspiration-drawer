import { createCanvas, Image, loadImage } from '@napi-rs/canvas';
import { initializeCanvas, readPsd } from 'ag-psd';
import { strFromU8, unzipSync } from 'fflate';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cacheLayerComposite, composeLayerGroup } from './canvasLayerAssets';
import { buildLayerPngZip, buildLayerPsd } from './canvasLayerExport';
import type { CanvasLayerGroup } from './canvasLayerTypes';

vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (path: string) => path,
  isTauri: () => true,
  invoke: async (_command: string, { dataUrl }: { dataUrl: string }) => dataUrl,
}));

beforeEach(() => {
  vi.stubGlobal('Image', Image);
  vi.stubGlobal('document', { createElement: () => createCanvas(1, 1) });
  initializeCanvas((width, height) => createCanvas(width, height) as unknown as HTMLCanvasElement);
});
afterEach(() => vi.unstubAllGlobals());

function groupFixture(width = 18, height = 8): CanvasLayerGroup {
  const base = createCanvas(width, height);
  base.getContext('2d').fillRect(0, 0, width, height);
  const source = createCanvas(12, 8);
  const context = source.getContext('2d');
  context.fillStyle = '#f00';
  context.fillRect(0, 0, 4, 8);
  context.fillStyle = '#00f';
  context.fillRect(8, 0, 4, 8);
  const hidden = { name: 'Hidden', id: 'top', order: 1, x: 0, y: 0, width: 12, height: 8,
    alpha: true, transparent: true, hidden: true, opacity: 1, path: source.toDataURL() };
  const visible = { ...hidden, name: 'Scaled', id: 'front', order: 0, hidden: false, opacity: 0.5,
    x: -4, y: 2, width: 24, height: 4, original: { x: 0, y: 0, width: 12, height: 8, order: 1 } };
  return { width, height, base: { width, height, alpha: false, transparent: false, path: base.toDataURL() },
    layers: [hidden, visible] };
}

function pixel(raster: { width: number; data: ArrayLike<number> }, x: number, y: number) {
  const index = (y * raster.width + x) * 4;
  return [0, 1, 2, 3].map(offset => raster.data[index + offset]);
}

async function decodePng(source: string | Uint8Array) {
  const image = await loadImage(source);
  const context = createCanvas(image.width, image.height).getContext('2d');
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, image.width, image.height);
}

it('keeps the unclipped scaled image, origin, opacity and order in both editable formats', async () => {
  const group = groupFixture();
  const composite = await composeLayerGroup(group);
  const merged = composite.getContext('2d')!.getImageData(0, 0, group.width, group.height);
  expect(pixel(merged, 1, 3)[0]).toBeCloseTo(128, -1);
  expect(pixel(merged, 16, 3)[2]).toBeCloseTo(128, -1);
  for (const [x, y] of [[0, 0], [8, 3], [16, 6]]) expect(pixel(merged, x, y)).toEqual([0, 0, 0, 255]);

  const psd = readPsd(await buildLayerPsd(group), { useImageData: true });
  expect(psd.children!.map(layer => layer.name)).toEqual(['底图', 'Scaled', 'Hidden']);
  expect(psd.children![1]).toMatchObject({ left: -4, top: 2, right: 20, bottom: 6 });
  expect(psd.children![1].opacity).toBeCloseTo(0.5);
  expect(psd.children![2].hidden).toBe(true);
  expect(psd.imageData!.data).toEqual(merged.data);

  const archive = unzipSync(await buildLayerPngZip(group));
  const manifest = JSON.parse(strFromU8(archive['layers.json']));
  expect(manifest.layers).toEqual([
    { id: 'front', name: 'Scaled', order: 0, x: -4, y: 2, width: 24, height: 4, alpha: true,
      transparent: true, hidden: false, opacity: 0.5, file: 'layer-01.png' },
    { id: 'top', name: 'Hidden', order: 1, x: 0, y: 0, width: 12, height: 8, alpha: true,
      transparent: true, hidden: true, opacity: 1, file: 'layer-02.png' },
  ]);
  const png = await decodePng(archive['layer-01.png']);
  expect([png.width, png.height]).toEqual([24, 4]);
  expect(pixel(png, 1, 2)).toEqual([255, 0, 0, 255]);
  expect(pixel(png, 12, 2)).toEqual([0, 0, 0, 0]);
  expect(pixel(png, 22, 2)).toEqual([0, 0, 255, 255]);
  expect(psd.children![1].imageData!.data).toEqual(png.data);
});

it('uses the same placement in the cached full image and 640 px preview', async () => {
  const group = groupFixture(1280, 640);
  Object.assign(group.layers[1], { x: 128, y: 160, width: 768, height: 320, opacity: 1 });
  const saved = await cacheLayerComposite(group, 'test');
  for (const [image, scale] of [[await decodePng(saved.path), 2], [await decodePng(saved.thumbnail), 1]] as const) {
    expect([image.width, image.height]).toEqual([640 * scale, 320 * scale]);
    expect(pixel(image, 100 * scale, 120 * scale)).toEqual([255, 0, 0, 255]);
    expect(pixel(image, 350 * scale, 120 * scale)).toEqual([0, 0, 255, 255]);
    expect(pixel(image, 350 * scale, 250 * scale)).toEqual([0, 0, 0, 255]);
  }
});

it('preserves legacy layers without original geometry', async () => {
  const group = groupFixture();
  group.layers = [{ ...group.layers[0], x: 4, order: 0, hidden: false }];
  const merged = await composeLayerGroup(group);
  const original = await decodePng(group.layers[0].path);
  const psd = readPsd(await buildLayerPsd(group), { useImageData: true });
  expect(psd.children![1].imageData!.data).toEqual(original.data);
  expect(pixel(merged.getContext('2d')!.getImageData(0, 0, 18, 8), 15, 3)).toEqual([0, 0, 255, 255]);
});

it('rejects unsafe export dimensions before allocating any surfaces', async () => {
  const group = groupFixture();
  const allocate = vi.fn();
  vi.stubGlobal('document', { createElement: allocate });
  Object.assign(group.layers[1], { width: 16384, height: 8192 });
  await expect(buildLayerPsd(group)).rejects.toThrow('图层像素尺寸');
  await expect(buildLayerPngZip(group)).rejects.toThrow('图层像素尺寸');
  group.layers = Array.from({ length: 8 }, () => ({ ...group.layers[0], width: 8192, height: 8192 }));
  await expect(buildLayerPsd(group)).rejects.toThrow('图层总像素');
  expect(allocate).not.toHaveBeenCalled();
});
