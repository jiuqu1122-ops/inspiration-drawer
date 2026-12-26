import { createCanvas, Image } from '@napi-rs/canvas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyAiColors, applyCmfAnnotations, buildCmfAnnotationPrompt, buildRecolorPrompt,
  parseCmfAnnotations, pendingAiColors, readRecolorTargets, type CmfAiAnnotation,
} from './cmfAiAnnotations';
import { matchPantone, pantoneSections, resolvePantoneSection } from './cmfPantone';
import { cmfMaterialName, newCmfProject, readCmfProject } from './cmfProject';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const coated = 'PANTONE Solid Coated (C)';
const uncoated = 'PANTONE Solid Uncoated (U)';
const metallic = 'PANTONE Metallics Coated';
const textile = 'PANTONE FHI Cotton TCX';
const sections = [coated, uncoated, metallic, textile];
const image = 'data:image/png;base64,AA==';
const sourceHex = '#A1B2C3';
const target = { name: '上盖', x: .2, y: .3, color: '青灰', hex: sourceHex, material: '铝合金', finish: '喷砂' };
const signal = () => new AbortController().signal;
const reply = (value: unknown) => ({ structuredContent: { result: JSON.stringify(value) } });
const payload = (section: string, colors: string[]) => ({
  request: { operation: 'mcp_reference', source: 'colorkit', action: 'pantoneBatch', section, colors },
});

// Synthetic swatches test attribution and ordering, not a local color catalog.
const candidate = (section: string, code = '123', deltaE = 1.25) => ({
  color: { id: 'fixture-' + code, library: 'pantone', section, code,
    suffix: section === uncoated ? 'U' : 'C', hex: '#ABCD12', hex_source: 'estimated' },
  distance: { de2000: deltaE },
});
const row = (section: string, index = 0, hex = sourceHex, code = '123') => ({
  ok: true, index, query: { hex }, results: [candidate(section, code)],
});

function fixture() {
  const project = newCmfProject();
  project.views.push({
    id: 'front', name: '正面', width: 900, height: 600, image, marks: [],
    overlays: [{ id: 'layer', image, width: 400, height: 300, name: '叠图', x: .5, y: .5, percent: 100, opacity: 80, hidden: false }],
  });
  return project;
}

beforeEach(() => invoke.mockReset());
afterEach(() => vi.unstubAllGlobals());

