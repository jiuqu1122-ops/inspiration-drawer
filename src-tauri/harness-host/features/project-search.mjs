// C19: the Rust conversation binding is the only authority for root. `directory`
// belongs to the feature host (profile/state), NOT to this read-only operation.
import { ItemRetainer } from '@deepseek-ai/dsh-output-retention';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const LIMIT = Object.freeze({ entries: 4096, files: 1024, depth: 16, path: 1024, fileBytes: 128 * 1024,
  totalBytes: 4 * 1024 * 1024, matches: 80, listing: 250, resultBytes: 64 * 1024, lineBytes: 512, ms: 5000 });
const excluded = new Set(['node_modules', 'target', 'dist', 'build', 'out', 'coverage', '__pycache__']);
const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/iu;
const modes = ['files', 'text', 'read', 'list'];
class ProjectError extends Error {}
const unsafe = () => new ProjectError('仅允许绑定项目内的普通文件或目录；不跟随链接、重解析点或设备路径。');
const unavailable = () => new ProjectError('无法安全读取该项目项（不存在、无权限、文件已变化或不是普通文件）。');
const missingSearchEngine = () => new ProjectError('请核对搜索运行组件：@deepseek-ai/dsh-tool-fs-search@0.2.3-alpha.2、@deepseek-ai/dsh-util-ripgrep@0.2.3-alpha.2、@vscode/ripgrep@1.18.0 及 @vscode/ripgrep-win32-x64@1.18.0。');
const ignored = part => part.startsWith('.') || excluded.has(part.toLowerCase());
const validPart = part => part && part.length <= 255 && part.isWellFormed() && !/[\\/:*?"<>|\x00-\x1f\x7f]/u.test(part)
  && !/[. ]$/u.test(part) && !reserved.test(part);

function boundRoot(value) {
  if (typeof value !== 'string' || value.length > 4096) throw unsafe();
  // std::fs::canonicalize returns this ONE extended spelling on Windows. Never
  // strip a generic device/UNC prefix, or normalize away '..' before validation.
  const path = (/^\\\\\?\\[a-z]:\\/i.test(value) ? value.slice(4) : value).replaceAll('/', '\\');
  if (!/^[a-z]:\\/i.test(path)) throw unsafe();
  const drive = path.slice(0, 3);
  const rest = path.slice(3).replace(/\\$/, '');
  const parts = rest ? rest.split('\\') : [];
  if (parts.length > 64 || !parts.every(validPart)) throw unsafe();
  return { drive, parts };
}
function relativeParts(path, reading) {
  if (path === undefined || path === '.') { if (reading) throw unsafe(); return []; }
  if (typeof path !== 'string' || path.length > LIMIT.path) throw unsafe();
  const parts = path.split(/[\\/]/u);
  if (parts.length > LIMIT.depth || !parts.every(p => validPart(p) && !ignored(p))) throw unsafe();
  return parts;
}

// The shipped host is Windows x64. The pinned fs-local.listDir materializes
// an entire directory, and its lstat / readByteRange reopen a pathname. Don’t
// re-resolve names after admission, even for metadata. Open each *single* name
// relative to a held directory HANDLE; use that very HANDLE for enumeration
// and bytes. No canonicalize-then-reopen race, arbitrary DLL, shell or profile.
let bindings;
async function loadWindows() {
  const { default: ffi } = await import('koffi').catch(() => { // fs-local's pinned runtime dependency
    throw new ProjectError('请核对本地文件运行组件 koffi@3.1.1 与 @koromix/koffi-win32-x64@3.1.1。');
  });
  const nt = ffi.load('ntdll.dll'), kernel = ffi.load('kernel32.dll');
  const unicode = ffi.struct({ Length: 'uint16_t', MaximumLength: 'uint16_t', Buffer: 'str16' });
  const attrs = ffi.struct({ Length: 'uint32_t', RootDirectory: 'intptr_t', ObjectName: ffi.pointer(unicode),
    Attributes: 'uint32_t', SecurityDescriptor: 'void *', SecurityQualityOfService: 'void *' });
  const openRelative = promisify(nt.func('NtOpenFile', 'int32_t', [ffi.out(ffi.pointer('intptr_t')), 'uint32_t',
    ffi.pointer(attrs), 'void *', 'uint32_t', 'uint32_t']).async);
  const create = promisify(kernel.func('intptr_t CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)').async);
  const driveType = promisify(kernel.func('uint32_t GetDriveTypeW(str16)').async);
  const type = promisify(kernel.func('uint32_t GetFileType(intptr_t)').async);
  const finalPath = promisify(kernel.func('uint32_t GetFinalPathNameByHandleW(intptr_t, void *, uint32_t, uint32_t)').async);
  const info = promisify(kernel.func('int GetFileInformationByHandle(intptr_t, void *)').async);
  const read = promisify(kernel.func('int ReadFile(intptr_t, void *, uint32_t, _Out_ uint32_t *, void *)').async);
  const query = promisify(nt.func('int32_t NtQueryDirectoryFile(intptr_t, intptr_t, void *, void *, void *, void *, uint32_t, int32_t, uint8_t, void *, uint8_t)').async);
  const close = promisify(kernel.func('int CloseHandle(intptr_t)').async);
  const REPARSE = 0x400, DIRECTORY = 0x10;
  return {
    close,
    async drive(path) {
      if (![2, 3, 6].includes(await driveType(path))) throw unsafe(); // removable, fixed, RAM; never mapped network drives
      const h = await create(`\\\\?\\${path}`, 0x80000000, 3, null, 3, 0x02200000, 0); // OPEN_EXISTING, BACKUP_SEMANTICS | OPEN_REPARSE_POINT
      if (h === -1 || h === -1n) throw unavailable();
      try {
        // A drive letter can be an alias. Verify the opened drive handle is the
        // requested local volume root, not a substituted directory or UNC path.
        const out = Buffer.alloc(64), n = await finalPath(h, out, out.length / 2, 0);
        if (!n || n >= out.length / 2 || out.toString('utf16le', 0, 2 * n).toUpperCase() !== `\\\\?\\${path}`.toUpperCase()) throw unsafe();
        return h;
      } catch (error) { await close(h); throw error; }
    },
    async child(parent, name, directory) {
      const bytes = name.length * 2, out = [0];
      const a = { Length: ffi.sizeof(attrs), RootDirectory: parent, ObjectName: { Length: bytes, MaximumLength: bytes, Buffer: name },
        Attributes: 0x1000, SecurityDescriptor: null, SecurityQualityOfService: null }; // OBJ_DONT_REPARSE
      // SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_READ_DATA/LIST_DIRECTORY; share read/write but not delete.
      // FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT | DIRECTORY_FILE/NON_DIRECTORY_FILE.
      if (await openRelative(out, 0x100081, a, Buffer.alloc(16), 3, 0x200020 | (directory ? 1 : 0x40)) !== 0) throw unavailable();
      return out[0];
    },
    async inspect(h, directory) {
      const b = Buffer.alloc(52); // BY_HANDLE_FILE_INFORMATION
      if ((await type(h)) !== 1 || !await info(h, b)) throw unavailable(); // FILE_TYPE_DISK
      const flags = b.readUInt32LE(0);
      if ((flags & (REPARSE | 0x40)) || Boolean(flags & DIRECTORY) !== directory || (!directory && b.readUInt32LE(40) !== 1)) throw unsafe();
      return b.readUInt32LE(32) * 2 ** 32 + b.readUInt32LE(36);
    },
    async *entries(h, signal) {
      const b = Buffer.alloc(1024), ios = Buffer.alloc(16); // FILE_DIRECTORY_INFORMATION, one entry; NTFS names <= 255 UTF-16 units
      let restart = 1;
      for (;;) {
        signal.throwIfAborted();
        const status = await query(h, 0, null, null, ios, b, b.length, 1, 1, null, restart);
        signal.throwIfAborted();
        restart = 0;
        if ((status >>> 0) === 0x80000006 || (status >>> 0) === 0xc000000f) return; // NO_MORE_FILES / NO_SUCH_FILE
        if (status !== 0) throw unavailable();
        const n = b.readUInt32LE(60);
        if (!n || n % 2 || n > 510 || BigInt(64 + n) > ios.readBigUInt64LE(8)) throw unavailable();
        const name = b.toString('utf16le', 64, 64 + n), flags = b.readUInt32LE(56);
        if (name !== '.' && name !== '..') yield { name, directory: Boolean(flags & DIRECTORY), link: Boolean(flags & REPARSE) };
      }
    },
    async bytes(h, length) {
      const b = Buffer.alloc(length), n = [0];
      if (length && (!await read(h, b, length, n, null) || n[0] !== length)) throw unavailable();
      return b;
    },
  };
}

function decode(bytes, partial) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: partial }); }
  catch { /* binary/invalid UTF-8 */ }
  if (text === undefined || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text)) throw new ProjectError('仅支持 UTF-8 文本或代码文件。');
  return text;
}
// The upstream glob/grep tools accept filesystem targets and may spill. Instead
// use their distributed engine on stdin ONLY. One bounded corpus / one rg per
// request, never a process per file. -b returns matching line-start byte offsets;
// max-columns bounds stdout even for dense, minified source. No project path is
// passed to rg and neither project ignores nor RIPGREP_CONFIG_PATH are loaded.
async function matchingOffsets(packagedRg, data, needle, names, signal) {
  signal.throwIfAborted();
  const argv = ['--no-config', '--encoding=none', '--fixed-strings', names ? '--ignore-case' : '--case-sensitive', '--byte-offset',
    '--max-columns=1', '--color=never', '--no-heading', '--no-filename', `--max-count=${LIMIT.matches + 1}`,
    `--regexp=${needle}`, '--', '-'];
  return new Promise((resolve, reject) => {
    let inputError;
    const proc = execFile(packagedRg, argv, { cwd: import.meta.dirname, shell: false, windowsHide: true, signal,
      env: { SystemRoot: process.env.SystemRoot }, encoding: 'utf8', maxBuffer: 16 * 1024 }, (error, stdout) => {
      if (signal.aborted) return reject(signal.reason);
      if (error?.code === 'ENOENT') return reject(missingSearchEngine());
      const offsets = stdout.trimEnd().split('\n').filter(Boolean).map(row => Number(/^(\d{1,9}):/u.exec(row)?.[1]));
      if ((error && error.code !== 1) || (inputError && offsets.length !== LIMIT.matches + 1) ||
          offsets.length > LIMIT.matches + 1 || offsets.some((n, i) => !Number.isSafeInteger(n) || n >= data.length ||
            (i > 0 && n <= offsets[i - 1]) || (n !== 0 && data[n - 1] !== 10))) {
        return reject(new ProjectError('打包的 Harness ripgrep 搜索未完成，请检查搜索运行组件。'));
      }
      resolve(offsets);
    });
    proc.stdin.on('error', e => { inputError = e; }); // early close is expected ONLY at max-count
    proc.stdin.end(data);
  });
}

