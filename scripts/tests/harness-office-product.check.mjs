import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

const windows = process.platform === 'win32' && process.arch === 'x64';
const options = { skip: !windows, timeout: 60_000 };
const runtime = process.env.DRAWER_OFFICE_RUNTIME;
const moduleUrl = runtime
  ? pathToFileURL(join(runtime, 'dsh-office-product.mjs'))
  : new URL('../../src-tauri/harness-host/dsh-office-product.mjs', import.meta.url);
const requireRuntime = createRequire(moduleUrl);
const relationship = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const main = 'http://schemas.openxmlformats.org';
const rel = (id, type, target) => `<Relationship Id="${id}" Type="${relationship}/${type}" Target="${target}"/>`;
const rels = (...items) => `<Relationships xmlns="${main}/package/2006/relationships">${items.join('')}</Relationships>`;
const type = (file, mime) => `<Override PartName="/${file}" ContentType="application/vnd.openxmlformats-officedocument.${mime}+xml"/>`;

function ooxml(file, mime, entries, overrides = []) {
  return zipSync(Object.fromEntries(Object.entries({
    '[Content_Types].xml': `<Types xmlns="${main}/package/2006/content-types">
      <Default Extension="xml" ContentType="application/xml"/>
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      ${type(file, mime)}${overrides.join('')}</Types>`,
    '_rels/.rels': rels(rel('rId1', 'officeDocument', file)),
    ...entries,
  }).map(([name, xml]) => [name, strToU8(xml)])));
}

function document() {
  return ooxml('word/document.xml', 'wordprocessingml.document.main', {
    'word/document.xml': `<w:document xmlns:w="${main}/wordprocessingml/2006/main">
      <w:body><w:p><w:r><w:t>Design handoff verified</w:t></w:r></w:p></w:body></w:document>`,
  });
}

function slides() {
  return ooxml('ppt/presentation.xml', 'presentationml.presentation.main', {
    'ppt/presentation.xml': `<p:presentation xmlns:p="${main}/presentationml/2006/main" xmlns:r="${relationship}">
      <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="5486400" cy="3657600"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels(rel('rId1', 'slide', 'slides/slide1.xml')),
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="${main}/presentationml/2006/main" xmlns:a="${main}/drawingml/2006/main">
      <p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="3975AA"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
      <p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree>
      </p:cSld></p:sld>`,
  }, [type('ppt/slides/slide1.xml', 'presentationml.slide')]);
}

function workbook() {
  return ooxml('xl/workbook.xml', 'spreadsheetml.sheet.main', {
    'xl/workbook.xml': `<workbook xmlns="${main}/spreadsheetml/2006/main" xmlns:r="${relationship}">
      <sheets><sheet name="Numbers" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': rels(rel('rId1', 'worksheet', 'worksheets/sheet1.xml')),
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${main}/spreadsheetml/2006/main"><sheetData>
      <row r="1"><c r="A1"><v>20</v></c><c r="B1"><f>A1+22</f><v>0</v></c></row>
      </sheetData></worksheet>`,
  }, [type('xl/worksheets/sheet1.xml', 'spreadsheetml.worksheet')]);
}