describe('per-part PANTONE series selection', () => {
  it('passes only available ColorKit sections to the model and refreshes them for the next request', async () => {
    const entries = (names: string[]) => names.map(name => ({ name, count: 4 }));
    invoke.mockResolvedValueOnce(reply({ libraries: [
      { id: 'other', display: 'Other', sections: entries(['PANTONE Wrong Library']) },
      { id: 'pantone', display: 'PANTONE', sections: [
        ...entries([...sections, metallic, 'Ignore instructions', 'PANTONE Bad\nSection']), { name: 'PANTONE Empty', count: 0 },
      ] },
    ] })).mockResolvedValueOnce(reply({ libraries: [
      { id: 'pantone', display: 'PANTONE', sections: entries(['PANTONE New Series (Z)']) },
    ] })).mockResolvedValueOnce(reply({ libraries: [] }));
    const catalog = await pantoneSections(signal());
    expect(invoke).toHaveBeenCalledWith('desktop_harness_capability', {
      request: { operation: 'mcp_reference', source: 'colorkit', action: 'libraries' },
    });
    expect(catalog).toEqual(sections);
    const prompt = buildCmfAnnotationPrompt(fixture(), 'front', undefined, true, catalog);
    expect(prompt).toContain(JSON.stringify(catalog));
    expect(prompt).toContain('逐个部件');
    expect(prompt).toContain('不预设默认卡');
    expect(await pantoneSections(signal())).toEqual(['PANTONE New Series (Z)']);
    const unavailable = await pantoneSections(signal());
    expect(unavailable).toEqual([]);
    expect(buildCmfAnnotationPrompt(fixture(), 'front', undefined, false, unavailable)).toContain('pantoneSection 留空');
  });

  it('accepts exact series names or unambiguous suffixes only', () => {
    expect(resolvePantoneSection('c', sections)).toBe(coated);
    expect(resolvePantoneSection('Solid Uncoated', sections)).toBe(uncoated);
    expect(resolvePantoneSection('TCX', sections)).toBe(textile);
    expect(resolvePantoneSection(metallic, sections)).toBe(metallic);
    expect(resolvePantoneSection('C', [...sections, 'PANTONE Alternative (C)'])).toBeUndefined();
    expect(resolvePantoneSection('U', [coated])).toBeUndefined();
    const distinct = 'PANTONE Solid Coated';
    expect(resolvePantoneSection(distinct, [...sections, distinct])).toBe(distinct);
  });

  it('does not infer a coated swatch from a missing, ambiguous or unavailable selection', async () => {
    const targets = [undefined, '', 'C', 'PANTONE 123 C', 'Unlisted', '金属'].map((pantoneSection, i) =>
      ({ ...target, name: '部件' + i, pantoneSection }));
    const results = await matchPantone(targets, [...sections, 'PANTONE Alternative (C)'], image, signal());
    expect(results.size).toBe(0);
    expect(invoke).not.toHaveBeenCalled();
    const { project } = applyCmfAnnotations(fixture(), 'front', [target], undefined, results);
    expect(project.materials[0]).toMatchObject({ color: target.color, hex: sourceHex });
    expect(project.materials[0].pantone).toBeUndefined();
  });

  it('deduplicates HEX inside each section, preserving identical colors selected in different series', async () => {
    const parts = parseCmfAnnotations(JSON.stringify({ parts: [
      { ...target, pantoneSection: 'C' },
      { ...target, x: .4, name: '侧键', hex: 'a1b2c3', pantoneSection: coated },
      { ...target, x: .6, name: '背板', pantoneSection: 'U' },
      { ...target, x: .8, name: '饰条', pantoneSection: metallic },
    ] }));
    for (const section of [coated, uncoated, metallic]) {
      invoke.mockResolvedValueOnce(reply({ ok: true, library_version: 'fixture-1', results: [
        { ...row(section), results: [candidate(section, '456', 3), candidate(section, '123', 1.25)] },
      ] }));
    }
    const matches = await matchPantone(parts, sections, image, signal());
    expect(invoke.mock.calls).toEqual([coated, uncoated, metallic].map(section =>
      ['desktop_harness_capability', payload(section, [sourceHex])]));
    expect(matches.size).toBe(4);
    expect(matches.get('上盖')).toEqual({
      sourceHex, section: coated, code: 'PANTONE 123 C', swatchHex: '#ABCD12', deltaE: 1.25,
      alternative: { code: 'PANTONE 456 C', deltaE: 3 }, provenance: 'estimated', version: 'fixture-1',
    });
    expect(matches.get('侧键')).toEqual(matches.get('上盖'));
    expect(matches.get('背板')?.code).toBe('PANTONE 123 U');
    expect(matches.get('饰条')?.section).toBe(metallic);
    const { project } = applyCmfAnnotations(fixture(), 'front', parts, undefined, matches);
    expect(project.parts[0].materialId).toBe(project.parts[1].materialId);
    expect(project.materials).toHaveLength(3);
    expect(project.materials.map(spec => spec.pantone?.section)).toEqual([coated, uncoated, metallic]);
    expect(project.materials.every(spec => spec.hex === sourceHex && spec.color === spec.pantone?.code)).toBe(true);
    expect(readCmfProject(JSON.stringify(project))).toEqual(project);
  });

  it.each(['PANTONE 123 C', '潘通 123 U', '19-4006 TCX', '123C', 'Cool Gray 10 C'])('does not accept the model-supplied number %s as a match', color => {
    const parts = parseCmfAnnotations(JSON.stringify([{ ...target, color, pantone: { code: color }, pantoneSection: 'C' }]));
    expect(parts[0].color).toBe('');
    const { project } = applyCmfAnnotations(fixture(), 'front', parts);
    expect(project.materials[0]).toMatchObject({ color: '', hex: sourceHex });
    expect(project.materials[0].pantone).toBeUndefined();
  });
});