async function search(request, root, parts, signal) {
  const { mode, query } = request;
  const needle = mode === 'files' ? query.trim().replaceAll('\\', '/') : query;
  const os = await (bindings ??= loadWindows());
  const held = [];
  const stats = { entries: 0, files: 0, bytes: 0, skipped: 0 };
  const retained = new ItemRetainer({ kind: 'head', maxItems: mode === 'list' ? LIMIT.listing : LIMIT.matches });
  let stoppedBy = null, outputBytes = 256; // reserve the JSON envelope and bounded counters
  const sources = [];
  let corpusBytes = 0;
  function collect(path, type, value) {
    const data = Buffer.from(value.replace(/\r\n?/gu, '\n') + '\n');
    if (corpusBytes + data.length > LIMIT.totalBytes + LIMIT.entries) { stoppedBy = 'bytes'; return; }
    sources.push({ path, type, start: corpusBytes, data });
    corpusBytes += data.length;
  }
  function add(hit) {
    outputBytes += Buffer.byteLength(JSON.stringify(hit)) + 1;
    if (outputBytes > LIMIT.resultBytes) stoppedBy = 'output';
    else if (!retained.push(hit).kept) stoppedBy = 'results';
    else return true;
    return false;
  }
  async function findMatches() {
    if (!sources.length) return;
    const data = Buffer.concat(sources.map(x => x.data), corpusBytes);
    const { resolveRgPath, previewLine } = await import('@deepseek-ai/dsh-tool-fs-search').catch(() => { throw missingSearchEngine(); });
    const packagedRg = await resolveRgPath().catch(() => { throw missingSearchEngine(); });
    const offsets = await matchingOffsets(packagedRg, data, needle, mode === 'files', signal);
    let index = 0, cursor = 0, line = 1;
    for (const offset of offsets) {
      while (index + 1 < sources.length && sources[index + 1].start <= offset) { index++; cursor = 0; line = 1; }
      const source = sources[index];
      const hit = { path: source.path, type: source.type };
      if (mode === 'text') {
        const local = offset - source.start;
        for (; cursor < local; cursor++) if (source.data[cursor] === 10) line++;
        const value = source.data.toString('utf8', local, source.data.indexOf(10, local));
        let start = Math.max(0, value.indexOf(needle) - 24);
        if (start && /[\uDC00-\uDFFF]/u.test(value[start])) start--;
        hit.line = line;
        hit.preview = (start ? '…' : '') + previewLine(value.slice(start), LIMIT.lineBytes);
      }
      if (!add(hit)) break;
    }
  }
  async function fileText(h, size) {
    const length = Math.min(size, LIMIT.fileBytes);
    stats.bytes += length; // charge attempted reads too, including binary and short reads
    signal.throwIfAborted();
    return decode(await os.bytes(h, length), size > length);
  }
  async function walk(parent, prefix, depth) {
    for await (const entry of os.entries(parent, signal)) {
      if (stats.entries === LIMIT.entries) { stoppedBy = 'entries'; break; }
      stats.entries++;
      const { name, directory, link } = entry;
      if (!validPart(name) || ignored(name)) continue;
      const path = prefix ? `${prefix}/${name}` : name;
      if (link || path.length > LIMIT.path || depth + 1 > LIMIT.depth) { stats.skipped++; continue; }
      if (!directory) {
        if (stats.files === LIMIT.files) { stoppedBy = 'files'; break; }
        stats.files++;
      }
      let h;
      try {
        h = await os.child(parent, name, directory);
        signal.throwIfAborted();
        const size = await os.inspect(h, directory);
        signal.throwIfAborted();
        const type = directory ? 'directory' : 'file';
        if (mode === 'list') add({ path, type });
        else if (mode === 'files') collect(path, type, needle.includes('/') ? path : name);
        else if (!directory) {
          if (size > LIMIT.fileBytes) { stats.skipped++; continue; }
          if (size + stats.bytes > LIMIT.totalBytes) { stoppedBy = 'bytes'; break; }
          collect(path, type, await fileText(h, size));
        }
        if (directory && mode !== 'list' && !stoppedBy) await walk(h, path, depth + 1);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof ProjectError)) throw error;
        stats.skipped++;
      } finally { if (h !== undefined) await os.close(h); }
      if (stoppedBy) break;
    }
  }
  try {
    signal.throwIfAborted();
    held.push(await os.drive(root.drive));
    await os.inspect(held.at(-1), true);
    const chain = [...root.parts, ...parts];
    let size = 0;
    for (const [i, name] of chain.entries()) {
      signal.throwIfAborted();
      const directory = mode !== 'read' || i !== chain.length - 1;
      held.push(await os.child(held.at(-1), name, directory));
      signal.throwIfAborted();
      size = await os.inspect(held.at(-1), directory);
    }
    const path = parts.join('/'), h = held.at(-1);
    if (mode === 'read') {
      const truncated = size > LIMIT.fileBytes;
      return { path, content: await fileText(h, size), truncated };
    }
    await walk(h, path, parts.length);
    if (mode !== 'list') await findMatches();
    return { matches: retained.finish().items, truncated: stoppedBy !== null, stoppedBy, stats };
  } finally {
    for (const h of held.reverse()) await os.close(h);
  }
}

