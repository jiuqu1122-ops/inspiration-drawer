import type { ChatToolCall } from '../model/chatTypes';
import { asFields, readFields } from './chatToolActivity';

const seconds = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 31_536_000 ? value : undefined;
const localPng = (value: unknown): value is string => typeof value === 'string' && value.length <= 4096
  && /^(?:[A-Za-z]:[\\/]|\\\\\?\\[A-Za-z]:\\|\/(?!\/))/.test(value) && /\.png$/i.test(value) && ![...value].some(c => c.charCodeAt(0) < 32);

export function mediaTimestamp(value: number) {
  const milliseconds = Math.round(value * 1000), total = Math.floor(milliseconds / 1000), hours = Math.floor(total / 3600);
  const rest = `${String(Math.floor(total / 60) % 60).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  const fraction = milliseconds % 1000;
  return `${hours ? `${hours}:` : ''}${rest}${fraction ? `.${String(fraction).padStart(3, '0').replace(/0+$/, '')}` : ''}`;
}

export function mediaReadReceipt(call: ChatToolCall, result = readFields(call.resultJson)) {
  if (call.toolName !== 'read_media' || call.status !== 'completed' || !call.resultJson || call.resultJson.length > 2 * 1024 ** 2
    || result.source !== 'dsh-native' || result.nativeTool !== 'read_media' || result.operation !== 'media_read' || result.error) return;
  const metadata = asFields(result.metadata), coverage = asFields(result.coverage), sampling = asFields(result.sampling);
  if (!['video', 'audio'].includes(String(metadata.kind))) return;
  const kind = metadata.kind === 'video' ? 'video' : 'audio';
  const duration = seconds(metadata.durationSeconds) ?? seconds(coverage.sourceDurationSeconds);
  const start = seconds(coverage.startSeconds), length = seconds(coverage.durationSeconds);
  const end = start !== undefined && length !== undefined && length > 0 && (duration === undefined || start + length <= duration + 0.01)
    ? start + length : undefined;
  const next = seconds(coverage.nextStartSeconds);
  const frames = (Array.isArray(result.frames) ? result.frames.slice(0, 16) : []).flatMap((item, ordinal) => {
    const frame = asFields(item), at = seconds(frame.timestampSeconds);
    if (at === undefined || (duration !== undefined && at > duration) || (end !== undefined && (at < start! || at > end))) return [];
    return [{ index: Number.isInteger(frame.index) && Number(frame.index) >= 1 ? Number(frame.index) : ordinal + 1, at, path: frame.path }];
  });
  const files = Array.isArray(result.observationFiles) ? result.observationFiles.slice(0, 4) : [];
  // Paths are equality keys only. Never turn a receipt path, URL or inline image into an image src.
  const pictures = files.flatMap((value, index) => {
    const file = asFields(value);
    if (!localPng(file.path) || file.mediaType !== 'image/png') return [];
    const sheet = (Array.isArray(result.contactSheets) ? result.contactSheets.slice(0, 4) : []).map(asFields)
      .find(row => row.path === file.path && Number.isInteger(row.columns) && Number(row.columns) >= 1 && Number(row.columns) <= 2
        && Number.isInteger(row.rows) && Number(row.rows) >= 1 && Number(row.rows) <= 2);
    const points = sheet && Array.isArray(sheet.frames) ? sheet.frames.slice(0, 4).flatMap(value => {
      const item = asFields(value), at = seconds(item.timestampSeconds);
      const tileValid = (item.row === undefined || Number.isInteger(item.row) && Number(item.row) >= 0 && Number(item.row) < Number(sheet.rows))
        && (item.column === undefined || Number.isInteger(item.column) && Number(item.column) >= 0 && Number(item.column) < Number(sheet.columns));
      return at !== undefined && tileValid && frames.some(frame => frame.index === item.index && frame.at === at) ? [at] : [];
    }) : frames.filter(frame => frame.path === file.path).map(frame => frame.at);
    return [{ index, label: sheet ? `采样拼图 ${index + 1}` : `采样画面 ${index + 1}`, timestamps: [...new Set(points)].map(mediaTimestamp) }];
  });
  const marker = asFields(result.mediaReadPreview);
  const previewIndices = marker.version === 1 && Array.isArray(marker.indices) && marker.indices.length <= 4
    && marker.indices.every(index => Number.isInteger(index) && index >= 0 && index < 4) && new Set(marker.indices).size === marker.indices.length
    ? marker.indices as number[] : [];
  const transcription = asFields(result.transcription);
  const transcript = typeof result.transcript === 'string' ? result.transcript.trim() : '';
  const speech = transcription.status === 'complete' ? transcription.noSpeech === true ? '该区间未识别出可辨认的语音'
    : transcript ? '该区间语音已转写' : '转写完成，未返回文本'
    : transcription.status === 'no_audio' ? '无音轨' : transcription.status === 'not_requested' ? '未请求语音转写' : '未提供转写状态';
  const mode = sampling.mode === 'overview' ? '全段概览' : sampling.mode === 'detail' ? '局部细看' : sampling.mode === 'editing' ? '剪辑检查' : '';
  const interval = end === undefined ? '未提供有效读取区间' : `${mediaTimestamp(start!)}–${mediaTimestamp(end)}`;
  const sampled = kind === 'video' ? frames.length ? `抽取 ${frames.length} 帧` : '未返回采样帧' : '';
  return { kind, duration, interval, mode, sampled, speech, frames, pictures, previewIndices,
    next: next !== undefined && end !== undefined && next >= end - 0.01 && (duration === undefined || next < duration) ? mediaTimestamp(next) : undefined,
    transcript: transcription.status === 'complete' ? transcript : '',
    summary: [`${kind === 'video' ? '视频' : '音频'}${duration === undefined ? '' : ` ${mediaTimestamp(duration)}`}`, sampled].filter(Boolean).join(' · ') };
}

export type MediaReadReceipt = NonNullable<ReturnType<typeof mediaReadReceipt>>;
