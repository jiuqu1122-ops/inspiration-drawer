import { createCanvas, Image } from '@napi-rs/canvas';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { summaryRows } from './cmfFrontMatter';
import { buildCmfPdf, cmfPdfPages } from './cmfPdf';
import { newCmfProject } from './cmfProject';

function fixture() {
  const project = newCmfProject();
  project.layout = { size: 'custom', customWidth: 320, customHeight: 240, dpi: 72 };
  const photo = createCanvas(160, 120);
  photo.getContext('2d').fillRect(0, 0, 160, 120);
  project.views.push({ id: 'cover', name: '正视图', width: 160, height: 120, marks: [],
    image: photo.toDataURL('image/png'), layout: { dpi: 144, orientation: 'portrait' } });
  project.parts = Array.from({ length: summaryRows + 1 }, (_, i) =>
    ({ id: String(i), code: String(i), name: '部件 ' + i, materialId: null }));
  return project;
}

describe('CMF PDF export', () => {
  beforeEach(() => {
    vi.stubGlobal('Image', Image);
    vi.stubGlobal('document', { createElement: () => createCanvas(1, 1) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('offers optional front matter and individual summary pages in project order', () => {
    const project = fixture();
    const pages = cmfPdfPages(project);
    expect(pages.map(p => p.id)).toEqual(['cover', 'view-cover', 'summary-0', 'summary-1']);
    expect(pages.map(p => p.selected)).toEqual([false, true, false, false]);
    expect(pages[3].detail).toBe('1 个部件');
    expect(cmfPdfPages({ ...project, cover: true, summary: true }).every(p => p.selected)).toBe(true);
    expect(cmfPdfPages({ ...project, views: [] }).filter(p => p.selected)).toHaveLength(2);
  });

  it('opens in PDF.js with only selected pages and their individual resolution and orientation', async () => {
    const project = fixture();
    const pages = cmfPdfPages(project).filter(p => p.id !== 'summary-0');
    const progress: number[] = [];
    const pdf = await buildCmfPdf(project, pages, i => progress.push(i));
    expect(progress).toEqual([0, 1, 2]);
    vi.unstubAllGlobals();
    const task = getDocument({ data: pdf, stopAtErrors: true });
    try {
      const doc = await task.promise;
      expect(doc.numPages).toBe(3);
      for (let i = 1; i <= 3; i++) {
        const page = await doc.getPage(i);
        expect(page.view).toEqual(i === 2 ? [0, 0, 120, 160] : [0, 0, 320, 240]);
        expect((await page.getOperatorList()).fnArray).toContain(OPS.paintImageXObject);
      }
    } finally {
      await task.destroy();
    }
  });

  it('stops at an invalid page and reports its name and position', async () => {
    const project = fixture();
    project.views[0].layout = { size: 'custom', customWidth: 6000, customHeight: 6000 };
    await expect(buildCmfPdf(project, cmfPdfPages(project))).rejects.toThrow(/第 2 页「正视图」.*导出过大/);
    await expect(buildCmfPdf(project, [])).rejects.toThrow('至少选择一页');
  });

  it('cancels between pages without returning a partial document', async () => {
    const project = fixture();
    const controller = new AbortController();
    const progress = vi.fn((index: number) => { if (index === 1) controller.abort(); });
    await expect(buildCmfPdf(project, cmfPdfPages(project), progress, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(progress).toHaveBeenCalledTimes(2);
  });
});
