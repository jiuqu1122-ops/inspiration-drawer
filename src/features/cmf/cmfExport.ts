import { isTauri } from '@tauri-apps/api/core';
import { saveResultAs as save } from '../settings/saveResultAs';
import { writeFile } from '@tauri-apps/plugin-fs';
import type { Layer } from 'ag-psd';
import { checkLayerCanvasSize, loadLayerImage, makeLayerCanvas } from '../canvas/layers/canvasLayerAssets';
import { type CmfProject, type CmfView } from './cmfProject';
import { pngResolution, psdResolution } from './cmfResolution';
import { contrastInk } from './cmfSheetOptions';
import { cmfCalloutLayout, cmfCalloutStyle } from './cmfCalloutLayout';
import { drawCmfDimensions } from './cmfDimensionLayout';
import { cmfOverlayRect } from './cmfOverlays';

function rgb(hex: string) {
  return { r: parseInt(hex.slice(1,3),16), g: parseInt(hex.slice(3,5),16), b: parseInt(hex.slice(5,7),16) };
}

export async function saveCmfFile(name: string, extension: string, bytes: Uint8Array) {
  const filename = name.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').slice(0, 120) + '.' + extension;
  if (isTauri()) {
    const path = await save({ defaultPath: filename, filters: [{ name: extension.toUpperCase(), extensions: [extension] }] });
    if (!path) return false;
    await writeFile(path, bytes);
    return true;
  }
  const url = URL.createObjectURL(new Blob([bytes.slice().buffer]));
  const link = document.createElement('a');
  link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

export function buildCmfCsv(project: CmfProject) {
  const quote = (value: string) => '"' + (/^[=+\-@\t\r\n]/.test(value) ? "'" : '') + value.replace(/"/g, '""') + '"';
  const materials = new Map(project.materials.map(item => [item.id, item]));
  const rows = [['部件编号', '部件名称', '颜色', '材质', '工艺', '已标注视图', 'HEX', '备注'], ...project.parts.map(part => {
    const match = materials.get(part.materialId ?? '');
    return [part.code, part.name, match?.color ?? '', match?.material ?? '', match?.finish ?? '',
      project.views.filter(view => view.marks.some(mark => mark.partId === part.id)).map(view => view.name).join('、'),
      match?.hex ?? '', part.note ?? ''];
  })];
  return new TextEncoder().encode('\uFEFF' + rows.map(row => row.map(quote).join(',')).join('\r\n'));
}

function photoPixels(picture: HTMLImageElement, width: number, height: number) {
  const { canvas, context } = makeLayerCanvas(width, height);
  try {
    context.drawImage(picture, 0, 0, width, height);
    return context.getImageData(0, 0, width, height);
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export async function buildCmfSheet(project: CmfProject, view: CmfView, format: 'png' | 'psd' | 'jpeg' | 'overlay') {
  const layout = cmfCalloutLayout(project, view);
  const { image, cards } = layout;
  const style = cmfCalloutStyle;
  const scale = layout.pixels ? layout.pixels[0] / layout.width : 1 / layout.imageScale;
  const px = (value: number) => Math.round(value * scale);
  const [width, height] = layout.pixels ?? [Math.ceil(layout.width * scale), Math.ceil(layout.height * scale)];
  if (Math.min(width,height) < 24 || Math.min(image.width,image.height) * scale < 1 || scale < .11) throw new Error("图纸像素太小，请提高尺寸或 DPI。");
  const layered = format === 'psd';
  const imageLeft = px(image.x), imageTop = px(image.y), imageWidth = px(image.width), imageHeight = px(image.height);
  // 'overlay' is the transparent annotation-only PNG. It never decodes photographs.
  const overlays = format === 'overlay' ? [] : (view.overlays ?? [])
    .filter(layer => layered || (!layer.hidden && layer.opacity > 0))
    .map(layer => {
      const rect = cmfOverlayRect(layout, layer);
      const w = Math.max(1, px(rect.width)), h = Math.max(1, px(rect.height));
      return { layer, w, h, left: Math.min(px(rect.x), width - w), top: Math.min(px(rect.y), height - h) };
    });
  // PSD retains the scaled pixels of hidden layers as well as visible ones.
  const masks = cards.filter(({ mark }) => mark.mask).length;
  const extraPixels = masks * Math.max(view.width * view.height, imageWidth * imageHeight)
    + overlays.reduce((sum, { w, h }) => sum + w * h, 0);
  if (width * height > 28_000_000 || cards.length > 50 || (layered && extraPixels > 100_000_000)) {
    throw new Error('当前视图导出过大，请缩小产品图或拆成多个视图。');
  }
  if (layered) for (const { w, h } of overlays) checkLayerCanvasSize(w, h);
  const { canvas, context } = makeLayerCanvas(width, height);
  const children: Layer[] = [];
  let original: ImageData | undefined;
  if (format !== 'overlay') {
    const picture = await loadLayerImage(view.image);
    context.fillStyle = layout.options.background;
    context.fillRect(0, 0, width, height);
    if (layered) children.push({ name: '图纸底色', imageData: context.getImageData(0, 0, width, height) });
    context.drawImage(picture, imageLeft, imageTop, imageWidth, imageHeight);
    if (layered) {
      original = photoPixels(picture, imageWidth, imageHeight);
      children.push({ name: '产品原图', left: imageLeft, top: imageTop, imageData: original });
    }
    for (const { layer, left, top, w, h } of overlays) {
      const asset = await loadLayerImage(layer.image);
      const opacity = layer.opacity / 100;
      if (!layer.hidden && opacity > 0) {
        context.save();
        context.globalAlpha = opacity;
        context.drawImage(asset, left, top, w, h);
        context.restore();
      }
      if (layered) children.push({ name: layer.name, left, top, opacity, hidden: layer.hidden,
        imageData: photoPixels(asset, w, h) });
    }
  }
  for (const { part, mark, anchor, guide: route, card, badge, labels, swatch, line, stroke, ink, w, h, textScale, style: spec } of cards) {
    const xs = route.points.map(point => point.x);
    const ys = route.points.map(point => point.y);
    const left = px(Math.min(...xs) - 7), top = px(Math.min(...ys) - 11);
    const right = px(Math.max(...xs) + 7), bottom = px(Math.max(...ys) + 11);
    const guide = makeLayerCanvas(right - left, bottom - top);
    guide.context.translate(-left, -top);
    guide.context.scale(scale, scale);
    guide.context.lineCap = 'round';
    guide.context.beginPath();
    for (const [first, ...remaining] of route.visible) {
      guide.context.moveTo(first.x, first.y);
      for (const point of remaining) guide.context.lineTo(point.x, point.y);
    }
    guide.context.strokeStyle = '#ffffffb0'; guide.context.lineWidth = stroke + 1; guide.context.stroke();
    guide.context.strokeStyle = line; guide.context.lineWidth = stroke; guide.context.stroke();
    guide.context.beginPath();
    guide.context.arc(anchor.x, anchor.y, 4.5, 0, Math.PI * 2); if (spec.point === 'ring') guide.context.stroke();
    if (spec.point === 'dot') { guide.context.fillStyle = line; guide.context.fill(); }
    const numberFill = spec.follow ? line : spec.numberColor;
    const numberInk = contrastInk(numberFill);
    if (badge) {
      guide.context.beginPath();
      guide.context.roundRect(badge.x - badge.width / 2, badge.y - 9, badge.width, 18, 9);
      guide.context.fillStyle = numberFill;
      guide.context.fill();
      if (!layered) {
        guide.context.fillStyle = numberInk;
        guide.context.font = '600 10px monospace';
        guide.context.textAlign = 'center';
        guide.context.fillText(badge.text, badge.x, badge.y + 3.5);
      }
    }
    context.drawImage(guide.canvas, left, top);
    const group: Layer[] = [];
    if (layered) group.push({ name: '引线', left, top, imageData: guide.context.getImageData(0, 0, right - left, bottom - top) });
    if (layered && badge) {
      const label = makeLayerCanvas(px(badge.width), px(18));
      label.context.scale(scale, scale);
      label.context.fillStyle = numberInk;
      label.context.font = '600 10px monospace';
      label.context.textAlign = 'center';
      label.context.fillText(badge.text, badge.width / 2, 12.5);
      const x = px(badge.x - badge.width / 2), y = px(badge.y - 9);
      context.drawImage(label.canvas, x, y);
      group.push({ name: `编号 · ${part.code}`, left: x, top: y, imageData: label.context.getImageData(0, 0, label.canvas.width, label.canvas.height),
        text: { text: badge.text, transform: [1, 0, 0, 1, px(badge.x), y + px(12.5)], paragraphStyle: { justification: 'center' },
          style: { font: { name: 'Consolas' }, fontSize: 10 * scale, fillColor: rgb(numberInk) } } });
    }
    const cardLeft = px(card.x), cardTop = px(card.y);
    const backing = makeLayerCanvas(px(w), px(h));
    backing.context.scale(scale, scale);
    backing.context.beginPath();
    backing.context.roundRect(.5, .5, w - 1, h - 1, style.radius);
    backing.context.fillStyle = spec.fill; if (spec.framed) backing.context.fill();
    backing.context.strokeStyle = spec.border; if (spec.framed) backing.context.stroke();
    context.drawImage(backing.canvas, cardLeft, cardTop);
    if (layered) group.push({ name: '卡片', left: cardLeft, top: cardTop, imageData: backing.context.getImageData(0, 0, backing.canvas.width, backing.canvas.height) });

    if (swatch) {
      const chip = makeLayerCanvas(px(10 * textScale), px(10 * textScale));
      chip.context.fillStyle = swatch; chip.context.fillRect(0, 0, chip.canvas.width, chip.canvas.height);
      chip.context.strokeStyle = '#313c4940'; chip.context.strokeRect(.5, .5, chip.canvas.width - 1, chip.canvas.height - 1);
      const chipX = cardLeft + px(28 * textScale), chipY = cardTop + px(38 * textScale);
      context.drawImage(chip.canvas, chipX, chipY);
      if (layered) group.push({ name: '色样', left: chipX, top: chipY, imageData: chip.context.getImageData(0, 0, chip.canvas.width, chip.canvas.height) });
    }
    const lines = [
      { text: badge || !spec.numbered ? part.name || '未命名部件' : `${part.code}  ${part.name || '未命名部件'}`, x: style.padding, y: 25, fontSize: 13 },
      ...labels,
    ];
    for (const { text, x, y, fontSize } of lines) {
      const labelWidth = w / textScale - x - style.padding;
      const label = makeLayerCanvas(px(labelWidth * textScale), px(19 * textScale));
      label.context.scale(scale * textScale, scale * textScale);
      label.context.fillStyle = ink;
      label.context.font = `${fontSize === 13 ? '600 ' : ''}${fontSize}px "Microsoft YaHei", sans-serif`;
      label.context.save();
      label.context.beginPath();
      label.context.rect(0, 0, labelWidth, 19); label.context.clip();
      label.context.fillText(text, 0, 14);
      label.context.restore();
      const textX = cardLeft + px(x * textScale), textY = cardTop + px((y - 14) * textScale);
      context.drawImage(label.canvas, textX, textY);
      if (layered) group.push({ name: `标注 · ${text.slice(0, 32)}`, left: textX, top: textY,
        imageData: label.context.getImageData(0, 0, label.canvas.width, label.canvas.height),
        text: { text, transform: [1, 0, 0, 1, textX, textY + px(14 * textScale)],
          style: { font: { name: 'MicrosoftYaHei' }, fontSize: fontSize * scale * textScale, fillColor: rgb(ink) } } });
    }
    if (original && mark.mask) {
      const mask = makeLayerCanvas(imageWidth, imageHeight);
      mask.context.drawImage(await loadLayerImage(mark.mask), 0, 0, imageWidth, imageHeight);
      const pixels = mask.context.getImageData(0, 0, imageWidth, imageHeight);
      for (let i = 0; i < pixels.data.length; i += 4) {
        const alpha = pixels.data[i + 3];
        pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = alpha; pixels.data[i + 3] = 255;
      }
      group.unshift({ name: '部件像素与蒙版', left: imageLeft, top: imageTop, hidden: true, imageData: original,
        mask: { imageData: pixels, top: imageTop, left: imageLeft, right: imageLeft + imageWidth, bottom: imageTop + imageHeight, defaultColor: 0 } });
    }
    if (layered) children.push({ name: `${part.code} ${part.name}`, children: group });
  }
  if (view.dimensions?.length) {
    const layer = layered ? makeLayerCanvas(width, height) : undefined;
    drawCmfDimensions(layer?.context ?? context, layout, view.dimensions, scale);
    if (layer) {
      context.drawImage(layer.canvas, 0, 0);
      children.push({ name: '尺寸标注', imageData: layer.context.getImageData(0, 0, width, height) });
    }
  }
  if (layered) {
    const { writePsdUint8Array } = await import('ag-psd');
    const imageData = context.getImageData(0, 0, width, height);
    canvas.width = canvas.height = 0;
    return writePsdUint8Array({ width, height, children, imageResources: psdResolution(layout.options.dpi), imageData }, { trimImageData: false });
  }
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(
    result => result ? resolve(result) : reject(new Error(`${format.toUpperCase()} 导出失败。`)),
    format === 'jpeg' ? 'image/jpeg' : 'image/png', format === 'jpeg' ? .94 : undefined,
  ));
  canvas.width = canvas.height = 0;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return format === 'jpeg' ? bytes : pngResolution(bytes, layout.options.dpi);
}
