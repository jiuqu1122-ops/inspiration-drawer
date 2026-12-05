import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { win32 as path } from 'node:path';
import { promisify } from 'node:util';

const requireHost = createRequire(import.meta.url);
const version = '0.2.3-alpha.2';
const maxInput = 16 * 1024 * 1024;
const maxOutput = 24 * 1024 * 1024;
const maxImages = 4;
const maxImageBytes = 4 * 1024 * 1024;
const maxFiles = 4;
const maxExecutableBytes = 512 * 1024 * 1024;
const tools = ['present', 'office_convert', 'office_recalculate', 'office_render'];
const packages = Object.freeze({
  'dsh-tool-present': [version, () => requireHost('@deepseek-ai/dsh-tool-present/package.json'), () => import('@deepseek-ai/dsh-tool-present')],
  'dsh-deliverable-file-references': [version, () => requireHost('@deepseek-ai/dsh-deliverable-file-references/package.json'),
    () => import('@deepseek-ai/dsh-deliverable-file-references')],
  'dsh-tool-office': [version, () => requireHost('@deepseek-ai/dsh-tool-office/package.json'), () => import('@deepseek-ai/dsh-tool-office')],
  'dsh-office-kit': [version, () => requireHost('@deepseek-ai/dsh-office-kit/package.json'), () => import('@deepseek-ai/dsh-office-kit')],
  'libreoffice-kit': ['0.2.3', () => requireHost('@deepseek-ai/libreoffice-kit/package.json'), () => import('@deepseek-ai/libreoffice-kit')],
  cordis: ['4.2.0-alpha.1', () => requireHost('@deepseek-ai/cordis/package.json'), () => import('@deepseek-ai/cordis')],
  koffi: ['3.1.1', () => JSON.parse(readFileSync(path.join(path.dirname(requireHost.resolve('koffi')), 'package.json'), 'utf8')),
    () => import('koffi')],
});
const deliverableExtensions = new Set(['.doc', '.docx', '.odt', '.xls', '.xlsx', '.ods', '.ppt', '.pptx', '.odp',
  '.exe', '.pdf', '.txt', '.csv', '.md', '.png', '.jpg', '.jpeg', '.webp']);
const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/iu;
let bindings;
let running = 0;

