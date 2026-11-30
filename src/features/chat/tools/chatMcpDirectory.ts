import { isHarnessMcpTool } from './chatHarnessTools';
import type { DshProductToolDefinition } from './dshProductRegistry';

export const MCP_DIRECTORY = 'connected_mcp';
export const MAX_TURN_TOOLS = 100;

export function prepareMcpDirectory(tools: DshProductToolDefinition[]) {
  const catalog = new Map<string, DshProductToolDefinition['function']>();
  if (tools.length > MAX_TURN_TOOLS) {
    for (const tool of tools) {
      if (isHarnessMcpTool(tool.function.name)) catalog.set(tool.function.name, tool.function);
    }
  }
  if (!catalog.size) return { tools, catalog };
  const servers = [...new Set([...catalog.keys()].map(name => name.split('__')[1]))];
  const directory: DshProductToolDefinition = { type: 'function', function: {
    name: MCP_DIRECTORY,
    description: 'Find and use connected MCP tools. Search by server or tool name to get exact names and input schemas, then call a returned name with its arguments. Connected servers: ' + servers.join(', '),
    parameters: { type: 'object', required: ['operation'], additionalProperties: false, properties: {
      operation: { type: 'string', enum: ['search', 'call'] },
      query: { type: 'string', description: 'Optional server, tool name, or description text for search.' },
      offset: { type: 'integer', minimum: 0, description: 'Continue a search from its nextOffset.' },
      name: { type: 'string', description: 'Exact MCP tool name for call.' },
      args: { type: 'object', description: 'Input object for call, matching the discovered schema.' },
    } },
  } };
  return { tools: [...tools.filter(tool => !catalog.has(tool.function.name)), directory], catalog };
}

export function resolveMcpDirectory(catalog: Map<string, DshProductToolDefinition['function']>, input: Record<string, unknown>) {
  if (input.operation === 'call') {
    const name = input.name;
    if (typeof name !== 'string' || !catalog.has(name)) throw new Error('请先搜索并选择当前会话可用的 MCP 工具。');
    if (Object.keys(input).some(key => !['operation', 'name', 'args'].includes(key))
      || !input.args || typeof input.args !== 'object' || Array.isArray(input.args)) throw new Error('请按该 MCP 工具的参数定义传入 args 对象。');
    return { name, args: input.args };
  }
  if (input.operation !== 'search' || Object.keys(input).some(key => !['operation', 'query', 'offset'].includes(key))
    || (input.query !== undefined && typeof input.query !== 'string')
    || (input.offset !== undefined && (!Number.isSafeInteger(input.offset) || Number(input.offset) < 0))) {
    throw new Error('请使用 search 查询工具，可提供 query 和非负整数 offset。');
  }
  const query = String(input.query ?? '').trim().toLowerCase();
  const matches = [...catalog.values()].filter(tool => (tool.name + ' ' + tool.description).toLowerCase().includes(query));
  const start = Number(input.offset ?? 0);
  const rows = matches.slice(start, start + 5);
  return { output: { tools: rows, total: matches.length, nextOffset: start + rows.length < matches.length ? start + rows.length : null } };
}