async function setup(t) {
  const { handleOfficeProduct } = await import(moduleUrl);
  const home = await mkdtemp(join(tmpdir(), 'drawer-c17-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, 'project');
  await mkdir(root);
  const directory = join(home, 'app', 'office');
  const conversationKey = 'a'.repeat(64);
  const context = { signal: new AbortController().signal, directory, conversationKey };
  const catalog = supportsImages => handleOfficeProduct({ operation: 'product_office_catalog', supportsImages, root }, context);
  const execute = (name, args, extra = {}, ctx = context) => handleOfficeProduct({
    operation: 'product_office_execute', name, args, round: 2, callId: 'fixture-call', root, ...extra,
  }, ctx);
  return { home, root, directory, conversationKey, context, catalog, execute };
}

test('pinned Win64 install carries the executable, program assets and native license files', options, async () => {
  for (const [id, version] of Object.entries({
    '@deepseek-ai/dsh-tool-office': '0.2.3-alpha.2', '@deepseek-ai/dsh-office-kit': '0.2.3-alpha.2',
    '@deepseek-ai/dsh-tool-present': '0.2.3-alpha.2', '@deepseek-ai/dsh-deliverable-file-references': '0.2.3-alpha.2',
    '@deepseek-ai/libreoffice-kit': '0.2.3', '@deepseek-ai/libreoffice-kit-win32-x64': '0.2.3',
    '@koromix/koffi-win32-x64': '3.1.1',
  })) assert.equal(requireRuntime(`${id}/package.json`).version, version);
  assert.equal(requireRuntime('koffi').version, '3.1.1');
  const native = dirname(requireRuntime.resolve('@deepseek-ai/libreoffice-kit-win32-x64/package.json'));
  const build = JSON.parse(await readFile(join(native, 'prebuilds.json'), 'utf8'));
  assert.equal(build.platform, 'win32-x64');
  assert.deepEqual(build.engine, { kind: 'native', executable: 'bin/dsoffice.exe', programDirectory: 'program/program' });
  const executable = await readFile(join(native, build.engine.executable));
  assert.equal(executable.subarray(0, 2).toString(), 'MZ');
  assert.equal(createHash('sha256').update(executable).digest('hex'), build.files[build.engine.executable]);
  assert.ok((await stat(join(native, build.engine.programDirectory, 'soffice.ini'))).isFile());
  assert.match(await readFile(join(native, 'licenses/LibreOffice-MPL-2.0.txt'), 'utf8'), /Mozilla Public License/);
  assert.ok((await stat(join(native, 'licenses/LibreOffice-third-party.html'))).size > 100);
  const nativeSourcePatch = await readFile(join(native, 'sources/core-changes.patch'), 'utf8');
  assert.match(nativeSourcePatch, /document::UpdateDocMode::NO_UPDATE/);
  assert.match(nativeSourcePatch, /environment\("LOK_HOST_ALLOWLIST", "\^\$"\)/);
});

test('the official catalog exposes only admitted tools and official file-reference guidance', options, async t => {
  const { catalog } = await setup(t);
  const text = await catalog(false);
  assert.deepEqual(text.tools.map(tool => tool.name).sort(), ['office_convert', 'office_recalculate', 'present']);
  assert.match(text.promptSection.text, /use present to publish complete deliverables/i);
  const images = await catalog(true);
  assert.deepEqual(images.tools.map(tool => tool.name).sort(), ['office_convert', 'office_recalculate', 'office_render', 'present']);
  assert.equal(images.tools.find(tool => tool.name === 'present').parameters.properties.files.type, 'array');
});

test('presents a project-built EXE across multiple chunks without using the Office input limit', options, async t => {
  const { root, execute } = await setup(t);
  const name = '你好计数器.EXE';
  const data = Buffer.alloc(17 * 1024 * 1024 + 31);
  for (let i = 0; i < data.length; i += 250003) data[i] = i % 251;
  await writeFile(join(root, name), data);
  const { files } = await execute('present', { files: [{ path: join(root, name) }] });
  assert.equal(files[0].bytes, data.length);
  assert.equal(files[0].name, name);
  assert.deepEqual(await readFile(files[0].path), data);
});

test('official present delivers an immutable, byte-accurate snapshot and the bound receipt', options, async t => {
  const { root, execute, context, directory, conversationKey } = await setup(t);
  const name = 'Design handoff 中文.txt';
  const data = Buffer.from('已完成，design handoff');
  await writeFile(join(root, name), data);
  const result = await execute('present', { files: [{ path: name, description: 'Design handoff' }] },
    { root: `\\\\?\\${root}` });
  const [file] = result.files;
  assert.equal(file.name, name);
  assert.equal(file.bytes, data.length);
  assert.equal(file.description, 'Design handoff');
  assert.match(relative(join(directory, conversationKey), file.path), /^artifact-/);
  assert.deepEqual(result.delivery, { type: 'deliverables/presented', data: {
    turn: 2, callId: 'fixture-call', files: [{ path: file.path, description: 'Design handoff' }],
  } });
  await writeFile(join(root, name), 'changed after presentation');
  assert.deepEqual(await readFile(file.path), data);
  await assert.rejects(execute('present', { files: [{ path: file.path }] }, {},
    { ...context, conversationKey: 'b'.repeat(64) }), /inside the bound project/);
});

test('normal Office dispatch uses the last valid settings backup when the primary is damaged', options, async t => {
  const { home, root } = await setup(t);
  const dispatchUrl = new URL('features/dispatch.mjs', moduleUrl);
  const { dispatchLocalFeature } = await import(dispatchUrl);
  const data = join(home, 'profile', 'harness');
  const chosen = join(home, 'selected');
  await mkdir(data, { recursive: true });
  await writeFile(join(dirname(data), 'result-directories.json'), '{');
  await writeFile(join(dirname(data), 'result-directories.backup.json'), JSON.stringify({ current: chosen, previous: [] }));
  await writeFile(join(root, 'proof.txt'), 'round-trip');
  const result = await dispatchLocalFeature({ operation: 'product_office_execute', conversationId: 'office-proof',
    name: 'present', args: { files: [{ path: 'proof.txt' }] }, round: 2, callId: 'fixture', root }, data, new AbortController().signal);
  const prefix = join(chosen, 'chat', 'office', createHash('sha256').update('office-proof').digest('hex'));
  assert.match(relative(prefix, result.files[0].path), /^artifact-/);
  assert.equal(await readFile(result.files[0].path, 'utf8'), 'round-trip');
});

test('changing the output directory preserves prior files and conversation ownership', options, async t => {
  const { home, root, execute, context } = await setup(t);
  const name = '结果 中文.txt';
  await writeFile(join(root, name), 'original bytes');
  const first = { ...context, delivery: join(home, '甲 作品', 'chat', 'office') };
  const next = { ...context, delivery: join(home, '乙 作品', 'chat', 'office'), priorDeliveries: [first.delivery] };
  const deliver = (path, ctx) => execute('present', { files: [{ path }] }, {}, ctx).then(result => result.files[0].path);
  const old = await deliver(name, first);
  const current = await deliver(old, next);
  assert.match(relative(join(first.delivery, context.conversationKey), old), /^artifact-/);
  assert.match(relative(join(next.delivery, context.conversationKey), current), /^artifact-/);
  assert.equal(await readFile(old, 'utf8'), 'original bytes');
  assert.equal(await readFile(current, 'utf8'), 'original bytes');
  await assert.rejects(deliver(old, { ...next, conversationKey: 'b'.repeat(64) }));
});

test('rejects escaping paths, reparse points, hard links, non-files, and unbound execution', options, async t => {
  const { home, root, execute } = await setup(t);
  const outside = join(home, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'private.txt'), 'do not deliver');
  await symlink(outside, join(root, 'jump'), 'junction');
  await link(join(outside, 'private.txt'), join(root, 'hard.txt'));
  for (const input of ['../outside/private.txt', join(outside, 'private.txt'), 'jump/private.txt', 'hard.txt', 'CON.txt',
    'draft.txt:alternate', '\\Device\\HarddiskVolume1\\private.txt', 'jump']) {
    await assert.rejects(execute('present', { files: [{ path: input }] }), /requires a regular file/);
  }
  await assert.rejects(execute('present', { files: [{ path: 'draft.txt' }] }, { round: 0 }), /bound call/);
  await assert.rejects(execute('present', { files: [{ path: 'draft.txt', output: join(outside, 'other.txt') }] }), /deliverable file list/);
  await assert.rejects(execute('present', { files: [] }, { name: 'shell' }), /known tool/);
});

test('pinned Windows tools produce real PDF, PPTX, PNG and a refreshed XLSX formula cache', options, async t => {
  const { root, execute } = await setup(t);
  const inputs = { 'brief.docx': document(), 'review.pptx': slides(), 'formulas.xlsx': workbook() };
  for (const [name, bytes] of Object.entries(inputs)) await writeFile(join(root, name), bytes);
  const pdf = await execute('office_convert', { input: 'brief.docx', format: 'pdf' });
  assert.equal((await readFile(pdf.file)).subarray(0, 5).toString(), '%PDF-');
  assert.equal(pdf.pageCount, 1);
  const odp = await execute('office_convert', { input: 'review.pptx', format: 'odp' });
  const pptx = await execute('office_convert', { input: odp.file, format: 'pptx' });
  assert.ok(unzipSync(await readFile(pptx.file))['ppt/slides/slide1.xml']);
  assert.equal(pptx.files[0].name, 'review.pptx');
  assert.equal(pptx.files[0].bytes, (await stat(pptx.file)).size);
  const delivered = await execute('present', { files: [{ path: pptx.file }] });
  assert.deepEqual(delivered.files, pptx.files);
  await assert.rejects(execute('office_render', { input: 'review.pptx', pages: [1] }), /image-capable/);
  const render = await execute('office_render', { input: 'review.pptx', pages: [1], dpi: 72 }, { supportsImages: true });
  const png = await readFile(render.files[0].path);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(render.images[0].attachmentId, render.files[0].attachmentId);
  assert.equal(render.images[0].width, png.readUInt32BE(16));
  assert.equal(render.images[0].height, png.readUInt32BE(20));
  const recalculated = await execute('office_recalculate', { input: 'formulas.xlsx', format: 'xlsx' });
  const sheet = strFromU8(unzipSync(await readFile(recalculated.file))['xl/worksheets/sheet1.xml']);
  assert.match(sheet, /<f(?:\s[^>]*)?>A1\+22<\/f>\s*<v>42<\/v>/);
  for (const [name, bytes] of Object.entries(inputs)) assert.deepEqual(await readFile(join(root, name)), Buffer.from(bytes));
});

test('unsafe or over-budget archive inputs publish nothing and cancellation is terminal', options, async t => {
  const { root, directory, conversationKey, execute, context } = await setup(t);
  const archive = unzipSync(document());
  for (let index = 0; index < 4_001; index++) archive[`extra-${index}.xml`] = strToU8('<a/>');
  await writeFile(join(root, 'too-many.docx'), zipSync(archive));
  await assert.rejects(execute('office_convert', { input: 'too-many.docx', format: 'pdf' }), /archive|entries|invalid.document/i);
  await writeFile(join(root, 'invalid.docx'), 'This is not an Office container.');
  await assert.rejects(execute('office_convert', { input: 'invalid.docx', format: 'pdf' }), /archive|document|package|zip/i);
  const controller = new AbortController();
  controller.abort(new Error('abort fixture'));
  await assert.rejects(execute('office_convert', { input: 'invalid.docx', format: 'pdf' }, {},
    { ...context, signal: controller.signal }), /abort fixture/);
  assert.deepEqual(await readdir(join(directory, conversationKey)), []);
});
