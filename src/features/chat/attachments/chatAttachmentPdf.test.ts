import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readChatAttachmentBatch } from './chatAttachmentPages';
import { readChatAttachmentPdfPage } from './chatAttachmentPdf';
import type { ChatMessage } from '../model/chatTypes';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  convertFileSrc: vi.fn(),
  getDocument: vi.fn(),
  workerOptions: { workerSrc: '' },
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, convertFileSrc: mocks.convertFileSrc }));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  getDocument: mocks.getDocument,
  GlobalWorkerOptions: mocks.workerOptions,
}));

const stagedPath = 'C:/app-data/chat-attachments/staged.pdf';
const assetUrl = 'http://asset.localhost/staged.pdf';
const fileName = 'Report.pdf';
const encoder = new TextEncoder();

function streamPage(text: string) {
  return {
    cleanup: vi.fn(),
    streamTextContent: () => new ReadableStream({
      start(controller) {
        for (const line of text.split('\n')) {
          controller.enqueue({ items: [{ str: line, hasEOL: true }] });
        }
        controller.close();
      },
    }),
  };
}

function mockDocument(text: string[], labels: string[] | null = null) {
  const pages = text.map(streamPage);
  const document = {
    numPages: pages.length,
    getPageLabels: vi.fn().mockResolvedValue(labels),
    getPage: vi.fn(async (number: number) => pages[number - 1]),
  };
  const destroy = vi.fn().mockResolvedValue(undefined);
  mocks.getDocument.mockReturnValue({ promise: Promise.resolve(document), destroy });
  return { document, pages, destroy };
}

