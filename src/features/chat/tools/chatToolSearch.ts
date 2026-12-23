import { getChatToolLabel } from './chatToolLabels';
import type { DshProductToolDefinition } from './dshProductRegistry';

export const SEARCH_TOOLS = 'search_tools';
export const searchToolsDefinition: DshProductToolDefinition = { type: 'function', function: {
  name: SEARCH_TOOLS,
  description: 'Only if a needed tool is missing, find it by keyword, server, exact name or *. Page with nextOffset. Matches load next round.',
  parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
    query: { type: 'string', minLength: 1 },
    offset: { type: 'integer', minimum: 0 },
  } },
} };

// Local vocabulary for ranking and optional preloading. A match never grants a tool.
const searchTerms = new Map([
  ['web_fetch', '读取网页 打开链接 获取正文 阅读原文 网络资料 URL fetch read page'],
  ['list_mcp_resources', 'MCP 资源目录 列出资源 文件 列表 server resources list'],
  ['list_mcp_resource_templates', 'MCP 资源模板 参数化 URI server resource templates'],
  ['read_mcp_resource', '读取 MCP 资源 图片 文件 内容 URI read resource contents'],
  ['collect_web_images', '搜索图片 图片搜索 网络配图 官网图片 产品实拍 参考图 下载图片 图片素材 image search web photos download pictures'],
  ['import_attachment', '导入图片 导入素材 工作区副本 插图 嵌入图片 import images workspace embed photo'],
  ['read_image', '看图 查看图片 查看截图 预览图 界面检查 渲染图 视觉验收 screenshot visual review'],
  ['view_image', '看图 查看图片 查看截图 预览图 界面检查 渲染图 视觉验收 screenshot visual review'],
  ['read_media', '视频读取 视频分析 视频理解 读取音频 抽帧 剪辑 语音转写'],
  ['inspect_cad', 'step stp 检查几何 三维实体'],
  ['rhino_native_get_context', '犀牛建模 犀牛8 犀牛9 rhino8 rhino9 rhinoceros mcp 文档状态 模型信息'],
  ['rhino_native_run_python', '犀牛建模 犀牛8 犀牛9 rhino8 rhino9 rhinoceros mcp rhinocommon 三维建模 nurbs subd 曲面实体'],
  ['rhino_native_run_csharp', '犀牛建模 rhino mcp rhinocommon 三维建模 曲面实体'],
  ['rhino_native_run_command', '犀牛建模 rhino mcp 命令'],
  ['rhino_native_get_viewport_image', '犀牛建模 rhino mcp 视口截图 模型预览'],
  ['load_workspace_dependencies', 'word docx ppt pptx powerpoint excel xlsx office 文档制作 工作区依赖'],
  ['skill', '项目技能 用户技能 本地技能 技能目录'],
  ['desktop_control', '窗口截图 界面检查 交互测试 截屏 桌面控制 应用列表 窗口列表'],
  ['local_computer', '本机文件 进程 系统信息 启动应用 打开软件 PowerShell'],
  ['local_project', '项目文件 工作区 终端 PowerShell'],
  ['request_full_permission', '申请完全权限 访问受限 MCP 窗口操作'],
  ['document_render', '文档预览 页面检查 页面渲染'],
  ['subagent', '子智能体 独立审查 交叉检查 评审 生成草稿 文件检索'],
  ['fork_subagent', '子智能体 带上下文审查'],
  ['delegate_team', '并行分析 团队协作 多智能体 并行审查 并行实现 独立草稿'],
  ['present', '交付文件 成果 文件链接'],
]);

// Only trusted local labels or identifiers can suggest a preloaded schema.
// Unknown tools, including newly installed plugins, are still searchable.
export function mentionedTools(text: string, available: ReadonlySet<string>) {
  const words = new Set(text.toLowerCase().match(/[\w.:-]+/g));
  return [...available].filter(name => {
    if (words.has(name.toLowerCase()) && /[_.:-]/.test(name)) return true;
    if (/^(mcp|dsh_plugin)__/.test(name)) return false;
    const label = getChatToolLabel(name);
    if (label && label !== '执行工具' && label.length >= 3 && text.includes(label)) return true;
    return searchTerms.get(name)?.split(' ').some(term => /[\u4e00-\u9fff]/.test(term) && term.length >= 3 && text.includes(term));
  });
}

