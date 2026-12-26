import { loadLayerImage } from '../canvas/layers/canvasLayerAssets';
import { previewCmfPixel } from './cmfColorQuery';
import type { CmfPantoneMatch, CmfPoint } from './cmfProject';
import { colorCode, fetchCmfReference, normalizeReferenceHex, readColorLibraries, readColorMatches } from './cmfReference';

export async function pantoneSections(signal: AbortSignal) {
  signal.throwIfAborted();
  const text = await fetchCmfReference('colorkit', 'libraries');
  signal.throwIfAborted();
  const library = readColorLibraries(text).find(item => item.id === 'pantone');
  return [...new Set(library?.sections.filter(row => row.count > 0 && /^PANTONE [\w +&()./-]{1,120}$/i.test(row.name))
    .map(row => row.name))];
}

// Accept a full catalog name or an unambiguous model-supplied suffix (e.g. C, U, TCX).
// Matching is always within the model's chosen section; never substitute another series.
export function resolvePantoneSection(selection: string | undefined, sections: string[]) {
  if (!selection?.trim()) return;
  const key = selection.toUpperCase().replace(/^PANTONE\s+/, '').trim();
  const exact = sections.find(name => name.toUpperCase() === selection.trim().toUpperCase());
  if (exact) return exact;
  const found = sections.filter(section => {
    const name = section.toUpperCase().replace(/^PANTONE\s+/, '');
    const suffix = name.match(/(?:\(([A-Z]{1,4})\)|\s([A-Z]{2,4}))$/);
    return name === key || name.replace(/\s*\([A-Z]{1,4}\)$/, '') === key
      || !!suffix && (suffix[1] ?? suffix[2]) === key;
  });
  return found.length === 1 ? found[0] : undefined;
}

type Target = CmfPoint & { name: string; hex?: string; pantoneSection?: string };

function readBatch(text: string, section: string, colors: string[]) {
  const data = JSON.parse(text);
  const matches = new Map<string, CmfPantoneMatch>();
  if (data?.ok === false || !Array.isArray(data?.results)) return matches;
  for (const row of data.results) {
    if (row?.ok !== true || !Number.isInteger(row.index) || !Array.isArray(row.results)) continue;
    if (data.results.filter((item: { index?: number }) => item?.index === row.index).length !== 1) continue;
    const sourceHex = colors[row.index];
    if (!sourceHex || typeof row.query?.hex !== 'string' || normalizeReferenceHex(row.query.hex) !== sourceHex) continue;
    const candidates = readColorMatches(JSON.stringify(row))
      .filter(item => item.color.library === 'pantone' && item.color.section === section
        && item.distance!.de2000 >= 0 && colorCode(item).length <= 64 && !/[\p{Cc}\p{Cf}<>]/u.test(colorCode(item)))
      .sort((a, b) => a.distance!.de2000 - b.distance!.de2000);
    const [first, next] = candidates;
    if (!first) continue;
    matches.set(sourceHex, {
      sourceHex, section, code: colorCode(first), swatchHex: first.color.hex, deltaE: first.distance!.de2000,
      provenance: first.color.hex_source, version: typeof data.library_version === 'string' ? data.library_version : undefined,
      ...(next && { alternative: { code: colorCode(next), deltaE: next.distance!.de2000 } }),
    });
  }
  return matches;
}

export async function matchPantone(targets: Target[], sections: string[], image: string, signal: AbortSignal) {
  const groups = new Map<string, Map<string, string[]>>();
  const matches = new Map<string, CmfPantoneMatch>();
  let pixels: HTMLImageElement | null | undefined;
  for (const target of targets) {
    signal.throwIfAborted();
    const section = resolvePantoneSection(target.pantoneSection, sections);
    if (!section) continue;
    let hex = normalizeReferenceHex(target.hex || '');
    if (!hex) {
      // A missing model HEX can be sampled locally at the anchor on this layer.
      if (pixels === undefined) pixels = await loadLayerImage(image).catch(() => null);
      if (!pixels) continue;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      try {
        hex = previewCmfPixel(pixels, canvas, target.x * pixels.naturalWidth, target.y * pixels.naturalHeight).hex;
      } catch { continue; }
    }
    if (!hex) continue;
    const group = groups.get(section) ?? new Map<string, string[]>();
    group.set(hex, [...(group.get(hex) ?? []), target.name]);
    groups.set(section, group);
  }
  // Only HEX values and catalog filters leave the editor for ColorKit.
  for (const [section, group] of groups) {
    const unique = [...group.keys()];
    for (let i = 0; i < unique.length; i += 32) {
      signal.throwIfAborted();
      const colors = unique.slice(i, i + 32);
      try {
        const reply = await fetchCmfReference('colorkit', 'pantoneBatch', { section, colors });
        for (const [hex, match] of readBatch(reply, section, colors)) {
          for (const name of group.get(hex)!) matches.set(name, match);
        }
      } catch {
        // A partial outage must not discard paid vision results or cause a second model request.
        signal.throwIfAborted();
      }
    }
  }
  signal.throwIfAborted();
  return matches;
}
