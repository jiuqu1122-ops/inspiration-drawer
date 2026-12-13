import { matchLayer, type LayerRaster } from './canvasLayerMatcher';

type Box = { x: number; y: number; width: number; height: number };
type Slot = Box & { index: number };
export type RegistrationInput = {
  width: number; height: number;
  source: LayerRaster; base: LayerRaster;
  layers: (Box & { opacity: number; eligible: boolean; image: LayerRaster })[];
};
export type RegistrationResult = Slot[] | null;

// Render a candidate at thumbnail resolution. Measure its visible error against
// the original, not just how well one layer would fit if nothing covered it.
function measure(input: RegistrationInput, stack: Slot[], target: number) {
  const { width, height, data } = input.source;
  const sx = width / input.width, sy = height / input.height;
  const pixels = input.base.data.slice();
  const coverage = new Float32Array(width * height);
  let total = 0, above = false;
  for (const box of stack) {
    const { opacity, image } = input.layers[box.index];
    const left = box.x * sx, top = box.y * sy;
    const w = box.width * sx, h = box.height * sy;
    const endX = Math.min(width, Math.round(left + w)), endY = Math.min(height, Math.round(top + h));
    for (let y = Math.max(0, Math.round(top)); y < endY; y++) {
      const row = Math.floor((y + 0.5 - top) * height / h) * width;
      for (let x = Math.max(0, Math.round(left)); x < endX; x++) {
        const j = 4 * (row + Math.floor((x + 0.5 - left) * width / w));
        const alpha = opacity * image.data[j + 3] / 255;
        if (!alpha) continue;
        const pos = y * width + x;
        if (box.index === target) { coverage[pos] = alpha; total += alpha; }
        else if (above) coverage[pos] *= 1 - alpha;
        for (let i = 0; i < 3; i++) {
          const k = pos * 4 + i;
          pixels[k] += alpha * (image.data[j + i] - pixels[k]);
        }
      }
    }
    if (box.index === target) above = true;
  }
  let error = 0, visible = 0;
  for (let i = 0; i < coverage.length; i++) {
    visible += coverage[i];
    const j = 4 * i;
    if (data[j + 3] < 160) continue;
    error += (Math.abs(data[j] - pixels[j]) + Math.abs(data[j + 1] - pixels[j + 1])
      + Math.abs(data[j + 2] - pixels[j + 2])) / 3;
  }
  return { error, total, visible };
}

export function registerLayers(input: RegistrationInput): RegistrationResult {
  const { width, height, source, layers } = input;
  let stack = layers.map(({ x, y, width, height }, index) => ({ index, x, y, width, height }));
  let changed = false;
  for (const [index, layer] of layers.entries()) {
    if (!layer.eligible) continue;
    const match = matchLayer(source, layer.image);
    if (!match) continue;
    const next = { index, x: Math.round(width * match.x / source.width), y: Math.round(height * match.y / source.height),
      width: Math.round(width * match.scale), height: Math.round(height * match.scale) };
    if (next.width > 16384 || next.height > 16384 || next.width * next.height > 8192 ** 2) continue;
    const start = stack.findIndex(slot => slot.index === index);
    const current = stack[start];
    if (current.x === next.x && current.y === next.y && current.width === next.width && current.height === next.height) continue;
    const baseline = measure(input, stack, index);
    const trial = stack.slice();
    trial[start] = next;
    let best = baseline.error;
    let winner: Slot[] | undefined;
    // Prefer the original order. Raise only a blocked layer, by the minimum
    // necessary distance. Don't put it above small text for a marginal gain.
    for (let slot = start; slot < trial.length; slot++) {
      if (slot > start) [trial[slot - 1], trial[slot]] = [trial[slot], trial[slot - 1]];
      const { error, total, visible } = measure(input, trial, index);
      const margin = winner ? total * 0.75 : 3 * Math.max(total, baseline.visible);
      if (visible > 0.45 * total && error + margin < best) {
        best = error;
        winner = trial.slice();
      }
      if (visible >= 0.94 * total) break;
    }
    if (winner) { stack = winner; changed = true; }
  }
  return changed ? stack : null;
}
