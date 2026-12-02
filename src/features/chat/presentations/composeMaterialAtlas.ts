/// <reference lib="es2022.intl" />
// A native, editable composition for product research. Explicit canvases and
// slides outside the text capacity keep their original layout and pagination.
type Slide = Record<string, unknown>;
type Box = { x: number; y: number; width: number; height: number };
type Element = Box & { kind: 'text' | 'rect'; text?: string; fontSize?: number; color?: string; fill?: string };
type Item = { title: string; body?: string; value?: string };
const paper = '#F7F4ED';
const ink = '#292823';
const muted = '#59574F';
const white = '#FFFFFF';
const rule = '#C7C3B8';
const box = (x: number, y: number, width: number, height: number): Box => ({ x, y, width, height });
const field = (area: Box, fill: string): Element => ({ ...area, kind: 'rect', fill });
const string = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const has = (value: unknown) => Array.isArray(value) ? value.length > 0 : Boolean(value);
const glyphWidth = (ch: string) => ch.charCodeAt(0) > 127 ? 1.12 : /[MW@#%&]/.test(ch) ? 0.88 : /\s/.test(ch) ? 0.34 : 0.58;
const wordSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;

// Break a display title at word boundaries. Equalize line lengths so that
// narrow photo columns do not strand one character or split a product name.
function balanceHeading(text: string, maxWidth: number): string {
  if (!wordSegmenter || text.includes('\n')) return text;
  const words: { text: string; width: number }[] = [];
  for (const { segment, isWordLike } of wordSegmenter.segment(text)) {
    const width = Array.from(segment).reduce((sum, ch) => sum + glyphWidth(ch), 0);
    const previous = words[words.length - 1];
    if (previous && !isWordLike && !/^[（(《“]/u.test(segment)) {
      previous.text += segment;
      previous.width += width;
    } else {
      words.push({ text: segment, width });
    }
  }
  if (words.some(word => word.width > maxWidth)) return text;
  // Minimize raggedness across all lines; the line penalty favors fewer lines.
  const cost = new Array<number>(words.length + 1).fill(Infinity);
  const end = new Array<number>(words.length);
  cost[words.length] = 0;
  for (let i = words.length - 1; i >= 0; i--) {
    let width = 0;
    for (let j = i; j < words.length; j++) {
      width += words[j].width;
      if (width > maxWidth) break;
      const candidate = (maxWidth - width) ** 2 + maxWidth ** 2 + cost[j + 1];
      if (candidate < cost[i]) { cost[i] = candidate; end[i] = j + 1; }
    }
  }
  const lines = [];
  for (let i = 0; i < words.length; i = end[i]) lines.push(words.slice(i, end[i]).map(word => word.text).join('').trim());
  return lines.join('\n') || text;
}

// Match the native canvas wrap budget (960 x 540 pt). Keep the original
// layout if a block cannot fit at its role's readable minimum.
function typeset(text: string, area: Box, preferred: number, minimum: number, color: string, heading = false): Element | undefined {
  if (text.length > 600) return;
  const width = area.width * 9.6 - 9;
  for (let pt = preferred; pt >= minimum; pt--) {
    const copy = heading ? balanceHeading(text, (width - 1) / pt) : text;
    let count = 0;
    for (const paragraph of copy.split('\n')) {
      let used = 0;
      count++;
      for (const char of paragraph) {
        const em = glyphWidth(char);
        if (used + em * pt > width && used) { count++; used = 0; }
        used += em * pt;
      }
    }
    if (count * pt * 1.3 + 6 <= area.height * 5.4) {
      return { ...area, kind: 'text', text: copy, fontSize: pt, color };
    }
  }
}

function coverOrCase(slide: Slide, deckSubtitle: string, accent: string): Slide | undefined {
  const cover = slide.layout === 'cover';
  const leftPhoto = slide.layout === 'image-left';
  const id = string(slide.imageAttachmentId);
  const bullets = slide.bullets as string[];
  if (!id || slide.imageFrame || has(slide.items) || has(slide.takeaway) || bullets.length > 2 ||
      (cover && (slide.body || bullets.length)) || (!cover && (slide.subtitle || slide.eyebrow))) return;
  const elements: (Element | undefined)[] = [];
  const left = leftPhoto ? 57 : 4.7;
  let frame: Box;
  if (cover) {
    frame = box(44, 0, 56, 100);
    elements.push(field(box(0, 0, 44, 100), ink));
    if (slide.eyebrow) elements.push(typeset(string(slide.eyebrow), box(left, 8, 35, 8), 15, 13, paper));
    elements.push(typeset(string(slide.title), box(left, 24, 36, 38), 54, 32, white, true));
    const subtitle = string(slide.subtitle) || deckSubtitle;
    if (subtitle) elements.push(typeset(subtitle, box(left, 64, 35, 15), 20, 15, paper));
    if (slide.imageCaption) elements.push(typeset(string(slide.imageCaption), box(left, 85, 35, 11), 13, 12, paper));
  } else {
    // Portrait and landscape evidence keep the entire photographed object.
    frame = leftPhoto ? box(0, 0, 53, 100) : box(44, 4, 55, 90);
    const width = leftPhoto ? 39 : 37;
    const textColor = leftPhoto ? paper : ink;
    const detailColor = leftPhoto ? paper : muted;
    if (leftPhoto) elements.push(field(box(53, 0, 47, 100), ink));
    elements.push(typeset(string(slide.title), box(left, 8, width, 28), 37, 27, textColor, true));
    if (slide.body) elements.push(typeset(string(slide.body), box(left, 39, width, 21), 18, 15, detailColor));
    bullets.forEach((line, index) => {
      elements.push(typeset(line, box(left, 62 + index * 10.8, width, 10.6), 16, 14, textColor));
    });
    if (slide.imageCaption) elements.push(typeset(string(slide.imageCaption), box(left, 88, width, 9.5), 13, 12, detailColor));
    if (!leftPhoto) elements.push(field(box(left, 36.5, 6, 0.55), accent));
  }
  if (elements.some(element => !element)) return;
  return { title: slide.title, notes: slide.notes, layout: 'canvas', backgroundColor: white,
    imageAttachmentId: id, imageFrame: frame, imageCaption: slide.imageCaption,
    cropMainPhoto: cover, atlasTypography: true, elements };
}

function textSpread(slide: Slide, previousLayout: unknown, accent: string): Slide | undefined {
  if (slide.imageAttachmentId || slide.subtitle || slide.eyebrow || slide.imageCaption) return;
  const elements: (Element | undefined)[] = [];
  const title = string(slide.title);
  const bullets = slide.bullets as string[];
  const items = slide.items as Item[];
  let background = paper;
  if (slide.layout === 'insight' || slide.layout === 'statement') {
    if (items.length || !bullets.length || bullets.length > 3) return;
    background = ink;
    elements.push(typeset(title, box(5, 11, 42, 37), 48, 32, white, true));
    if (slide.body) elements.push(typeset(string(slide.body), box(5, 53, 38, 25), 20, 16, paper));
    const height = 66 / bullets.length;
    bullets.forEach((bullet, index) => {
      const top = 11 + index * height;
      elements.push(field(box(52, top - 2, 42, 0.19), '#777970'));
      elements.push(typeset(bullet, box(52, top + 1, 42, height - 4), 23, 16, white));
    });
    if (slide.takeaway) elements.push(typeset(string(slide.takeaway), box(5, 84, 90, 12), 19, 16, paper));
  } else {
    if (bullets.length || slide.body || items.some(item => !string(item.title) || item.value || (item.body != null && typeof item.body !== 'string'))) return;
    const comparison = slide.layout === 'comparison' && items.length === 2;
    const grid = slide.layout === 'grid' && items.length === 3;
    const process = slide.layout === 'process' && items.length >= 3 && items.length <= 4;
    if (!comparison && !grid && !process) return;
    if (grid && previousLayout === 'grid' && !slide.takeaway) {
      elements.push(field(box(0, 0, 37.5, 100), ink));
      elements.push(typeset(title, box(4.8, 19, 28.5, 60), 44, 29, white, true));
      items.forEach((item, index) => {
        const y = 9 + index * 29;
        elements.push(field(box(43, y - 1, 51, 0.2), rule));
        elements.push(typeset(item.title, box(43, y + 1, 51, 10), 24, 17, accent));
        if (item.body) elements.push(typeset(item.body, box(43, y + 12, 51, 15.5), 18, 15, ink));
      });
    } else {
      background = process ? white : paper;
      elements.push(typeset(title, box(5, 7, 90, 22), 39, 30, ink, true));
      const gutter = 3.6;
      const width = (90 - (items.length - 1) * gutter) / items.length;
      items.forEach((item, index) => {
        const x = 5 + index * (width + gutter);
        elements.push(field(box(x, 34, width, 0.25), rule));
        if (process) elements.push(typeset(String(index + 1).padStart(2, '0'), box(x, 36, width, 18), 49, 36, accent));
        const top = process ? 56 : 39;
        elements.push(typeset(item.title, box(x, top, width, process ? 13 : 18), comparison ? 29 : 23, 17, process ? ink : accent));
        if (item.body) elements.push(typeset(item.body, box(x, process ? 71 : 60, width, process ? 24 : 22), 18, 15, muted));
      });
      if (slide.takeaway) {
        if (process) return;
        elements.push(typeset(string(slide.takeaway), box(5, 86, 90, 10), 19, 15, ink));
      }
    }
  }
  if (elements.some(element => !element)) return;
  return { layout: 'canvas', title, notes: slide.notes, atlasTypography: true, backgroundColor: background, elements };
}

export function composeMaterialAtlas(slides: Slide[], deckSubtitle: string, accentColor: unknown): Slide[] {
  // An accent used for type must stay legible against paper.
  const hex = string(accentColor);
  const rgb = /^#[\da-f]{6}$/i.test(hex) ? [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255) : [];
  const linear = rgb.map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const accent = rgb.length && 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2] < 0.155 ? hex : '#794831';
  return slides.map((slide, index) => {
    if ((index === 0 && deckSubtitle && slide.layout !== 'cover') || slide.layout === 'canvas' || [slide.backgroundColor, slide.elements, slide.canvasImages, slide.leftTitle,
      slide.rightTitle, slide.leftBody, slide.rightBody].some(has)) return slide;
    if (['cover', 'image-left', 'image-right'].includes(String(slide.layout))) {
      return coverOrCase(slide, index === 0 ? deckSubtitle : '', accent) ?? slide;
    }
    return textSpread(slide, slides[index - 1]?.layout, accent) ?? slide;
  });
}