// Build a small ASCII fixture with selectable text, an inline image, and labeled pages.
function fixturePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /PageLabels << /Nums [0 << /S /r >> 1 << /P (Scan-) /S /D /St 5 >> 2 << /P (A-) /S /D >>] >> >>',
    '<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R] /Count 3 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const contents = [
    'BT /F1 12 Tf 20 20 Td (First page) Tj ET',
    'q 1 0 0 1 20 20 cm BI /W 1 /H 1 /CS /G /BPC 8 ID x EI Q',
    'BT /F1 12 Tf 20 20 Td (Last page) Tj ET',
  ];
  for (const content of contents) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    );
  }
  let pdf = '%PDF-1.4\n';
  const xref = ['0000000000 65535 f \n'];
  for (const [index, object] of objects.entries()) {
    xref.push(`${String(pdf.length).padStart(10, '0')} 00000 n \n`);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${xref.length}\n${xref.join('')}trailer\n<< /Size ${xref.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return encoder.encode(pdf);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.invoke.mockResolvedValue({ fileName, path: stagedPath });
  mocks.convertFileSrc.mockReturnValue(assetUrl);
  vi.stubGlobal('window', { location: { href: 'http://localhost:1420/' } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('readChatAttachmentPdfPage', () => {
  it('uses the staged asset locally and paginates by UTF-8 bytes with absolute PDF sections', async () => {
    const first = 'a'.repeat(7_999);
    const remainder = '🧪\n文字';
    const last = 'Last page';
    const { destroy, pages } = mockDocument([first + remainder, ' ', last], ['i', 'Scan-5', 'A-1']);
    const { signal } = new AbortController();
    const page = await readChatAttachmentPdfPage('conversation', 'attachment', 0, signal);

    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('chat_prepare_attachment_pdf', {
      conversationId: 'conversation', attachmentId: 'attachment',
    });
    expect(mocks.convertFileSrc).toHaveBeenCalledExactlyOnceWith(stagedPath);
    expect(mocks.workerOptions.workerSrc).toContain('pdf.worker.min.mjs');
    expect(mocks.getDocument).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      url: assetUrl,
      cMapUrl: expect.stringMatching(/\/pdfjs-dist\/cmaps\/$|\/pdfjs-assets\/cmaps\/$/),
      cMapPacked: true,
      standardFontDataUrl: expect.stringMatching(/\/standard_fonts\/$/),
      wasmUrl: expect.stringMatching(/\/wasm\/$/),
      iccUrl: expect.stringMatching(/\/iccs\/$/),
      enableXfa: false,
    }));
    const expected = first + remainder + '\n\n' + last;
    expect(page).toEqual({
      attachmentId: 'attachment', fileName, offset: 0, nextOffset: 7_999,
      totalBytes: encoder.encode(expected).length, text: first,
      sections: [{ label: 'i', offset: 0 }, { label: 'A-1', offset: encoder.encode(first + remainder + '\n\n').length }],
      warnings: [expect.stringContaining('Scan-5')],
    });
    expect(destroy).toHaveBeenCalledTimes(1);
    for (const pdfPage of pages) expect(pdfPage.cleanup).toHaveBeenCalledTimes(1);

    const next = await readChatAttachmentPdfPage('conversation', 'attachment', page.nextOffset!, signal);
    expect(next).toMatchObject({
      offset: 7_999, nextOffset: null, totalBytes: page.totalBytes, text: remainder + '\n\n' + last,
      sections: [{ label: 'i', offset: 0 }, { label: 'A-1', offset: encoder.encode(first + remainder + '\n\n').length }],
      warnings: page.warnings,
    });
    expect(page.text + next.text).toBe(expected);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    mockDocument([first + remainder, ' ', last], ['i', 'Scan-5', 'A-1']);
    await readChatAttachmentPdfPage('conversation', 'attachment', 0, new AbortController().signal);
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
  });

  it('uses the common batch reader for PDF order, direct page locations, and end-of-text', async () => {
    const texts = Array.from({ length: 9 }, (_, index) => `Page ${index + 1}\n` + '章🧪'.repeat(1_000));
    mockDocument([...texts.slice(0, 5), ' ', ...texts.slice(5)], ['i', 'ii', 'iii', 'iv', 'v', 'scan', 'A', 'B', 'C', 'D']);
    const message: ChatMessage = {
      id: 'upload', conversationId: 'conversation', role: 'user', status: 'completed',
      content: '', createdAt: 1, toolCalls: [],
      attachments: [{ id: 'attachment', messageId: 'upload', type: 'file', path: 'C:/uploads/' + fileName, createdAt: 1 }],
    };
    // Neither a foreign conversation nor a stale owner may override this file's reader.
    const other = { ...message, attachments: [{ ...message.attachments[0], path: 'C:/uploads/unrelated.txt' }] };
    const messages = [message, { ...other, conversationId: 'other' }, { ...other, id: 'wrong-owner' }];
    const { signal } = new AbortController();
    const read = (cursor?: string) => readChatAttachmentBatch('conversation', { attachmentId: 'attachment', cursor }, messages, signal);

    const first = await read();
    expect(first).toMatchObject({ coverage: 'sequential', firstNativePage: 1, lastNativePage: 6, nextCursor: expect.any(String) });
    expect(first.warnings).toEqual([expect.stringContaining('scan')]);
    const pageCursor = first.sections?.find(section => section.label === 'D')?.cursor;
    expect(pageCursor).toEqual(expect.any(String));
    const lastPage = await read(pageCursor!);
    expect(lastPage).toMatchObject({ coverage: 'from_section', sectionLabel: 'D', text: texts[8], nextCursor: null });

    const rest = await read();
    expect(rest).toMatchObject({ coverage: 'sequential', firstNativePage: 7, lastNativePage: 8, nextCursor: null });
    expect(first.text + rest.text).toBe(texts.join('\n\n'));
    expect(await read()).toMatchObject({ firstNativePage: null, lastNativePage: 8, nativePagesRead: 0, nextCursor: null, text: '' });
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it('extracts selectable text and skips an image-only page with bundled PDF.js', async () => {
    const viewer = await vi.importActual<typeof import('pdfjs-dist/legacy/build/pdf.mjs')>('pdfjs-dist/legacy/build/pdf.mjs');
    mocks.getDocument.mockImplementation(() => viewer.getDocument({ data: fixturePdf() }));
    const page = await readChatAttachmentPdfPage('conversation', 'attachment', 0);
    expect(page).toMatchObject({
      text: 'First page\n\nLast page', nextOffset: null,
      sections: [{ label: 'i', offset: 0 }, { label: 'A-1', offset: 12 }],
      warnings: [expect.stringContaining('Scan-5')],
    });
  });

  it('rejects a PDF with no extractable text and destroys its task', async () => {
    const { destroy } = mockDocument(['', '\n ']);
    await expect(readChatAttachmentPdfPage('conversation', 'attachment', 0)).rejects.toThrow('不支持 OCR');
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('rejects a cursor inside a UTF-8 code point or at EOF', async () => {
    const { destroy } = mockDocument(['章']);
    await expect(readChatAttachmentPdfPage('conversation', 'attachment', 1)).rejects.toThrow('偏移量');
    await expect(readChatAttachmentPdfPage('conversation', 'attachment', 3)).rejects.toThrow('偏移量');
    expect(destroy).toHaveBeenCalledTimes(2);
  });

  it('rejects invalid offsets before requesting the attachment', async () => {
    await expect(readChatAttachmentPdfPage('conversation', 'attachment', -1)).rejects.toThrow('偏移量');
    await expect(readChatAttachmentPdfPage('conversation', 'attachment', 0.5)).rejects.toThrow('偏移量');
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('enforces the PDF page and extracted text limits', async () => {
    const { document, destroy } = mockDocument(['text']);
    document.numPages = 1_001;
    await expect(readChatAttachmentPdfPage('conversation', 'attachment', 0)).rejects.toThrow('1000 页');
    expect(document.getPage).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledTimes(1);

    const large = mockDocument(['章'.repeat(3 * 1024 * 1024)]);
    await expect(readChatAttachmentPdfPage('conversation', 'attachment', 0)).rejects.toThrow('8 MiB');
    expect(large.destroy).toHaveBeenCalledTimes(1);
  });

  it('keeps staged paths out of preparation and parser errors', async () => {
    mocks.invoke.mockRejectedValueOnce(new Error(stagedPath));
    await expect(readChatAttachmentPdfPage('conversation', 'attachment', 0)).rejects.toThrow(/^无法准备当前对话的 PDF 附件/);
    expect(mocks.getDocument).not.toHaveBeenCalled();

    const destroy = vi.fn().mockResolvedValue(undefined);
    mocks.getDocument.mockImplementation(() => ({ promise: Promise.reject(new Error(assetUrl)), destroy }));
    await expect(readChatAttachmentPdfPage('conversation', 'attachment', 0)).rejects.toThrow(/^无法提取这个 PDF 的文本。$/);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('honors pre-abort and aborts while the native command is pending', async () => {
    const controller = new AbortController();
    const reason = new Error('canceled');
    await expect(readChatAttachmentPdfPage('conversation', 'attachment', 0, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(mocks.invoke).not.toHaveBeenCalled();

    let finish!: (prepared: { fileName: string; path: string }) => void;
    const pending = new Promise<{ fileName: string; path: string }>(resolve => { finish = resolve; });
    mocks.invoke.mockReturnValueOnce(pending);
    const reading = readChatAttachmentPdfPage('conversation', 'attachment', 0, controller.signal);
    controller.abort(reason);
    await expect(reading).rejects.toBe(reason);
    finish({ fileName, path: stagedPath });
    await pending;
    expect(mocks.getDocument).not.toHaveBeenCalled();
  });

  it('destroys the PDF.js task on abort even while the document promise is pending', async () => {
    const controller = new AbortController();
    const destroy = vi.fn().mockResolvedValue(undefined);
    mocks.getDocument.mockReturnValue({ promise: new Promise(() => {}), destroy });
    const reading = readChatAttachmentPdfPage('conversation', 'attachment', 0, controller.signal);
    await vi.waitFor(() => expect(mocks.getDocument).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(reading).rejects.toBe(controller.signal.reason);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('aborts a pending text stream and stops before requesting another PDF page', async () => {
    const controller = new AbortController();
    let streamController!: ReadableStreamDefaultController;
    const page = {
      cleanup: vi.fn(),
      streamTextContent: () => new ReadableStream({ start(stream) { streamController = stream; } }),
    };
    const getPage = vi.fn().mockResolvedValue(page);
    const document = { numPages: 2, getPageLabels: async () => null, getPage };
    const destroy = vi.fn(async () => { streamController.close(); });
    mocks.getDocument.mockReturnValue({ promise: Promise.resolve(document), destroy });

    const reading = readChatAttachmentPdfPage('conversation', 'attachment', 0, controller.signal);
    await vi.waitFor(() => expect(streamController).toBeDefined());
    controller.abort();
    await expect(reading).rejects.toBe(controller.signal.reason);
    expect(getPage).toHaveBeenCalledExactlyOnceWith(1);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(page.cleanup).toHaveBeenCalledTimes(1);
  });
});
