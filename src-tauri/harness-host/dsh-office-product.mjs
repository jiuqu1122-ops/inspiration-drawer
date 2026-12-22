import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { win32 as path, posix as posixPath } from 'node:path';
import { promisify } from 'node:util';
import { unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';

import { authoringNames, commandNames, nativeAuthoring } from './dsh-authoring-native.mjs';
import { executeAuthoringCommand } from './features/authoring-jobs.mjs';
import { maxPresentFiles as maxFiles, normalizePresentArgs } from './features/present-arguments.mjs';
import { hasAsciiControl, localDrivePath, validPart } from './features/windows-drive-path.mjs';

const requireHost = createRequire(import.meta.url);
const version = '0.2.3-alpha.4';
const maxInput = 128 * 1024 * 1024;
const maxOutput = 128 * 1024 * 1024;
const maxImages = 20;
const maxImageBytes = 16 * 1024 * 1024; // Native preview reader per-PNG limit.
const maxPresentedBytes = 512 * 1024 * 1024;
// These containers are copied as opaque bytes. Never use this budget to open,
// decode or extract an archive, Office document, preview or other input.
const streamedArchives = new Set(['zip', '7z', 'rar', 'tar', 'tgz', 'gz']);
const mib = bytes => bytes / (1024 * 1024);
const tools = ['present', 'document_convert', 'document_recalculate', 'document_render', ...authoringNames];
const aliases = Object.freeze({ office_convert: 'document_convert', office_recalculate: 'document_recalculate', office_render: 'document_render' });
const readonly = new Set(['read', 'load_workspace_dependencies', 'document_render', 'present']);
const packages = Object.freeze({
  'dsh-tool-present': [version, () => requireHost('@deepseek-ai/dsh-tool-present/package.json'), () => import('@deepseek-ai/dsh-tool-present')],
  'dsh-deliverable-file-references': [version, () => requireHost('@deepseek-ai/dsh-deliverable-file-references/package.json'),
    () => import('@deepseek-ai/dsh-deliverable-file-references')],
  'dsh-tool-document': [version, () => requireHost('@deepseek-ai/dsh-tool-document/package.json'), () => import('@deepseek-ai/dsh-tool-document')],
  'dsh-office-kit': [version, () => requireHost('@deepseek-ai/dsh-office-kit/package.json'), () => import('@deepseek-ai/dsh-office-kit')],
  'libreoffice-kit': ['0.2.4', () => requireHost('@deepseek-ai/libreoffice-kit/package.json'), () => import('@deepseek-ai/libreoffice-kit')],
  cordis: ['4.2.0-alpha.3', () => requireHost('@deepseek-ai/cordis/package.json'), () => import('@deepseek-ai/cordis')],
  koffi: ['3.1.1', () => JSON.parse(readFileSync(path.join(path.dirname(requireHost.resolve('koffi')), 'package.json'), 'utf8')),
    () => import('koffi')],
});
// Presentation accepts any regular file. MIME is display metadata, never proof
// that a CAD/media document has parsed, decoded or passed the native verifier.
function presentedMediaType(name, header) {
  const extension = path.extname(name).toLowerCase();
  const ascii = (offset, text) => header.subarray(offset, offset + text.length).equals(Buffer.from(text));
  if (ascii(0, 'RIFF') && ascii(8, 'WAVE')) return 'audio/wav';
  if (ascii(0, 'fLaC')) return 'audio/flac';
  if (ascii(0, 'ID3') || (header.length >= 4 && header[0] === 0xff && (header[1] & 0xe0) === 0xe0
    && (header[1] & 6) !== 0 && (header[1] & 24) !== 8 && (header[2] & 0xf0) !== 0xf0 && (header[2] & 12) !== 12)) return 'audio/mpeg';
  if (ascii(0, 'OggS')) {
    if (header.includes(Buffer.from('OpusHead')) || header.includes(Buffer.from('vorbis'))) return 'audio/ogg';
    if (header.includes(Buffer.from('theora'))) return 'video/ogg';
  }
  if (header.length >= 12 && ascii(4, 'ftyp')) {
    if (extension === '.m4a' || extension === '.m4b' || ascii(8, 'M4A ')) return 'audio/mp4';
    return ascii(8, 'qt  ') ? 'video/quicktime' : 'video/mp4';
  }
  if (header.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) && header.includes(Buffer.from('webm'))) {
    return extension === '.weba' ? 'audio/webm' : 'video/webm';
  }
  if (ascii(0, 'RIFF') && ascii(8, 'AVI ')) return 'video/x-msvideo';
  const known = { '.doc':'application/msword', '.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.odt':'application/vnd.oasis.opendocument.text', '.xls':'application/vnd.ms-excel',
    '.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.ods':'application/vnd.oasis.opendocument.spreadsheet',
    '.ppt':'application/vnd.ms-powerpoint', '.pptx':'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.odp':'application/vnd.oasis.opendocument.presentation', '.pdf':'application/pdf', '.html':'text/html', '.htm':'text/html',
    '.txt':'text/plain', '.md':'text/markdown', '.csv':'text/csv', '.tsv':'text/tab-separated-values', '.json':'application/json',
    '.xml':'application/xml', '.css':'text/css', '.js':'text/javascript', '.mjs':'text/javascript', '.svg':'image/svg+xml',
    '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.webp':'image/webp', '.gif':'image/gif',
    '.zip':'application/zip', '.gz':'application/gzip', '.tgz':'application/gzip' };
  return known[extension] ?? 'application/octet-stream';
}
let bindings;
let running = 0;

