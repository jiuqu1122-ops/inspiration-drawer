import type { ChatThinkingStepStatus } from '../model/chatTypes';
import { getCanvasAgentToolLabel } from '../../canvasAgentTools';
import { isDshInstalledPluginTool } from './dshInstalledPlugins';

const CHAT_TOOL_LABELS: Record<string, string> = {
  finish_task: '核对交付结果',
  request_full_permission: '确认会话权限',
  schedule_create: '创建自动化任务',
  schedule_list: '查看自动化任务',
  canvas_list_installable_skills: '读取可安装的画布技能',
  canvas_install_skill: '为画布启用技能',
  todo_write: '更新任务清单',
  blender_environment: '定位本机 Blender',
  create_forma_model: '本地三维建模',
  blender_review_render: '查看 Blender 渲染图',
  local_project: '本地项目',
  local_computer: '本机操作',
  search_tools: '检索可用工具',
  desktop_control: '电脑操作',
  rhino_get_context: '读取 Rhino 上下文',
  rhino_reference_fidelity_assessment: '验收模型并规划完善',
  rhino_review_viewport: '对照 Rhino 视口与参考图',
  rhino_native_get_viewport_image: '查看 Rhino 视口',
  rhino_list_objects: '查询 Rhino 对象',
  rhino_list_layers: '查询 Rhino 图层',
  rhino_read_modeling_skill_resource: '读取内置建模 Skill 资料',
  web_search: '联网搜索',
  read_github_files: '读取 GitHub 源码',
  open_chat_browser: '打开右栏网页',
  create_desktop_pet: '创建桌宠',
  read_chat_attachment: '读取附件',
  search_agent_knowledge: '检索智能体知识库',
  skill: '加载 Skill',
  plugin_manager: '管理 Harness 插件',
  install_chat_plugin: '安装会话插件附件',
  plugin_market: '查找 Harness 插件',
  test_plugin_panel: '复测插件界面',
  stage_plugin_panel: '记录插件界面源码',
  create_dsh_plugin: '保存 Harness 插件包',
  inspect_drawer_plugin_host: '检查插件适配入口',
  apply_drawer_theme: '应用原生主题',
  read_ui_design_guidance: '读取界面设计指南',
  subagent: '委派子智能体',
  fork_subagent: '委派子智能体并附上对话上下文',
  send_message: '继续子智能体任务',
  list_agents: '查看子智能体',
  interrupt_agent: '停止子智能体',
  team_task_create: '添加团队任务',
  team_task_list: '查看团队任务',
  delegate_team: '并行委派团队任务',
  project_terminal: '项目交互终端',
  goal_progress: '更新目标进度',
  team_task_get: '读取团队任务详情',
  team_task_update: '更新团队任务',
  search_github_skills: '发现开源技能',
  inspect_github_skill: '检查 GitHub 技能',
  install_github_skill: '确认并安装技能',
  list_installed_skills: '读取已安装技能',
  search_skill_resources: '检索技能包资料',
  read_skill_resource: '按需读取技能资源',
  activate_skill: '本会话启用技能',
  get_ui_prototype: '读取已有设计',
  animate_ui_prototype: '保留设计并添加动效',
  create_ui_prototype: '创建原型 / Figma 设计文件',
  create_svg: '制作 SVG 矢量图',
  create_file: '生成文件',
  create_layered_psd: '拆分图层并生成 PSD',
  create_agent: '创建智能体',
  get_canvas_selection: '读取画布选中项',
  search_assets: '搜索素材库',
  read_image_recipe: '读取图片插件玩法',
  generate_image: '生成图片',
  generate_image_variants: '生成独立方案',
  edit_image: '编辑图片',
  batch_image_operation: '批量处理图片',
  generate_video: '生成视频',
  interpolate_video: '视频补帧',
  enhance_image: '增强图片',
  enhance_video: '增强视频',
  fuse_images: '溶图',
  add_to_canvas: '发送到画布',
  create_canvas_generator: '创建生成节点',
  create_workflow: '创建工作流',
  derive_workflow: '另存工作流',
  collect_web_images: '收集网络图片',
  list_workflows: '读取工作流',
  run_workflow: '运行工作流',
};

export const getChatToolLabel = (name: string) => {
  const label = CHAT_TOOL_LABELS[name] || (isDshInstalledPluginTool(name)
    ? `插件 · ${name.slice('dsh_plugin__'.length + 17)}` : getCanvasAgentToolLabel(name));
  return label && label !== name ? label : '执行工具';
};

export const getChatToolStepTitle = (name: string, status: ChatThinkingStepStatus) => {
  const label = getChatToolLabel(name);
  if (status === 'awaiting-approval') return `${label}等待确认`;
  if (status === 'completed') return `${label}已完成`;
  if (status === 'cancelled') return `${label}已停止`;
  if (status === 'error') return `${label}失败`;
  return `正在${label}`;
};
