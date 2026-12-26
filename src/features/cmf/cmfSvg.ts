import { cmfCalloutLayout, cmfCalloutStyle } from './cmfCalloutLayout';
import { cmfDimensionLayout, dimensionFont, dimensionInk, dimensionLabelHeight } from './cmfDimensionLayout';
import { cmfOverlayRect } from './cmfOverlays';
import { cmfColor, type CmfProject, type CmfView } from './cmfProject';
import { contrastInk } from './cmfSheetOptions';

type Sheet = ReturnType<typeof cmfCalloutLayout>;
type Callout = Sheet['cards'][number];

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
function xml(value: string) {
  // XML 1.0 forbids control characters and unpaired surrogates even in escaped text.
  return value.replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '�')
    .replace(/[&<>"']/g, character => entities[character]);
}

function renderGuide({ guide, anchor, style, badge, stroke, line }: Callout, index: number) {
  const path = guide.visible.map(points => points.map(({ x, y }, i) => `${i ? 'L' : 'M'}${x},${y}`).join(' ')).join(' ');
  const color = cmfColor(line);
  const fill = style.follow ? color : cmfColor(style.numberColor);
  return `<g id="guide-${index}">
    <path d="${path}" fill="none" stroke="#fff" stroke-opacity=".69" stroke-width="${stroke + 1}"/>
    <path d="${path}" fill="none" stroke="${color}" stroke-width="${stroke}"/>
    ${style.point === 'none' ? '' : `<circle cx="${anchor.x}" cy="${anchor.y}" r="4.5" fill="${style.point === 'dot' ? color : 'none'}" stroke="${style.point === 'ring' ? color : 'none'}" stroke-width="${stroke}"/>`}
    ${badge ? `<g transform="translate(${badge.x} ${badge.y})">
      <rect x="${-badge.width / 2}" y="-9" width="${badge.width}" height="18" rx="9" fill="${fill}"/>
      <text y="3.5" text-anchor="middle" font-family="monospace" font-size="10" font-weight="600" fill="${contrastInk(fill)}">${xml(badge.text)}</text>
    </g>` : ''}
  </g>`;
}

function renderCard({ part, card, w, h, style, badge, textScale, ink, labels, swatch }: Callout, index: number) {
  const { radius, padding } = cmfCalloutStyle;
  const title = (style.numbered && !badge ? part.code + '  ' : '') + (part.name || '未命名部件');
  const text = (x: number, y: number, size: number, value: string) =>
    `<text x="${x}" y="${y}" font-size="${size}"${size === 13 ? ' font-weight="600"' : ''}>${xml(value)}</text>`;
  const details = labels.map(label => text(label.x, label.y, label.fontSize, label.text));
  return `<g id="card-${index}" transform="translate(${card.x} ${card.y})">
    ${style.framed ? `<rect x=".5" y=".5" width="${w - 1}" height="${h - 1}" rx="${radius}" fill="${cmfColor(style.fill)}" stroke="${cmfColor(style.border)}"/>` : ''}
    <clipPath id="content-${index}"><rect width="${w - padding * textScale}" height="${h}"/></clipPath>
    <g clip-path="url(#content-${index})">
      <g transform="scale(${textScale})" fill="${ink}" xml:space="preserve">
        ${text(padding, 25, 13, title)}
        ${swatch ? `<rect x="28" y="38" width="10" height="10" fill="${cmfColor(swatch)}" stroke="#313c49" stroke-opacity=".25"/>` : ''}
        ${details.join('\n')}
      </g>
    </g>
  </g>`;
}

export function buildCmfSvg(project: CmfProject, view: CmfView): Uint8Array {
  const overlays = (view.overlays ?? []).filter(layer => !layer.hidden && layer.opacity > 0);
  const sources = [view.image, ...overlays.map(layer => layer.image)];
  if (sources.some(source => !/^data:image\/(?:png|jpe?g|webp);base64,[a-z0-9+/]+={0,2}$/i.test(source))) {
    throw new Error('SVG 导出需要内嵌的 PNG、JPEG 或 WebP 图片。');
  }
  if (sources.reduce((total, source) => total + source.length, 0) > 192 * 1024 ** 2) {
    throw new Error('SVG 内嵌图片超过 192 MB，请缩小图片或拆成多个视图。');
  }
  const sheet = cmfCalloutLayout(project, view);
  const { image, cards, width, height, imageScale, options } = sheet;
  const [pageWidth, pageHeight] = sheet.pixels ?? [Math.ceil(width / imageScale), Math.ceil(height / imageScale)];
  const dimensions = (view.dimensions ?? []).map((dimension, index) => {
    const { path, label } = cmfDimensionLayout(sheet, dimension);
    return `<g id="dimension-${index}">
      <path d="${path}" stroke="#fff" stroke-width="4" fill="none"/>
      <path d="${path}" stroke="${dimensionInk}" stroke-width="1.5" fill="${dimensionInk}"/>
      <g transform="translate(${label.x} ${label.y}) rotate(${label.rotation * 180 / Math.PI})">
        <rect x="${-label.width / 2}" y="${-dimensionLabelHeight / 2}" width="${label.width}" height="${dimensionLabelHeight}" fill="#fff"/>
        <text y="5.5" text-anchor="middle" fill="${dimensionInk}" style="font: ${dimensionFont}">${xml(label.text)}</text>
      </g>
    </g>`;
  });
  return new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
  width="${pageWidth}" height="${pageHeight}" viewBox="0 0 ${width} ${height}"
  font-family="Microsoft YaHei, sans-serif" stroke-linecap="round" stroke-linejoin="round">
  <title>${xml(project.name)} · ${xml(view.name)}</title>
  <rect width="${width}" height="${height}" fill="${cmfColor(options.background)}"/>
  <image x="${image.x}" y="${image.y}" width="${image.width}" height="${image.height}" preserveAspectRatio="none" xlink:href="${view.image}"/>
  ${overlays.map((layer, index) => {
    const rect = cmfOverlayRect(sheet, layer);
    return `<image id="overlay-${index}" x="${rect.x}" y="${rect.y}" width="${rect.width}" height="${rect.height}"
      preserveAspectRatio="none" opacity="${layer.opacity / 100}" xlink:href="${layer.image}"><title>${xml(layer.name)}</title></image>`;
  }).join('\n')}
  ${cards.map(renderGuide).join('\n')}
  ${cards.map(renderCard).join('\n')}
  ${dimensions.join('\n')}
</svg>`);
}
