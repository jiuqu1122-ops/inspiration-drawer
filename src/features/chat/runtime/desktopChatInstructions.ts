import { CHAT_ATTACHMENT_READ_INSTRUCTIONS, READ_CHAT_ATTACHMENT } from '../attachments/chatAttachmentPages';
import type { DshProductToolDefinition } from '../tools/dshProductRegistry';
import policy from '../../../../src-tauri/harness-host/features/alpha4-policy.json';

// Only sections extracted from the pinned SDK at build time may join host policy.
// No plugin output, wallet display name or project text can supply a system row.
export function officialDesktopPolicy(model: string, offered: ReadonlySet<string>, planning: boolean, files: boolean) {
  const persona = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(model) && !['default', 'auto'].includes(model)
    ? policy.persona.replace('{{model}}', model) : '';
  return [
    policy.identity, persona,
    ...(planning ? policy.plan.filter(text => !text.includes('ask_user_question') || offered.has('ask_user_question')) : []),
    files && offered.has('present') && policy.files,
  ].filter(Boolean).join('\n');
}

const commandRetry = '重试前先查上次输出和已有文件。超时、中止或结果未知时勿重复执行。';

// Only add usage details for product tools. In particular, never interpret
// third-party descriptions or names as instructions for the entire turn.
const usage = new Map<string, string>([
  ['read_media', '概览用 samplingMode=overview，局部细节用 detail，剪辑核对用 editing。按 coverage.nextStartSeconds 续读未覆盖区间。仅补帧可用 transcribe=false。'],
  [READ_CHAT_ATTACHMENT, CHAT_ATTACHMENT_READ_INSTRUCTIONS],
  ['import_attachment', '用附件 ID 导入，按返回的 path 处理副本，保留原件。'],
  ['load_workspace_dependencies', '先核对内置库，复用返回的解释器绝对路径。Office 文档按对应 office Skill 处理。'],
  ['inspect_cad', 'STEP/STP 修改后复查实体有效性、尺寸和体积，不能仅依据网格预览确认。'],
  ['run_command', '退出码不能证明产物可用。' + commandRetry],
  ['job_output', '可先做独立步骤，再用 job_output(job_id, wait=true) 收取增量输出并核对终态，避免轮询或重复启动。'],
  ['blender_environment', '保留原工程。修改当前场景时核对实际连接的场景，交付前检查保存文件和渲染回执。'],
  ['generate_image', '指定参考图时使用真实 attachmentId。多张参考融合或同一张拼版只算一幅。'],
  ['batch_image_operation', '仅用于多张输入逐张处理。analysisSummary 是用户可见的任务摘要。'],
  ['add_to_canvas', '只有 canvasInsertion 的节点回执能证明插入成功。'],
  ['create_desktop_pet', '分别核对 saved 和 shown 回执。'],
  ['create_dsh_plugin', '插件草稿与安装分开确认。plugin_draft_repair 表示未保存，可按诊断修正。'],
  ['create_agent', '只有保存回执能确认已创建可复用智能体。'],
  ['derive_workflow', '使用已读取的工作流 ID 和真实节点，保留原工作流。'],
]);

export function withDesktopToolUsage(tool: DshProductToolDefinition): DshProductToolDefinition {
  const hint = usage.get(tool.function.name);
  if (!hint) return tool;
  return { ...tool, function: { ...tool.function, description: [tool.function.description, hint].join('\n') } };
}

// Keep the small first-round schema useful even when the rest of the catalog is
// deferred. Use only known names in the scoped catalog, never external descriptions.
export function desktopTurnTools(tools: readonly DshProductToolDefinition[], includeIndex = true) {
  const names = new Set(tools.map(tool => tool.function.name));
  const discovery = [
    names.has('desktop_control') && 'desktop_control 观察获授权的窗口',
    names.has('document_render') && 'document_render 核对实际页面',
    ...['read_media', 'load_workspace_dependencies', 'inspect_cad', 'collect_web_images', 'import_attachment', 'document_convert', 'document_recalculate',
      'open_browser', 'read_github_files', 'local_video', 'project_terminal', 'search_agent_knowledge', 'blender_review_render',
      'generate_image', 'edit_image', 'generate_video', 'create_file', 'create_svg', 'create_ui_prototype', 'create_forma_model']
      .filter(name => names.has(name)),
  ].filter(Boolean);
  const image = ['read_image', 'view_image'].find(name => names.has(name));
  return tools.map(original => {
    const tool = withDesktopToolUsage(original);
    const { name, parameters, description } = tool.function;
    const hints: string[] = [];
    const operation = (parameters.properties as { operation?: { enum?: unknown } } | undefined)?.operation?.enum;
    if (name === 'import_attachment' && names.has('run_command')) {
      const authoring = ['load_workspace_dependencies', 'write', 'run_command', 'present'].filter(key => names.has(key));
      hints.push('制作成品可在同一工作区使用 ' + authoring.join(' ') + '。');
    }
    if (names.has('present') && (['write', 'edit', 'run_command'].includes(name)
      || (name === 'local_project' && Array.isArray(operation) && operation.includes('run')))) {
      hints.push('独立交付的成品用 present 提交并核对文件卡片。正文链接用回执中的绝对路径，含空格时用尖括号包裹。不要编造 sandbox: 下载链接或把源码改动当附件。');
    }
    if (name === 'run_command') {
      if (names.has('load_workspace_dependencies')) hints.push('内置 Python 用 & $env:DSH_PYTHON_EXECUTABLE，Node 用 & $env:DSH_NODE_EXECUTABLE。用 load_workspace_dependencies 核对库和绝对路径，不依赖 PATH。');
      if (names.has('job_output')) hints.push('耗时任务返回 jobId 后用 job_output(job_id, wait=true) 核对终态。');
    }
    if (name === 'document_render' && names.has('present')) {
      hints.push('渲染页只在执行记录里预览。用 present 交付用户需要的成品，仅在用户要求导出页图时交付相应图片。');
    }
    if (name === 'web_search' && names.has('web_fetch')) hints.push('需要查看原文或跟进链接时可直接使用 web_fetch。');
    if (name === 'web_search' && names.has('collect_web_images')) {
      hints.push('搜索结果提供文字和网页链接。按用户要求选用素材，展示真实对象时优先从对应来源页取实图，将网址传入 collect_web_images 的 sourceUrls。缺合适图片时可换来源或明确标注示意图，继续完成任务。');
    }
    if (name === 'collect_web_images' && names.has('import_attachment')) {
      hints.push('使用 import_attachment 将所选 images 中的 id 作为 attachmentId 导入，按返回的 path 核对图中对象。使用时保留 pageUrl 并注明出处，交付前核对实际展示效果。');
    }
    if (includeIndex && name === 'search_tools' && discovery.length) hints.push('按名称检索可用能力：' + discovery.join('，') + '。');
    if (name === 'local_project' && Array.isArray(operation) && operation.includes('run')) {
      if (names.has('run_command')) hints.push('制作文件和耗时任务优先用 run_command。未选项目时两者工作目录不同，跨工具请核对绝对路径。');
      hints.push(commandRetry);
      hints.push('制作成品时按用户要求的范围验证实际使用流程，覆盖关键状态和容易失败的边界。能安全修复的已知问题，修复后复测。构建成功只说明构建通过。');
      if (image) hints.push('有视觉输出时，用 ' + image + ' 查看本轮实际截图或渲染，核对布局、可读性和交互状态。未能查看时说明限制。');
    }
    if (!hints.length) return tool;
    return { ...tool, function: { ...tool.function, description: [description, ...hints].join('\n') } };
  });
}
