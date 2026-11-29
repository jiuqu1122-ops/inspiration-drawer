// Closed contract: there is no working directory, command, installer, executable attachment or caller-supplied launcher.
const SOURCE_LIMIT = 256 * 1024;
const FILE_LIMIT = 64 * 1024;
const DATA_COUNT = 8;
const TOTAL_LIMIT = 512 * 1024;
const USAGE_LIMIT = 4000;
const NAME_LIMIT = 80;

export const WINDOWS_SCRIPT_FILE_TOOL = {
  type: 'function' as const, function: {
    name: 'create_file',
    description: '创建真实可下载的 Windows 脚本工具包 ZIP；不会在聊天、项目或终端执行。按用户任务编写完整可读源码，使用 Python 3 标准库或 Node.js 内置模块；禁止自安装、启动 shell 安装器、收费 API、读取密钥、提权或后台执行。无法在这些条件下完成时请说明限制，不换付费工具。入口、README.txt、双击 run.cmd 由应用定名并放在同一层。只有成功的文件回执才可提示用户另存、全部解压、审阅后自行启动。不要让用户复制代码或伪造链接。',
    parameters: { type: 'object', additionalProperties: false, required: ['fileName', 'format', 'scriptPackage'], properties: {
      fileName: { type: 'string', maxLength: NAME_LIMIT, description: '一个以 .zip 结尾的文件名，例如「表格汇总.zip」，不是路径。' },
      format: { type: 'string', enum: ['zip'] },
      scriptPackage: { type: 'object', additionalProperties: false, required: ['runtime', 'source', 'usage'], properties: {
        runtime: { type: 'string', enum: ['python', 'node'], description: 'python 对应 main.py，node 对应 CommonJS main.cjs；不支持直接提供 .cmd/.ps1。' },
        source: { type: 'string', minLength: 1, maxLength: SOURCE_LIMIT, description: '完整 UTF-8 明文程序，不带 Markdown 围栏。采用标准库；运行时如需输入，应提示用户输入或读取同目录数据，而不是依赖启动参数。' },
        usage: { type: 'string', minLength: 1, maxLength: USAGE_LIMIT, description: 'README 的任务说明：实际用途、所需版本、输入/输出文件、公开网络访问（如有）和失败条件。不要提供安装/收费/终端托管步骤。' },
        dataFiles: { type: 'array', maxItems: DATA_COUNT, description: '可选的输入示例或配置，只允许同目录的 .csv/.json/.txt。不是项目路径，不要提交入口、README 或启动器。', items: {
          type: 'object', additionalProperties: false, required: ['name', 'content'], properties: {
            name: { type: 'string', maxLength: NAME_LIMIT }, content: { type: 'string', maxLength: FILE_LIMIT },
          },
        } },
      } },
    } },
  },
};

export type ScriptRuntime = 'python' | 'node';
export type WindowsScriptKit = { name: string; runtime: ScriptRuntime; source: string; usage: string; dataFiles: { name: string; content: string }[] };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function closed(value: unknown, keys: string[]): Record<string, unknown> {
  if (!record(value) || Object.keys(value).some(k => !keys.includes(k))) {
    throw new Error('工具包包含不支持的字段：不能指定命令、启动器、路径、安装或自动执行。');
  }
  return value;
}
const encoder = new TextEncoder();
const bytes = (s: string) => encoder.encode(s).byteLength;
const unsafeControl = /[\p{Cc}]/u;
function text(value: unknown, limit: number, field: string, empty = false): string {
  if (typeof value !== 'string' || value.length > limit || bytes(value) > limit || (!empty && !value.trim())
      || unsafeControl.test(value.replace(/[\r\n\t]/g, ''))) throw new Error(`${field}必须是有效且不超限的 UTF-8 明文（最多 ${limit} 字节）。`);
  return value;
}
const device = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
function leafName(v: unknown, extensions: string[]): string {
  // A single stem + suffix, not a sanitized path. Check NFKC too (e.g. Windows device COM¹).
  if (typeof v !== 'string' || v.length > NAME_LIMIT) throw new Error('文件名无效或过长');
  for (const name of [v, v.normalize('NFKC')]) {
    const match = /^([\p{L}\p{N}][\p{L}\p{N} ()（）_-]*)\.([a-z0-9]+)$/iu.exec(name);
    if (!match || match[0] !== name || match[1].endsWith(' ') || device.test(match[1]) || !extensions.includes(match[2].toLowerCase())) {
      throw new Error('文件名只允许单层普通名称和指定扩展名；不接受路径、设备名、双扩展名或命令字符。');
    }
  }
  return v;
}

export function parseWindowsScriptKit(input: unknown): WindowsScriptKit {
  // deliveryPlan is common ledger metadata; it is never a path or archive member.
  const args = closed(input, ['fileName', 'format', 'scriptPackage', 'deliveryPlan']);
  if (args.format !== 'zip') throw new Error('Windows 脚本工具包必须使用 format="zip"');
  const name = leafName(args.fileName, ['zip']);
  const pkg = closed(args.scriptPackage, ['runtime', 'source', 'usage', 'dataFiles']);
  if (pkg.runtime !== 'python' && pkg.runtime !== 'node') throw new Error('仅支持 Python 3 或 Node.js 源码，不支持任意 shell/启动命令。');
  const source = text(pkg.source, SOURCE_LIMIT, '源码');
  if (source.trimStart().startsWith('```')) throw new Error('源码不能包含外层 Markdown 围栏');
  const usage = text(pkg.usage, USAGE_LIMIT, '用法说明');
  const extra = pkg.dataFiles === undefined ? [] : pkg.dataFiles;
  if (!Array.isArray(extra) || extra.length > DATA_COUNT) throw new Error(`最多附带 ${DATA_COUNT} 个输入样例`);
  const names = new Set(['readme.txt', 'package.json', 'package-lock.json', 'requirements.txt']);
  let total = bytes(source) + bytes(usage);
  const dataFiles = extra.map(item => {
    const data = closed(item, ['name', 'content']);
    const name = leafName(data.name, ['csv', 'json', 'txt']);
    const key = name.normalize('NFKC').toLowerCase();
    if (names.has(key)) throw new Error('不能覆盖保留文件或创建大小写/规范化重名的 ZIP 成员');
    names.add(key);
    const content = text(data.content, FILE_LIMIT, '样例文件', true);
    total += bytes(content);
    if (total > TOTAL_LIMIT) throw new Error('工具包明文总量不能超过 512 KiB');
    return { name, content };
  });
  return { name, runtime: pkg.runtime, source, usage, dataFiles };
}
