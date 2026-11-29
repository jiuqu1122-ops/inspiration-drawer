import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

const PAGE_BYTES = 8_000;
const MAX_PDF_PAGES = 1_000;
const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_LABEL_BYTES = 256;
const MAX_WARNING_LABELS = 12;
const encoder = new TextEncoder();
const pageSeparator = encoder.encode('\n\n');

type PdfSection = { label: string; offset: number };
type ExtractedPdf = { bytes: Uint8Array; sections: PdfSection[]; warnings?: string[] };
type LoadedPdf = { fileName: string; extracted: ExtractedPdf };
const turnCache = new WeakMap<AbortSignal, Map<string, Promise<LoadedPdf>>>();
type TextContent = Awaited<ReturnType<PDFPageProxy['getTextContent']>>;
type ChatAttachmentPdfPage = {
  attachmentId: string;
  fileName: string;
  offset: number;
  nextOffset: number | null;
  totalBytes: number;
  text: string;
  sections?: PdfSection[];
  warnings?: string[];
};

class PdfAttachmentError extends Error {}

function pdfAssets(folder: string) {
  const base = import.meta.env.DEV ? '/node_modules/pdfjs-dist' : '/pdfjs-assets';
  return new URL(`${base}/${folder}/`, window.location.href).href;
}

async function extractPdf(pdf: PDFDocumentProxy, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (pdf.numPages > MAX_PDF_PAGES) {
    throw new PdfAttachmentError(`PDF 超过 ${MAX_PDF_PAGES} 页，请拆分后重新上传。`);
  }
  const labels = await pdf.getPageLabels();
  const chunks: Uint8Array[] = [];
  const sections: PdfSection[] = [];
  const missingLabels: string[] = [];
  let missingPages = 0;
  let totalBytes = 0;
  let extractedUnits = 0;
  const tooMuchText = 'PDF 提取的文本超出 8 MiB 限制，请拆分后重新上传。';

  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    signal?.throwIfAborted();
    const label = labels?.[pageNumber - 1] || String(pageNumber);
    if (label.length > MAX_LABEL_BYTES || encoder.encode(label).length > MAX_LABEL_BYTES) {
      throw new PdfAttachmentError('PDF 包含超过 256 字节的页码标签。');
    }
    const page = await pdf.getPage(pageNumber);
    signal?.throwIfAborted();
    const reader = (page.streamTextContent() as ReadableStream<TextContent>).getReader();
    let text = '';
    try {
      while (true) {
        const chunk = await reader.read();
        signal?.throwIfAborted();
        if (chunk.done) break;
        for (const item of chunk.value.items) {
          if (!('str' in item)) continue;
          extractedUnits += item.str.length + Number(item.hasEOL);
          if (extractedUnits > MAX_TEXT_BYTES) throw new PdfAttachmentError(tooMuchText);
          text += item.str;
          if (item.hasEOL) text += '\n';
        }
      }
    } finally {
      reader.releaseLock();
      page.cleanup();
    }

    text = text.trim();
    if (!text) {
      missingPages++;
      if (missingLabels.length < MAX_WARNING_LABELS) missingLabels.push(label);
      continue;
    }
    const bytes = encoder.encode(text);
    if (sections.length) {
      chunks.push(pageSeparator);
      totalBytes += pageSeparator.length;
    }
    sections.push({ label, offset: totalBytes });
    totalBytes += bytes.length;
    if (totalBytes > MAX_TEXT_BYTES) throw new PdfAttachmentError(tooMuchText);
    chunks.push(bytes);
  }

  if (!totalBytes) {
    throw new PdfAttachmentError('这个 PDF 没有可提取的文本，可能是纯扫描件。本功能不支持 OCR。');
  }
  const more = missingPages > missingLabels.length ? ` 等 ${missingPages}` : '';
  const warnings = missingPages
    ? [`PDF 第 ${missingLabels.join('、')}${more} 页没有可提取的文本，可能是扫描页或空白页。本功能不支持 OCR。`]
    : undefined;
  const bytes = new Uint8Array(totalBytes);
  let position = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, position);
    position += chunk.length;
  }
  return { bytes, sections, warnings };
}