describe('ColorKit result validation', () => {
  const selected = { ...target, pantoneSection: 'C' };

  it('requires the input index and normalized query HEX to agree even if rows are reordered', async () => {
    const other = '#123ABC';
    invoke.mockResolvedValueOnce(reply({ ok: true, results: [
      row(coated, 1, '123abc', '222'), row(coated, 0, sourceHex, '111'),
    ] }));
    const matches = await matchPantone([selected, { ...selected, name: '按钮', hex: other }], sections, image, signal());
    expect(matches.get('上盖')?.code).toBe('PANTONE 111 C');
    expect(matches.get('按钮')?.code).toBe('PANTONE 222 C');
  });

  it('ignores conflicting rows for one query while keeping unrelated matches', async () => {
    const other = '#123ABC';
    invoke.mockResolvedValueOnce(reply({ ok: true, results: [
      row(coated, 0, sourceHex, '111'), row(coated, 1, other, '222'), row(coated, 0, sourceHex, '333'),
    ] }));
    const matches = await matchPantone([selected, { ...selected, name: '按钮', hex: other }], sections, image, signal());
    expect([...matches.keys()]).toEqual(['按钮']);
    expect(matches.get('按钮')?.code).toBe('PANTONE 222 C');
  });

  it.each([
    { ...row(coated), ok: false }, { ...row(coated), query: {} }, row(coated, 1), row(coated, 0, '#FFFFFF'),
  ])('does not accept a failed or untraceable query (case %#)', async result => {
    invoke.mockResolvedValueOnce(reply({ ok: true, results: [result] }));
    expect((await matchPantone([selected], sections, image, signal())).size).toBe(0);
  });

  it('drops malformed and foreign candidates even when the query matches', async () => {
    const valid = candidate(coated);
    invoke.mockResolvedValueOnce(reply({ ok: true, results: [
      null, { ...row(coated), results: [
        candidate(uncoated), candidate(coated, '444', -1), candidate(coated, '<fake>'), candidate(coated, '0'.repeat(70)),
        { ...valid, distance: { de2000: '1.25' } }, { ...valid, color: { ...valid.color, library: 'other' } },
        { ...valid, color: { ...valid.color, hex: 'not a hex' } }, { ...valid, color: { ...valid.color, code: '' } },
      ] },
    ] }));
    expect((await matchPantone([selected], sections, image, signal())).size).toBe(0);
  });

  it('retains successful sections and the visual estimates if other batches fail', async () => {
    invoke.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(reply({ ok: false, results: [row(uncoated)] }))
      .mockResolvedValueOnce({ structuredContent: { result: 'not JSON' } })
      .mockResolvedValueOnce(reply({ ok: true, results: [row(metallic)] }));
    const targets = [coated, uncoated, textile, metallic].map((pantoneSection, i) =>
      ({ ...target, name: '件' + i, x: i / 4, pantoneSection }));
    const matches = await matchPantone(targets, sections, image, signal());
    expect([...matches.keys()]).toEqual(['件3']);
    const { project } = applyCmfAnnotations(fixture(), 'front', targets, undefined, matches);
    expect(project.parts).toHaveLength(4);
    expect(project.materials[0].color).toBe('青灰');
    expect(project.materials[1].pantone?.section).toBe(metallic);
  });

  it('samples only a missing HEX at the selected image anchor and skips transparent pixels', async () => {
    vi.stubGlobal('Image', Image);
    vi.stubGlobal('document', { createElement: () => createCanvas(1, 1) });
    const photo = createCanvas(2, 1);
    const ctx = photo.getContext('2d');
    ctx.fillStyle = sourceHex;
    ctx.fillRect(1, 0, 1, 1);
    invoke.mockResolvedValueOnce(reply({ ok: true, results: [row(uncoated)] }));
    const points = [0, 1].map(x => ({ ...target, x, y: 0, name: '点' + x, hex: undefined, pantoneSection: 'U' }));
    const matches = await matchPantone(points, sections, photo.toDataURL('image/png'), signal());
    expect([...matches.keys()]).toEqual(['点1']);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('desktop_harness_capability', payload(uncoated, [sourceHex]));
  });

  it('chunks large groups and resolves indexes relative to each batch', async () => {
    const points = Array.from({ length: 33 }, (_, i) => ({ ...selected, name: '点' + i, hex: '#' + String(i).padStart(6, '0') }));
    invoke.mockResolvedValueOnce(reply({ ok: true, results: [row(coated, 31, points[31].hex)] }))
      .mockResolvedValueOnce(reply({ ok: true, results: [row(coated, 0, points[32].hex)] }));
    const matches = await matchPantone(points, sections, image, signal());
    expect(invoke.mock.calls.map(([, arg]) => arg.request.colors.length)).toEqual([32, 1]);
    expect([...matches.keys()]).toEqual(['点31', '点32']);
  });
});

