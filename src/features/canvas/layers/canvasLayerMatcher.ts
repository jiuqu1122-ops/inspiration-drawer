// The matcher only sees small, co-registered RGBA thumbnails. No full-size image
// is copied into the worker. A null result always means "keep the input".
export type LayerRaster = { width: number; height: number; data: Uint8ClampedArray };
export type LayerMatch = { x: number; y: number; scale: number; score: number };

type Fit = { cx: number; cy: number; scale: number; error: number };

function foreground(layer: LayerRaster) {
  const { width, height, data } = layer;
  const indices: number[] = [];
  let left = width, top = height, right = -1, bottom = -1;
  let sum = 0, squares = 0;
  for (let i = 0; i < width * height; i++) {
    if (data[4 * i + 3] < 212) continue;
    const x = i % width, y = Math.floor(i / width);
    left = Math.min(left, x); top = Math.min(top, y);
    right = Math.max(right, x); bottom = Math.max(bottom, y);
    const luma = (data[4 * i] + 2 * data[4 * i + 1] + data[4 * i + 2]) / 4;
    sum += luma;
    squares += luma * luma;
    indices.push(i);
  }
  const n = indices.length;
  // Flat masks, tiny glyphs and translucent effects cannot give a reliable match.
  if (n < 240 || right - left < 12 || bottom - top < 12 || squares / n - (sum / n) ** 2 < 18 ** 2) return;
  return { indices, mx: (left + right + 1) / 2, my: (top + bottom + 1) / 2,
    w: right - left + 1, h: bottom - top + 1 };
}

export function matchLayer(source: LayerRaster, layer: LayerRaster): LayerMatch | null {
  const { width, height, data } = source;
  if (width !== layer.width || height !== layer.height || Math.max(width, height) > 384) return null;
  const box = foreground(layer);
  if (!box) return null;
  const { mx, my, w, h, indices } = box;
  // Low-discrepancy sampling keeps even a short prefix spread over the entire
  // foreground rather than weighting a single corner or a row of text.
  const count = Math.min(1200, indices.length);
  const dx = new Float32Array(count), dy = new Float32Array(count);
  const rgb = new Uint8Array(count * 3);
  for (let j = 0; j < count; j++) {
    const i = indices[Math.floor((((j + 1) * 0.61803398875) % 1) * indices.length)];
    dx[j] = i % width + 0.5 - mx;
    dy[j] = Math.floor(i / width) + 0.5 - my;
    rgb[j * 3] = layer.data[4 * i];
    rgb[j * 3 + 1] = layer.data[4 * i + 1];
    rgb[j * 3 + 2] = layer.data[4 * i + 2];
  }
  // Clipped RGB error tolerates small painted-over details and occlusion.
  function cost(cx: number, cy: number, scale: number, samples: number, limit = Infinity) {
    let sum = 0;
    const budget = limit * samples * 3;
    for (let i = 0; i < samples; i++) {
      const x = Math.floor(cx + scale * dx[i]), y = Math.floor(cy + scale * dy[i]);
      const offset = 4 * (y * width + x);
      if (x < 0 || x >= width || y < 0 || y >= height || data[offset + 3] < 160) sum += 288;
      else sum += Math.min(288, Math.abs(data[offset] - rgb[3 * i])
        + Math.abs(data[offset + 1] - rgb[3 * i + 1]) + Math.abs(data[offset + 2] - rgb[3 * i + 2]));
      if (sum > budget) return Infinity;
    }
    return sum / (3 * samples);
  }
  const identity = cost(mx, my, 1, count);
  if (identity < 13) return null;
  const candidates: Fit[] = [];
  const distinct = (a: Fit, b: Fit) => Math.hypot(a.cx - b.cx, a.cy - b.cy) >
    Math.max(6, 0.12 * Math.min(a.scale, b.scale) * Math.max(w, h)) || Math.abs(Math.log(a.scale / b.scale)) > 0.16;
  // Keep spatially distinct runners-up to reject repeated/ambiguous matches.
  const step = Math.max(2, Math.round(Math.max(width, height) / 96));
  let limit = Math.min(42, identity);
  for (let level = -16; level <= 8; level++) {
    const scale = 2 ** (level / 8);
    const halfW = w * scale / 2, halfH = h * scale / 2;
    if (Math.min(halfW, halfH) < 7 || indices.length * scale * scale < 160) continue;
    for (let y = Math.floor(halfH); y <= height - halfH + step / 2; y += step) {
      for (let x = Math.floor(halfW); x <= width - halfW + step / 2; x += step) {
        const error = cost(x, y, scale, 96, limit);
        if (error >= limit) continue;
        const fit = { cx: x, cy: y, scale, error };
        const nearby = candidates.findIndex(other => !distinct(fit, other));
        if (nearby !== -1 && candidates[nearby].error <= error) continue;
        if (nearby !== -1) candidates.splice(nearby, 1);
        candidates.push(fit);
        candidates.sort((a, b) => a.error - b.error);
        if (candidates.length >= 10) {
          candidates.length = 10;
          limit = Math.min(limit, candidates[9].error);
        }
      }
    }
  }
  function refine(center: Fit, delta: number, scaleStep: number, samples: number) {
    let best = { ...center, error: cost(center.cx, center.cy, center.scale, samples) };
    for (let s = -2; s <= 2; s++) {
      const scale = center.scale * (1 + scaleStep * s);
      for (let i = -2; i <= 2; i++) {
        for (let j = -2; j <= 2; j++) {
          const cx = center.cx + i * delta, cy = center.cy + j * delta;
          const error = cost(cx, cy, scale, samples, best.error);
          if (error < best.error) best = { cx, cy, scale, error };
        }
      }
    }
    return best;
  }
  const ranked = candidates.map(fit => {
    const coarse = refine(fit, step / 2, 0.035, Math.min(320, count));
    const fine = refine(coarse, step / 4, 0.012, count);
    return refine(fine, step / 12, 0.004, count);
  }).sort((a, b) => a.error - b.error);
  const best = ranked[0];
  if (!best || best.error > 24 || identity - best.error < 8 || best.error > identity * 0.65) return null;
  const rival = ranked.find(fit => distinct(fit, best));
  if (rival && rival.error < best.error * 1.25 + 2) return null;
  const { scale, cx, cy, error } = best;
  if (Math.abs(scale - 1) * Math.max(w, h) < 4 && Math.hypot(cx - mx, cy - my) < 3) return null;
  // A repeated object can lie between coarse grid points. Check every pixel
  // at the winning scale, including the subpixel phase of the best match.
  const bound = error * 1.25 + 2;
  for (let y = cy - Math.floor(cy - h * scale / 2); y <= height - h * scale / 2; y++) {
    for (let x = cx - Math.floor(cx - w * scale / 2); x <= width - w * scale / 2; x++) {
      if (!distinct(best, { cx: x, cy: y, scale, error: 0 })) continue;
      if (cost(x, y, scale, 48, bound + 5) < bound + 5 && cost(x, y, scale, count, bound) <= bound) return null;
    }
  }
  return { x: cx - mx * scale, y: cy - my * scale, scale, score: 1 - error / identity };
}
