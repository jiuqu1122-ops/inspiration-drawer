import { describe, expect, it } from 'vitest';
import { matchLayer, type LayerRaster } from './canvasLayerMatcher';
import { registerLayers, type RegistrationInput } from './canvasLayerRegistration';

type Color = [number, number, number, number];
const width = 128, height = 96;
const background: Color = [21, 33, 45, 255];
const palette: Color[] = [
  [238, 231, 117, 255], [19, 68, 148, 255], [221, 54, 36, 255], [37, 211, 153, 255],
  [54, 20, 89, 255], [117, 36, 188, 255], [247, 165, 203, 255],
];

function raster(w = width, h = height): LayerRaster {
  return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
}

function fill(image: LayerRaster, x: number, y: number, w: number, h: number, color: Color) {
  for (let row = y; row < y + h; row++) {
    for (let col = x; col < x + w; col++) image.data.set(color, 4 * (row * image.width + col));
  }
  return image;
}

const base = (w = width, h = height) => fill(raster(w, h), 0, 0, w, h, background);

// Draw independently at the desired size. The 8 x 6 mosaic has a transparent
// margin in the layer, so the layer's origin differs from the visible corner.
function mosaic(image: LayerRaster, x = 16, y = 20, cell = 8, colors = palette) {
  for (let row = 0; row < 6; row++) {
    for (let col = 0; col < 8; col++) {
      const index = (col * 3 + row * 5 + col * row * 2 + (row ^ col)) % colors.length;
      fill(image, x + col * cell, y + row * cell, cell, cell, colors[index]);
    }
  }
  return image;
}

function scene(source: LayerRaster, images: LayerRaster[], w = 1280, h = 960): RegistrationInput {
  return { width: w, height: h, source, base: base(source.width, source.height),
    layers: images.map(image => ({ x: 0, y: 0, width: w, height: h, opacity: 1, eligible: true, image })) };
}

describe('matchLayer', () => {
  it.each([
    { left: 44, top: 36, cell: 8, x: 28, y: 16, scale: 1 },
    { left: 76, top: 44, cell: 4, x: 68, y: 34, scale: 0.5 },
    { left: 0, top: 0, cell: 16, x: -32, y: -40, scale: 2 },
  ])('finds the full-layer origin after a $scale× resize at ($left, $top)', ({ left, top, cell, x, y, scale }) => {
    const match = matchLayer(mosaic(base(), left, top, cell), mosaic(raster()));
    expect(match).not.toBeNull();
    expect(Math.abs(match!.x - x)).toBeLessThan(1);
    expect(Math.abs(match!.y - y)).toBeLessThan(1);
    expect(Math.abs(match!.scale - scale)).toBeLessThan(0.02);
    expect(match!.score).toBeGreaterThan(0.9);
  });

  it('keeps a matching layer in place, including under a small caption', () => {
    const source = fill(mosaic(base()), 32, 36, 32, 3, [244, 244, 244, 255]);
    const layer = mosaic(raster());
    expect(matchLayer(source, layer)).toBeNull();
    expect(registerLayers(scene(source, [layer]))).toBeNull();
  });

  it('rejects low contrast, translucent, tiny and unrelated content', () => {
    const muted: Color[] = [[100, 105, 110, 255], [112, 101, 108, 255], [104, 96, 96, 255]];
    const faint = palette.map(([r, g, b]): Color => [r, g, b, 120]);
    for (const colors of [muted, faint]) {
      expect(matchLayer(mosaic(base(), 44, 36, 8, colors), mosaic(raster(), 16, 20, 8, colors))).toBeNull();
    }
    expect(matchLayer(mosaic(base(), 44, 36, 2), mosaic(raster(), 16, 20, 2))).toBeNull();
    expect(matchLayer(base(), mosaic(raster()))).toBeNull();
  });

  it('leaves spatially separate identical copies ambiguous', () => {
    const source = mosaic(mosaic(base(), 8, 8, 4), 76, 44, 4);
    const layer = mosaic(raster());
    expect(matchLayer(source, layer)).toBeNull();
    expect(registerLayers(scene(source, [layer]))).toBeNull();
  });

  it('also rejects a duplicate between coarse search points on a production-size thumbnail', () => {
    const source = mosaic(base(384, 256), 8, 8, 4);
    const layer = mosaic(raster(384, 256));
    expect(matchLayer(source, layer)).toMatchObject({ x: 0, y: -2, scale: 0.5 });
    mosaic(source, 203, 157, 4);
    expect(matchLayer(source, layer)).toBeNull();
    expect(registerLayers(scene(source, [layer], 2496, 1664))).toBeNull();
  });

  it('ignores mismatched or oversized thumbnail grids', () => {
    const layer = mosaic(raster());
    expect(matchLayer(raster(width - 1), layer)).toBeNull();
    expect(matchLayer(raster(width, height + 1), layer)).toBeNull();
    expect(matchLayer(mosaic(raster(385), 44, 36), mosaic(raster(385)))).toBeNull();
  });
});

describe('registerLayers', () => {
  it('raises a blocked layer just above the panel and leaves the caption on top', () => {
    const accent = (image: LayerRaster) => fill(image, 4, 4, 10, 8, [255, 169, 12, 255]);
    const panel = (image: LayerRaster) => fill(image, 72, 40, 40, 32, [229, 237, 251, 255]);
    const caption = (image: LayerRaster) => fill(image, 82, 54, 18, 2, [2, 2, 2, 255]);
    const source = caption(mosaic(panel(accent(base())), 76, 44, 4));
    const input = scene(source, [accent(raster()), mosaic(raster()), panel(raster()), caption(raster())]);
    const stack = registerLayers(input);
    expect(stack?.map(slot => slot.index)).toEqual([0, 2, 1, 3]);
    expect(stack?.[2]).toEqual({ index: 1, x: 680, y: 340, width: 640, height: 480 });
    for (const slot of stack!.filter(slot => slot.index !== 1)) {
      expect(slot).toMatchObject({ x: 0, y: 0, width: 1280, height: 960 });
    }
    // A second pass sees the persisted placements, not fresh identity transforms.
    const aligned = stack!.map(({ index, ...box }) => ({ ...input.layers[index], ...box }));
    expect(registerLayers({ ...input, layers: aligned })).toBeNull();
    expect(input.layers[1]).toMatchObject({ x: 0, y: 0, width: 1280, height: 960 });
  });

  it('maps thumbnail coordinates to the full canvas, leaving ineligible layers untouched', () => {
    const input = scene(mosaic(base(), 76, 44, 4), [mosaic(raster())], 2496, 1664);
    expect(registerLayers(input)).toEqual([{ index: 0, x: 1326, y: 589, width: 1248, height: 832 }]);
    input.layers[0].eligible = false;
    expect(registerLayers(input)).toBeNull();
  });

  it.each([[8300, 1000], [6000, 4500]])('rejects enlarged layers exceeding the dimension or pixel budget (%i × %i)', (w, h) => {
    const input = scene(mosaic(base(), 0, 0, 16), [mosaic(raster())], w, h);
    expect(registerLayers(input)).toBeNull();
  });
});