// Only a deterministic source rejection may remove an input from a presentation.
// A failed probe, a copy error or an aborted operation must still fail the call.
class UnavailableInput extends Error {}
const pathUnavailable = () => new UnavailableInput('Office requires a regular file inside the bound project or this conversation’s deliverables.');
const pathProbeFailed = () => new Error('无法确认文件状态，请检查文件是否可读或正在被占用。');
const isWin64 = () => process.platform === 'win32' && process.arch === 'x64';

// Metadata comes from referenced, fully decoded embedded image bytes, never a tool argument.
// Unsupported image codecs or malformed packages remain unknown; a PDF is not inferred from a source DOCX.
async function embeddedDocxImages(bytes) {
  try {
    let expanded = 0, entries = 0;
    const archive = unzipSync(bytes, { filter(entry) {
      if (++entries > 4_000 || entry.originalSize > 32 * 1024 * 1024 || (expanded += entry.originalSize) > 128 * 1024 * 1024) {
        throw new Error('Oversized Office evidence archive.');
      }
      return entry.name === 'word/document.xml' || entry.name === 'word/_rels/document.xml.rels' || entry.name.startsWith('word/media/');
    } });
    const document = archive['word/document.xml'];
    if (!document) return undefined;
    const refs = new Set(), targets = new Map();
    const relationship = /^(?:http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships|http:\/\/purl\.oclc\.org\/ooxml\/officeDocument\/relationships)$/u;
    const parse = (data, visit) => {
      const parser = new SaxesParser({ xmlns: true });
      parser.on('doctype', () => { throw new Error('Office evidence does not expand DTDs.'); });
      parser.on('opentag', visit);
      parser.write(new TextDecoder('utf-8', { fatal: true }).decode(data)).close();
    };
    parse(document, node => {
      if (node.local !== 'blip' && node.local !== 'imagedata') return;
      for (const attribute of Object.values(node.attributes)) {
        if (relationship.test(attribute.uri) && ['embed', 'id'].includes(attribute.local)) refs.add(attribute.value);
      }
    });
    if (!refs.size) return 0;
    if (refs.size > 64) return undefined;
    if (!archive['word/_rels/document.xml.rels']) return undefined;
    parse(archive['word/_rels/document.xml.rels'], node => {
      if (node.local !== 'Relationship' || node.uri !== 'http://schemas.openxmlformats.org/package/2006/relationships') return;
      const attrs = Object.fromEntries(Object.values(node.attributes).map(attribute => [attribute.local, attribute.value]));
      if (attrs.TargetMode === 'External' || !attrs.Type?.endsWith('/image') || !refs.has(attrs.Id)) return;
      const target = posixPath.normalize(`word/${attrs.Target ?? ''}`);
      if (target.startsWith('word/media/') && !target.includes('\\')) targets.set(attrs.Id, target);
    });
    if ([...refs].some(id => !targets.has(id))) return undefined;
    const { default: sharp } = await import('sharp');
    let count = 0;
    for (const target of new Set(targets.values())) {
      const image = archive[target];
      if (!image) return undefined;
      const decoded = await sharp(image, { failOn: 'warning', limitInputPixels: 8_000_000 }).raw().toBuffer();
      if (!decoded.length) return undefined;
      count++;
    }
    return count;
  } catch { return undefined; }
}

function absoluteLocal(value) {
  const local = localDrivePath(value);
  if (!local) throw pathUnavailable();
  return local;
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith('..\\') && !path.isAbsolute(relative);
}

function isArtifact(scope, candidate) {
  if (!inside(scope, candidate)) return false;
  const [folder, id, name, ...rest] = path.relative(scope, candidate).split('\\');
  return rest.length === 0 && /^artifact-[a-z0-9]{6}$/iu.test(folder)
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id)
    && typeof name === 'string' && validPart(name);
}

function scopedPath(input, workspace, artifacts) {
  if (typeof input !== 'string' || !input || input.length > 1_024) throw pathUnavailable();
  if (path.isAbsolute(input)) {
    const { absolute } = absoluteLocal(input);
    if (!inside(workspace, absolute) && !artifacts.some(scope => isArtifact(scope, absolute))) throw pathUnavailable();
    return absolute;
  }
  const parts = input.split(/[\\/]/u);
  // Accept one current-directory marker only on a relative path. Do not
  // normalize away traversal, a second marker, an empty component or a drive.
  if (parts[0] === '.') parts.shift();
  if (!parts.length || parts.length > 32 || !parts.every(validPart)) throw pathUnavailable();
  return path.join(workspace, ...parts);
}

// Native removes any renderer-supplied grants and holds each authorized file
// open. Only present may consume the exact input; never treat home as a root.
async function presentedPath(input, request, workspace, scopes, signal) {
  const grant = request.sandboxMode === 'danger-full-access' && Array.isArray(request.trustedPresentInputs)
    && request.trustedPresentInputs.find(item => item?.input === input);
  if (!grant) return scopedPath(input, workspace, scopes);
  const source = absoluteLocal(grant.source).absolute;
  if (path.isAbsolute(input)) {
    if (absoluteLocal(input).absolute.toLowerCase() !== source.toLowerCase()) throw pathUnavailable();
    return source;
  }
  const relative = input.replace(/^\.[\\/]/u, '');
  const primary = scopedPath(input, workspace, scopes);
  if (!source.toLowerCase().endsWith('\\' + relative.replaceAll('/', '\\').toLowerCase())) throw pathUnavailable();
  // Never silently choose one of two different files by the same name.
  try {
    await withPath(primary, signal, false, async () => {});
  } catch (error) {
    if (error?.code === 'ENOENT') return source;
    throw error;
  }
  throw new UnavailableInput('当前会话和本地项目中都有此文件，请用已确认的完整路径重新交付。');
}

