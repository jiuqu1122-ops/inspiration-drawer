export const blenderEnvironmentTool = {
  type: 'function' as const,
  function: {
    name: 'blender_environment',
    description: 'Locate installed Blender, including Steam libraries, for background bpy modeling, editable .blend assemblies and preview renders. Read-only discovery.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
};

export const blenderReviewTool = {
  type: 'function' as const,
  function: {
    name: 'blender_review_render',
    description: 'View images from successful Blender render receipts in this turn. Supply up to two rendered file names to inspect those images, or omit names to inspect the first two.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      names: { type: 'array', maxItems: 2, items: { type: 'string', minLength: 1, maxLength: 255 } },
    } },
  },
};

export const blenderWorkflow = [
  '用户要用 Blender 创建可编辑模型、装配、场景或 .blend 时，检索 blender_environment、local_project 和 blender_review_render。用户明确要改当前场景时优先走已连接的 Blender MCP，新工程可直接用本机 Blender 后台建模。后台建模、渲染和回读使用 local_project 的 run，给渲染合理的超时，以取得明确的退出码和输出。教程、单张效果图和其他 CAD 请求按各自意图处理。',
  '按复杂度定流程。简单单件可用一个脚本、一个场景和一张合适的预览。完整结构、多部件装配、指定内部机构或多个重点模块时，先列交付视图和关键部件清单，确定单位、局部坐标、装配基准、对象命名和材质分工。复杂且可独立推进时，若发现 delegate_team，可并行委派模块结构方案、参考图拆解或装配与可视性复核。主代理负责落盘、集成、调用 Blender 和最终验证。',
  '复杂装配逐模块编写 UTF-8 bpy 脚本，以可独立选中、隐藏和移动的零件组成命名集合，统一定位后再集成。针对用户关注的结构建模可见的分层、接缝和轮廓，避免用同一种几何块替代所有重点。涉及燃料、点火等概念展示使用封闭的非功能占位件、外部造型和展示性分层。保留原工程。新工程用 --background --factory-startup --disable-autoexec --python-exit-code 1 --python <脚本> 执行。有 Python 异常时修正后重跑。',
  '为复杂装配至少安排能看清主体的整机视图、能读懂装配关系的拆解或剖视，以及用户明确关注部件的近景。按内容选择相机方向、柔光、材质对比、背景和构图。用于解释结构时适量标注并避开零件轮廓。先渲染 PNG 草图，用 blender_review_render 实际看图，检查穿插、遮挡、裁切、明暗、标注和主次。发现问题修改模型或画面，再渲染确认。图卡由应用从 Blender 的成功渲染回执展示。',
  '复核近景时，逐一看用户点名的部件能否凭轮廓、厚薄、表面或装配关系辨认。多个重点挤在同一视图、看起来都是相似叠片时，先完善可见的外形差异，再分别取景或调整视角；只在部件关系需要同时说明时合拍。把草图缩到聊天预览的尺寸检查留白和文字，必要时收紧构图、精简并放大标注，按用户的语言呈现。',
  '交付前用另一个 Blender 后台进程和 --disable-autoexec 重开 .blend，对照计划核实场景、相机、关键集合和对象、空网格及预览文件。如果无法取得图像评审，说明视觉检查的实际状态。有多视图时说明如何查看装配或重点部件，并链接已验证的工程文件。',
].join(' ');
