import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { saveResultAs as save } from '../../settings/saveResultAs';
import { Box, Check, ChevronDown, Copy, Download, Ellipsis, ExternalLink, Eye, FileCode2, FileSpreadsheet, FileText, FolderOpen, Gem, Layers, LoaderCircle, PackagePlus, PenTool, Presentation } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ChatGeneratedFile, ChatGeneratedMedia } from '../model/chatTypes';
import { ChatRhinoModelPreview } from './ChatRhinoModelPreview';
import { ChatGlbPreview } from './ChatGlbPreview';
import { formaExportFormats, formaExportRevision, saveFormaModelAs, type FormaExportFormat } from './saveFormaModelAs';
import { SKETCH_EXPORT_NOTICE, SKETCH_EXPORT_LIMITATIONS } from '../prototypes/prototypeSketchCopy';
import { svgPreviewDataUrl } from '../tools/chatSvgTool';
import { installChatPluginArchive, isChatPluginArchive } from '../tools/chatPluginDraft';
import { ChatHistoryPopover, type HistoryMenuItem } from './ChatHistoryOverlays';
import { ChatSvgPreview } from './ChatSvgPreview';
import { queueImagePreview, useImagePreviewWindow } from './useImagePreviewWindow';
import { canPreviewChatDocument, type ChatDocumentSource } from './ChatDocumentPreview';
import './chatFileAttachment.css';

