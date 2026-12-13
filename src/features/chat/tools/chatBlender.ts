import { defersVisualGeneration } from '../context/chatVisualIntent';
import { modelingTargets } from '../../rhino/rhinoRequestIntent';

export function isBlenderCreationRequest(text: string) {
  if (defersVisualGeneration(text) || /教程|如何|怎么|为什么|解释|只读|只看|仅查看|先放一边|先不做|先别|只.{0,4}(?:说明|讨论|思路)|\b(?:how|why|what|tutorial|explain|read.only)\b/i.test(text)) return false;
  const request = modelingTargets(text);
  if (request.declined.has('blender')) return false;
  const positive = request.positive.replace(/(?:不要|不用|无需|不需要|(?<!分)别|\b(?:don't|do not|never)\b)[^，。；;,!\n]*/gi, ' ');
  if (/^\s*(?:请|帮我|请帮我|please\s+)?(?:查看|列出|读取|检查|分析|介绍|对比|评估|看看|inspect\b|review\b|list\b|check\b|compare\b)/i.test(positive)) return false;
  return /建模|创建|搭建|重建|制作|做|渲染|生成|装配|修改|调整|加厚|缩小|放大|导出|保存|画一个|\b(?:create|make|build|model|render|animate|edit|export|save)\b/i.test(positive);
}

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
    description: 'Inspect one or two new views from successful local_project Blender renders in this turn. Omit names for the latest completed batch, or name specific render files. Use new filenames for revisions.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      names: { type: 'array', maxItems: 2, items: { type: 'string', minLength: 1, maxLength: 255 } },
    } },
  },
};

export type BlenderReviewImage = { id: string; name: string; imageData: string };

// Match the shared DSH observation budget. A single-view experiment consumes
// one image, and the native preview ID distinguishes new renders of the same view.
export function createBlenderReviewBudget() {
  const viewed = new Set<string>();
  let remainingImages = 8, remainingBytes = 8_000_000;
  function count(images: string[]) {
    remainingImages -= images.length;
    for (const image of images) remainingBytes -= image.length;
  }
  return {
    count,
    select(renders: BlenderReviewImage[]) {
      if (!renders.length) throw new Error('没有找到对应的成功渲染图。核对 Blender 的 Saved 输出和文件名。');
      const fresh = renders.filter(render => !viewed.has(render.id));
      if (!fresh.length) throw new Error('这些渲染图本轮已查看。可选择其他视角，或调整后渲染新版本再检查。');
      const selected: BlenderReviewImage[] = [];
      for (const render of fresh) {
        if (remainingImages <= 0 || selected.length === 2) break;
        if (viewed.has(render.id) || render.imageData.length > remainingBytes) continue;
        viewed.add(render.id);
        count([render.imageData]);
        selected.push(render);
      }
      if (!selected.length) throw new Error('本轮渲染图回传额度不足，请根据已查看的图像和几何检查结果核对，说明未能复核的部分。');
      return { selected, remainingImages };
    },
  };
}

export const blenderIterationGuidance = '遇到不确定的形体、装配或运动，先用副本试验。根据尺寸、碰撞、渲染图或关键帧等实际结果调整，再检查变化。保留已验证的部分，写入结果不明时先核对现场，避免重复执行。';