const validPart = part => part.length > 0 && part.length <= 255 && part.isWellFormed()
  && !/[\\/:*?"<>|\u0000-\u001f\u007f]/u.test(part) && !/[. ]$/u.test(part) && !deviceName.test(part);
const pathUnavailable = () => new Error('Office requires a regular file inside the bound project or this conversation’s deliverables.');
const isWin64 = () => process.platform === 'win32' && process.arch === 'x64';

function absoluteLocal(value) {
  if (typeof value !== 'string' || value.length > 2_048) throw pathUnavailable();
  const input = (/^\\\\\?\\[a-z]:\\/iu.test(value) ? value.slice(4) : value).replaceAll('/', '\\');
  const drive = input.slice(0, 3);
  if (!/^[a-z]:\\$/iu.test(drive)) throw pathUnavailable();
  const rest = input.slice(3).replace(/\\$/u, '');
  const parts = rest ? rest.split('\\') : [];
  if (parts.length > 48 || !parts.every(validPart)) throw pathUnavailable();
  return { drive, parts, absolute: path.join(drive, ...parts) };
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
  if (/^[a-z]:[\\/]/iu.test(input)) {
    const { absolute } = absoluteLocal(input);
    if (!inside(workspace, absolute) && !artifacts.some(scope => isArtifact(scope, absolute))) throw pathUnavailable();
    return absolute;
  }
  const parts = input.split(/[\\/]/u);
  if (parts.length > 32 || !parts.every(validPart)) throw pathUnavailable();
  return path.join(workspace, ...parts);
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
      if (![2, 3, 6].includes(await driveType(drive))) throw pathUnavailable();
      const expected = `\\\\?\\${drive}`;
      const handle = await create(expected, 0x80000000, 3, null, 3, 0x02200000, 0);
      if (handle === -1 || handle === -1n) throw pathUnavailable();
      try {
        const out = Buffer.alloc(64);
        const length = await finalPath(handle, out, out.length / 2, 0);
        if (!length || length >= out.length / 2 || out.toString('utf16le', 0, length * 2).toUpperCase() !== expected.toUpperCase()) {
          throw pathUnavailable();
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
      if (status !== 0) throw pathUnavailable();
      return out[0];
    },
    async inspect(handle, directory) {
      const data = Buffer.alloc(52); // BY_HANDLE_FILE_INFORMATION
      if (await fileType(handle) !== 1 || !await info(handle, data)) throw pathUnavailable();
      const flags = data.readUInt32LE(0);
      if ((flags & (0x400 | 0x40)) || Boolean(flags & 0x10) !== directory || (!directory && data.readUInt32LE(40) !== 1)) {
        throw pathUnavailable();
      }
      return data.readUInt32LE(32) * 2 ** 32 + data.readUInt32LE(36);
    },
    async read(handle, length) {
      const data = Buffer.alloc(length);
      const count = [0];
      if (!await read(handle, data, length, count, null) || count[0] !== length) throw pathUnavailable();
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

async function snapshot(absolute, maximum, signal) {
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
    pinned('libreoffice-kit'), pinned('dsh-office-kit'), pinned('dsh-tool-office'), pinned('cordis'),
  ]);
  // This deployment ships and tests the pinned native Win64 engine. Avoid silent fallback to another converter.
  if (requireHost('@deepseek-ai/libreoffice-kit-win32-x64/package.json').version !== '0.2.3') {
    throw new Error('The pinned Windows Office engine is unavailable.');
  }
  const runtime = await discoverRuntime();
  if (runtime.backend !== 'native' || runtime.version !== '0.2.3') throw new Error('The pinned Windows Office engine is unavailable.');
  return { kit, office, Context, nativePreview: runtime.nativePreview };
}

function registered(plugin, context, config) {
  const definitions = new Map();
  plugin.apply({ ...context, tools: { register: tool => definitions.set(tool.name, tool) } }, config);
  return definitions;
}

const renderLimits = { maxImagesPerMessage: maxImages, maxImagePixels: 4_000_000, maxImageDimension: 2_500,
  maxImageBytes, maxMessageImageBytes: 10 * 1024 * 1024 };
const officeConfig = { activationSkills: ['office'], maxImages, maxImagePixels: renderLimits.maxImagePixels,
  maxImageDimension: renderLimits.maxImageDimension, maxImageBytes: renderLimits.maxMessageImageBytes };

async function catalog(supportsImages) {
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
      if (name !== 'office_render' || (supportsImages && runtime.nativePreview)) definitions.set(name, tool);
    }
  }
  return { tools: [...definitions.values()].map(({ name, description, parameters }) => ({ name, description, parameters })),
    promptSection };
}