const FORMATS: Record<string, string> = {
  file: '文件',
  blend: 'Blender 工程', fbx: 'FBX 交换文件', c4d: 'Cinema 4D 工程', png: 'PNG 图片',
  jpg: 'JPEG 图片', jpeg: 'JPEG 图片', webp: 'WebP 图片', gif: 'GIF 图片',
  exe: 'Windows 应用程序', psd: 'Photoshop 分层文件', '3dm': 'Rhino 模型', pptx: 'PowerPoint 演示文稿', sketch: 'Figma 可导入设计',
  zip: 'ZIP 压缩包', html: 'HTML 网页', htm: 'HTML 网页', svg: 'SVG 矢量图', txt: 'TXT', md: 'Markdown', markdown: 'Markdown',
  csv: 'CSV', json: 'JSON', docx: 'Word', xlsx: 'Excel', pdf: 'PDF', glb: 'GLB 3D 模型', tgz: 'TAR.GZ 压缩包',
  step: 'STEP CAD 模型', stp: 'STEP CAD 模型', mp4: 'MP4 视频', webm: 'WebM 视频', mov: 'QuickTime 视频',
  mp3: 'MP3 音频', wav: 'WAV 音频', flac: 'FLAC 音频', ogg: 'Ogg 媒体', m4a: 'M4A 音频',
};
const ICONS: Record<string, typeof FileText> = {
  blend: Box, fbx: Box, c4d: Box,
  exe: FileCode2, sketch: Gem, psd: Layers, svg: PenTool, '3dm': Box, pptx: Presentation, xlsx: FileSpreadsheet,
  csv: FileSpreadsheet, html: FileCode2, htm: FileCode2, json: FileCode2, tgz: Box, glb: Box,
};
const formatBytes = (value?: number) => {
  if (value == null || !Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${Math.round(value / 102.4) / 10} KB`;
  return `${Math.round(value / 1024 ** 2 * 10) / 10} MB`;
};
const sketchImport = '将 .sketch 文件拖入 Figma 文件列表即可导入，无需安装插件。';
const sketchInteractionHint = '复杂交互请在 Figma 中重新连接。';
type Action = 'open' | 'save' | 'folder' | 'install' | 'copy';

export function ChatGeneratedFileCard({ file, onPreview, onPreviewDocument, conversationId, onPreviewMedia, rhinoRecording, hasPlayer, quickSave }: {
  file: ChatGeneratedFile;
  hasPlayer?: boolean;
  quickSave?: boolean;
  /** Viewport captures live in media storage, outside chat_copy_generated_file's scope. */
  rhinoRecording?: boolean;
  conversationId?: string;
  onPreviewMedia?: (media: ChatGeneratedMedia) => void;
  onPreview?: () => void;
  onPreviewDocument?: (source: ChatDocumentSource) => void;
}) {
  const [busy, setBusy] = useState<Action | null>(null);
  const locked = useRef(false);
  const [copied, setCopied] = useState(false);
  const [savedPath, setSavedPath] = useState<string>();
  const [installation, setInstallation] = useState<string>();
  const [error, setError] = useState('');
  const [mediaFailed, setMediaFailed] = useState(false);
  const [svgOpen, setSvgOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [formatsOpen, setFormatsOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const notesId = useId();
  const extension = file.name.match(/[^./\\]\.([^./\\]+)$/)?.[1]?.toLowerCase();
  const format = extension === 'sketch' || extension === 'glb' ? extension : file.format?.toLowerCase() || extension || 'file';
  const formaRevision = format === 'glb' ? formaExportRevision(file, conversationId) : undefined;
  const isSketch = format === 'sketch';
  const isPluginDraft = format === 'tgz' && file.id.startsWith('plugin-draft-');
  const mediaKind = file.mimeType?.startsWith('video/') ? 'video' : file.mimeType?.startsWith('audio/') ? 'audio' : undefined;
  const mediaSource = useMemo(() => {
    if (hasPlayer || !mediaKind || !/^(?:[a-z]:[\\/]|\/(?!\/))/i.test(file.path)) return;
    try { return convertFileSrc(file.path); } catch { return undefined; }
  }, [file.path, mediaKind, hasPlayer]);
  const canInstall = isPluginDraft && isChatPluginArchive(file);
  const installed = installation || file.pluginInstallation;
  const inlineSvg = useMemo(() => format === 'svg' ? svgPreviewDataUrl(file.svgSource) : undefined, [format, file.svgSource]);
  const { messageId, callId } = file.svgReceipt ?? {};
  const [thumbnail, setThumbnail] = useState<{ key: string; url?: string }>();
  const svgKey = !inlineSvg && format === 'svg' && conversationId && messageId && callId
    ? JSON.stringify([conversationId, messageId, callId, file.path]) : undefined;
  const { container, active, placeholder } = useImagePreviewWindow<HTMLDivElement>(!!svgKey, svgOpen);
  useEffect(() => {
    if (!svgKey || !active) { setThumbnail(undefined); return; }
    let current = true;
    const cancel = queueImagePreview(async () => {
      try {
        const url = await invoke<string>('chat_preview_reply_image', { conversationId, messageId, callId, path: file.path });
        if (current) setThumbnail({ key: svgKey, url: url.startsWith('data:image/png;base64,') ? url : undefined });
      } catch { if (current) setThumbnail({ key: svgKey }); }
    });
    return () => { current = false; cancel(); };
  }, [svgKey, conversationId, messageId, callId, file.path, active]);
  const svgUrl = inlineSvg ?? (svgKey && thumbnail?.key === svgKey ? thumbnail.url : undefined);
  const FileIcon = ICONS[format] ?? FileText;
  const warnings = [...new Set(file.warnings?.map(s => s.trim()).filter(s => s && (!isSketch || s !== SKETCH_EXPORT_NOTICE)))];
  const notes = [...new Set([
    ...(isSketch ? [sketchImport] : []),
    ...(isSketch && !warnings.includes(SKETCH_EXPORT_LIMITATIONS) ? [sketchInteractionHint] : []),
    ...warnings,
  ])];
  const info = [isPluginDraft ? 'Harness 插件包' : FORMATS[format] ?? format.toUpperCase(), file.revision != null ? `版本 ${file.revision}` : '',
    file.slideCount ? `${file.slideCount} 页` : '', formatBytes(file.size)].filter(Boolean).join(' · ');
  const closeMenu = useCallback((restoreFocus = true) => {
    setMenuOpen(false);
    setFormatsOpen(false);
    if (restoreFocus) more.current?.focus({ preventScroll: true });
  }, []);
  const closeSvg = useCallback(() => setSvgOpen(false), []);
  useEffect(() => {
    if (!savedPath && !copied) return;
    const timer = window.setTimeout(() => { setSavedPath(undefined); setCopied(false); }, 2000);
    return () => window.clearTimeout(timer);
  }, [savedPath, copied]);
  useEffect(() => setMediaFailed(false), [file.path]);

  const run = async (action: Action | FormaExportFormat) => {
    if (locked.current) return;
    locked.current = true; setBusy(typeof action === 'string' ? action : 'save'); setSavedPath(undefined); setCopied(false); setError('');
    try {
      if (typeof action !== 'string') {
        if (formaRevision) setSavedPath(await saveFormaModelAs(formaRevision, file.name, action) ?? undefined);
      } else if (action === 'copy') {
        await writeText(file.path);
        setCopied(true);
      } else if (action === 'install') {
        const outcome = await installChatPluginArchive(file);
        if (outcome.installed) setInstallation(outcome.message);
        else setError(outcome.message);
      } else if (action === 'save') {
        if (!conversationId) throw new Error('缺少文件所属会话，请从原对话另存。');
        const destination = await save({ defaultPath: file.name,
          ...(extension && { filters: [{ name: FORMATS[format] ?? format.toUpperCase(), extensions: [extension] }] }) });
        if (destination) { await invoke('chat_copy_generated_file', { conversationId, sourcePath: file.path, destinationPath: destination }); setSavedPath(destination); }
      } else { await invoke(action === 'folder' ? 'show_in_folder' : 'open_file', { path: file.path }); }
    } catch (reason) { setError(String(reason || '文件操作失败')); }
    finally { locked.current = false; setBusy(null); }
  };
  const documentPreview = onPreviewDocument && canPreviewChatDocument(file.name)
    ? () => onPreviewDocument({ kind: 'generated', path: file.path, name: file.name })
    : undefined;
  const preview = svgUrl ? () => setSvgOpen(true) : onPreview ?? documentPreview;
  const previewTitle = svgUrl ? '预览 SVG 矢量图'
    : isSketch || format === 'zip' ? '预览交互原型'
    : onPreview ? '预览 HTML' : '预览文档';
  const installPrimary = canInstall && !installed;
  const localPath = /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(file.path) && !/\p{Cc}/u.test(file.path);
  const primaryLabel = installPrimary ? '安装插件' : preview ? '预览' : isSketch ? '另存为' : isPluginDraft ? '定位文件' : '打开';
  const PrimaryIcon = busy ? LoaderCircle : installPrimary ? PackagePlus : preview ? Eye : isSketch ? Download : isPluginDraft ? FolderOpen : ExternalLink;
  const menuAction = (action: () => void) => () => { closeMenu(); action(); };
  const items: HistoryMenuItem[] = [];
  if (svgUrl && onPreview) items.push({ label: '预览 HTML', icon: <Eye />, action: menuAction(onPreview) });
  if (preview && !isSketch) items.push({ label: '打开文件', icon: <ExternalLink />, action: menuAction(() => void run('open')) });
  if (isPluginDraft) {
    if (installPrimary) items.push({ label: '定位文件', icon: <FolderOpen />, action: menuAction(() => void run('folder')) });
    if (canInstall && installed) items.push({ label: '安装插件', icon: <PackagePlus />, action: menuAction(() => void run('install')) });
    items.push({ label: '打开压缩包', icon: <ExternalLink />, action: menuAction(() => void run('open')) });
  }
  else {
    if (formaRevision) items.push({ label: '另存为…', icon: <Download />, submenu: true, action: () => setFormatsOpen(true) });
    else if (!isSketch || preview) items.push({ label: '另存为…', icon: <Download />, action: menuAction(() => void run('save')) });
    items.push({ label: '定位文件', icon: <FolderOpen />, action: menuAction(() => void run('folder')) });
  }

  return <div className="chat-file-attachment" role="group" aria-label={`生成文件：${file.name}`}
    ref={container} style={svgKey && !thumbnail && placeholder ? { minHeight: placeholder.height } : undefined}>
    <FileIcon size={24} strokeWidth={1.55} className="chat-file-attachment__glyph" data-format={format} aria-hidden="true" />
    <div className="chat-file-attachment__copy">
      <strong title={file.name} dir="auto">{file.name}</strong>
      <div className="chat-file-attachment__meta">
        <span>{info}</span>
        {localPath && <>
          {quickSave && conversationId && !isSketch && !isPluginDraft && !formaRevision && !rhinoRecording &&
            <button type="button" className="chat-file-attachment__location" title={'另存为 · ' + file.name}
              disabled={!!busy} onClick={() => void run('save')}><Download size={12} aria-hidden="true" />另存为</button>}
          {primaryLabel !== '定位文件' && <button type="button" className="chat-file-attachment__location"
            title={'定位文件 · ' + file.path} disabled={!!busy} onClick={() => void run('folder')}>
            <FolderOpen size={12} aria-hidden="true" />定位文件</button>}
          <button type="button" className="chat-file-attachment__location" title={'复制路径 · ' + file.path}
            disabled={!!busy} onClick={() => void run('copy')} aria-live="polite">
            {copied ? <><Check size={12} aria-hidden="true" />已复制</> : <><Copy size={12} aria-hidden="true" />复制路径</>}</button>
        </>}
        {(notes.length > 0) && <button type="button" className="chat-file-attachment__notes-toggle" aria-expanded={notesOpen}
          aria-controls={notesId} onClick={() => setNotesOpen(!notesOpen)}>{isSketch ? '导入说明' : '文件说明'}<ChevronDown size={11} aria-hidden="true" /></button>}
      </div>
    </div>
    <div className="chat-file-attachment__actions">
      <button type="button" className="chat-file-attachment__primary" title={installPrimary ? '安装并启用此插件' : preview ? previewTitle : isSketch || isPluginDraft ? primaryLabel : '打开文件'}
        disabled={!!busy} onClick={installPrimary ? () => void run('install') : preview ?? (() => void run(isPluginDraft ? 'folder' : isSketch ? 'save' : 'open'))}>
        <PrimaryIcon size={15} className={busy ? 'chat-spin' : undefined} aria-hidden="true" /><span>{primaryLabel}</span>
      </button>
      {!rhinoRecording && <button type="button" ref={more} className="chat-file-attachment__more" aria-label="更多文件操作" title="更多文件操作"
        aria-haspopup="menu" aria-expanded={menuOpen} disabled={!!busy} onClick={() => menuOpen ? closeMenu(false) : setMenuOpen(true)}
        onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setMenuOpen(true); } }}><Ellipsis size={17} aria-hidden="true" /></button>}
    </div>
    {menuOpen && more.current && <ChatHistoryPopover anchor={more.current} label="文件操作" align="end" items={items} onClose={closeMenu}
      onBack={() => setFormatsOpen(false)} submenu={formaRevision && formatsOpen ? { label: '另存为…', items: formaExportFormats.map(option => ({
        label: `${option.name}（${option.extensions.map(ext => '.' + ext).join(' / ')}）`, action: menuAction(() => void run(option)),
      })) } : undefined} />}
    {(notes.length > 0) && <div id={notesId} className="chat-file-attachment__notes" hidden={!notesOpen}>
      {notes.map(note => <p key={note}>{note}</p>)}
    </div>}
    {error && <p className="chat-file-attachment__error" role="alert">{error}</p>}
    {savedPath && <p className="chat-file-attachment__saved" role="status"><Check size={13} />{formaRevision ? '已保存至 ' + savedPath : '已保存'}</p>}
    {formaRevision && busy === 'save' && <p className="chat-file-attachment__saved" role="status">正在另存为…</p>}
    {busy === 'install' && <p className="chat-file-attachment__saved" role="status">正在安装插件…</p>}
    {installed && <p className="chat-file-attachment__saved" role="status"><Check size={13} />{installed}</p>}
    {svgUrl && <button type="button" className="chat-file-attachment__thumbnail" onClick={() => setSvgOpen(true)} aria-label="放大预览 SVG"><img src={svgUrl} alt={file.name} loading="lazy"
      onError={() => { if (svgKey) setThumbnail({ key: svgKey }); }} /></button>}
    {svgKey && thumbnail?.key === svgKey && !svgUrl && <p className="chat-file-attachment__saved" role="status">此 SVG 暂时无法预览。</p>}
    {format === '3dm' && file.directPlan === undefined && (file.previewPath || conversationId) && <ChatRhinoModelPreview key={file.path + (conversationId ?? '')}
      path={file.path} previewPath={file.previewPath} studioView={file.studioView} conversationId={conversationId} onPreview={onPreviewMedia} />}
    {(format === 'glb' || (format === '3dm' && file.directPlan !== undefined)) &&
      <ChatGlbPreview key={file.path} file={file} directPlan={format === '3dm' ? file.directPlan : undefined} />}
    {mediaSource && !mediaFailed && (mediaKind === 'video'
      ? <video className="chat-file-attachment__media" src={mediaSource} controls preload={rhinoRecording ? 'metadata' : 'none'} aria-label={`播放视频：${file.name}`} onError={() => setMediaFailed(true)} />
      : <audio className="chat-file-attachment__media" src={mediaSource} controls preload="none" aria-label={`播放音频：${file.name}`} onError={() => setMediaFailed(true)} />)}
    {rhinoRecording && (!mediaSource || mediaFailed) && <p className="chat-file-attachment__saved" role="status">聊天内无法播放此录像，可点“打开”使用系统播放器，或点“定位文件”检查原文件。</p>}
    {!rhinoRecording && mediaSource && mediaFailed && <p className="chat-file-attachment__saved" role="status">此文件暂无法在聊天中播放，可另存后用播放器打开。</p>}
    {svgOpen && svgUrl && <ChatSvgPreview name={file.name} source={inlineSvg ? file.svgSource : undefined} url={svgUrl} onClose={closeSvg} />}
  </div>;
}
