import { buildCmfSheet } from './cmfExport';
import { frontMatterCanvas, summaryRows } from './cmfFrontMatter';
import type { CmfProject, CmfView } from './cmfProject';
import { defaultLayout } from './cmfSheetOptions';

type PdfPage = { id: string; name: string; detail: string; selected: boolean } & (
  { view: CmfView } | { view?: undefined; document: 'cover' | number }
);

export function cmfPdfPages(project: CmfProject): PdfPage[] {
  const pages: PdfPage[] = [{
    id: 'cover', name: '封面', detail: '', document: 'cover', selected: !!project.cover,
  }];
  for (const view of project.views) {
    pages.push({ id: 'view-' + view.id, view, name: view.name || '未命名视图',
      detail: `${view.marks.length} 个标注`, selected: true });
  }
  const count = Math.max(project.summary ? 1 : 0, Math.ceil(project.parts.length / summaryRows));
  for (let index = 0; index < count; index++) {
    const start = index * summaryRows;
    pages.push({ id: 'summary-' + index, document: index,
      name: count === 1 ? '部件汇总' : `部件汇总 ${index + 1}`,
      detail: `${Math.min(summaryRows, project.parts.length - start)} 个部件`,
      selected: !!project.summary || !project.views.length });
  }
  return pages;
}

async function renderJpeg(project: CmfProject, page: PdfPage) {
  if (page.view) return buildCmfSheet(project, page.view, 'jpeg');
  const canvas = frontMatterCanvas(project, page.document);
  try {
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(
      result => result ? resolve(result) : reject(new Error('无法生成页面图片。')), 'image/jpeg', .94));
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    canvas.width = canvas.height = 0;
  }
}

// Read the browser encoder's frame header without decoding an entire page a second time.
function jpegSize(data: Uint8Array) {
  const word = (i: number) => data[i] * 256 + data[i + 1];
  if (word(0) === 0xffd8 && word(data.length - 2) === 0xffd9) {
    for (let pos = 2; data[pos] === 0xff && pos + 4 < data.length;) {
      const marker = data[pos + 1];
      const length = word(pos + 2);
      if (marker === 0xda || length < 2 || pos + 2 + length > data.length) break;
      if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 17 && data[pos + 4] === 8 && data[pos + 9] === 3) {
        const width = word(pos + 7), height = word(pos + 5);
        if (width && height) return { width, height };
      }
      pos += 2 + length;
    }
  }
  throw new Error('无法读取页面图片，请缩小尺寸后重试。');
}

// One page, one JPEG XObject and one drawing stream per sheet. Only compressed
// chunks survive a page iteration. The xref table uses byte offsets, not characters.
export async function buildCmfPdf(project: CmfProject, pages: PdfPage[],
  onProgress?: (pageIndex: number) => void, signal?: AbortSignal) {
  if (!pages.length) throw new Error('请至少选择一页。');
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets = [0];
  let size = 0;
  function write(value: string | Uint8Array) {
    const data = typeof value === 'string' ? encoder.encode(value) : value;
    size += data.length;
    if (size > 128 * 1024 * 1024) throw new Error('PDF 超过 128 MB，请分批导出或降低页面分辨率。');
    chunks.push(data);
  }
  function object(dictionary: string, stream?: Uint8Array) {
    const id = offsets.length;
    offsets.push(size);
    write(`${id} 0 obj\n<< ${dictionary}`);
    if (stream) {
      write(` /Length ${stream.length} >>\nstream\n`);
      write(stream);
      write('\nendstream\nendobj\n');
    } else write(' >>\nendobj\n');
  }

  write('%PDF-1.4\n%âãÏÓ\n');
  object('/Type /Catalog /Pages 2 0 R');
  const kids = pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ');
  object(`/Type /Pages /Count ${pages.length} /Kids [${kids}]`);
  for (const [index, page] of pages.entries()) {
    signal?.throwIfAborted();
    onProgress?.(index);
    await new Promise(resolve => setTimeout(resolve, 0));
    signal?.throwIfAborted();
    try {
      const bytes = await renderJpeg(project, page);
      const { width, height } = jpegSize(bytes);
      const dpi = page.view?.layout?.dpi ?? project.layout?.dpi ?? defaultLayout.dpi;
      const w = width * 72 / dpi, h = height * 72 / dpi;
      if (!(Math.max(w, h) <= 14400 && Math.min(w, h) >= 1)) {
        throw new Error('页面实际尺寸超出 PDF 支持范围，请调整图纸尺寸或 DPI。');
      }
      const x = w.toFixed(4), y = h.toFixed(4);
      const id = offsets.length;
      object(`/Type /Page /Parent 2 0 R /MediaBox [0 0 ${x} ${y}] /Resources << /XObject << /Im ${id+1} 0 R >> >> /Contents ${id+2} 0 R`);
      object(`/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`, bytes);
      object('', encoder.encode(`q\n${x} 0 0 ${y} 0 0 cm\n/Im Do\nQ`));
    } catch (error) {
      throw new Error(`第 ${index + 1} 页「${page.name}」导出失败。${error instanceof Error ? error.message : String(error)}`);
    }
  }
  signal?.throwIfAborted();
  const xref = size;
  write(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (const offset of offsets.slice(1)) write(`${String(offset).padStart(10, '0')} 00000 n \n`);
  write(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const pdf = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    pdf.set(chunk, offset);
    offset += chunk.length;
  }
  return pdf;
}