export function blenderInstructions(offered: ReadonlySet<string>, animation: boolean) {
  const imageTool = ['read_image', 'view_image'].find(name => offered.has(name));
  const review = [
    imageTool && '使用 ' + imageTool + ' 检查 run_command 生成的 PNG 草图。',
    offered.has('blender_review_render') && 'blender_review_render 只能查看 local_project 成功回执中的渲染图。',
  ].filter(Boolean).join('');
  return [
    '检索 blender_environment 定位本机 Blender。用户明确要改当前场景时优先走已连接的 Blender MCP，保留原工程。新工程可用本机 Blender 后台建模。',
    offered.has('run_command') ? '用原生文件工具和 run_command 执行脚本、渲染和回读。' : '用 local_project 的 run 执行脚本、渲染和回读。',
    '一轮需要比较的视角尽量在同一次渲染命令中输出。每轮用独立文件名，按实际视角加 _hero、_front、_side、_top 或 _detail 等后缀。保留 Blender 的 Saved 输出。导出命令成功后逐行打印交付文件的完整路径。聊天会展示渲染预览，正文避免重复铺图。',
    blenderIterationGuidance,
    '确认退出码和输出，先渲染 PNG 草图。' + review + '无法进行视觉检查时如实说明。',
    animation ? blenderAnimationWorkflow : blenderWorkflow,
  ].join(' ');
}

export const modelPreviewGuidance = [
  '随工具调用在正文用用户的语言简述进展。每批预览出图前说明要从哪些视角或关键帧检查什么，回读后用一两句说明具体发现和下一步。修订时点明与上一版的差异。没有新信息就略过，不为汇报增加调用。',
  '只描述工具实际返回的结果和已查看的画面。区分过程预览与最终成果，不输出内部推理。收尾简述实际完成的工作、关键视图的看点、文件核验结果和仍待确认的问题。交付模型时链接核实过的文件路径。',
].join(' ');

const blenderAnimationWorkflow = [
  '根据用户给出的素材和时长确定镜头、帧率、画幅与总帧数。在 Blender 中构建真实场景，设置物体、相机和灯光的关键帧，检查运动连续性、碰撞和遮挡。先检查首尾帧及镜头转折处的低分辨率草图，再按预算分段渲染，合成后核验影片时长、分辨率、帧率和可播放性。只交付用户要求的格式，单帧预览不能代替成片。',
].join(' ');

export const blenderWorkflow = [
  '按复杂度定流程。简单单件可用一个脚本、一个场景和一张合适的预览。完整结构、多部件装配、指定内部机构或多个重点模块时，先列交付视图和关键部件清单，确定单位、局部坐标、装配基准、对象命名和材质分工。复杂且可独立推进时，若发现 delegate_team，可并行委派模块结构方案、参考图拆解或装配与可视性复核。主代理负责落盘、集成、调用 Blender 和最终验证。',
  '复杂装配逐模块编写 UTF-8 bpy 脚本，以可独立选中、隐藏和移动的零件组成命名集合，统一定位后再集成。针对用户关注的结构建模可见的分层、接缝和轮廓，避免用同一种几何块替代所有重点。涉及燃料、点火等概念展示使用封闭的非功能占位件、外部造型和展示性分层。保留原工程。新工程用 --background --factory-startup --disable-autoexec --python-exit-code 1 --python <脚本> 执行。遇到脚本异常先检查部分产物，针对失败步骤修正。',
  '为复杂装配至少安排能看清主体的整机视图、能读懂装配关系的拆解或剖视，以及用户明确关注部件的近景。按内容选择相机方向、柔光、材质对比、背景和构图。用于解释结构时适量标注并避开零件轮廓。检查穿插、遮挡、裁切、明暗、标注和主次。发现问题修改模型或画面，再渲染确认。',
  '复核近景时，逐一看用户点名的部件能否凭轮廓、厚薄、表面或装配关系辨认。多个重点挤在同一视图、看起来都是相似叠片时，先完善可见的外形差异，再分别取景或调整视角；只在部件关系需要同时说明时合拍。把草图缩到聊天预览的尺寸检查留白和文字，必要时收紧构图、精简并放大标注，按用户的语言呈现。',
  '交付前用另一个 Blender 后台进程和 --disable-autoexec 重开 .blend，对照计划核实场景、相机、关键集合和对象、空网格及预览文件。如果无法取得图像评审，说明视觉检查的实际状态。有多视图时说明如何查看装配或重点部件，并链接已验证的工程文件。',
].join(' ');
