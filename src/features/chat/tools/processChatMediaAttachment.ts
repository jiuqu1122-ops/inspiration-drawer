import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import type { ChatToolExecutionContext } from '../model/chatTypes';

type Operation = 'image-enhancement' | 'video-enhancement' | 'frame-interpolation';

export async function processChatMediaAttachment(operation: Operation, args: Record<string, unknown>, context: ChatToolExecutionContext) {
  const type = operation === 'image-enhancement' ? 'image' : 'video';
  const messages = context.recentMessages.filter(message => message.conversationId === context.conversationId && message.role === 'user');
  const id = typeof args.attachmentId === 'string' ? args.attachmentId.trim() : '';
  const current = context.currentUserAttachments?.filter(item => item.type === type) || [];
  const latest = [...messages].reverse().find(message => message.attachments.some(item => item.type === type));
  const candidates = current.length ? current : latest?.attachments.filter(item => item.type === type) || [];
  const attachment = id
    ? [...current, ...messages.flatMap(message => message.attachments)].find(item => item.type === type && item.id === id)
    : candidates[0];
  if (!id && candidates.length > 1) throw new Error('有多个可用附件，请指定要处理的附件 ID。');
  if (!attachment) {
    if (id) throw new Error('当前对话中找不到指定类型的附件。');
    return;
  }
  if (args.scale != null && args.scale !== 2 && args.scale !== 4) throw new Error('增强倍率支持 2 或 4。');
  const progressId = context.toolCallId || crypto.randomUUID();
  const command = operation === 'frame-interpolation' ? 'run_rife_frame_interpolation'
    : type === 'image' ? 'run_realesrgan_image_enhancement' : 'run_realesrgan_video_enhancement';
  const settings = operation === 'frame-interpolation' ? { factor: 2, keepAudio: true }
    : { scale: args.scale ?? 2, mode: 'general', resizeMode: 'upscale', outputFormat: type === 'image' ? 'png' : 'mp4' };
  context.signal?.throwIfAborted();
  const { outputPath } = await invoke<{ outputPath: string }>(command, { inputPath: attachment.path, progressId, ...settings });
  context.signal?.throwIfAborted();
  if (!outputPath?.trim()) throw new Error('素材处理完成后未返回文件。');
  return { media: [{ id: progressId, type, path: outputPath, url: convertFileSrc(outputPath), name: outputPath.split(/[\\/]/).pop() }] };
}
