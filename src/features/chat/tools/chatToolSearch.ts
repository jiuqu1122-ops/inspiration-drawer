import { getChatToolLabel } from './chatToolLabels';
import type { DshProductToolDefinition } from './dshProductRegistry';

export const SEARCH_TOOLS = 'search_tools';
export const searchToolsDefinition: DshProductToolDefinition = { type: 'function', function: {
  name: SEARCH_TOOLS,
  description: 'Search this session’s available tools before using them. Use a short English or Chinese keyword, exact function name, server or plugin name. Matching functions become callable on the next model round. Recent results can stay available. Search by exact name if an earlier result is no longer offered.',
  parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
    query: { type: 'string', minLength: 1, description: 'Task keywords or an exact tool name.' },
    offset: { type: 'integer', minimum: 0, description: 'Use nextOffset to see more matches for the same query.' },
  } },
} };

export function searchChatTools(tools: DshProductToolDefinition[], input: Record<string, unknown>) {
  if (typeof input.query !== 'string' || !input.query.trim() || Object.keys(input).some(key => !['query', 'offset'].includes(key))
    || (input.offset !== undefined && (!Number.isSafeInteger(input.offset) || Number(input.offset) < 0))) {
    throw new Error('请输入工具名称或任务关键词；翻页时可传入非负整数 offset。');
  }
  const query = input.query.trim().toLowerCase();
  const words = query.split(/[\s_./,:-]+/u).filter(Boolean);
  const matches = tools.filter(tool => tool.function.name !== SEARCH_TOOLS).map(({ function: fn }) => {
    const name = fn.name.toLowerCase();
    const label = getChatToolLabel(fn.name).toLowerCase();
    const description = fn.description.toLowerCase();
    const score = (name === query ? 1000 : 0) + words.reduce((sum, word) =>
      sum + (name.includes(word) ? 8 : 0) + (label.includes(word) ? 6 : 0) + (description.includes(word) ? 1 : 0), 0);
    return { fn, score };
  }).filter(row => row.score > 0).sort((a, b) => b.score - a.score);
  const start = Number(input.offset ?? 0);
  const rows = matches.slice(start, start + 6).map(({ fn }) => ({ name: fn.name, description: fn.description.slice(0, 240) }));
  return { tools: rows, total: matches.length, nextOffset: start + rows.length < matches.length ? start + rows.length : null };
}