// Keep each directory open without delete sharing and open each child relative to its parent HANDLE.
// The converter only sees a bounded snapshot, with no pathname reopen in the project.
async function windowsFiles() {
  const { default: ffi } = await pinned('koffi');
  if (ffi.version !== '3.1.1' || requireHost('@koromix/koffi-win32-x64/package.json').version !== '3.1.1') {
    throw new Error('The pinned Windows filesystem runtime is unavailable.');
  }
  const nt = ffi.load('ntdll.dll');
  const kernel = ffi.load('kernel32.dll');
  const unicode = ffi.struct({ Length: 'uint16_t', MaximumLength: 'uint16_t', Buffer: 'str16' });
  const attrs = ffi.struct({ Length: 'uint32_t', RootDirectory: 'intptr_t', ObjectName: ffi.pointer(unicode),
    Attributes: 'uint32_t', SecurityDescriptor: 'void *', SecurityQualityOfService: 'void *' });
  const openRelative = promisify(nt.func('NtOpenFile', 'int32_t',
    [ffi.out(ffi.pointer('intptr_t')), 'uint32_t', ffi.pointer(attrs), 'void *', 'uint32_t', 'uint32_t']).async);
  const create = promisify(kernel.func('intptr_t CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)').async);
  const driveType = promisify(kernel.func('uint32_t GetDriveTypeW(str16)').async);
  const finalPath = promisify(kernel.func('uint32_t GetFinalPathNameByHandleW(intptr_t, void *, uint32_t, uint32_t)').async);
  const fileType = promisify(kernel.func('uint32_t GetFileType(intptr_t)').async);
  const info = promisify(kernel.func('int GetFileInformationByHandle(intptr_t, void *)').async);
  const read = promisify(kernel.func('int ReadFile(intptr_t, void *, uint32_t, _Out_ uint32_t *, void *)').async);
  const close = promisify(kernel.func('int CloseHandle(intptr_t)').async);
  return {
    close,
    async drive(drive) {
      if (![2, 3, 6].includes(await driveType(drive))) throw pathProbeFailed();
      const expected = `\\\\?\\${drive}`;
      const handle = await create(expected, 0x80000000, 3, null, 3, 0x02200000, 0);
      if (handle === -1 || handle === -1n) throw pathProbeFailed();
      try {
        const out = Buffer.alloc(64);
        const length = await finalPath(handle, out, out.length / 2, 0);
        if (!length || length >= out.length / 2 || out.toString('utf16le', 0, length * 2).toUpperCase() !== expected.toUpperCase()) {
          throw pathProbeFailed();
        }
        return handle;
      } catch (error) { await close(handle); throw error; }
    },
    async child(parent, name, directory) {
      const out = [0];
      const bytes = name.length * 2;
      const attributes = { Length: ffi.sizeof(attrs), RootDirectory: parent,
        ObjectName: { Length: bytes, MaximumLength: bytes, Buffer: name },
        Attributes: 0x1000, SecurityDescriptor: null, SecurityQualityOfService: null }; // OBJ_DONT_REPARSE
      // SYNCHRONIZE, FILE_READ_ATTRIBUTES, FILE_READ_DATA; FILE_OPEN_REPARSE_POINT and expected file type.
      const status = await openRelative(out, 0x100081, attributes, Buffer.alloc(16), directory ? 3 : 1,
        0x200020 | (directory ? 1 : 0x40));
      if ((status >>> 0) === 0xc0000034) throw Object.assign(pathUnavailable(), { code: 'ENOENT' }); // OBJECT_NAME_NOT_FOUND
      // Invalid name, missing parent, wrong type or a reparse point. OS-level
      // access failures, sharing violations and other probe failures stay fatal.
      if ([0xc0000033, 0xc000003a, 0xc00000ba, 0xc0000103, 0xc000050b].includes(status >>> 0)) throw pathUnavailable();
      if (status !== 0) throw pathProbeFailed();
      return out[0];
    },
    async inspect(handle, directory) {
      const data = Buffer.alloc(52); // BY_HANDLE_FILE_INFORMATION
      if (await fileType(handle) !== 1 || !await info(handle, data)) throw pathProbeFailed();
      const flags = data.readUInt32LE(0);
      if ((flags & (0x400 | 0x40)) || Boolean(flags & 0x10) !== directory || (!directory && data.readUInt32LE(40) !== 1)) {
        throw pathUnavailable();
      }
      return data.readUInt32LE(32) * 2 ** 32 + data.readUInt32LE(36);
    },
    async read(handle, length) {
      const data = Buffer.alloc(length);
      const count = [0];
      if (!await read(handle, data, length, count, null) || count[0] !== length) throw pathProbeFailed();
      return data;
    },
  };
}

