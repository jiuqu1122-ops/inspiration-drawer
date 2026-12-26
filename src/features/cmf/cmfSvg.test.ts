import { createCanvas, loadImage } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import { cmfCalloutLayout } from './cmfCalloutLayout';
import { cmfDimensionLayout } from './cmfDimensionLayout';
import { newCmfProject, type CmfDimension, type CmfView } from './cmfProject';
import { buildCmfSvg } from './cmfSvg';

function fixture(mime = 'image/png') {
  const project = newCmfProject();
  project.parts.push({ id: 'p', code: 'P1', name: '外壳', materialId: 'm', note: '轻磨砂\n背面' });
  project.materials.push({ id: 'm', name: '蓝', color: '浅蓝', hex: '#add8e6', material: 'ABS', finish: '喷涂' });
  const photo = createCanvas(80, 60);
  photo.getContext('2d').fillRect(0, 0, 80, 60);
  const dimension: CmfDimension = {
    id: 'h', start: { x: .2, y: .1 }, end: { x: .2, y: .9 }, offset: .05, value: '30.00', unit: 'mm',
  };
  const view: CmfView = {
    id: 'front', name: '正面', image: photo.toDataURL(mime), width: 80, height: 60,
    marks: [{ partId: 'p', point: { x: .6, y: .3 } }], dimensions: [dimension],
    layout: { size: 'custom', customWidth: 800, customHeight: 600 },
  };
  project.views.push(view);
  return { project, view, dimension };
}

describe('CMF SVG export', () => {
  it('renders the current sheet with editable cards, guide paths and rotated dimensions', async () => {
    const { project, view, dimension } = fixture();
    const sheet = cmfCalloutLayout(project, view);
    const { path } = cmfDimensionLayout(sheet, dimension);
    const { anchor, card } = sheet.cards[0];
    const bytes = buildCmfSvg(project, view);
    const svg = new TextDecoder().decode(bytes);
    expect(svg).toContain(`viewBox="0 0 ${sheet.width} ${sheet.height}"`);
    expect(svg).toContain(`d="M${anchor.x},${anchor.y} L`);
    expect(svg).toContain(`translate(${card.x} ${card.y})`);
    expect(svg).toContain('fill="#add8e6"');
    expect(svg).toContain(`d="${path}"`);
    expect(svg).toContain('rotate(-90)');
    for (const label of ['P1', '外壳', '浅蓝', 'ABS', '喷涂', '轻磨砂', '背面', '30.00 mm']) {
      expect(svg).toContain(`>${label}</text>`);
    }
    const rendered = await loadImage(bytes);
    expect([rendered.width, rendered.height]).toEqual([800, 600]);
    const ctx = createCanvas(800, 600).getContext('2d');
    ctx.drawImage(rendered, 0, 0);
    expect([...ctx.getImageData(400, 300, 1, 1).data]).toEqual([0, 0, 0, 255]);
  });

  it.each(['image/png', 'image/jpeg', 'image/webp'])('preserves a single original %s image', mime => {
    const { project, view } = fixture(mime);
    const svg = new TextDecoder().decode(buildCmfSvg(project, { ...view, dimensions: undefined, marks: [] }));
    expect(svg.match(/<image /g)).toHaveLength(1);
    expect(svg).toContain(`href="${view.image}"`);
    expect(svg).not.toContain('<path');
  });

  it('escapes XML text and prevents paint servers or markup from untrusted fields', () => {
    const { project, view } = fixture();
    project.name = 'A & B';
    view.name = '"<front>"';
    project.parts[0].name = "壳'</text><script>";
    project.parts[0].note = '甲\u0000乙';
    project.style = { line: 'url(https://example.org/x)', fill: '" onload="bad' };
    project.materials[0].hex = 'url(https://example.org/y)';
    const svg = new TextDecoder().decode(buildCmfSvg(project, view));
    expect(svg).toContain('A &amp; B · &quot;&lt;front&gt;&quot;');
    expect(svg).toContain('壳&apos;&lt;/text&gt;&lt;script&gt;');
    expect(svg).toContain('甲�乙');
    expect(svg).not.toMatch(/<script|onload|example\.org/);
  });

  it.each([
    'https://example.org/a.png', 'data:image/svg+xml;base64,AA==', 'data:image/png;base64,AA==" onload="bad',
  ])('rejects non-raster or malformed image sources (%s)', image => {
    const { project, view } = fixture();
    expect(() => buildCmfSvg(project, { ...view, image })).toThrow('PNG');
  });
});