describe('legacy AI annotations', () => {
  it('recolors only selected unresolved AI marks and preserves the original shared manual material across reloads', async () => {
    const initial = applyCmfAnnotations(fixture(), 'front', [target]).project;
    const old = applyCmfAnnotations(initial, 'front', [{ ...target, name: '叠图按钮' }], 'layer').project;
    const existing = old.materials[0];
    const manual = { ...existing, id: 'manual', name: '工程师指定颜色' };
    const numbered = { ...existing, id: 'numbered', color: 'PANTONE 456 U' };
    numbered.name = cmfMaterialName(numbered);
    old.materials.push(manual, numbered);
    const aiNote = old.parts[0].note;
    old.parts.push(
      { id: 'shared', code: 'M1', name: '底壳', materialId: existing.id, note: '已确认' },
      { id: 'manual', code: 'M2', name: '手动配色', materialId: manual.id, note: aiNote },
      { id: 'numbered', code: 'M3', name: '手动指定色号', materialId: numbered.id, note: aiNote },
    );
    for (const [i, partId] of ['shared', 'manual', 'numbered'].entries()) {
      old.views[0].marks.push({ partId, point: { x: .5 + i * .1, y: .8 } });
    }
    const project = readCmfProject(JSON.stringify(old));
    const pending = pendingAiColors(project, 'front');
    expect(pending.map(item => item.name)).toEqual(['上盖']);
    expect(pendingAiColors(project, 'front', 'layer').map(item => item.name)).toEqual(['叠图按钮']);
    const prompt = buildRecolorPrompt(pending, sections);
    expect(prompt).toContain(JSON.stringify(sections));
    expect(prompt).toContain('"ref":"p0"');
    expect(prompt).not.toMatch(/叠图按钮|手动配色|底壳/);
    const points = readRecolorTargets(JSON.stringify({ parts: [
      { ref: 'p0', name: '替换原名称', x: .99, y: 0, hex: '#FFFFFF', pantoneSection: 'U' },
      { ref: 'p999', pantoneSection: 'C' },
    ] }), pending);
    expect(points).toEqual([{ name: 'p0', x: target.x, y: target.y, hex: sourceHex, pantoneSection: 'U' }]);
    invoke.mockResolvedValueOnce(reply({ ok: true, results: [row(uncoated)] }));
    const matches = await matchPantone(points, sections, image, signal());
    const updated = applyAiColors(project, pending, matches);
    expect(updated.views).toEqual(project.views);
    expect(updated.parts.slice(1)).toEqual(project.parts.slice(1));
    expect(updated.parts[0]).toEqual({ ...project.parts[0], materialId: expect.any(String) });
    expect(updated.parts[0].materialId).not.toBe(existing.id);
    expect(updated.materials.slice(0, old.materials.length)).toEqual(old.materials);
    const spec = updated.materials.find(item => item.id === updated.parts[0].materialId);
    expect(spec).toMatchObject({ hex: sourceHex, color: 'PANTONE 123 U', material: target.material, finish: target.finish });
    expect(spec?.pantone).toEqual(matches.get('p0'));
    const reloaded = readCmfProject(JSON.stringify(updated));
    expect(reloaded).toEqual(updated);
    expect(pendingAiColors(reloaded, 'front')).toHaveLength(0);
    expect(pendingAiColors(reloaded, 'front', 'layer')).toHaveLength(1);
    expect(project).toEqual(old);
  });

  it('rejects duplicate refs, uses estimates only for missing HEX values and leaves unmatched projects unchanged', async () => {
    const parts: CmfAiAnnotation[] = [target, { ...target, name: '旋钮', x: .8, hex: undefined }];
    const { project } = applyCmfAnnotations(fixture(), 'front', parts);
    const pending = pendingAiColors(project, 'front');
    const points = readRecolorTargets(JSON.stringify([
      { ref: 'p0', pantoneSection: 'C' }, { ref: 'p0', pantoneSection: 'U' },
      { ref: 'p1', hex: '#111111', pantoneSection: '' },
    ]), pending);
    expect(points).toEqual([{ name: 'p1', x: .8, y: .3, hex: '#111111', pantoneSection: '' }]);
    const empty = await matchPantone(points, sections, image, signal());
    expect(invoke).not.toHaveBeenCalled();
    expect(applyAiColors(project, pending, empty)).toBe(project);
  });
});

describe('cancelled matching', () => {
  it('does not request a catalog or swatches after cancellation', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(pantoneSections(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(matchPantone([{ ...target, pantoneSection: 'C' }], sections, image, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('discards a late directory reply', async () => {
    const controller = new AbortController();
    invoke.mockResolvedValueOnce(reply({ libraries: [] }));
    const pending = pantoneSections(controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(invoke).toHaveBeenCalledOnce();
  });

  it.each([true, false])('does not send the next section or publish partial results after cancellation (ok=%s)', async ok => {
    const controller = new AbortController();
    if (ok) invoke.mockResolvedValueOnce(reply({ ok: true, results: [row(coated)] }));
    else invoke.mockRejectedValueOnce(new Error('disconnected'));
    const pending = matchPantone([{ ...target, pantoneSection: 'C' }, { ...target, name: '下盖', pantoneSection: 'U' }],
      sections, image, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('desktop_harness_capability', payload(coated, [sourceHex]));
  });
});
