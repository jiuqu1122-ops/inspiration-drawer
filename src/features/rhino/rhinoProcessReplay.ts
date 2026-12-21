import { getGeneratedFilesFromToolCall, getPublishedVideoFiles, type ChatToolCall } from '../chat/model/chatTypes';
import { officialRhinoMotionContext, playOfficialRhinoWorkspace } from './rhinoOfficialClient';
import { planRhinoMotion, type MotionRequest } from './rhinoMotionPlan';

type Playback = {
  conversationId: string;
  canvasId: string;
  messageId: string;
  signal: AbortSignal;
  animate: boolean;
  record: boolean;
  motion?: MotionRequest;
};

export async function playRhinoProcess({ conversationId, canvasId, messageId, signal, animate, record, motion }: Playback) {
  const createdAt = Date.now();
  signal.throwIfAborted();
  const decision = animate && motion
    ? await planRhinoMotion(await officialRhinoMotionContext(conversationId, canvasId), motion, signal)
    : 'auto';
  signal.throwIfAborted();
  if (decision === 'clarify') return {
    content:'请确认想让哪些部件运动，以及移动方向或旋转轴。确认后我会用原模型演示。', call:undefined,
  };
  const motionPlan = decision === 'auto' ? undefined : decision;
  const result = await playOfficialRhinoWorkspace(conversationId, canvasId, animate, record, motionPlan);
  // A completed, verified recording can outlive a stop request. Keep its receipt.
  if (!record) signal.throwIfAborted();
  const { objectCount, stageCount, frames, animated, restored, geometryUnchanged, video } = result;
  if (restored !== true || geometryUnchanged !== true || animated !== animate
    || ![objectCount, stageCount, frames].every(value => Number.isSafeInteger(value) && Number(value) >= (motionPlan ? 1 : 2))
    || Number(objectCount) > 5000 || (motionPlan ? stageCount !== motionPlan.tracks.length : Number(stageCount) > Math.min(Number(objectCount), 8))
    || frames !== (animate ? 61 : Number(stageCount) * (record ? 6 : 1))) throw new Error('RHINO_PLAYBACK_UNVERIFIED: 无法核实视口演示和文档恢复结果。');

  let call: ChatToolCall | undefined;
  if (record) {
    const name = (video as {media?: {name?: string}[]})?.media?.[0]?.name;
    call = { id: 'chat-tool-' + crypto.randomUUID(), messageId, toolName: 'local_video', status: 'completed',
      argumentsJson: JSON.stringify({ operation: 'publish', path: name }), resultJson: JSON.stringify(video),
      createdAt, completedAt: Date.now() };
    if (getPublishedVideoFiles(call).length !== 1) throw new Error('RHINO_PLAYBACK_UNVERIFIED: 无法核实 Rhino 视口视频文件。');
  }
  const content = (result.recoveredFromFile === true ? '已从本对话保存的 3DM 恢复模型副本。' : '')
    + (record ? '已从绑定的 Rhino 视口录制' : '已在绑定的 Rhino 视口演示')
    + (motionPlan ? stageCount + ' 组部件的往返运动。此动画仅作运动示意，未验证实际机械约束。'
      : animate ? '盖板沿原铰链轴打开和合上的过程。' : objectCount + ' 个可见对象的分步展示，共 ' + stageCount + ' 步。')
    + '已恢复视图，模型几何未改变。'
    + (animate ? '' : '\n\n展示顺序按现有零件和图层整理，无法还原当时每条建模命令。')
    + (call && getGeneratedFilesFromToolCall(call).length
      ? '\n\n可直接播放下方视频。要在 Rhino 中拖动进度、暂停或重播，请打开原模型，在 Rhino 脚本编辑器里用 Python 3 运行附带的 .py 文件。'
      : call && (video as { nativeRhino?: boolean }).nativeRhino ? '\n\n视频已保存，未能导出交互脚本。' : '')
    + (result.checkpointUnconfirmed ? '\n\n此前的 3DM 草稿保存仍未确认，请保留原文档。' : '');
  return { content, call };
}