async function withPath(absolute, signal, directory, use, createDirectories = false) {
  const { drive, parts } = absoluteLocal(absolute);
  if (!directory && !parts.length) throw pathUnavailable();
  const os = await (bindings ??= windowsFiles());
  const held = [];
  try {
    signal.throwIfAborted();
    held.push(await os.drive(drive));
    let size = 0;
    for (const [index, name] of parts.entries()) {
      signal.throwIfAborted();
      const isDirectory = directory || index < parts.length - 1;
      const parent = held.at(-1);
      try {
        held.push(await os.child(parent, name, isDirectory));
      } catch (error) {
        if (!createDirectories || !isDirectory || error?.code !== 'ENOENT') throw error;
        try { await mkdir(path.join(drive, ...parts.slice(0, index + 1)), { mode: 0o700 }); }
        catch (mkdirError) { if (mkdirError?.code !== 'EEXIST') throw mkdirError; }
        // A raced directory creation must still open as a non-reparse child.
        held.push(await os.child(parent, name, true));
      }
      size = await os.inspect(held.at(-1), isDirectory);
    }
    signal.throwIfAborted();
    return await use(os, held.at(-1), size);
  } finally {
    for (const handle of held.reverse()) await os.close(handle);
  }
}

// Shared by native CAD/media adapters after Native has selected their scope.
// Keep the same ancestor-handle and reparse protection as Office publication.
export async function withNativeDirectory(directory, signal, create, use) {
  return withPath(absoluteLocal(directory).absolute, signal, true, use, create);
}

export async function snapshot(absolute, maximum, signal) {
  return withPath(absolute, signal, false, async (os, handle, size) => {
    if (size < 1 || size > maximum) throw new Error('Office file exceeds its byte limit or is empty.');
    const bytes = await os.read(handle, size);
    signal.throwIfAborted();
    return bytes;
  });
}

async function pinned(name) {
  const [expected, manifest, load] = packages[name];
  if (manifest().version !== expected) throw new Error(`Unexpected Office runtime package: ${name}.`);
  return load();
}

async function officeRuntime() {
  const [{ discoverRuntime }, kit, office, { Context }] = await Promise.all([
    pinned('libreoffice-kit'), pinned('dsh-office-kit'), pinned('dsh-tool-document'), pinned('cordis'),
  ]);
  // This deployment ships and tests the pinned native Win64 engine. Avoid silent fallback to another converter.
  if (requireHost('@deepseek-ai/libreoffice-kit-win32-x64/package.json').version !== '0.2.4') {
    throw new Error('The pinned Windows Office engine is unavailable.');
  }
  const runtime = await discoverRuntime();
  if (runtime.backend !== 'native' || runtime.version !== '0.2.4') throw new Error('The pinned Windows Office engine is unavailable.');
  return { kit, office, Context, nativePreview: runtime.nativePreview };
}

function registered(plugin, context, config) {
  const definitions = new Map();
  // Preserve the product protocol while the official tools use document_* names.
  const register = tool => {
    const name = tool.name;
    definitions.set(name, name === tool.name ? tool : { ...tool, name });
  };
  plugin.apply({
    ...context,
    agents: context.agents ?? { list: () => [] },
    effect: effect => effect(),
    tools: { register, include: registry => { for (const tool of registry.getAll()) register(tool); } },
  }, config);
  return definitions;
}

const renderLimits = { maxImagesPerMessage: maxImages, maxImagePixels: 8_388_608, maxImageDimension: 8_192,
  maxImageBytes, maxMessageImageBytes: 32 * 1024 * 1024 };
const officeConfig = { activationSkills: ['office'], maxImages, maxImagePixels: renderLimits.maxImagePixels,
  maxImageDimension: renderLimits.maxImageDimension, maxImageBytes: renderLimits.maxMessageImageBytes };

// The native host binds one receipt to one tool call. Keep the SDK's schemas
// and expose the per-call limits before a model selects files or preview pages.
function boundedParameters(name, parameters) {
  if (name !== 'present' && name !== 'document_render') return parameters;
  const schema = structuredClone(parameters);
  const { files, pages, sheet } = schema.properties;
  if (name === 'present') {
    files.maxItems = maxFiles;
    files.description = `Present up to ${maxFiles} deliverables and ${mib(maxPresentedBytes)} MiB total per call. `
      + `Each file may be up to ${mib(maxInput)} MiB, or ${mib(maxPresentedBytes)} MiB for ${[...streamedArchives].join(', ')}, exe and recognized audio/video. `
      + 'Split larger sets across calls and omit files already delivered.';
  } else {
    pages.maxItems = maxImages;
    pages.description = `Select up to ${maxImages} distinct one-based pages or slides per call. For an unknown length, start with [1] and use pageCount for subsequent batches. Spreadsheets use sheet and range.`;
    sheet.description += ` For more than ${maxImages} visible sheets, select one sheet at a time.`;
  }
  return schema;
}

async function catalog(request) {
  const { supportsImages, sandboxMode, root, primaryRuntime } = request;
  if (!isWin64()) return { tools: [] };
  // The present tool and prompt are independent of the conversion engine.
  const [present, references] = await Promise.all([pinned('dsh-tool-present'), pinned('dsh-deliverable-file-references'), bindings ??= windowsFiles()]);
  const definitions = registered(present, { on() {} }, { maxFiles });
  let promptSection;
  references.apply({ systemPrompt: { getSectionOrder: () => 0, section: section => { promptSection = section; } } });
  let runtime;
  try { runtime = await officeRuntime(); } catch { /* Present remains available if the optional engine is absent. */ }
  if (runtime) {
    for (const [name, tool] of registered(runtime.office, { on() {} }, officeConfig)) {
      if (name !== 'document_render' || (supportsImages && runtime.nativePreview)) definitions.set(name, tool);
    }
  }
  const authoring = await nativeAuthoring({ root, sandboxMode, primaryRuntime });
  try {
    for (const [name, tool] of authoring.tools) definitions.set(name, tool);
    return { tools: [...definitions.values()].filter(tool => sandboxMode !== 'read-only' || readonly.has(tool.name))
      .map(({ name, description, parameters }) => ({ name, description, parameters: boundedParameters(name, parameters), provider: 'dsh-native',
        requiredLevel: readonly.has(name) ? 'read' : 'write' })), promptSection, workspace: root,
      runtime: { source: 'bundled-primary-runtime', pythonEnvironment: 'workspace-dependencies' } };
  } finally { await authoring.dispose(); }
}