let active = 0;
export async function handleProjectSearch(request, { directory: _hostStateDirectory, signal: hostSignal }) {
  if (request?.operation !== 'project_search' || !modes.includes(request.mode) ||
      Object.keys(request).some(k => !['id', 'conversationId', 'root', 'operation', 'mode', 'query', 'path'].includes(k))) {
    throw new ProjectError('无效的项目搜索请求。');
  }
  const root = boundRoot(request.root), parts = relativeParts(request.path, request.mode === 'read');
  if (request.mode === 'files' || request.mode === 'text') {
    const q = request.query;
    if (typeof q !== 'string' || q.length > 256 || !q.trim() || !q.isWellFormed() || Buffer.byteLength(q) > 256 || /[\r\n\0]/u.test(q)) {
      throw new ProjectError('请输入单行查找文字（最多 256 UTF-8 字节）。');
    }
  } else if (request.query !== undefined) throw new ProjectError('无效的项目浏览请求。');
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new ProjectError('此版本的安全项目搜索仅支持 Windows x64。');
  if (active >= 2) throw new ProjectError('项目搜索正忙，请稍后再试。');
  if (hostSignal?.aborted) throw new ProjectError('项目搜索已停止。');
  active++;
  const ac = new AbortController();
  const onClose = () => ac.abort(new ProjectError('项目搜索已停止。'));
  hostSignal?.addEventListener('abort', onClose, { once: true });
  // Even a stalled filesystem driver cannot hold up the caller or start an
  // unlimited queue. The underlying operation keeps its slot until its handles
  // are actually closed; no new traversal after the deadline.
  const timer = setTimeout(() => ac.abort(new ProjectError('项目搜索超时，请缩小目录后重试。')), LIMIT.ms);
  const cancelled = new Promise((_, reject) => ac.signal.addEventListener('abort', () => reject(ac.signal.reason), { once: true }));
  try { return await Promise.race([cancelled, search(request, root, parts, ac.signal).finally(() => active--)]); }
  catch (error) { throw error instanceof ProjectError ? error : unavailable(); }
  finally { clearTimeout(timer); hostSignal?.removeEventListener('abort', onClose); }
}
