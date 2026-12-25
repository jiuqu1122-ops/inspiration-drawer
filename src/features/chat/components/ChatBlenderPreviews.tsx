import { ChevronRight, Images, ImageOff } from 'lucide-react';
import { useState } from 'react';
import { isModelFileName } from './chatModelFileLinks';
import { parseChatToolResult, type ChatGeneratedFile, type ChatGeneratedMedia, type ChatMessage } from '../model/chatTypes';
import { publicStageProgress } from '../runtime/chatStageProgress';
import { generatedMediaSource } from './ChatGeneratedImageCard';

export type BlenderPreview = ChatGeneratedMedia & { renderCallId?: string; sha256?: string };
type PreviewHandler = (image: ChatGeneratedMedia, related: ChatGeneratedMedia[]) => void;

// This is a wake-up signal only. Native reads the persisted receipts again,
// validates the command, job and file before returning any preview.
export function blenderPreviewReceipts({ id, role, toolCalls }: Pick<ChatMessage, 'id' | 'role' | 'toolCalls'>) {
  const receipts: string[] = [];
  let includeNative = false;
  if (role !== 'assistant' || !toolCalls.some(c => c.toolName === 'local_project' || c.toolName === 'run_command')) {
    return { receipts, includeNative };
  }
  const jobs = new Map<string, string>();
  const logged = new Set<string>();
  const completed = new Set<string>();
  for (const call of toolCalls) {
    if (call.messageId !== id || call.status !== 'completed' || !call.resultJson) continue;
    if (call.toolName === 'job_output') {
      const item = parseChatToolResult(call.resultJson) as { source?: string; nativeTool?: string; text?: string;
        job?: { id?: string; status?: string; exitCode?: number }; commandFailed?: boolean; pending?: boolean } | null;
      const jobId = item?.job?.id;
      if (item?.source !== 'dsh-native' || item.nativeTool !== call.toolName || !jobId) continue;
      if (typeof item.text === 'string' && item.text.includes('Saved: ')) logged.add(jobId);
      if (!item.pending && !item.commandFailed && item.job?.status === 'completed' && item.job.exitCode === 0) completed.add(jobId);
      continue;
    }
    if (!['run_command', 'local_project'].includes(call.toolName) || !/blender/i.test(call.argumentsJson)) continue;
    const item = parseChatToolResult(call.resultJson) as { source?: string; nativeTool?: string; exitCode?: number;
      kind?: string; jobId?: string } | null;
    if (!item || (call.toolName === 'run_command' && (item.source !== 'dsh-native' || item.nativeTool !== call.toolName))) continue;
    const saved = call.resultJson.includes('Saved: ');
    if (call.toolName === 'run_command' && item.jobId && (item.kind === 'background' || item.kind === 'promoted')) {
      jobs.set(item.jobId, call.id);
      if (saved) logged.add(item.jobId);
    } else if (saved && item.exitCode === 0) {
      receipts.push(call.id);
      if (call.toolName === 'run_command') includeNative = true;
    }
  }
  for (const [jobId, callId] of jobs) {
    if (!completed.has(jobId) || !logged.has(jobId)) continue;
    receipts.push(callId);
    includeNative = true;
  }
  return { receipts, includeNative };
}

const directions: Record<string, string> = {
  hero: '主视角', top: '俯视图', bottom: '仰视图', front: '正视图', side: '侧视图',
  rear: '后视图', back: '后视图', left: '左视图', right: '右视图', detail: '细节图',
  perspective: '透视图', iso: '等轴测图', wireframe: '线框图',
};

function viewLabel(name: string | undefined, index: number) {
  const stem = name?.replace(/\.[^.]+$/, '').toLowerCase() ?? '';
  const angle = stem.split(/[\s._-]+/).filter(word => Object.prototype.hasOwnProperty.call(directions, word));
  // A numbered frame or an ambiguous name is not evidence of a camera angle.
  return angle.length === 1 ? directions[angle[0]] : '视图 ' + (index + 1);
}

function renderBatches(media: BlenderPreview[]) {
  // The native reader returns verified receipts newest first, in render order within each call.
  const batches = new Map<string, BlenderPreview[]>();
  for (const image of media) {
    const key = image.renderCallId || image.id.replace(/:blender:\d+$/, '');
    const batch = batches.get(key);
    if (batch) batch.push(image);
    else batches.set(key, [image]);
  }
  return Array.from(batches.values());
}