function validText(value, limit) {
  return typeof value === 'string' && value.isWellFormed() && Buffer.byteLength(value) <= limit
    && !hasAsciiControl(value);
}

const pageBatchHint = `每次最多预览 ${maxImages} 页。请用 pages 分批选择页码。总页数未知时，先用 [1] 查看 pageCount。`;
function validateCall(request) {
  const { name, args, callId, round } = request;
  if (!tools.includes(name) || !validText(callId, 300) || !callId.trim() || !Number.isSafeInteger(round) || round < 1) {
    throw new Error('Office requires a known tool and a bound call in an open turn.');
  }
  if (args && typeof args === 'object' && Buffer.byteLength(JSON.stringify(args)) > 240_000) {
    throw new Error('Invalid Office arguments.');
  }
  if (name === 'present') return normalizePresentArgs(args);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid Office arguments.');
  if (authoringNames.includes(name)) return args;
  if (name === 'document_render' && Array.isArray(args.pages) && args.pages.length > maxImages) {
    throw new Error(pageBatchHint);
  } else if (!validText(args.input, 1_024) || (args.pages !== undefined && !Array.isArray(args.pages))
    || (args.sheet !== undefined && !validText(args.sheet, 255)) || (args.range !== undefined && !validText(args.range, 32))) {
    throw new Error('Invalid or oversized Office selection.');
  }
  return args;
}

function boundedFs(readEntry, workspace) {
  return {
    resolve: readEntry,
    async lstat(input) { return (await readEntry(input)).info; },
    async stat(target) { return target.info; },
    processPath: target => target.deliveredPath,
    processPathFromHostPath: value => value,
    async readByteRange(target, { offset, length }, signal) {
      signal.throwIfAborted();
      return target.data.subarray(offset, offset + length);
    },
    async readBytes(target, signal, limit) {
      signal.throwIfAborted();
      if (target.data.length > limit) throw Object.assign(new Error('Office input exceeds its limit.'), { code: 'FS_TOO_LARGE' });
      return target.data;
    },
    workingDirectory: { ensure: async () => workspace },
  };
}

// An empty placeholder, text file or source file can be intentional. A zero-byte
// model, media file or container can never represent its advertised contents.
const nonemptyFormats = new Set([
  '3dm', '3dmx', 'blend', 'c4d', 'step', 'stp', 'iges', 'igs', 'glb', 'gltf', 'obj', 'stl', 'fbx', 'dwg', 'dxf', '3mf', 'usd', 'usda', 'usdc', 'usdz',
  'png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif', 'svg', 'avif', 'tif', 'tiff', 'psd', 'ico', 'heic', 'exr',
  'mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'weba',
  'pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'ods', 'odt', 'odp', ...streamedArchives, 'exe', 'msi',
]);
function requireContent(absolute, length) {
  if (length === 0 && nonemptyFormats.has(path.extname(absolute).slice(1).toLowerCase())) {
    throw new UnavailableInput('文件为空，无法交付。');
  }
}

const batchCapacityMessage = '本批文件总容量超过 ' + mib(maxPresentedBytes) + ' MiB。请分批调用 present，仅补交缺项。';
function checkPresentationSize(absolute, mediaType, length) {
  const ext = path.extname(absolute).slice(1).toLowerCase();
  const streamed = streamedArchives.has(ext) || ext === 'exe' || /^(?:audio|video)\//.test(mediaType);
  const limit = streamed ? maxPresentedBytes : maxInput;
  if (length > limit) {
    throw new UnavailableInput('文件容量为 ' + length + ' 字节，超过单文件上限 ' + mib(limit) + ' MiB。请分包或减小文件后仅补交缺项。');
  }
}

// Preflight before creating any artifact. The SDK's actual read path repeats
// the same authorization and pins the file again through the entire copy.
async function presentationInputs(request, workspace, scopes, signal) {
  const inputs = request.args.files;
  if (inputs.length === 1) return { files: inputs, unavailableInputs: [] };
  // Match readEntry's cache exactly. Multiple descriptions for one input
  // share one snapshot and cannot be both admitted and unavailable.
  const probes = new Map();
  for (const file of inputs) {
    signal.throwIfAborted();
    if (probes.has(file.path)) continue;
    try {
      const absolute = await presentedPath(file.path, request, workspace, scopes, signal);
      const size = await withPath(absolute, signal, false, async (os, handle, length) => {
        requireContent(absolute, length);
        if (length > maxInput) {
          const mediaType = presentedMediaType(absolute, await os.read(handle, 128));
          checkPresentationSize(absolute, mediaType, length);
        }
        return length;
      });
      probes.set(file.path, { size });
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof UnavailableInput)) throw error;
      probes.set(file.path, { reason: error.message });
    }
  }
  // Keep as many attachments as possible, then preserve the caller's order
  // for the SDK receipt, descriptions and per-input diagnostics.
  let remaining = maxPresentedBytes;
  for (const entry of [...probes.values()].filter(item => !item.reason).sort((a, b) => a.size - b.size)) {
    if (entry.size > remaining) entry.reason = batchCapacityMessage;
    else remaining -= entry.size;
  }
  const files = inputs.filter(file => !probes.get(file.path).reason);
  const unavailableInputs = inputs.filter(file => probes.get(file.path).reason).map(file => file.path);
  const unavailableReasons = unavailableInputs.map(input => probes.get(input).reason);
  if (!files.length) {
    // Preserve the original uniform path rejection used for safe repair.
    if (unavailableReasons.every(reason => reason === unavailableReasons[0])) throw new UnavailableInput(unavailableReasons[0]);
    throw new UnavailableInput(unavailableReasons.map((reason, i) => 'files[' + i + '] ' + reason).join('\n'));
  }
  return { files, unavailableInputs, unavailableReasons };
}

