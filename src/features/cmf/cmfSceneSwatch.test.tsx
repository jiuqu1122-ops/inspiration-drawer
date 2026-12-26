import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { paintSceneSphere, sphereSize } from './cmfSceneSphere';
import { CmfSceneSwatch } from './CmfSceneSwatch';
import { paintSceneTexture, sceneTextureColor, textureHeight, textureWidth, type SceneTexture } from './cmfSceneTexture';

const surfaces: SceneTexture[] = ['matte', 'gloss', 'brushed', 'satin', 'wood', 'fabric', 'leather',
  'glass', 'stone', 'ceramic', 'rubber', 'weave'];

function sample(texture: SceneTexture, hex: string) {
  const pixels = new Uint8ClampedArray(textureWidth * textureHeight * 4);
  paintSceneTexture(pixels, texture, hex);
  // Compare a sparse grid across the whole sample, including the central crop.
  const points: number[] = [];
  for (let y = 8; y < textureHeight; y += 17) {
    for (let x = 7; x < textureWidth; x += 19) points.push(pixels[(textureWidth * y + x) * 4]);
  }
  return points;
}

it('renders a decorative colour fallback on the server without browser APIs or external resources', () => {
  const html = renderToStaticMarkup(<CmfSceneSwatch texture="wood" className="example" hex=" #aa7733 " />);
  expect(html).toContain('class="cmf-scene-swatch example"');
  expect(html).toContain('aria-hidden="true"');
  expect(html).toContain('background-color:#aa7733');
  expect(html).not.toMatch(/src=|url\(/);
  expect(sceneTextureColor('wood', 'url(bad)')).toBe(sceneTextureColor('wood'));
  expect(sceneTextureColor('wood')).not.toBe(sceneTextureColor('glass'));
});

it('shades twelve round previews with a transparent surround and contact shadow', () => {
  const results = new Set<string>();
  const width = sphereSize;
  const pixels = new Uint8ClampedArray(width * width * 4);
  const channel = (x: number, y: number, c = 3) => pixels[4 * (Math.floor(y*width)*width + Math.floor(x*width)) + c];
  for (const texture of surfaces) {
    paintSceneSphere(pixels, texture, '#8b8775');
    expect(channel(.03,.03)).toBe(0);
    expect(channel(.5,.5)).toBe(255);
    expect(channel(.5,.92)).toBeGreaterThan(0);
    expect(channel(.5,.92)).toBeLessThan(255);
    expect(channel(.5,.01)).toBe(0);
    expect(channel(.94,.47)).toBe(0);
    expect(channel(.92,.47)).toBe(255);
    results.add([.2,.3,.4,.5,.6,.7].map(y => channel(.43,y,0)).join(','));
  }
  expect(results.size).toBe(surfaces.length);
});

it('produces twelve distinct non-flat samples at the same base colour', () => {
  const rendered = surfaces.map(texture => sample(texture, '#888888'));
  for (const red of rendered) expect(Math.max(...red) - Math.min(...red)).toBeGreaterThan(25);
  expect(new Set(rendered.map(red => red.join(','))).size).toBe(surfaces.length);
});

it('reuses the same grain across recolours without leaking pigment between swatches', () => {
  const warm = sample('leather', '#ac6435');
  const cool = sample('leather', '#2a496e');
  expect(warm).toEqual(sample('leather', '#ac6435'));
  expect(warm.every((value, i) => value > cool[i])).toBe(true);
});