// A verified render log is not proof that a model was delivered. Legacy turns
// linked a local .blend instead of issuing a file card. Never open that text path.
export function splitBlenderPreviews(message: ChatMessage, files: ChatGeneratedFile[], media: BlenderPreview[]) {
  const showModel = media.length > 0 && message.status === 'completed' && (
    files.some(file => isModelFileName(file.name)) ||
    (!files.length && /[a-z]:[\\/][^\r\n]*?\.blend\b/i.test(message.content))
  );
  if (!showModel) return { model: [], checks: media };
  const [model, ...older] = renderBatches(media);
  return { model, checks: older.flat() };
}

function stageNote(message: ChatMessage) {
  const live = message.status === 'streaming';
  if (message.content.trim() && (live || message.status === 'completed')) return '';
  const steps = message.thinkingSteps ?? [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.type !== 'progress' || step.status !== 'completed' || !step.detail) continue;
    const text = publicStageProgress(step.detail).replace(/(\*\*|__|^#{1,6}\s+)/gm, '').trim();
    if (text) {
      const excerpt = text.length <= 220 ? text : text.slice(0, 219).trimEnd() + '…';
      return live ? excerpt : <><strong>上次进展</strong>{'\n'}{excerpt}</>;
    }
  }
  if (live) return 'Blender 已输出一组渲染图，任务仍在进行中。';
  return message.status === 'completed' ? '以下是本轮保留的渲染预览。' : '以下是任务中断前留下的渲染预览。';
}

function Thumbnail({ image, label, onOpen }: { image: BlenderPreview; label: string; onOpen?: () => void }) {
  const [failed, setFailed] = useState(false);
  const src = generatedMediaSource(image);
  const unavailable = failed || !src;
  return <button type="button" className="chat-blender-previews__item" disabled={!onOpen || unavailable}
    aria-label={unavailable ? label + '，图片不可用' : '放大查看' + label}
    title={image.name} onClick={onOpen}>
    {unavailable
      ? <span className="chat-blender-previews__missing"><ImageOff size={16} />无法预览</span>
      : <img alt="" src={src} onError={() => setFailed(true)} loading="lazy" decoding="async" draggable={false} />}
    <span>{label}</span>
  </button>;
}

function RenderStrip({ batch, onPreview }: { batch: BlenderPreview[]; onPreview?: PreviewHandler }) {
  const labels = batch.map((image, index) => viewLabel(image.name, index));
  return <div className="chat-blender-previews__strip">
    {batch.map((image, i) => <Thumbnail key={image.id} image={image}
      label={labels.indexOf(labels[i]) === labels.lastIndexOf(labels[i]) ? labels[i] : labels[i] + ' ' + (i + 1)}
      onOpen={onPreview && (() => onPreview(image, batch))} />)}
  </div>;
}

export function ChatBlenderPreviews({ message, media, onPreview, inspection }: {
  message: ChatMessage;
  inspection?: boolean;
  media: BlenderPreview[];
  onPreview?: PreviewHandler;
}) {
  const [latest, ...older] = renderBatches(media);
  if (!latest) return null;
  const note = inspection ? '' : stageNote(message);
  const title = inspection ? 'Blender 渲染检查' : 'Blender 渲染预览';
  return <section className="chat-blender-previews" aria-label={title}>
    {note && <p className="chat-blender-previews__note">{note}</p>}
    <div className="chat-blender-previews__heading">
      <Images size={14} aria-hidden="true" />
      <strong>{title}</strong>
      <span>{older.length > 0 && '最新一组 · '}{latest.length} 张</span>
    </div>
    <RenderStrip key={latest[0].id} batch={latest} onPreview={onPreview} />
    {older.length > 0 && <details key={latest[0].id + ':history'}>
      <summary><ChevronRight size={13} aria-hidden="true" />{older.length === 1 ? '上一组' : '较早的渲染'} · {media.length - latest.length} 张</summary>
      {older.map((batch, i) => <div key={batch[0].id}>
        {older.length > 1 && <div className="chat-blender-previews__heading">第 {older.length - i} 组 · {batch.length} 张</div>}
        <RenderStrip batch={batch} onPreview={onPreview} />
      </div>)}
    </details>}
  </section>;
}