async function execute(request, workspace, scope, productId, signal, deliveryScope, readableScopes) {
  const { name, args, round, callId, supportsImages } = request;
  if (name === 'document_render' && supportsImages !== true) throw new Error('Office render requires an image-capable model route.');
  const events = new Map();
  const outputs = [];
  const resolved = new Map();
  const session = { id: productId, requestHeader: () => undefined, append(type, data) { events.set(type, data); } };
  const agent = { session, options: { provider: 'wallet', model: 'bound-image-route' } };
  const exec = { agent, callId, signal };
  let outputDir;
  let ctx;
  let scratch;
  let remaining = name === 'present' ? maxPresentedBytes : maxOutput;
  let complete = false;
  try {
    const writeArtifact = async (name, size, write) => {
      signal.throwIfAborted();
      if (!validPart(name) || !Number.isSafeInteger(size) || size < 0 || size > remaining) throw new Error('Invalid or oversized output file.');
      outputDir ??= await mkdtemp(path.join(deliveryScope, 'artifact-'));
      const artifactDirectory = path.join(outputDir, randomUUID());
      const file = path.join(artifactDirectory, name);
      await withPath(artifactDirectory, signal, true, () => write(file), true);
      remaining -= size;
      const artifact = { path: file, name, bytes: size };
      outputs.push(artifact);
      return artifact;
    };
    const save = (name, data) => writeArtifact(name, data.length, file => writeFile(file, data, { flag: 'wx', mode: 0o600, signal }));
    const readEntry = async input => {
      if (resolved.has(input)) return resolved.get(input);
      const absolute = name === 'present'
        ? await presentedPath(input, request, workspace, readableScopes, signal)
        : scopedPath(input, workspace, readableScopes);
      let deliveredPath = absolute;
      let data, size, header, previewHash;
      if (name === 'present') {
        const ext = path.extname(absolute).toLowerCase();
        // Probe and copy through the same pinned handle. Large files never
        // enter snapshot/readFile, and all files share one bounded call budget.
        size = await withPath(absolute, signal, false, async (os, handle, length) => {
          requireContent(absolute, length);
          header = await os.read(handle, Math.min(length, 128));
          const mediaType = presentedMediaType(absolute, header);
          checkPresentationSize(absolute, mediaType, length);
          if (length > remaining) throw new UnavailableInput(batchCapacityMessage);
          if ((/^image\/(?:png|jpeg|webp|gif)$/.test(mediaType) && length <= 16 * 1024 * 1024)
            || (['.html', '.htm'].includes(ext) && length <= 2_000_000)) {
            previewHash = createHash('sha256').update(header);
          }
          if (isArtifact(deliveryScope, absolute)) {
            if (previewHash && length > header.length) previewHash.update(await os.read(handle, length - header.length));
            remaining -= length;
          }
          else {
            const output = await writeArtifact(path.basename(absolute), length, async file => {
              const dest = await open(file, 'wx', 0o600);
              try {
                if (header.length) await dest.writeFile(header);
                for (let copied = header.length; copied < length;) {
                  signal.throwIfAborted();
                  const chunk = await os.read(handle, Math.min(length - copied, 1024 * 1024));
                  previewHash?.update(chunk);
                  await dest.writeFile(chunk);
                  copied += chunk.length;
                }
              } finally { await dest.close(); }
            });
            deliveredPath = output.path;
          }
          return length;
        });
      } else {
        data = await snapshot(absolute, maxInput, signal);
        size = data.length;
      }
      const entry = { displayPath: absolute, deliveredPath, data, mediaType: header && presentedMediaType(absolute, header),
        sha256: previewHash?.digest('hex'),
        info: { type: 'file', size, version: randomUUID() } };
      resolved.set(input, entry);
      return entry;
    };
    const fs = boundedFs(readEntry, workspace);
    if (name === 'present') {
      const present = await pinned('dsh-tool-present');
      const handlers = new Map();
      const definitions = registered(present, {
        fs, workingDirectory: fs.workingDirectory, agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 1, lastTurn: round }) },
        on(event, listener) { handlers.set(event, listener); },
      }, { maxFiles });
      const { files: inputs, unavailableInputs, unavailableReasons } = await presentationInputs(request, workspace, readableScopes, signal);
      const value = await definitions.get(name).execute({ files: inputs }, exec);
      signal.throwIfAborted();
      handlers.get('tools/result')(exec, { isError: false });
      const delivery = events.get('deliverables/presented');
      if (!delivery || delivery.callId !== callId || delivery.turn !== round || delivery.files !== value.files
        || value.files.length !== inputs.length) {
        throw new Error('The official deliverable tool did not emit a matching receipt.');
      }
      const files = [];
      let htmlBudget = 600 * 1024;
      for (const [index, file] of value.files.entries()) {
        const input = inputs[index];
        const entry = resolved.get(input.path);
        if (!entry || file.path !== entry.deliveredPath || file.description !== input.description) {
          throw new Error('The official deliverable receipt does not match the selected source.');
        }
        const extension = path.extname(entry.deliveredPath).toLowerCase();
        const embeddedImageCount = entry.info.size > 0 && path.extname(entry.deliveredPath).toLowerCase() === '.docx'
          ? await embeddedDocxImages(await snapshot(entry.deliveredPath, maxInput, signal)) : undefined;
        let htmlSource;
        if (['.html', '.htm'].includes(extension) && entry.info.size > 0 && entry.info.size <= 150 * 1024) {
          const bytes = await snapshot(entry.deliveredPath, 150 * 1024, signal);
          try {
            const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            const encodedBytes = Buffer.byteLength(JSON.stringify(source));
            if (encodedBytes <= htmlBudget) { htmlSource = source; htmlBudget -= encodedBytes; }
          } catch { /* A binary or invalid UTF-8 file receives no text preview. */ }
        }
        files.push({ ...file, name: path.basename(entry.displayPath), sourcePath: entry.displayPath,
          bytes: entry.info.size, mediaType: entry.mediaType,
          ...(entry.sha256 && { sha256: entry.sha256 }),
          ...(embeddedImageCount === undefined ? {} : { embeddedImageCount }),
          ...(htmlSource === undefined ? {} : { htmlSource }) });
      }
      signal.throwIfAborted();
      complete = true;
      return { turn: value.turn, files, delivery: { type: 'deliverables/presented', data: delivery },
        ...(unavailableInputs.length && { partial: true, unavailableInputs, unavailableReasons }) };
    }

    const runtime = await officeRuntime();
    if (name === 'document_render' && !runtime.nativePreview) throw new Error('The pinned Office preview engine is unavailable.');
    scratch = await mkdtemp(path.join(scope, 'engine-'));
    ctx = new runtime.Context();
    await ctx.plugin(runtime.kit.OfficeKit, { outputDirectory: scratch, maxConcurrentConversions: 1, maxReaders: 2,
      maxInputBytes: maxInput, maxSourceBytes: maxInput, maxOutputBytes: maxOutput, maxOutputStoreBytes: maxOutput,
      maxCachedEntries: 1, maxCachedBytes: maxOutput, maxBackgroundConversions: 0, maxQueuedJobs: 2,
      maxArchiveEntries: 4_000, maxUncompressedBytes: 96 * 1024 * 1024, timeoutMs: 40_000 });
    const attachments = {
      imageLimits: renderLimits,
      async saveImages(images) {
        const refs = [];
        for (const { data, name } of images) {
          const width = Buffer.from(data).readUInt32BE(16);
          const height = Buffer.from(data).readUInt32BE(20);
          const file = await save(name, data);
          const attachmentId = randomUUID();
          Object.assign(file, { mediaType: 'image/png', attachmentId, sha256: createHash('sha256').update(data).digest('hex') });
          refs.push({ attachmentId, mediaType: 'image/png', bytes: data.length, width, height });
        }
        return refs;
      },
      isAttachmentError: () => false,
    };
    const services = { officeKit: ctx.get('officeKit'), attachments, llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } };
    const definition = registered(runtime.office, { fs, workingDirectory: fs.workingDirectory,
      get: key => services[key], on() {} }, officeConfig).get(name);
    const value = await withPath(scratch, signal, true, () => definition.execute(args, exec)).catch(error => {
      // Omitting pages/sheet asks the engine for all pages. Give the caller
      // an explicit selection strategy without replaying a tool or dropping pages.
      if (name === 'document_render' && error.code === 'OFFICE_OUTPUT_TOO_LARGE'
        && /\bmax(?:Pages|Images)\b/.test(error.cause?.message ?? error.message)) {
        const hint = /\.(?:xlsx?|ods)$/i.test(args.input)
          ? `每次最多预览 ${maxImages} 张工作表。请用 sheet 指定工作表名称，可用 range 选择单元格区域。` : pageBatchHint;
        throw Object.assign(new Error(hint, { cause: error }), { code: error.code });
      }
      throw error;
    });
    if (value.file) {
      if (!inside(scratch, value.file)) throw pathUnavailable();
      const data = await snapshot(value.file, maxOutput, signal);
      if (data.length !== value.bytes) throw new Error('The Office output changed before publication.');
      const artifact = await save(path.basename(value.file), data);
      if (path.extname(value.file).toLowerCase() === '.docx') {
        const count = await embeddedDocxImages(data);
        if (count !== undefined) artifact.embeddedImageCount = count;
      }
      value.file = artifact.path;
    }
    signal.throwIfAborted();
    complete = true;
    return { ...value, ...(name === 'document_render' ? { sourceInput: args.input, imageCount: value.images.length } : {}), files: outputs };
  } finally {
    try {
      await ctx?.fiber.dispose();
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true });
      if (outputDir && !complete) await rm(outputDir, { recursive: true, force: true });
    }
  }
}

