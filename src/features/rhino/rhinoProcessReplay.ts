import { getPublishedVideoFiles, type ChatToolCall } from '../chat/model/chatTypes';
import { playOfficialRhinoWorkspace } from './rhinoOfficialClient';

type Playback = {
  conversationId: string;
  canvasId: string;
  messageId: string;
  signal: AbortSignal;
  animate: boolean;
  record: boolean;
};

export async function playRhinoProcess({ conversationId, canvasId, messageId, signal, animate, record }: Playback) {
  const createdAt = Date.now();
  signal.throwIfAborted();
  const result = await playOfficialRhinoWorkspace(conversationId, canvasId, animate, record);
  signal.throwIfAborted();
  const { objectCount, stageCount, frames, animated, restored, geometryUnchanged, video } = result;
  if (restored !== true || geometryUnchanged !== true || animated !== animate
    || ![objectCount, stageCount, frames].every(value => Number.isSafeInteger(value) && Number(value) >= 2)
    || Number(objectCount) > 5000 || Number(stageCount) > Math.min(Number(objectCount), 8)
    || frames !== (animate ? 61 : stageCount)) throw new Error('RHINO_PLAYBACK_UNVERIFIED: 无法核实视口演示和文档恢复结果。');

  let call: ChatToolCall | undefined;
  if (record) {
    const name = (video as {media?: {name?: string}[]})?.media?.[0]?.name;
    call = { id: 'chat-tool-' + crypto.randomUUID(), messageId, toolName: 'local_video', status: 'completed',
      argumentsJson: JSON.stringify({ operation: 'publish', path: name }), resultJson: JSON.stringify(video),
      createdAt, completedAt: Date.now() };
    if (getPublishedVideoFiles(call).length !== 1) throw new Error('RHINO_PLAYBACK_UNVERIFIED: 无法核实 Rhino 视口视频文件。');
  }
  const content = (record ? '已从绑定的 Rhino 视口录制' : '已在绑定的 Rhino 视口演示')
    + (animate ? '盖板沿原铰链轴打开和合上的过程。' : objectCount + ' 个可见对象的分步展示，共 ' + stageCount + ' 步。')
    + '已恢复视图，模型几何未改变。'
    + (animate ? '' : '\n\n展示顺序按现有零件和图层整理，无法还原当时每条建模命令。')
    + (result.checkpointUnconfirmed ? '\n\n此前的 3DM 草稿保存仍未确认，请保留原文档。' : '');
  return { content, call };
}
