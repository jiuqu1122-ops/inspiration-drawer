// Shared by the renderer and native host. Only normalize the argument shape.
// Neither path resolution nor permission checks belong here.
export const maxPresentFiles = 8;
const encoder = new TextEncoder();
const pathKeys = new Set(['path', 'file_path', 'filePath']);

function invalid(detail) {
  return new Error('本次未交付文件。' + detail
    + ' 请核对本轮成功写入或读取的文件路径，仅重试 present，格式为 {"files":[{"path":"实际文件路径"}]}。'
    + '不要猜测路径或重新生成文件。');
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function validText(value, limit) {
  if (typeof value !== 'string' || value.length > limit || /[\uD800-\uDFFF]/u.test(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return encoder.encode(value).length <= limit;
}

function normalizeFile(value, index) {
  const item = 'files[' + index + ']';
  const file = typeof value === 'string' ? { path: value } : value;
  if (!record(file)) throw invalid(item + ' 必须是包含 path 的文件对象。');
  const keys = Object.keys(file);
  const paths = keys.filter(key => pathKeys.has(key));
  if (paths.length > 1) throw invalid(item + ' 有多个路径字段，请只保留一个 path。');
  if (!paths.length) throw invalid(item + '.path 缺失。description 只能用于说明文件，不能代替路径。');
  if (keys.some(key => key !== paths[0] && key !== 'description')) {
    throw invalid(item + ' 仅接受 path 和可选的 description。');
  }
  const path = file[paths[0]];
  if (!validText(path, 1024) || !path.trim()) {
    throw invalid(item + '.path 必须是非空路径，不能包含控制字符，最长为 1024 个 UTF-8 字节。');
  }
  const description = keys.includes('description') ? file.description : undefined;
  if (description == null) return { path };
  if (!validText(description, 500)) {
    throw invalid(item + '.description 仅接受不含控制字符且不超过 500 个 UTF-8 字节的文字，也可省略。');
  }
  return { path, description };
}

export function normalizePresentArgs(args) {
  if (!record(args)) throw invalid('present 需要包含 files 的对象。');
  const keys = Object.keys(args);
  const wrapped = keys.includes('files');
  if (wrapped && keys.length !== 1) throw invalid('有 files 时不能同时指定其他顶层字段。');
  const input = wrapped ? args.files : args;
  const files = Array.isArray(input) ? input : [input];
  if (!files.length) throw invalid('files 不能为空。');
  if (files.length > maxPresentFiles) {
    throw new Error('本次未交付文件。present 每次最多接收 ' + maxPresentFiles + ' 个文件，请将尚未交付的文件分批提交。');
  }
  return { files: Array.from(files, normalizeFile) };
}
