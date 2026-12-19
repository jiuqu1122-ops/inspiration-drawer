import { keyshotEntry } from './keyshot.mjs';

// Only add a single named entry. Unlike the settings editor, chat never
// receives the previous configuration or a way to replace another entry.
export async function newMcpConnection(args, runtime) {
  if (!args || typeof args.name !== 'string' || !/^[\w-]{1,32}$/.test(args.name)
    || ['__proto__', 'prototype', 'constructor'].includes(args.name)
    || Object.keys(args).some(key => !['name', 'preset', 'url', 'command', 'args'].includes(key))) throw new Error('无效的 MCP 连接参数。');
  const { name, preset, url, command } = args;
  if ([preset, url, command].filter(value => value !== undefined).length !== 1
    || (args.args !== undefined && !command)) throw new Error('请选择一个 MCP 预置、网址或启动程序。');
  if (preset) {
    if (preset !== name) throw new Error('预置服务名称不匹配。');
    if (preset === 'figma') return { transport: 'streamable-http', url: 'http://127.0.0.1:3845/mcp' };
    if (preset === 'keyshot') {
      const entry = await keyshotEntry(runtime);
      if (!entry) throw new Error('当前安装包没有预置 KeyShot MCP。');
      return entry;
    }
    throw new Error('不支持此 MCP 预置。');
  }
  if (typeof url === 'string' && URL.canParse(url)) {
    const endpoint = new URL(url);
    if (['https:', 'http:'].includes(endpoint.protocol) && !endpoint.username && !endpoint.password
      && !endpoint.search && !endpoint.hash) return { transport: 'streamable-http', url: endpoint.href };
    throw new Error('请输入不含凭据、查询参数或片段的 MCP 地址。');
  }
  if (typeof command !== 'string' || !command.trim() || /[\0\r\n]|\.(zip|whl|tgz|gz)$/i.test(command.trim())
    || !Array.isArray(args.args ?? []) || args.args?.some(value => typeof value !== 'string' || value.includes('\0'))) {
    throw new Error('请传入已安装的本机程序，并分别提供启动参数。');
  }
  return { transport: 'stdio', command: command.trim(), args: args.args ?? [] };
}
