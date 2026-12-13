export type NativeFileKind = 'cad' | 'video' | 'audio';
const extensions: Record<NativeFileKind, ReadonlySet<string>> = {
  cad: new Set(['step', 'stp']),
  video: new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi']),
  audio: new Set(['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus']),
};
/** A routing hint only; the native parser must inspect actual bytes. */
export function nativeFileKind(name: string): NativeFileKind | undefined {
  const file = name.split(/[?#]/, 1)[0].split(/[\\/]/).pop() || '';
  const dot = file.lastIndexOf('.');
  const extension = dot > 0 ? file.slice(dot + 1).toLowerCase() : '';
  return (Object.keys(extensions) as NativeFileKind[]).find(kind => extensions[kind].has(extension));
}
export function nativeFileReadHint(name: string) {
  const kind = nativeFileKind(name);
  return kind === 'cad' ? '使用 inspect_cad 和本附件 ID 读取真实实体、尺寸、体积与预览；修改前用 import_attachment 创建工作副本。'
    : kind ? '使用 read_media 和本附件 ID 读取真实媒体、视频帧及音频转写。留意 coverage，尚未读取的时间范围不能称为已看完或听完。修改前用 import_attachment 创建工作副本。'
      : undefined;
}