/** The native dispatcher supplies the approved root and the conversation-owned state directory. */
export async function handleOfficeProduct(request, { signal: hostSignal, directory, conversationKey, delivery = directory, priorDeliveries = [] }) {
  // The SDK owns the foreground command deadline (default 45s, capped at 10min).
  // Leave time for a deliberately longer CAD/media command to finish and drain.
  const deadline = AbortSignal.timeout(request.operation === 'product_office_execute' && ['run_command', 'job_output'].includes(request.name) ? 615_000 : 55_000);
  const signal = hostSignal ? AbortSignal.any([hostSignal, deadline]) : deadline;
  signal.throwIfAborted();
  if (request.operation === 'product_office_catalog') {
    if (!isWin64()) return { tools: [] };
    if (!/^[0-9a-f]{64}$/u.test(request.accountId ?? '')) throw new Error('Office requires a Native account binding.');
    const root = absoluteLocal(request.root).absolute;
    return withPath(root, signal, true, () => catalog({ ...request, root }));
  }
  if (request.operation !== 'product_office_execute' || !isWin64()) throw new Error('Office product tools are unavailable.');
  if (!/^[0-9a-f]{64}$/u.test(request.accountId ?? '')) throw new Error('Office requires a Native account binding.');
  if (!['read-only', 'workspace-write', 'danger-full-access'].includes(request.sandboxMode)) throw new Error('Invalid Native file policy.');
  request = { ...request, name: aliases[request.name] ?? request.name };
  request.args = validateCall(request);
  if (request.sandboxMode === 'read-only' && !readonly.has(request.name)) throw new Error('Native file policy is read-only.');
  if (!/^[0-9a-f]{64}$/u.test(conversationKey ?? '')) throw new Error('Office requires a bound conversation scope.');
  conversationKey = createHash('sha256').update(JSON.stringify(['drawer-native-authoring', request.accountId, conversationKey])).digest('hex');
  const workspace = absoluteLocal(request.root).absolute;
  const privateDirectory = absoluteLocal(directory).absolute;
  if (!/^[0-9a-f]{64}$/u.test(conversationKey) || path.relative(workspace, privateDirectory) === ''
    || inside(workspace, privateDirectory) || inside(privateDirectory, workspace)) throw pathUnavailable();
  const scope = path.join(privateDirectory, conversationKey);
  const deliveryScope = path.join(absoluteLocal(delivery).absolute, conversationKey);
  const readableScopes = [scope, deliveryScope, ...priorDeliveries.map(dir => path.join(absoluteLocal(dir).absolute, conversationKey))];
  // A waiting job_output must not consume the last slot needed to stop that job.
  if (running >= 2 && !['job_kill', 'job_list'].includes(request.name)) throw new Error('The Office tools are busy.');
  running++;
  try {
    const run = async () => {
      if (!authoringNames.includes(request.name)) return execute(request, workspace, scope, conversationKey, signal, deliveryScope, readableScopes);
      if (commandNames.includes(request.name)) return executeAuthoringCommand(nativeAuthoring, request, conversationKey, workspace, signal);
      const authoring = await nativeAuthoring({ root: workspace, sandboxMode: request.sandboxMode, primaryRuntime: request.primaryRuntime });
      try { return await authoring.execute(request.name, request.args, { callId: request.callId, signal }); }
      finally { await authoring.dispose(); }
    };
    return await withPath(workspace, signal, true, () => withPath(scope, signal, true, () =>
      deliveryScope === scope ? run() : withPath(deliveryScope, signal, true, run, true), true));
  } finally { running--; }
}

