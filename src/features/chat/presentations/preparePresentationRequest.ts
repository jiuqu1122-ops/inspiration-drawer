import { composeMaterialAtlas } from './composeMaterialAtlas';
import { isChatSvg } from '../attachments/chatLocalFileAttachments';
import { getGeneratedMediaFromToolCall, type ChatToolExecutionContext } from '../model/chatTypes';
import { resolvePresentationArtDirection } from './presentationArtDirection';

// Keep the existing material-atlas fallback local to structured PPTX exports.
const isProductResearchBrief = (brief: string) =>
  /(?:调研|研究|竞品|用户研究|行业分析).{0,40}(?:产品|工业设计|工业品|设备|硬件|消费品)|(?:产品|工业设计|工业品|设备|汽车|硬件|消费品).{0,40}(?:调研|研究|竞品)/i.test(brief);

const finiteNumber = (value: unknown, fallback: number) => {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : fallback;
};

const sanitizePresentationElements = (value: unknown) => {
  if (!Array.isArray(value)) return [];
  return value.flatMap(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    const element = raw as Record<string, unknown>;
    const kind = String(element.kind || '').trim();
    if (!['rect', 'ellipse', 'line', 'text'].includes(kind)) return [];
    const x = Math.min(100, Math.max(0, finiteNumber(element.x, 0)));
    const y = Math.min(100, Math.max(0, finiteNumber(element.y, 0)));
    const width = Math.min(100 - x, Math.max(0, finiteNumber(element.width, 0)));
    const height = Math.min(100 - y, Math.max(0, finiteNumber(element.height, 0)));
    if (kind !== 'line' && (width <= 0 || height <= 0)) return [];
    if (kind === 'line' && width <= 0 && height <= 0) return [];
    const next: Record<string, unknown> = { ...element, kind, x, y, width, height };
    for (const key of ['strokeWidth', 'opacity', 'fontSize']) {
      if (key in next) {
        const fallback = key === 'opacity' ? 1 : key === 'fontSize' ? 18 : 1;
        const number = finiteNumber(next[key], fallback);
        next[key] = key === 'opacity'
          ? Math.min(1, Math.max(0, number))
          : key === 'fontSize'
            ? Math.min(72, Math.max(8, number))
            : Math.min(12, Math.max(0, number));
      }
    }
    if (kind === 'text') {
      const text = String(next.text || '').trim();
      if (!text) return [];
      next.text = text.slice(0, 600);
    } else {
      delete next.text;
    }
    return [next];
  }).slice(0, 40);
};

