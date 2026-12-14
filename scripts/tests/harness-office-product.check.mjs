import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, open, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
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

function slides(count = 1) {
  const numbers = Array.from({ length: count }, (_, i) => i + 1);
  return ooxml('ppt/presentation.xml', 'presentationml.presentation.main', {
    'ppt/presentation.xml': `<p:presentation xmlns:p="${main}/presentationml/2006/main" xmlns:r="${relationship}">
      <p:sldIdLst>${numbers.map(n => `<p:sldId id="${255 + n}" r:id="rId${n}"/>`).join('')}</p:sldIdLst>
      <p:sldSz cx="5486400" cy="3657600"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels(...numbers.map(n => rel(`rId${n}`, 'slide', `slides/slide${n}.xml`))),
    ...Object.fromEntries(numbers.map(n => [`ppt/slides/slide${n}.xml`,
      `<p:sld xmlns:p="${main}/presentationml/2006/main" xmlns:a="${main}/drawingml/2006/main">
      <p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="${(0x39 + (n - 1) * 8).toString(16)}75AA"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
      <p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree>
      </p:cSld></p:sld>`])),
  }, numbers.map(n => type(`ppt/slides/slide${n}.xml`, 'presentationml.slide')));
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
  const trusted = { accountId: 'f'.repeat(64), sandboxMode: 'workspace-write', primaryRuntime: process.env.DRAWER_PRIMARY_RUNTIME ?? join(process.cwd(), 'src-tauri/target/harness-primary-v3/primary-runtime') };
  const catalog = supportsImages => handleOfficeProduct({ operation: 'product_office_catalog', supportsImages, root, ...trusted }, context);
  const execute = (name, args, extra = {}, ctx = context) => handleOfficeProduct({
    operation: 'product_office_execute', name, args, round: 2, callId: 'fixture-call', root, ...trusted, ...extra,
  }, ctx);
  const scopedKey = createHash('sha256').update(JSON.stringify(['drawer-native-authoring', trusted.accountId, conversationKey])).digest('hex');
  return { home, root, directory, conversationKey: scopedKey, context, catalog, execute, trusted };
}

test('pinned Win64 install carries the executable, program assets and native license files', options, async () => {
  for (const [id, version] of Object.entries({
    '@deepseek-ai/dsh-tool-document': '0.2.3-alpha.4', '@deepseek-ai/dsh-office-kit': '0.2.3-alpha.4',
    '@deepseek-ai/dsh-tool-present': '0.2.3-alpha.4', '@deepseek-ai/dsh-deliverable-file-references': '0.2.3-alpha.4',
    '@deepseek-ai/libreoffice-kit': '0.2.4', '@deepseek-ai/libreoffice-kit-win32-x64': '0.2.4',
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
  assert.deepEqual(text.tools.map(tool => tool.name).sort(), ['document_convert', 'document_recalculate', 'edit', 'job_kill', 'job_list', 'job_output', 'load_workspace_dependencies', 'present', 'read', 'run_command', 'write']);
  assert.match(text.promptSection.text, /use present to publish complete deliverables/i);
  const images = await catalog(true);
  assert.deepEqual(images.tools.map(tool => tool.name).sort(), ['document_convert', 'document_recalculate', 'document_render', 'edit', 'job_kill', 'job_list', 'job_output', 'load_workspace_dependencies', 'present', 'read', 'run_command', 'write']);
  const files = images.tools.find(tool => tool.name === 'present').parameters.properties.files;
  assert.equal(files.type, 'array');
  assert.equal(files.maxItems, 8);
  assert.doesNotMatch(files.description, /at most 4/);
  assert.equal(images.tools.find(tool => tool.name === 'document_render').parameters.properties.pages.maxItems, 20);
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
  assert.equal(file.sourcePath, join(root,name));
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

test('official present accepts one relative prefix without normalizing an escape or disguised absolute path', options, async t => {
  const { root, execute } = await setup(t);
  await mkdir(join(root, '模型'));
  await writeFile(join(root, '模型', 'part.3dm'), 'part');
  await writeFile(join(root, '模型', 'assembly.blend'), 'assembly');
  const inputs = [{ path: './模型/part.3dm' }, { path: '.\\模型\\assembly.blend' }];
  const result = await execute('present', { files: inputs });
  assert.equal(result.partial, undefined);
  assert.equal(result.unavailableInputs, undefined);
  assert.deepEqual(result.files.map(file => file.sourcePath), inputs.map(file => join(root, file.path)));
  for (const path of ['././模型/part.3dm', '.\\.\\模型\\part.3dm', './模型/../模型/part.3dm', './/模型/part.3dm',
    './' + join(root, '模型', 'part.3dm'), '.\\' + join(root, '模型', 'part.3dm')]) {
    await assert.rejects(execute('present', { files: [{ path }] }), /requires a regular file/);
  }
});

test('official present keeps only authorized snapshots and binds their original descriptions in a mixed batch', options, async t => {
  const { home, root, execute } = await setup(t);
  await writeFile(join(root, 'scene.blend'), 'scene');
  await writeFile(join(root, 'view.png'), 'view');
  const outside = join(home, 'unrelated.txt');
  await writeFile(outside, 'private');
  const inputs = [
    { path: '.\\missing.mp4', description: 'missing' }, { path: './scene.blend', description: 'editable' },
    { path: outside, description: 'outside' }, { path: 'view.png', description: 'preview' },
  ];
  const result = await execute('present', { files: inputs });
  assert.equal(result.partial, true);
  assert.deepEqual(result.unavailableInputs, [inputs[0].path, outside]);
  assert.deepEqual(result.files.map(file => file.sourcePath), [join(root, 'scene.blend'), join(root, 'view.png')]);
  assert.deepEqual(result.files.map(file => file.description), ['editable', 'preview']);
  assert.deepEqual(result.delivery, { type: 'deliverables/presented', data: {
    turn: 2, callId: 'fixture-call', files: result.files.map(({ path, description }) => ({ path, description })),
  } });
  assert.deepEqual(await Promise.all(result.files.map(file => readFile(file.path, 'utf8'))), ['scene', 'view']);
});

test('official present rejects empty model, media and container files while preserving valid empty inputs', options, async t => {
  const { root, execute } = await setup(t);
  for (const path of ['part.3DM', 'project.blend', 'animation.mp4', 'view.PNG', 'deck.pptx', 'package.zip', 'app.exe']) {
    await writeFile(join(root, path), '');
    await assert.rejects(execute('present', { files: [{ path }] }), /文件为空/);
  }
  const files = ['.gitkeep', 'empty.html', 'empty.txt', 'empty.py'].map(path => ({ path }));
  for (const file of files) await writeFile(join(root, file.path), '');
  const result = await execute('present', { files });
  assert.equal(result.partial, undefined);
  assert.deepEqual(result.files.map(file => [file.name, file.bytes]), files.map(file => [file.path, 0]));
});

test('official present rejects wholly unavailable batches and never downgrades cancellation or limits', options, async t => {
  const { root, execute, context, directory, conversationKey } = await setup(t);
  const empty = { path: 'empty.mov' }, missing = { path: 'missing.zip' }, valid = { path: 'notes.txt' };
  await writeFile(join(root, empty.path), '');
  await writeFile(join(root, valid.path), 'notes');
  const present = files => execute('present', { files });
  await assert.rejects(present([empty]), /文件为空/);
  await assert.rejects(present([missing, empty]), /requires a regular file/);
  await assert.rejects(present([valid, empty, ...Array(7).fill(missing)]), /未交付.*8.*分批/);
  const controller = new AbortController();
  controller.abort(new Error('cancelled batch'));
  await assert.rejects(execute('present', { files: [missing, valid] }, {}, { ...context, signal: controller.signal }), /cancelled batch/);
  const large = await open(join(root, 'too-large.bin'), 'wx');
  try { await large.truncate(128 * 1024 * 1024 + 1); } finally { await large.close(); }
  await assert.rejects(present([missing, valid, { path: 'too-large.bin' }]), /容量/);
  assert.deepEqual(await readdir(join(directory, conversationKey)), []);
  const partial = await present([empty, valid]);
  assert.deepEqual(partial.unavailableInputs, [empty.path]);
  assert.deepEqual(partial.files.map(file => file.name), [valid.path]);
});

test('a later conversion reads the delivered presentation even after the working copy changes', options, async t => {
  const { root, execute } = await setup(t);
  const input = 'review.pptx';
  const original = slides(2);
  await writeFile(join(root, input), original);
  const delivery = await execute('present', { files: [{ path: input }] });
  const source = delivery.files[0].path;
  await writeFile(join(root, input), 'changed working copy');
  const result = await execute('document_convert', { input: source, format: 'pdf' }, { round: 1, callId: 'later-conversion' });
  assert.equal(result.files.length, 1);
  const pdf = await readFile(result.files[0].path);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.equal(createHash('sha256').update(await readFile(source)).digest('hex'),
    createHash('sha256').update(original).digest('hex'));
  assert.equal(await readFile(join(root, input), 'utf8'), 'changed working copy');
});

test('twenty PowerPoint pages are rendered and all eight mixed deliverables are verified', options, async t => {
  const { root, execute } = await setup(t);
  const input = 'review.pptx';
  const items = [
    [input, slides(20)], ['brief.docx', document()], ['formulas.xlsx', workbook()],
    ['notes.md', 'notes'], ['data.csv', 'x,y\n1,2'], ['index.html', '<p>review</p>'],
    ['readme.txt', 'read me'], ['last.json', '{"verified":true}'],
  ];
  for (const [name, data] of items) await writeFile(join(root, name), data);
  const rendered = await execute('document_render', { input, dpi: 72 }, { supportsImages: true });
  assert.equal(rendered.pageCount, 20);
  assert.equal(rendered.imageCount, 20);
  assert.deepEqual(rendered.images.map(image => image.page), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.equal(new Set(rendered.files.map(file => file.sha256)).size, 20);
  for (const [i, file] of rendered.files.entries()) {
    const png = await readFile(file.path);
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.equal(createHash('sha256').update(png).digest('hex'), file.sha256);
    assert.equal(rendered.images[i].attachmentId, file.attachmentId);
  }
  const files = items.map(([path]) => ({ path }));
  const delivered = await execute('present', { files });
  assert.equal(delivered.partial, undefined);
  assert.deepEqual(delivered.files.map(file => file.name), files.map(file => file.path));
  for (const [i, file] of delivered.files.entries()) {
    assert.deepEqual(await readFile(file.path), Buffer.from(items[i][1]));
  }
  const partial = await execute('present', { files: [...files.slice(0, 7), { path: 'missing.zip' }] });
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.unavailableInputs, ['missing.zip']);
  assert.deepEqual(partial.files.map(file => file.name), files.slice(0, 7).map(file => file.path));
});

test('a long Word document can be reviewed in explicit batches after a page count error', options, async t => {
  const { root, execute } = await setup(t);
  const input = '分页 文档.docx';
  const archive = unzipSync(document());
  const xml = strFromU8(archive['word/document.xml']);
  const nextPage = '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>Next page</w:t></w:r></w:p>';
  archive['word/document.xml'] = strToU8(xml.replace('</w:body>', nextPage.repeat(20) + '</w:body>'));
  await writeFile(join(root, input), zipSync(archive));
  const render = pages => execute('document_render', { input, ...(pages && { pages }), dpi: 72 }, { supportsImages: true });
  const pages = Array.from({ length: 21 }, (_, i) => i + 1);
  await assert.rejects(render(pages), /20.*pages/);
  await assert.rejects(render(), { code: 'OFFICE_OUTPUT_TOO_LARGE', message: /20.*pages/ });
  const first = await render(pages.slice(0, 20));
  const last = await render([21]);
  assert.equal(first.pageCount, 21);
  assert.deepEqual([...first.images, ...last.images].map(image => image.page), pages);
});

test('official present does not turn output write errors into partial success', options, async t => {
  const { root, execute, directory, conversationKey } = await setup(t);
  await writeFile(join(root, 'one.txt'), 'one');
  await writeFile(join(root, 'two.txt'), 'two');
  const handle = await open(join(root, 'one.txt'), 'r');
  const proto = Object.getPrototypeOf(handle);
  await handle.close();
  const originalWrite = proto.writeFile;
  const writer = t.mock.method(proto, 'writeFile', async function(...args) {
    if (args[0].toString() === 'two') throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    return originalWrite.apply(this, args);
  });
  try {
    await assert.rejects(execute('present', { files: [{ path: 'one.txt' }, { path: 'missing.zip' }, { path: 'two.txt' }] }),
      { code: 'EACCES' });
  } finally { writer.mock.restore(); }
  assert.deepEqual(await readdir(join(directory, conversationKey)), []);
});

test('presents source, CAD, archives, audio and unknown files without an extension allowlist', options, async t => {
  const { root, execute, context } = await setup(t);
  const wav = Buffer.alloc(44 + 160);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(160, 40);
  const samples = [
    ['settings.json', Buffer.from('{"title":"实际文件","sourcePath":"E:/outside/forged"}'), 'application/json'],
    ['main.py', Buffer.from(`from pathlib import Path\nPath(${JSON.stringify(join(root,'executed-marker'))}).write_text('unexpected execution')\n`), 'application/octet-stream'],
    ['bundle.zip', Buffer.from(zipSync({ 'readme.txt': strToU8('A real archive entry') })), 'application/zip'],
    ['shape.step', Buffer.from("ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('source data, not geometry proof'),'2;1');\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;"), 'application/octet-stream'],
    ['voice.wav', wav, 'audio/wav'],
    ['file.vendor-format', Buffer.from([0, 1, 2, 3, 255]), 'application/octet-stream'],
    ['fake.mp4', Buffer.from('plain text with a video extension'), 'application/octet-stream'],
    ['.gitkeep', Buffer.alloc(0), 'application/octet-stream'],
    ['empty.html', Buffer.alloc(0), 'text/html'],
  ];
  const media = JSON.parse(await readFile(new URL('fixtures/delivery-media.json',import.meta.url),'utf8'));
  for (const [name, mediaType] of [['real.mp4','video/mp4'],['real.mp3','audio/mpeg']]) {
    samples.push([name,Buffer.from(media.files[name],'base64'),mediaType]);
  }
  for (const [name, data, mediaType] of samples) {
    await writeFile(join(root, name), data);
    const [file] = (await execute('present', { files: [{ path: name }] })).files;
    assert.equal(file.name, name); assert.equal(file.sourcePath,join(root,name));
    assert.equal(file.bytes, data.length); assert.equal(file.mediaType, mediaType);
    assert.deepEqual(await readFile(file.path), data);
    assert.equal(file.verified, undefined); assert.equal(file.parsed, undefined);
    assert.equal(file.htmlSource, undefined);
    await writeFile(join(root, name), 'source changed after publication');
    assert.deepEqual(await readFile(file.path), data);
    const [again] = (await execute('present', { files: [{ path: file.path }] })).files;
    assert.deepEqual(await readFile(again.path), data);
    await assert.rejects(execute('present', { files: [{ path: file.path }] }, { accountId: 'b'.repeat(64) }, context));
  }
  assert.equal((await readdir(root)).includes('executed-marker'), false);
});

test('streams media larger than Office inputs while keeping unknown binary and per-call limits', options, async t => {
  const { root, execute } = await setup(t);
  const size = 129 * 1024 * 1024;
  const header = Buffer.alloc(44); header.write('RIFF'); header.writeUInt32LE(size-8,4); header.write('WAVEfmt ',8);
  header.writeUInt32LE(16,16); header.writeUInt16LE(1,20); header.writeUInt16LE(1,22);
  header.writeUInt32LE(8000,24); header.writeUInt32LE(16000,28); header.writeUInt16LE(2,32); header.writeUInt16LE(16,34);
  header.write('data',36); header.writeUInt32LE(size-44,40);
  const source = await open(join(root,'long.wav'),'wx');
  try { await source.writeFile(header); await source.truncate(size); } finally { await source.close(); }
  const [file] = (await execute('present',{files:[{path:'long.wav'}]})).files;
  assert.equal(file.mediaType,'audio/wav'); assert.equal(file.bytes,size);
  const copy = await open(file.path,'r');
  try {
    const actual = Buffer.alloc(44); await copy.read(actual,0,44,0); assert.deepEqual(actual,header);
    assert.equal((await copy.stat()).size,size);
    const tail = Buffer.alloc(16); await copy.read(tail,0,16,size-16); assert.deepEqual(tail,Buffer.alloc(16));
  } finally { await copy.close(); }
  const multiple = [];
  for (let index=0;index<4;index++) {
    const name = `long-${index}.wav`, handle = await open(join(root,name),'wx');
    try { await handle.writeFile(header); await handle.truncate(size); } finally { await handle.close(); }
    multiple.push({path:name});
  }
  await assert.rejects(execute('present',{files:multiple}),/容量|oversized/);
  assert.equal((await stat(file.path)).size,size);
  const binary = await open(join(root,'fake.mp4'),'wx');
  try { await binary.writeFile('This is not a media container'); await binary.truncate(size); } finally { await binary.close(); }
  await assert.rejects(execute('present',{files:[{path:'fake.mp4'}]}),/容量/);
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
    name: 'present', args: { files: [{ path: 'proof.txt' }] }, round: 2, callId: 'fixture', root, accountId: 'f'.repeat(64), sandboxMode: 'workspace-write' }, data, new AbortController().signal);
  const prefix = join(chosen, 'chat', 'office', createHash('sha256').update(JSON.stringify(['drawer-native-authoring', 'f'.repeat(64), createHash('sha256').update('office-proof').digest('hex')])).digest('hex'));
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
  assert.match(relative(join(first.delivery, createHash('sha256').update(JSON.stringify(['drawer-native-authoring', 'f'.repeat(64), context.conversationKey])).digest('hex')), old), /^artifact-/);
  assert.match(relative(join(next.delivery, createHash('sha256').update(JSON.stringify(['drawer-native-authoring', 'f'.repeat(64), context.conversationKey])).digest('hex')), current), /^artifact-/);
  assert.equal(await readFile(old, 'utf8'), 'original bytes');
  assert.equal(await readFile(current, 'utf8'), 'original bytes');
  await assert.rejects(deliver(old, { ...next, conversationKey: 'b'.repeat(64) }));
});

test('unbound present consumes a pinned project output without opening home to other tools', options, async t => {
  const { home, root, execute } = await setup(t);
  const input = 'StickyNotesDesk/publish/StickyNotesDesk.exe';
  const source = join(home, 'home', input);
  const bytes = Buffer.from('MZ-fixture-only');
  await mkdir(dirname(source), { recursive: true });
  await writeFile(source, bytes);
  const full = { sandboxMode: 'danger-full-access', trustedPresentInputs: [{ input, source }] };
  const args = { files: [{ path: input }] };
  const { files: [card] } = await execute('present', args, full);
  assert.equal(card.sourcePath, source);
  assert.equal(card.name, 'StickyNotesDesk.exe');
  assert.notEqual(card.path, source);
  assert.deepEqual(await readFile(card.path), bytes);
  const prefixed = './' + input;
  const partial = await execute('present', { files: [{ path: 'missing' }, { path: prefixed, description: 'pinned' }] },
    { ...full, trustedPresentInputs: [{ input: prefixed, source }] });
  assert.deepEqual(partial.unavailableInputs, ['missing']);
  assert.deepEqual(partial.files.map(file => [file.sourcePath, file.description]), [[source, 'pinned']]);
  const doubled = './' + prefixed;
  await assert.rejects(execute('present', { files: [{ path: doubled }] },
    { ...full, trustedPresentInputs: [{ input: doubled, source }] }), /requires a regular file/);
  await assert.rejects(execute('present', args, { ...full, sandboxMode: 'workspace-write' }));
  await assert.rejects(execute('present', args, { ...full, trustedPresentInputs: [{ input, source: source + '.bak' }] }));
  await assert.rejects(execute('present', { files: [{ path: source }] }, full));
  await assert.rejects(execute('present', { files: [{ path: input, source }] }, full));
  const primary = join(root, input);
  await mkdir(dirname(primary), { recursive: true });
  await writeFile(primary, 'ambiguous');
  await assert.rejects(execute('present', args, full), /完整路径/);
  await writeFile(join(root, 'notes.txt'), 'notes');
  const ambiguous = await execute('present', { files: [...args.files, { path: 'notes.txt' }] }, full);
  assert.deepEqual(ambiguous.unavailableInputs, [input]);
  assert.deepEqual(ambiguous.files.map(file => file.name), ['notes.txt']);
  const exact = { ...full, trustedPresentInputs: [{ input: source, source }] };
  const resolved = await execute('present', { files: [{ path: source }] }, exact);
  assert.deepEqual(await readFile(resolved.files[0].path), bytes);
  assert.equal(await readFile(primary, 'utf8'), 'ambiguous');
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
  await assert.rejects(execute('present', { files: [{ path: 'draft.txt', sourcePath: join(outside, 'private.txt') }] }), /deliverable file list/);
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
  assert.deepEqual(delivered.files, pptx.files.map(file => ({ ...file,
    sourcePath: file.path, mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' })));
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
