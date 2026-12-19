export type Entry = Record<string, unknown> & { transport: 'stdio' | 'streamable-http'; enabled?: boolean; command?: string; url?: string; cwd?: string; args?: string[] };
export type Servers = Record<string, Entry>;
export type Draft = { name: string; original?: Entry; entry: Entry; fields: [string, string][] };

export const figmaUrl = 'http://127.0.0.1:3845/mcp';
export function newServer(kind: Entry['transport'] | 'figma' | 'keyshot', name = ''): Draft {
  if (kind === 'figma') return { name: 'figma', entry: { transport: 'streamable-http', url: figmaUrl }, fields: [] };
  if (kind === 'keyshot') return { name: 'keyshot', entry: { transport: 'stdio' }, fields: [] };
  return { name, entry: { transport: kind }, fields: [] };
}
export function editServer(name: string, entry: Entry): Draft {
  const values = entry.transport === 'stdio' ? entry.env : entry.headers;
  return { name, original: entry, entry, fields: Object.entries(values ?? {}) };
}

export function formEntry({ entry, fields }: Draft): Entry {
  const { transport, command, url, cwd, args, headers: _headers, env: _env, ...extras } = entry;
  const local = transport === 'stdio';
  const seen = new Set<string>();
  const pairs = fields.map(([key, value]) => {
    key = key.trim();
    if (!key || /[\r\n=\0]/.test(key) || (!local && (/[\s:]/.test(key) || /[\r\n]/.test(value)))) {
      throw new Error(local ? '请填写有效的环境变量名。' : '请检查请求头名称和值。');
    }
    if (seen.has(key.toLowerCase())) throw new Error('设置项名称不能重复。');
    seen.add(key.toLowerCase());
    return [key, value];
  });
  const options = pairs.length ? { [local ? 'env' : 'headers']: Object.fromEntries(pairs) } : {};
  if (local) {
    const executable = command?.trim().replace(/^"(.+)"$/, '$1');
    if (!executable) throw new Error('请选择程序或输入启动命令。');
    if (/\.(zip|whl|tgz|gz)$/i.test(executable)) throw new Error('安装包不能直接运行，请先安装，再选择安装后的程序。');
    return { ...extras, transport, command: executable, args: args ?? [], ...(cwd?.trim() && { cwd: cwd.trim() }), ...options };
  }
  let endpoint: URL;
  try { endpoint = new URL(url?.trim() ?? ''); } catch { throw new Error('请输入有效的 HTTP 地址。'); }
  if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('请输入不含账号密码的 HTTP 地址。');
  return { ...extras, transport, url: endpoint.href, ...options };
}