const containsUncondensedResearchDump = (value: unknown) => {
  const text = typeof value === 'string' ? value : '';
  if (text.length < 900) return false;
  const urls = (text.match(/https?:\/\//gi) || []).length;
  const sourceMarkers = (text.match(/(?:来源|参考资料|检索结果|搜索结果|publishedAt|snippet|content)/gi) || []).length;
  return urls >= 2 || sourceMarkers >= 3;
};

const cleanSlideText = (value: unknown) => {
  if (typeof value !== 'string') return value;
  const lines = value.replace(/\r\n?/g, '\n').split('\n')
    .map(line => line.trim())
    .filter(line => line && !/^[；;、,，。.|｜\s]+$/.test(line));
  return lines.join('\n').trim();
};

// Some tool payloads escape prose separators twice. Only repair recognizable
// paragraph/list boundaries outside code and quoted literals. A bare \n can
// also be part of a path or an example and must round-trip as supplied.
const restoreProseBreaks = (value: unknown) => {
  if (typeof value !== 'string' || !value.includes('\\n')) return value;
  const protectedSpan = /(```[\s\S]*?(?:```|$)|`[^`\n]*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|(?:[A-Za-z]:\\|\\\\|\.\.?\\)[^\s"'`]+)/g;
  const parts = value.split(protectedSpan);
  const proseBreak = /(?<!\\)(?:\\r)?\\n(?=[ \t]*(?:[•●▪]|[-*]\s|\d+[.)、]\s))|(?<=[。！？.!?])(?:\\r)?\\n(?=[\p{Script=Han}\p{Lu}“「])/gu;
  return parts.map((part, i) => i % 2 ? part : part.replace(proseBreak, '\n')).join('');
};

// Standard comparison and grid pages reserve a common image scale and caption row.
// Freeform canvases retain the author's exact rectangles.
function arrangePhotoComparison(slide: Record<string, unknown>, dark: boolean, page: number) {
  const photos = slide.canvasImages as { imageAttachmentId: string; alt?: string }[];
  const items = slide.items as Record<string, unknown>[];
  const unsupported = ['body', 'eyebrow', 'imageAttachmentId', 'leftTitle', 'leftBody', 'rightTitle', 'rightBody'].some(key => slide[key]);
  if (unsupported || (slide.bullets as unknown[]).length || (slide.elements as unknown[]).length ||
      (items.length && items.length !== photos.length)) {
    throw new Error(`PPT 第 ${page} 页多图对照需要每张图对应一个 item，可用 subtitle 和 takeaway。自定义正文与图元请用 canvas。`);
  }
  const background = String(slide.backgroundColor || (dark ? '#202326' : '#F9F9F7'));
  const hex = background.replace('#', '');
  const [r, g, b] = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16));
  const color = 0.299 * r + 0.587 * g + 0.114 * b < 150 ? '#FFFFFF' : '#202326';
  const textBox = (text: unknown, x: number, y: number, width: number, height: number, fontSize: number) =>
    ({ kind: 'text', text: String(text || ''), x, y, width, height, fontSize, color });
  const elements = [textBox(slide.title, 5, 3, 90, 10, 32)];
  if (slide.subtitle) elements.push(textBox(slide.subtitle, 5, 14, 90, 7, 16));
  if (slide.takeaway) elements.push(textBox(slide.takeaway, 5, 89, 90, 9, 16));
  const rows = photos.length > 3 ? 2 : 1;
  const columns = Math.ceil(photos.length / rows);
  const top = slide.subtitle ? 24 : 16;
  const rowHeight = ((slide.takeaway ? 87 : 98) - top) / rows;
  const width = (90 - (columns - 1) * 3) / columns;
  const notes = [slide.notes];
  const canvasImages = photos.map((photo, i) => {
    const item = items[i] || {};
    const x = 5 + (i % columns) * (width + 3);
    const y = top + Math.floor(i / columns) * rowHeight;
    const caption = [item.title || photo.alt, item.value, rows === 1 && item.body].filter(Boolean).join('\n');
    const captionHeight = caption ? (rows === 1 ? 16 : 9) : 0;
    const height = rowHeight - captionHeight - 2;
    if (caption) elements.push(textBox(caption, x, y + height, width, captionHeight, rows === 1 ? 16 : 13));
    if (rows > 1 && item.body) notes.push([item.title || photo.alt, item.body].filter(Boolean).join(' — '));
    return { ...photo, frame: { x, y, width, height } };
  });
  return { ...slide, layout: 'canvas', backgroundColor: background, elements, canvasImages,
    items: [], subtitle: undefined, takeaway: undefined, notes: notes.filter(Boolean).join('\n') };
}

const hasSlideContent = (slide: Record<string, unknown>) => {
  const fields = ['body', 'subtitle', 'takeaway', 'leftTitle', 'leftBody', 'rightTitle', 'rightBody', 'imageAttachmentId'];
  if (fields.some(key => typeof slide[key] === 'string' && String(slide[key]).trim())) return true;
  if (Array.isArray(slide.bullets) && slide.bullets.some(value => String(value || '').trim())) return true;
  if (Array.isArray(slide.items) && slide.items.some(value => value && typeof value === 'object')) return true;
  if (Array.isArray(slide.elements) && slide.elements.length > 0) return true;
  return false;
};

const validatePresentationQuality = (slides: Record<string, unknown>[]) => {
  const adjacentDuplicate = slides.some((slide, index) => index > 0 && String(slide.title || '').trim() === String(slides[index - 1].title || '').trim());
  if (adjacentDuplicate) throw new Error('PPT 不能连续出现相同标题的残片页。请把每页压缩为一个完整结论，细节放入 notes，不要依赖自动分页。');
  const empty = slides.findIndex((slide, index) => index > 0 && !hasSlideContent(slide));
  if (empty >= 0) throw new Error(`PPT 第 ${empty + 1} 页没有完整内容。请删除空页或补充结论、证据、图示或图片。`);
  const fragment = slides.findIndex((slide, index) => index > 0 && typeof slide.body === 'string' && /^[；;、,，。|｜]/.test(String(slide.body).trim()));
  if (fragment >= 0) throw new Error(`PPT 第 ${fragment + 1} 页正文是分页残句。请重新组织为完整句子，不要提交自动分页后的片段。`);
};