function validText(value, limit) {
  return typeof value === 'string' && value.isWellFormed() && Buffer.byteLength(value) <= limit
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validateCall(request) {
  const { name, args, callId, round } = request;
  if (!tools.includes(name) || !validText(callId, 300) || !callId.trim() || !Number.isSafeInteger(round) || round < 1) {
    throw new Error('Office requires a known tool and a bound call in an open turn.');
  }
  if (!args || typeof args !== 'object' || Array.isArray(args) || Buffer.byteLength(JSON.stringify(args)) > 12_000) {
    throw new Error('Invalid Office arguments.');
  }
  if (name === 'present') {
    if (Object.keys(args).length !== 1 || !Array.isArray(args.files) || !args.files.length || args.files.length > maxFiles
      || args.files.some(file => !file || !Object.keys(file).every(key => key === 'path' || key === 'description')
        || !validText(file.path, 1_024) || (file.description !== undefined && !validText(file.description, 500)))) {
      throw new Error('Invalid deliverable file list.');
    }
  } else if (!validText(args.input, 1_024) || (args.pages !== undefined && (!Array.isArray(args.pages) || args.pages.length > maxImages))
    || (args.sheet !== undefined && !validText(args.sheet, 255)) || (args.range !== undefined && !validText(args.range, 32))) {
    throw new Error('Invalid or oversized Office selection.');
  }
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

async function execute(request, workspace, scope, productId, signal, deliveryScope, readableScopes) {
  const { name, args, round, callId, supportsImages } = request;
  if (name === 'office_render' && supportsImages !== true) throw new Error('Office render requires an image-capable model route.');
  const events = new Map();
  const outputs = [];
  const resolved = new Map();
  const session = { id: productId, requestHeader: () => undefined, append(type, data) { events.set(type, data); } };
  const agent = { session, options: { provider: 'wallet', model: 'bound-image-route' } };
  const exec = { agent, callId, signal };
  let outputDir;
  let ctx;
  let scratch;
  let remaining = name === 'present' && args.files.some(file => path.extname(file.path).toLowerCase() === '.exe')
    ? maxExecutableBytes : maxOutput;
  let complete = false;
  try {
    const writeArtifact = async (name, size, write) => {
      signal.throwIfAborted();
      if (!validPart(name) || !size || size > remaining) throw new Error('Invalid or oversized output file.');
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
      const absolute = scopedPath(input, workspace, readableScopes);
      let deliveredPath = absolute;
      let data, size;
      if (name === 'present') {
        const ext = path.extname(absolute).toLowerCase();
        // Keep the scoped source handle locked throughout the copy. EXEs can be much larger than Office inputs.
        size = await withPath(absolute, signal, false, async (os, handle, length) => {
          if (!deliverableExtensions.has(ext)) throw new Error('当前不支持将此类型作为聊天文件交付。');
          const limit = Math.min(remaining, ext === '.exe' ? maxExecutableBytes : maxInput);
          if (!length || length > limit) throw new Error('文件为空或超过本次文件卡容量限制。');
          if (isArtifact(deliveryScope, absolute)) remaining -= length;
          else {
            const output = await writeArtifact(path.basename(absolute), length, async file => {
              const dest = await open(file, 'wx', 0o600);
              try {
                for (let copied = 0; copied < length;) {
                  signal.throwIfAborted();
                  const chunk = await os.read(handle, Math.min(length - copied, 1024 * 1024));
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
      const entry = { displayPath: absolute, deliveredPath, data, info: { type: 'file', size, version: randomUUID() } };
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
      const value = await definitions.get(name).execute(args, exec);
      signal.throwIfAborted();
      handlers.get('tools/result')(exec, { isError: false });
      const delivery = events.get('deliverables/presented');
      if (!delivery || delivery.callId !== callId || delivery.turn !== round || delivery.files !== value.files) {
        throw new Error('The official deliverable tool did not emit a matching receipt.');
      }
      complete = true;
      const files = value.files.map((file, index) => {
        const entry = resolved.get(args.files[index].path);
        return { ...file, name: path.basename(entry.displayPath), bytes: entry.info.size };
      });
      return { turn: value.turn, files, delivery: { type: 'deliverables/presented', data: delivery } };
    }

    const runtime = await officeRuntime();
    if (name === 'office_render' && !runtime.nativePreview) throw new Error('The pinned Office preview engine is unavailable.');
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
          Object.assign(file, { mediaType: 'image/png', attachmentId });
          refs.push({ attachmentId, mediaType: 'image/png', bytes: data.length, width, height });
        }
        return refs;
      },
      isAttachmentError: () => false,
    };
    const services = { officeKit: ctx.get('officeKit'), attachments, llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } };
    const definition = registered(runtime.office, { fs, workingDirectory: fs.workingDirectory,
      get: key => services[key], on() {} }, officeConfig).get(name);
    const value = await withPath(scratch, signal, true, () => definition.execute(args, exec));
    if (value.file) {
      if (!inside(scratch, value.file)) throw pathUnavailable();
      const data = await snapshot(value.file, maxOutput, signal);
      if (data.length !== value.bytes) throw new Error('The Office output changed before publication.');
      value.file = (await save(path.basename(value.file), data)).path;
    }
    signal.throwIfAborted();
    complete = true;
    return { ...value, files: outputs };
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
  const deadline = AbortSignal.timeout(55_000);
  const signal = hostSignal ? AbortSignal.any([hostSignal, deadline]) : deadline;
  signal.throwIfAborted();
  if (request.operation === 'product_office_catalog') {
    if (!isWin64()) return { tools: [] };
    return withPath(absoluteLocal(request.root).absolute, signal, true, () => catalog(request.supportsImages === true));
  }
  if (request.operation !== 'product_office_execute' || !isWin64()) throw new Error('Office product tools are unavailable.');
  validateCall(request);
  const workspace = absoluteLocal(request.root).absolute;
  const privateDirectory = absoluteLocal(directory).absolute;
  if (!/^[0-9a-f]{64}$/u.test(conversationKey) || path.relative(workspace, privateDirectory) === ''
    || inside(workspace, privateDirectory) || inside(privateDirectory, workspace)) throw pathUnavailable();
  const scope = path.join(privateDirectory, conversationKey);
  const deliveryScope = path.join(absoluteLocal(delivery).absolute, conversationKey);
  const readableScopes = [scope, deliveryScope, ...priorDeliveries.map(dir => path.join(absoluteLocal(dir).absolute, conversationKey))];
  if (running >= 2) throw new Error('The Office tools are busy.');
  running++;
  try {
    const run = () => execute(request, workspace, scope, conversationKey, signal, deliveryScope, readableScopes);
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