// Private native preview transport. Its stdin is the authorized, bounded
// snapshot, so the converter never receives the renderer's source pathname.
async function previewOfficeFromStdin(extension) {
  const signal = AbortSignal.timeout(42_000);
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    signal.throwIfAborted();
    size += chunk.length;
    if (size > maxInput) throw new Error('Office preview input exceeds its byte limit.');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  const signature = extension === 'docx' || extension === 'pptx' ? '504b0304' : 'd0cf11e0a1b11ae1';
  if (!bytes.subarray(0, signature.length / 2).equals(Buffer.from(signature, 'hex'))) throw new Error('Invalid Office preview input.');
  const { kit, Context } = await officeRuntime();
  const scratch = await mkdtemp(path.join(tmpdir(), 'dsh-chat-preview-'));
  const ctx = new Context();
  try {
    await ctx.plugin(kit.OfficeKit, {
      outputDirectory: scratch, maxInputBytes: maxInput, maxSourceBytes: maxInput, maxOutputBytes: maxOutput,
      maxConcurrentConversions: 1, maxBackgroundConversions: 0, maxArchiveEntries: 4_000,
      maxUncompressedBytes: 96 * 1024 * 1024, timeoutMs: 35_000,
    });
    const { pdf } = await ctx.get('officeKit').convert({
      extension, priority: 'foreground',
      source: { key: 'native-preview', version: 'snapshot', bytes: size,
        read: async readSignal => {
          readSignal.throwIfAborted();
          return { bytes, version: 'snapshot' };
        } },
    }, signal);
    signal.throwIfAborted();
    if (pdf.byteLength > maxOutput) throw new Error('Office preview output exceeds its byte limit.');
    return pdf;
  } finally {
    try { await ctx.fiber.dispose(); } finally { await rm(scratch, { recursive: true, force: true }); }
  }
}

if (import.meta.main) {
  // stdout is binary PDF. Keep any dependency diagnostics on stderr.
  console.log = (...args) => console.error(...args);
  try {
    const extension = /^--chat-preview-(docx?|pptx?)$/u.exec(process.argv[2])?.[1];
    if (!isWin64() || process.argv.length !== 3 || !extension) {
      throw new Error('Unknown Office preview invocation.');
    }
    const pdf = await previewOfficeFromStdin(extension);
    await new Promise((resolve, reject) => process.stdout.write(pdf, error => error ? reject(error) : resolve()));
  } catch (error) {
    console.error(error?.message || 'Office preview failed.');
    process.exitCode = 1;
  }
}