async function loadAttachmentPdf(
  conversationId: string,
  attachmentId: string,
  signal?: AbortSignal,
): Promise<LoadedPdf> {
  signal?.throwIfAborted();

  let task: PDFDocumentLoadingTask | undefined;
  let destruction: Promise<void> | undefined;
  const destroyTask = () => {
    if (task) destruction ??= task.destroy().catch(() => {});
    return destruction;
  };
  let onAbort: (() => void) | undefined;
  const aborted = signal && new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(signal.reason);
      void destroyTask();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  const read = async (): Promise<LoadedPdf> => {
    const prepared = await invoke<{ fileName: string; path: string }>('chat_prepare_attachment_pdf', {
      conversationId, attachmentId,
    }).catch(() => {
      throw new PdfAttachmentError('无法准备当前对话的 PDF 附件，请重新上传后再试。');
    });
    signal?.throwIfAborted();
    if (typeof prepared?.fileName !== 'string' || !prepared.fileName || /[/\\]/.test(prepared.fileName)
      || typeof prepared.path !== 'string' || !prepared.path) {
      throw new PdfAttachmentError('没有收到有效的 PDF 附件读取回执。');
    }

    try {
      const viewer = await import('pdfjs-dist/legacy/build/pdf.mjs');
      signal?.throwIfAborted();
      viewer.GlobalWorkerOptions.workerSrc = workerUrl;
      task = viewer.getDocument({
        url: convertFileSrc(prepared.path),
        cMapUrl: pdfAssets('cmaps'),
        cMapPacked: true,
        standardFontDataUrl: pdfAssets('standard_fonts'),
        wasmUrl: pdfAssets('wasm'),
        iccUrl: pdfAssets('iccs'),
        enableXfa: false,
        maxImageSize: 32_000_000,
        stopAtErrors: true,
      });
      const extracted = await extractPdf(await task.promise, signal);
      signal?.throwIfAborted();
      return { fileName: prepared.fileName, extracted };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof PdfAttachmentError) throw error;
      if (error instanceof Error && error.name === 'PasswordException') {
        throw new PdfAttachmentError('这个 PDF 需要密码，请上传可直接打开的 PDF。');
      }
      throw new PdfAttachmentError('无法提取这个 PDF 的文本。');
    } finally {
      await destroyTask();
    }
  };

  try {
    const reading = read();
    return await (aborted ? Promise.race([reading, aborted]) : reading);
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

export async function readChatAttachmentPdfPage(
  conversationId: string,
  attachmentId: string,
  offset: number,
  signal?: AbortSignal,
): Promise<ChatAttachmentPdfPage> {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('附件偏移量无效。');

  // The next turn authorizes and opens the document again. Within this turn all
  // cursors address the same immutable text, without reconverting a legacy file.
  const key = JSON.stringify([conversationId, attachmentId]);
  const cache = signal ? turnCache.get(signal) ?? new Map<string, Promise<LoadedPdf>>() : undefined;
  let loaded = cache?.get(key);
  if (!loaded) {
    loaded = loadAttachmentPdf(conversationId, attachmentId, signal);
    if (cache && signal) {
      while (cache.size >= 3) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      cache.set(key, loaded);
      turnCache.set(signal, cache);
      void loaded.catch(() => { if (cache.get(key) === loaded) cache.delete(key); });
    }
  }
  const { fileName, extracted } = await loaded;
  signal?.throwIfAborted();
  const { bytes, warnings } = extracted;
  if (offset >= bytes.length || (bytes[offset] & 0xc0) === 0x80) {
    throw new PdfAttachmentError('附件偏移量无效或超出文本范围。');
  }
  let end = Math.min(offset + PAGE_BYTES, bytes.length);
  while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  // Retain the source position of the current passage and expose page navigation
  // on the first receipt. Dense documents can still be read sequentially.
  const sections = offset === 0
    ? extracted.sections.slice(0, 200)
    : extracted.sections.filter((section, index, all) =>
      section.offset < end && (all[index + 1]?.offset ?? bytes.length) > offset);
  const notes = [...(warnings ?? [])];
  if (offset === 0 && extracted.sections.length > sections.length) notes.push('页码索引只列出前 200 个有文本的页面，可继续按偏移量顺序读取。');
  return {
    attachmentId, fileName, offset,
    nextOffset: end < bytes.length ? end : null,
    totalBytes: bytes.length,
    text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(offset, end)),
    sections,
    ...(notes.length ? { warnings: notes } : {}),
  };
}
