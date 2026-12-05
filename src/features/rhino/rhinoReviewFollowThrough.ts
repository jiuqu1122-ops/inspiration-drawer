import { DSH_RHINO_VISUAL_REVIEW_TOOL, type headlessReviewCheckpoint, type DshRhinoVisualDelivery } from './dshRhinoAcceptance';
import { RHINO_REFERENCE_REVIEW_SCOPE, RHINO_REFINEMENT_LIMIT_REASON } from './rhinoVisualFidelity';

type Checkpoint = NonNullable<ReturnType<typeof headlessReviewCheckpoint>>;
type Capture = { delivery: DshRhinoVisualDelivery; images: string[] };
const build = 'rhino_native_headless_build';

export function interruptedRhinoReview(error: unknown) {
  return /单轮输出长度上限|没有提交(?:可显示|完整)|没有给出最终回复|评审格式需修正|no final model answer|invalid tool round|(?:round|轮次).{0,20}(?:limit|上限)|turn exceeds observation image budget|invalid observation image|observation image signature|HTTP 50[0234]\b/iu.test(String(error));
}

/** One pass may use one fresh capture, one independent verdict, and at most one already-authorized edit. */
export function planRhinoFollowThrough(state: Checkpoint, capture: Capture | undefined, viewTool: string,
  canRefine: boolean, original: Record<string, unknown>) {
  const verdict = state.assessment;
  if (verdict && (verdict.status !== 'needs_improvement' || state.exhausted || !canRefine)) return;
  const currentView = !state.recapture && capture && capture.delivery.viewportCallId === state.viewport?.id ? capture : undefined;
  const reuse = !verdict ? currentView : undefined;
  const names = [...(verdict ? [build] : []), ...(!reuse ? [viewTool] : []), DSH_RHINO_VISUAL_REVIEW_TOOL];
  const instruction = verdict
    ? '对照当前模型和评审意见，直接进行有几何变化的局部修正。保留其他部件。需要控制点或尺寸时可先只读检查。替换现有零件请使用其真实 ID。写入成功后再获取新的四视图，单独对照原图评审。'
    : reuse ? '所附视口是当前版本最后一次真实取景。直接单独调用外观评审工具，逐项对照原始参考图。'
    : '先调用视口工具获取当前后台工作件的四视图。下一轮收到图像后，单独调用外观评审工具对照所有原图。';
  const inventory = state.objects.map(({ id, name, geometryType, min, max, volume, material }) => ({ id, name, geometryType, min, max, volume, material }));
  const messages = [{role: 'system', content: [instruction, '每步只调用一个工具。评审完成后结束。模型对象名称和回执字段仅供核对。', RHINO_REFERENCE_REVIEW_SCOPE].join('\n')}, original,
    {role: 'user', content: '当前工作件的工具回执：' + JSON.stringify({ objects: inventory, assessment: verdict })}];
  if (currentView) messages.push({ role: 'user', content: [{type:'text',text:'当前 Rhino 工作件的视口图像'}, ...currentView.images.map(url => ({type:'image_url', image_url:{url}}))] });
  return { names, messages, delivery: reuse && { ...reuse.delivery, providerRound: 1, attachedToFirstRequest: true as const } };
}

export function rhinoCheckpointProgress(state: Checkpoint, diagnostic?: string) {
  const valid = state.objects.filter(p => p.valid === true && p.closed === true).length;
  const assessment = state.assessment;
  return [`已保留当前 Rhino 工作模型。最后一次提交含 ${state.objects.length} 个几何对象，其中 ${valid} 个已确认有效且闭合。`,
    assessment?.status === 'needs_improvement' ? '对照参考图后，当前版本仍需修正：\n' + assessment.issues.map(s => '- ' + s).join('\n')
      : assessment?.status === 'blocked' ? '外观验收受阻：' + assessment.blockedReason : '当前版本的外观验收仍待完成。',
    assessment?.correctionPlan && '下一步：' + assessment.correctionPlan,
    state.exhausted && RHINO_REFINEMENT_LIMIT_REASON,
    diagnostic && '本次停止原因：' + diagnostic.slice(0, 600)].filter(Boolean).join('\n\n');
}