export function searchChatTools(tools: DshProductToolDefinition[], input: Record<string, unknown>, restrictedMcp: readonly string[] = []) {
  if (typeof input.query !== 'string' || !input.query.trim() || Object.keys(input).some(key => !['query', 'offset'].includes(key))
    || (input.offset !== undefined && (!Number.isSafeInteger(input.offset) || Number(input.offset) < 0))) {
    throw new Error('请输入工具名称或任务关键词；翻页时可传入非负整数 offset。');
  }
  const query = input.query.trim().toLowerCase();
  // Keep full identifiers intact before tokenizing for fuzzy matches. Explicit
  // names take precedence even when many other tools share their components.
  const requested = new Map([...new Set(query.match(/[\w.:-]+/g))].map((word, i) => [word, i]));
  const words = [...new Set(query.split(/[\s_./,:;、，：；-]+/u).filter(Boolean))];
  // Match dshTurnClient, turn-worker and Rust. An accepted name must not
  // disappear just because it was deferred (notably namespaced MCP tools).
  const catalog = new Map(tools.filter(t => t.function.name !== SEARCH_TOOLS && /^[\w.:-]{1,128}$/.test(t.function.name))
    .map(t => [t.function.name, t.function]));
  const matches = [...catalog.values()].map(fn => {
    const name = fn.name.toLowerCase();
    const index = requested.get(name);
    const local = getChatToolLabel(fn.name);
    const title = typeof local === 'string' ? local : fn.name;
    const label = title.toLowerCase() + ' ' + (searchTerms.get(name) ?? '');
    // Search only trusted descriptions. Return local labels, never plugin text.
    const description = /^(mcp|dsh_plugin)__/.test(name) ? '' : fn.description.toLowerCase();
    const score = query === '*' ? 1 : words.reduce((sum, word) =>
      sum + (name.includes(word) ? 8 : 0) + (label.includes(word) ? 6 : 0) + (description.includes(word) ? 1 : 0), 0);
    return { name: fn.name, description: title, index, score };
  }).filter(row => row.index !== undefined || row.score > 0)
    .sort((a, b) => (a.index ?? requested.size) - (b.index ?? requested.size) || b.score - a.score);
  const start = Number(input.offset ?? 0);
  // A request containing only exact identifiers should not activate near
  // matches as well. Keep those matches reachable on the next page.
  const exact = matches.filter(row => row.index !== undefined).length;
  const namesOnly = exact && exact === requested.size && /^[\w.:\s,、，-]+$/.test(query);
  const pageSize = namesOnly && start === 0 ? Math.min(24, exact) : Math.max(6, Math.min(24, exact));
  const rows = matches.slice(start, start + pageSize).map(({ name, description }) => ({ name, description }));
  // Only tools[] can be activated by the native host. The separate list is
  // informational and never contains schemas, endpoints or server descriptions.
  const exactRestricted = restrictedMcp.filter(name => requested.has(name.toLowerCase()) && !catalog.has(name));
  const restricted = exactRestricted.length ? exactRestricted : restrictedMcp.filter(name => !catalog.has(name)
    && (query === '*' || query === 'mcp' || words.some(word => word !== 'mcp' && name.toLowerCase().includes(word))));
  const restrictedPage = restricted.slice(start, start + pageSize);
  const permissionTool = 'request_full_permission';
  if (restrictedPage.length && catalog.has(permissionTool) && !rows.some(tool => tool.name === permissionTool)) {
    rows.push({name: permissionTool, description: '仅在当前任务确需时申请完全权限'});
  }
  return { tools: rows, total: matches.length, nextOffset: start + pageSize < Math.max(matches.length, restricted.length) ? start + pageSize : null,
    ...(restrictedPage.length ? { requiresFullPermission: restrictedPage, permissionTool } : {}),
    // The host activates only tools[]. Keep suggestions separate on a miss.
    ...(!matches.length && !restricted.length && catalog.size ? { availableTools: [...catalog.keys()].slice(0, 32), availableTotal: catalog.size,
      hint: 'Search by exact name or use * with nextOffset to browse.' } : {}) };
}