/** Resolve IDs, never paths. Native code rechecks persisted conversation scope
 * and embeds local raster bytes; this guard gives immediate actionable errors. */
export const preparePresentationFileRequest = (args: Record<string, unknown>, context: ChatToolExecutionContext): Record<string, unknown> => {
  const format = String(args.format || '').trim().replace(/^\./, '').toLowerCase();
  if (format !== 'pptx' && format !== 'powerpoint') return args;
  const source = args.presentation;
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('生成 PPT 需要 presentation 结构和 slides 分页内容，不能只返回大纲');
  const presentation = source as Record<string, unknown>;
  if (!String(presentation.title || '').trim()) throw new Error('PPT 需要一个标题');
  const artDirection = resolvePresentationArtDirection(
    presentation.designStyle, presentation.theme,
  );
  if (!Array.isArray(presentation.slides) || !presentation.slides.length || presentation.slides.length > 40) throw new Error('PPT 需要 1～40 页，请拆分过长内容');
  const imageIds = new Set([
    ...(context.currentUserAttachments || []).filter(item => item.type === 'image' || (item.type === 'file' && isChatSvg(item))).map(item => item.id),
    ...context.recentMessages.filter(message => message.conversationId === context.conversationId).flatMap(message => [
      ...message.attachments.filter(item => item.type === 'image' || (item.type === 'file' && isChatSvg(item))).map(item => item.id),
      ...message.toolCalls.flatMap(getGeneratedMediaFromToolCall).filter(item => item.type === 'image').flatMap(item => [item.id, item.assetId || '']),
    ]),
  ].filter(Boolean));
  const slides = presentation.slides.map((value, index) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`PPT 第 ${index + 1} 页结构无效`);
    const slide = value as Record<string, unknown>;
    const cleanBody = (text: unknown) => cleanSlideText(slide.layout === 'canvas' ? text : restoreProseBreaks(text));
    const id = String(slide.imageAttachmentId || '').trim();
    if (id && !imageIds.has(id)) throw new Error(`PPT 第 ${index + 1} 页图片 ID 不在当前会话已提供的附件或生成结果中，请重新附图；不能猜测路径或下载网址`);
    if (slide.canvasImages != null && (!Array.isArray(slide.canvasImages) || slide.canvasImages.length > 6 || (slide.canvasImages.length && !['canvas', 'comparison', 'grid'].includes(String(slide.layout)))
      || slide.canvasImages.some(item => !item || !imageIds.has(item.imageAttachmentId)))) {
      throw new Error(`PPT 第 ${index + 1} 页 canvasImages 需要当前会话的原图 ID，可放在 canvas、comparison 或 grid 页中，最多六张。`);
    }
    const textFields = [slide.body, slide.leftBody, slide.rightBody, slide.takeaway];
    if (textFields.some(containsUncondensedResearchDump)) {
      throw new Error(`PPT 第 ${index + 1} 页包含未提炼的检索原文。请先提炼 1 个结论、2～4 条证据和必要的来源，再把细节放入 notes；不要整段复制网页内容。`);
    }
    const items = Array.isArray(slide.items)
      ? slide.items.flatMap(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
        const next = { ...(item as Record<string, unknown>) };
        if (containsUncondensedResearchDump(next.body)) throw new Error(`PPT 第 ${index + 1} 页的结构化内容包含未提炼检索原文，请改成短标题、短证据和来源`);
        if ('title' in next) next.title = cleanSlideText(next.title);
        if ('body' in next) next.body = cleanBody(next.body);
        if ('value' in next) next.value = cleanSlideText(next.value);
        return [next];
      })
      : [];
    const cleaned: Record<string, unknown> = { ...slide, items, elements: sanitizePresentationElements(slide.elements), bullets: Array.isArray(slide.bullets) ? slide.bullets.map(cleanSlideText).filter(value => typeof value === 'string' && value) : [], imageAttachmentId: id || null };
    if (slide.layout !== 'canvas' && 'imageCaption' in slide) cleaned.imageCaption = restoreProseBreaks(slide.imageCaption);
    for (const key of ['body', 'leftBody', 'rightBody']) {
      if (key in cleaned) cleaned[key] = cleanBody(cleaned[key]);
    }
    for (const key of ['subtitle', 'leftTitle', 'rightTitle', 'takeaway', 'eyebrow', 'notes']) {
      if (key in cleaned) cleaned[key] = cleanSlideText(cleaned[key]);
    }
    // Keep the source with its claim without letting a long address wrap onto another slide.
    const citations = new Set<string>();
    const compactCitation = (line: string) => line.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s，。；、）】<>]+)/gu,
      (_match, label: string | undefined, linked: string | undefined, plain: string | undefined) => {
        const url = (linked || plain || '').replace(/[).,;]+$/u, '');
        try {
          const host = new URL(url).hostname;
          citations.add(url);
          return label || host;
        } catch { return _match; }
      });
    for (const key of ['body', 'leftBody', 'rightBody']) {
      if (typeof cleaned[key] === 'string') cleaned[key] = compactCitation(cleaned[key] as string);
    }
    cleaned.bullets = (cleaned.bullets as string[]).map(compactCitation);
    if (citations.size) {
      const notes = typeof cleaned.notes === 'string' ? cleaned.notes : '';
      cleaned.notes = [notes, ...[...citations].filter(url => !notes.includes(url))].filter(Boolean).join('\n');
    }
    if (Array.isArray(slide.canvasImages) && slide.canvasImages.length && (slide.layout === 'comparison' || slide.layout === 'grid')) {
      return arrangePhotoComparison(cleaned, artDirection.theme === 'dark', index + 1);
    }
    if (slide.layout === 'canvas') {
      const elements = cleaned.elements as Array<Record<string, unknown>>;
      if (elements.some(element => element.kind === 'text' && !/^#[0-9a-f]{6}$/i.test(String(element.color || '')))) throw new Error(`PPT 第 ${index + 1} 页 canvas 的每个文字图元需要显式 color，保证与背景对比。`);
      // Typeset titles can wrap at different word or character boundaries.
      const compact = (value: unknown) => String(value ?? '').replace(/\s+/gu, '');
      const drawnText = elements.filter(element => element.kind === 'text').map(element => compact(element.text));
      if (!drawnText.some(text => text.includes(compact(slide.title)))) throw new Error(`PPT 第 ${index + 1} 页 canvas 需要用 text 图元显示本页标题，自行安排位置；不自动叠加模板标题。`);
      const frame = slide.imageFrame as Record<string, number> | undefined;
      if (Boolean(id) !== Boolean(frame) || (frame && (!['x','y','width','height'].every(key => Number.isFinite(frame[key]))
        || frame.x < 0 || frame.y < 0 || frame.width <= 0 || frame.height <= 0 || frame.x + frame.width > 100 || frame.y + frame.height > 100))) {
        throw new Error('canvas 图片需要真实 imageAttachmentId 和页内百分比 imageFrame。');
      }
      // A model may repeat canvas text in the corresponding template metadata.
      // Remove only exact duplicates that are already drawn.
      for (const key of ['subtitle', 'body', 'leftTitle', 'leftBody', 'rightTitle', 'rightBody', 'eyebrow', 'takeaway']) {
        if (typeof cleaned[key] === 'string' && drawnText.includes(compact(cleaned[key]))) delete cleaned[key];
      }
      if ((Array.isArray(cleaned.items) && cleaned.items.length) || (Array.isArray(cleaned.bullets) && cleaned.bullets.length)
        || ['subtitle', 'body', 'leftTitle', 'leftBody', 'rightTitle', 'rightBody', 'eyebrow', 'takeaway'].some(key => typeof cleaned[key] === 'string' && String(cleaned[key]).trim())) {
        throw new Error(`PPT 第 ${index + 1} 页 canvas 请把所有可见文字写入 text 图元；模板正文与 items 仅用于标准版式。`);
      }
    }
    return cleaned;
  });
  validatePresentationQuality(slides);
  const { designPreset, ...metadata } = presentation;
  const brief = context.userText || '';
  const useAtlas = designPreset === 'material-atlas' || (designPreset == null && isProductResearchBrief(brief)
    && !/模板|品牌色|品牌规范|母版|沿用.*版式|template|brand (?:colou?r|guideline)/i.test(brief));
  const designed = useAtlas && artDirection.designStyle === 'editorial' && artDirection.theme === 'warm'
    ? composeMaterialAtlas(slides, String(metadata.subtitle || ''), metadata.accentColor)
    : slides;
  const normalizedPresentation: Record<string, unknown> = { ...metadata, ...artDirection, slides: designed };
  return { ...args, format: 'pptx', presentation: normalizedPresentation };
};
