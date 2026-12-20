import { hasRhinoThreeViewSource, rhinoUserRequest } from './rhinoRequestIntent';

const names = {
  perspective: '透视图', side: '侧视图', left: '左视图', right: '右视图',
  front: '正视图', back: '后视图', top: '俯视图', bottom: '仰视图',
};
type View = keyof typeof names;
const aliases: Record<string, View> = {
  透视: 'perspective', 侧视: 'side', 左视: 'left', 右视: 'right', 左侧视: 'left', 右侧视: 'right', 正视: 'front', 前视: 'front',
  背视: 'back', 后视: 'back', 俯视: 'top', 顶视: 'top', 仰视: 'bottom', 底视: 'bottom',
};
function normalize(value: unknown): View | undefined {
  if (typeof value !== 'string') return;
  const key = value.trim().toLowerCase().replace(/(?:图|[ -]views?)$/, '');
  if (Object.prototype.hasOwnProperty.call(names, key)) return key as View;
  if (Object.prototype.hasOwnProperty.call(aliases, key)) return aliases[key];
}

const visualAction = /检查|复核|对照|比对|核验|验收|核对|评审|预览|截图|截屏|拍摄|取景|查看|看一下|看看|给我|提供|输出|展示|附上|导出|生成|\b(?:check|inspect|compare|review|verify|preview|capture|show|provide|include|export|render)\b/iu;
const omitted = /(?:不要|不用|无需|不需要|不必|别|禁止|跳过)\s*再?\s*(?:给我|提供|生成|输出|展示|导出|用|拍|看|做|检查|复核)?\s*(?:三视图|透视|[左右]侧视|[左右前后正侧背俯顶仰底]视|截图|预览)|\b(?:without|skip|no|do not|don't)\b/iu;
const sourceDrawing = /(?:根据|按|参考|采用|用|提供的).{0,60}(?:三视图|透视|[左右前后正侧背俯顶仰底]视).{0,40}(?:建模|建一个|建一款|创建|制作|还原|生成.{0,12}(?:模型|三维|3D))|\b(?:from|using|based on)\b.{0,60}\bviews?\b.{0,30}\b(?:create|build|model)\b/iu;
const discussion = /怎么|如何|怎样|讲解|解释|讨论|介绍|是什么|是否支持|能否支持|支持.{0,8}吗/u;
// Keep one action attached to its list without propagating it across unrelated clauses.
const viewComma = /(三视图|透视(?:视图|图)?|[左右前后正侧背俯顶仰底]视图?)\s*[，,]\s*(?=(?:以及|和|与|及)?(?:透视|[左右]侧视|[左右前后正侧背俯顶仰底]视))/gu;

// A named source drawing (e.g. "按正视图建模") is not a request for a new capture.
export function requestedRhinoViews(text: string): View[] {
  const requested = new Set<View>();
  const excluded = new Set<View>();
  let threeViews = false;
  const clauses = rhinoUserRequest(text).replace(viewComma, '$1、').split(/[。；;！？!?\n，]|(?:建好|完成|建模|修改)后|然后|并(?=检查|给我|展示|输出)|\bthen\b|\band (?=show|provide|check|capture)/i);
  for (const clause of clauses) {
    const skip = omitted.test(clause);
    if ((!skip && !visualAction.test(clause)) || discussion.test(clause) || sourceDrawing.test(clause)) continue;
    if (!skip && clause.includes('三视图') && !hasRhinoThreeViewSource(clause)) threeViews = true;
    const tokens = clause.matchAll(/透视(?=图|视图|角度|和|与|及|、|截图|检查)|[左右]侧视|[左右前后正侧背俯顶仰底]视|\b(?:perspective|side|front|back|left|right|top|bottom)\b(?=[ -]views?\b|\s*(?:and\b|,|\/)|[ -]screenshots?\b|$)/giu);
    for (const token of tokens) {
      const view = normalize(token[0]);
      if (view) (skip ? excluded : requested).add(view);
    }
  }
  if (threeViews) {
    for (const view of ['front', 'top', 'side'] as const) {
      if (!excluded.has(view)) requested.add(view);
    }
  }
  if (requested.has('left') || requested.has('right')) requested.delete('side');
  return [...requested];
}

// The official router returns one JSON block per line. Prefer the actual
// viewport to the requested one when Rhino reports a different camera.
export function capturedRhinoView(argument: unknown, content: unknown) {
  if (typeof content === 'string') {
    for (const line of content.split('\n')) {
      if (!line.includes('"metadata"')) continue;
      try {
        const viewport = JSON.parse(line)?.metadata?.viewport;
        if (viewport?.projection === 'perspective') return 'perspective';
        if (viewport?.name) return normalize(viewport.name);
      } catch { /* Other text blocks can contain ordinary diagnostics. */ }
    }
  }
  return normalize(argument);
}

export function missingRhinoViews(requested: View[], captures: (View | undefined)[]) {
  return requested.filter(view => !captures.includes(view)
    && !(view === 'side' && (captures.includes('left') || captures.includes('right'))));
}

export function describeRhinoViews(views: View[]) {
  return views.map(view => names[view] + (view === 'side' ? '（view=right 或 left）' : '（view=' + view + '）')).join('、');
}
