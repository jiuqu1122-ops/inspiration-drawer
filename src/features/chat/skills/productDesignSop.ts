import type { ChatSkill } from './chatSkills';

// Stable catalog IDs keep manual selections intact. All instructions are local.
const source = 'https://github.com/972173242qqcom-sudo/product-design-sop-skills/tree/a76dbecab04daa028e09c8b0c0eb57ab7efe2e64/skills';
const prefix = 'builtin:product-design-sop/';
const rhinoDirectory = 'model-products-in-rhino';
export const RHINO_DESIGN_SOP_SKILL_ID = prefix + rhinoDirectory;
const catalog = [
  {
    directory: 'define-product-requirements', name: '梳理产品需求',
    description: '把初步想法整理成需求清单，标出还要确认的问题。',
    example: '想做一盏宿舍床头灯，预算 100 元，帮我列出必备功能。',
  },
  {
    directory: 'map-user-scenarios', name: '梳理用户使用场景',
    description: '从访谈或观察记录中还原使用步骤，找出用户卡在哪里。',
    example: '根据这份访谈，看看学生夜里开灯有哪些不便。',
  },
  {
    directory: 'collect-design-assets', name: '收集设计参考素材',
    description: '筛选图片、视频和网站案例，去掉重复项，记录出处和使用许可。',
    example: '找 6 款夹式台灯的细节图，附上官网链接。',
  },
  {
    directory: 'competitive-product-analysis', name: '竞品对比分析',
    description: '对比已有资料，找出同类产品的优缺点和可以改进的地方。',
    example: '用这三款灯的资料，对比价格、调光方式和安装难度。',
  },
  {
    directory: 'develop-industrial-design-concepts', name: '构思产品设计方案',
    description: '围绕同一需求提出几种不同的设计方案，说明各自的取舍。',
    example: '床头没有桌面，给我三种固定台灯的设计方案。',
  },
  {
    directory: 'generate-industrial-design-sketches', name: '绘制与筛选产品草图',
    description: '用草图探索造型和比例，再按使用需求挑选值得细化的方案。',
    example: '参考这张图，画四款不同灯罩的草图，保留原来的灯夹。',
  },
  {
    directory: rhinoDirectory, name: 'Rhino 看图建模',
    description: '用犀牛软件按草图、照片和已知尺寸建立或修改产品外形模型。',
    example: '灯罩直径 12 厘米，按这张草图做一个能修改的模型。',
  },
  {
    directory: 'render-products-in-blender', name: 'Blender 产品渲染',
    description: '根据模型和参考图设置材质、灯光和相机，制作产品效果图。',
    example: '用这个模型做一张白底效果图，镜头从左上方拍。',
  },
  {
    directory: 'render-products-in-keyshot', name: 'KeyShot 材质与打光',
    description: '对照参考图调整产品颜色、表面质感和光影，先试渲染再出图。',
    example: '把灯罩改成磨砂白，保留原机位，先看小图。',
  },
  {
    directory: 'figma-product-ui-export', name: 'Figma 产品切图导出',
    description: '按现有画板统一产品图的大小和留白，按指定倍数导出 PNG。',
    example: '用这张新款台灯的透明底图替换旧图，导出两倍图。',
  },
];

export const productDesignSopSkills: ChatSkill[] = catalog.map(({ directory, name, description, example }) => ({
  id: prefix + directory, source: 'builtin', name, description,
  guide: { group: '产品设计 SOP', example },
  instructions: '', triggers: [], conversionNotes: [], updatedAt: 1,
}));

const files = import.meta.glob<string>('./builtin/product-design-sop/*/SKILL.md', { query: '?raw', import: 'default' });

export async function hydrateProductDesignSopSkill(skill: ChatSkill): Promise<ChatSkill> {
  if (skill.source !== 'builtin' || !skill.id.startsWith(prefix)) return skill;
  const directory = skill.id.slice(prefix.length);
  const base = `./builtin/product-design-sop/${directory}/`;
  const main = base + 'SKILL.md';
  if (!files[main]) throw new Error(`内置技能“${skill.name}”缺少 SKILL.md。`);
  return { ...skill, instructions: [
    `灵感抽屉产品设计指南 · ${skill.name}\n同类工作流链接（无需联网读取） ${source}/${directory}`,
    '默认使用中文。沿用用户指定的目标、素材和限制，按本轮权限使用可用工具。没有执行回执时如实说明进度，不虚构成品。',
    await files[main](),
  ].join('\n\n') };
}
