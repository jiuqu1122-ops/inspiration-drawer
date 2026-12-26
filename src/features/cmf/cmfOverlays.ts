import type { CmfOverlay } from './cmfProject';

export const maxCmfOverlays = 20;
type Size = { width: number; height: number };

/** The center is relative to the whole sheet, but 100% fits inside the displayed product image. */
export function cmfOverlayRect(sheet: Size & { image: Size }, layer: CmfOverlay) {
  const fit = Math.min(sheet.image.width / layer.width, sheet.image.height / layer.height);
  const scale = Math.min(fit * (layer.percent / 100), sheet.width / layer.width, sheet.height / layer.height);
  const width = Math.min(sheet.width, layer.width * scale);
  const height = Math.min(sheet.height, layer.height * scale);
  return {
    x: Math.max(0, Math.min(sheet.width - width, layer.x * sheet.width - width / 2)),
    y: Math.max(0, Math.min(sheet.height - height, layer.y * sheet.height - height / 2)),
    width, height,
  };
}
