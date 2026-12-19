import { ThemeView } from '../../drawer/components/WorkbenchThemeViews';
import { DrawerAssetWindow } from '../../drawer/components/DrawerAssetWindow';
import type { BufferItem } from '../../../types';
import { useAutosizeChatInput } from './useAutosizeChatInput';
import { Archive, ArrowUp, Bot, Check, ChevronDown, Download, FileJson, ListChecks, LoaderCircle, MessageSquare, Paperclip, Plus, ScanLine, Shield, SlidersHorizontal, Square, Target, Workflow } from 'lucide-react';
import { open } from '@tauri-apps/plugin-dialog';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { ChatImageModelOption, PendingChatAttachment } from '../model/chatTypes';
import { createDrawerChatAttachments, createPendingChatAttachments, drawerAttachmentSource } from '../attachments/chatLocalFileAttachments';
import { getChatClipboardPaste } from '../attachments/chatClipboardAttachments';
import { isAutomaticChatModel } from '../runtime/chatModelSelection';
import { clearReasoningPreference } from '../runtime/chatReasoning';
import { ChatReasoningSelect, useChatReasoning } from './ChatReasoningPicker';
import { ChatAttachmentList } from './ChatAttachmentList';
import { ChatImageSettings, type ChatImagePickerName } from './ChatImageSettings';
import { readComposerTrigger, removeComposerTrigger, type SkillMention } from './chatComposerMenu';

const compactModelLabel = (value: string) => (
  isAutomaticChatModel(value)
    ? '选择模型'
    : value
      .replace(/^gpt-(\d+)[.-](\d+)(?=-|$)/i, 'GPT-$1.$2')
      .replace(/^gpt-(?=\d)/i, 'GPT-')
      .replace(/-astra$/i, ' Astra')
      .replace(/-codex-spark$/i, ' Spark')
      .replace(/-mini$/i, ' Mini')
      .replace(/-sol$/i, ' Sol')
      .replace(/-terra$/i, ' Terra')
      .replace(/-luna$/i, ' Luna')
);

const workspaceCommands = [
  { id: 'file', label: '添加文件', icon: Paperclip },
  { id: 'drawer', label: '添加抽屉文件', icon: Archive },
  { id: 'agent', label: '智能体和技能', icon: Bot },
  { id: 'goal', label: '会话目标', icon: Target },
  { id: 'plan', label: '计划模式', icon: ListChecks },
  { id: 'feedback', label: '记录反馈', icon: MessageSquare },
  { id: 'compact', label: '压缩上下文', icon: ScanLine },
  { id: 'permission', label: '会话权限', icon: Shield },
  { id: 'model', label: '选择模型', icon: SlidersHorizontal },
  { id: 'export', label: '导出会话日志', icon: Download },
  { id: 'workflow', label: '画布工作流', icon: Workflow },
] as const;

export type WorkspaceCommand = typeof workspaceCommands[number]['id'];

export function ChatComposer({
  workbench = false,
  canvas = false,
  workbenchWelcome = false,
  workspaceContext,
  permissionControl,
  nativeMenuActions,
  onWorkspaceCommand,
  onReference,
  mentions,
  onChooseMention,
  onOpenMentions,
  mentionsLoading,
  value,
  onChange,
  attachments,
  onAttachmentsChange,
  onPasteAttachments,
  importingAttachments = false,
  attachmentImportProgress,
  onCancelAttachmentImport,
  onSend,
  onStop,
  busy,
  stoppable,
  canAppendToActiveTurn = false,
  model,
  reasoningConversationId,
  modelOptions,
  modelOptionsLoading = false,
  onRefreshModelOptions,
  onModelChange,
  imageModel,
  imageModelOptions,
  onImageModelChange,
  imageAspectRatio,
  imageAspectRatioOptions,
  onImageAspectRatioChange,
  imageQuality,
  imageQualityOptions,
  onImageQualityChange,
  imageMaskMode = 'off',
  onImageMaskModeChange,
  imageMaskAttachmentId = '',
  onImageMaskAttachmentChange,
  imageResolution,
  imageResolutionOptions,
  onImageResolutionChange,
  onChooseWorkflow,
}: {
  workbench?: boolean;
  canvas?: boolean;
  workbenchWelcome?: boolean;
  workspaceContext?: ReactNode;
  permissionControl?: ReactNode;
  nativeMenuActions?: import('../../drawer/drawerNativeExtensions').NativePluginAction[];
  onWorkspaceCommand?: (command: WorkspaceCommand) => void;
  onReference?: (query: string, cleanDraft: string) => void;
  mentions?: SkillMention[];
  onChooseMention?: (mention: SkillMention) => Promise<boolean>;
  onOpenMentions?: () => void;
  mentionsLoading?: boolean;
  value: string;
  onChange: (value: string) => void;
  attachments: PendingChatAttachment[];
  onAttachmentsChange: (value: PendingChatAttachment[]) => void;
  onPasteAttachments?: (files: File[]) => void | Promise<void>;
  importingAttachments?: boolean;
  attachmentImportProgress?: number;
  onCancelAttachmentImport?: () => void;
  onSend: () => void;
  onStop: () => void;
  busy: boolean;
  stoppable: boolean;
  canAppendToActiveTurn?: boolean;
  model: string;
  reasoningConversationId?: string;
  modelOptions: string[];
  modelOptionsLoading?: boolean;
  onRefreshModelOptions?: () => void | Promise<unknown>;
  onModelChange: (model: string) => void;
  imageModel: string;
  imageModelOptions: ChatImageModelOption[];
  onImageModelChange: (value: string) => void;
  imageAspectRatio: string;
  imageAspectRatioOptions: ChatImageModelOption[];
  onImageAspectRatioChange: (value: string) => void;
  imageQuality?: string;
  imageQualityOptions?: ChatImageModelOption[];
  onImageQualityChange?: (quality: string) => void;
  imageMaskMode?: 'off' | 'on';
  onImageMaskModeChange?: (value: 'off' | 'on') => void;
  imageMaskAttachmentId?: string;
  onImageMaskAttachmentChange?: (id: string) => void;
  imageResolution: string;
  imageResolutionOptions: ChatImageModelOption[];
  onImageResolutionChange: (value: string) => void;
  onChooseWorkflow?: () => void;
}) {
  const [drawerPicker, setDrawerPicker] = useState(false);
  const pickDrawerFiles = (items: BufferItem[]) => {
    const added = createDrawerChatAttachments(items, attachments);
    onAttachmentsChange([...attachments, ...added]);
    const notes = items.filter(item => item.type === 'text').map(item => item.content).filter(Boolean);
    if (notes.length) onChange([value, ...notes].filter(Boolean).join('\n\n'));
    setDrawerPicker(false);
    textareaRef.current?.focus();
  };
  const hasDraft = Boolean(value.trim() || attachments.length);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pasteFallback = useRef<number | undefined>(undefined);
  const clearPasteFallback = useCallback(() => {
    window.clearTimeout(pasteFallback.current);
    pasteFallback.current = undefined;
  }, []);
  useEffect(() => clearPasteFallback, [clearPasteFallback]);
  useAutosizeChatInput(textareaRef, value);
  const modelPickerRef = useRef<HTMLDivElement>(null);
  const [openPicker, setOpenPicker] = useState<ChatImagePickerName | 'llm' | 'effort' | null>(null);
  const modelOpen = openPicker === 'llm' || openPicker === 'effort';
  const reasoning = useChatReasoning(reasoningConversationId, isAutomaticChatModel(model) ? '' : model, modelOpen);
  const modelLabel = model ? compactModelLabel(model) : modelOptionsLoading ? '正在加载模型…' : '选择模型';
  const setModelOpen = useCallback((next: boolean) => setOpenPicker(next ? 'llm' : null), []);
  const [imageSettingsOpen, setImageSettingsOpen] = useState(false);
  const imageSettingsId = useId();
  const imageSettingsRef = useRef<HTMLDivElement>(null);
  const [attachmentMenuOpen, setAttachmentMenuOpen] = useState(false);
  const attachmentMenuRef = useRef<HTMLDivElement>(null);
  const [dismissedQuery, setDismissedQuery] = useState('');
  const [commandIndex, setCommandIndex] = useState(0);
  const [cursor, setCursor] = useState<{ text: string; caret: number }>();
  const cursorPosition = cursor?.text === value ? cursor.caret : value.length;
  const trigger = workbench && !attachmentMenuOpen && dismissedQuery !== value && cursorPosition >= 0
    ? readComposerTrigger(value, cursorPosition) : undefined;
  const slash = trigger?.kind === 'command' ? trigger.query.toLowerCase() : undefined;
  const mention = trigger?.kind === 'mention' && (onChooseMention || onReference) ? trigger.query.toLowerCase() : undefined;
  const picking = useRef(false);
  const menuId = useId();
  const visibleSkills = mention == null || !onChooseMention ? [] : (mentions ?? []).filter(skill =>
    !mention || [skill.name, skill.description, skill.label, skill.guide?.group ?? ''].some(text => text.toLowerCase().includes(mention)));
  const commands = workspaceCommands.filter(item => item.id === 'workflow' ? onChooseWorkflow
    : canvas && ['permission', 'plan', 'goal'].includes(item.id) ? false
    : item.id === 'file' || item.id === 'drawer' || item.id === 'model' || onWorkspaceCommand);
  const visibleCommands = commands.filter(item => slash == null || item.id.startsWith(slash) || item.label.includes(slash));
  const commandMenuOpen = attachmentMenuOpen || mention != null || slash != null && visibleCommands.length > 0;
  const resultCount = mention != null ? visibleSkills.length + Number(!!onReference) : visibleCommands.length;
  const selectedIndex = commandIndex < resultCount ? commandIndex : 0;
  const showingMentions = mention != null;
  const wasShowingMentions = useRef(false);
  useEffect(() => {
    if (showingMentions && !wasShowingMentions.current) onOpenMentions?.();
    wasShowingMentions.current = showingMentions;
  }, [showingMentions, onOpenMentions]);
  useEffect(() => {
    if (commandMenuOpen) attachmentMenuRef.current?.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
  }, [commandMenuOpen, selectedIndex, resultCount]);
  const setImagePickerOpen = useCallback((value: ChatImagePickerName | null) => {
    setOpenPicker(value);
    if (value) setAttachmentMenuOpen(false);
  }, []);
  useEffect(() => {
    if (!modelOpen) return;
    const close = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!modelPickerRef.current?.contains(target)) setModelOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setModelOpen(false);
        modelPickerRef.current?.querySelector<HTMLButtonElement>('.chat-model-trigger')?.focus();
      }
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [modelOpen, setModelOpen]);
  useEffect(() => {
    if (!commandMenuOpen) return;
    const close = (event: PointerEvent) => {
      if (!attachmentMenuRef.current?.contains(event.target as Node) && event.target !== textareaRef.current) {
        setAttachmentMenuOpen(false);
        setDismissedQuery(value);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) { setAttachmentMenuOpen(false); setDismissedQuery(value); } };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', onKeyDown);
    return () => { window.removeEventListener('pointerdown', close); window.removeEventListener('keydown', onKeyDown); };
  }, [commandMenuOpen, value]);
  useEffect(() => {
    if (!workbench || !imageSettingsOpen) return;
    const close = (event: PointerEvent) => {
      if (!imageSettingsRef.current?.contains(event.target as Node)) setImageSettingsOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !openPicker) setImageSettingsOpen(false);
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', escape);
    };
  }, [workbench, imageSettingsOpen, openPicker]);
  const addPaths = (paths: string[]) => {
    const added = createPendingChatAttachments(paths, attachments);
    onAttachmentsChange([...attachments, ...added]);
  };
  const chooseFiles = async () => {
    const selected = await open({ multiple: true });
    if (!selected) return;
    addPaths(Array.isArray(selected) ? selected : [selected]);
  };
  const runCommand = (command: WorkspaceCommand) => {
    setAttachmentMenuOpen(false);
    if (trigger?.kind === 'command') onChange(removeComposerTrigger(value, trigger));
    if (command === 'file') void chooseFiles();
    else if (command === 'drawer') setDrawerPicker(true);
    else if (command === 'workflow') onChooseWorkflow?.();
    else if (command === 'model') { void onRefreshModelOptions?.(); setModelOpen(true); }
    else onWorkspaceCommand?.(command);
  };
  const chooseMention = async (index: number) => {
    if (trigger?.kind !== 'mention' || picking.current) return;
    const choice = visibleSkills[index];
    const cleanDraft = removeComposerTrigger(value, trigger);
    if (!choice) {
      if (onReference) {
        setDismissedQuery(value);
        onReference(trigger.query, cleanDraft);
      }
      return;
    }
    if (!onChooseMention) return;
    picking.current = true;
    try {
      if (!await onChooseMention(choice) || textareaRef.current?.value !== value) return;
      onChange(cleanDraft);
      setDismissedQuery(cleanDraft);
      requestAnimationFrame(() => {
        const area = textareaRef.current;
        if (area?.value !== cleanDraft) return;
        area.focus();
        area.setSelectionRange(trigger.start, trigger.start);
      });
    } finally { picking.current = false; }
  };
  const submit = () => {
    if (importingAttachments) return;
    const draft = textareaRef.current?.value ?? value;
    if (mention != null) { void chooseMention(selectedIndex); return; }
    if (slash != null && visibleCommands[selectedIndex]) { runCommand(visibleCommands[selectedIndex].id); return; }
    if (draft.trim() || attachments.length) onSend();
  };
  const attachmentPicker = (
    <div className={`chat-attachment-picker${trigger && commandMenuOpen ? ' has-query' : ''}`} ref={attachmentMenuRef}>
      <button type="button" onClick={() => { setAttachmentMenuOpen(!commandMenuOpen); setDismissedQuery(value); setOpenPicker(null); }} aria-haspopup="menu" aria-expanded={commandMenuOpen} aria-label={workbench ? '添加与命令' : '添加附件'} title={workbench ? '添加与命令' : '添加附件'}>
        {workbench ? <Plus size={19} /> : <Paperclip size={15} />}
      </button>
      {mention != null && <div className="chat-attachment-menu chat-command-menu chat-mention-menu" role="menu" id={menuId} aria-label="选择智能体或引用">
        {visibleSkills.map((skill, index) => <button type="button" role="menuitem" id={menuId + '-' + index}
          key={skill.kind === 'dsh' ? JSON.stringify([skill.provider, skill.name]) : skill.id}
          className={index === selectedIndex ? 'is-selected' : ''} onMouseDown={event => event.preventDefault()} onClick={() => void chooseMention(index)}>
          <Bot size={14} />
          <span>
            <strong>{skill.name}</strong>
            {skill.description && <small>{skill.description}</small>}
            {skill.guide && <small>示例「{skill.guide.example}」</small>}
          </span>
          <small>{skill.label}</small>
        </button>)}
        {mentionsLoading && <small role="status">正在读取 DSH 技能…</small>}
        {!mentionsLoading && visibleSkills.length === 0 && <small role="status">没有匹配的智能体</small>}
        {onReference && <button type="button" role="menuitem" id={menuId + '-' + visibleSkills.length}
          className={selectedIndex === visibleSkills.length ? 'is-selected' : ''} onClick={() => void chooseMention(visibleSkills.length)}>
          <MessageSquare size={14} /><span>{canvas ? '引用其他会话' : '引用文件或会话'}</span>
        </button>}
      </div>}
      {commandMenuOpen && workbench && mention == null && <div className="chat-attachment-menu chat-command-menu" role="menu" id={menuId} aria-label="添加与命令">
        {visibleCommands.map(({ id, label, icon: Icon }, index) => <button type="button" role="menuitem" key={id}
          id={menuId + '-' + index} className={slash != null && index === selectedIndex ? 'is-selected' : ''} onClick={() => runCommand(id)}>
          <Icon size={14} /><span>{label}</span><small>/{id}</small>
        </button>)}
        {slash == null && nativeMenuActions?.map(action => <button type="button" role="menuitem" key={action.id} title={action.plugin}
          onClick={() => { setAttachmentMenuOpen(false); action.run(); }}><span>{action.label}</span></button>)}
      </div>}
      {commandMenuOpen && !workbench && <div className="chat-attachment-menu" role="menu" aria-label="添加附件">
        <button type="button" role="menuitem" onClick={() => { setAttachmentMenuOpen(false); void chooseFiles(); }}><FileJson size={14} /><span>本地文件</span></button>
        <button type="button" role="menuitem" onClick={() => runCommand('drawer')}><Archive size={14}/><span>添加抽屉文件</span></button>
        {onChooseWorkflow && <button type="button" role="menuitem" onClick={() => { setAttachmentMenuOpen(false); onChooseWorkflow(); }}><Workflow size={14} /><span>画布工作流</span></button>}
      </div>}
    </div>
  );
  const imageSettingsPanel = (
    <div className="chat-composer__image-settings" id={imageSettingsId} role={workbench ? 'group' : undefined} aria-label={workbench ? '图像生成设置' : undefined}>
      {workbench && <h2>图像生成</h2>}
      <ChatImageSettings
        compactModelList={workbench || canvas}
        openPicker={modelOpen ? null : openPicker}
        onOpenPickerChange={setImagePickerOpen}
        model={imageModel}
        modelOptions={imageModelOptions}
        onModelChange={value => {
          onImageModelChange(value);
          if (imageModelOptions.find(option => option.value === value)?.supportsMask !== true) onImageMaskModeChange?.('off');
        }}
        aspectRatio={imageAspectRatio}
        aspectRatioOptions={imageAspectRatioOptions}
        onAspectRatioChange={onImageAspectRatioChange}
        quality={imageQuality}
        qualityOptions={imageQualityOptions}
        onQualityChange={onImageQualityChange}
        maskMode={imageMaskMode}
        maskSupported={imageModelOptions.find(option => option.value === imageModel)?.supportsMask === true}
        onMaskModeChange={onImageMaskModeChange}
        resolution={imageResolution}
        resolutionOptions={imageResolutionOptions}
        onResolutionChange={onImageResolutionChange}
        busy={false}
      />
      {imageMaskMode === 'on' && (
        <label className="chat-image-mask-attachment">
          <span>Mask 图</span>
          <select value={imageMaskAttachmentId} onChange={event => onImageMaskAttachmentChange?.(event.target.value)} disabled={busy}>
            <option value="">选择本轮附件中的 Mask 图</option>
            {attachments.filter(item => item.type === 'image' && (item.mimeType === 'image/png' || /\.png(?:$|[?#])/i.test(item.path))).map(item => (
              <option key={item.id} value={item.id}>{item.path.split(/[\\/]/).pop() || item.id}</option>
            ))}
          </select>
          <small>仅显示 PNG；必须与基础图同尺寸。Mask 黑白/透明区域语义由上游模型线路决定。</small>
        </label>
      )}
    </div>
  );
  return (
    <>
    {drawerPicker && <DrawerAssetWindow onClose={() => setDrawerPicker(false)} onPick={pickDrawerFiles} remaining={Math.max(0,6-attachments.length)}
      canPick={item => !item.isDirectory && (item.type === 'text' ? !!item.content : !!drawerAttachmentSource(item) && !attachments.some(a => a.path === drawerAttachmentSource(item)))}/>}
    {workbench && workspaceContext}
    <div
      className={`chat-composer ${workbench ? 'chat-composer--workbench' : ''} ${imageSettingsOpen ? 'has-image-settings' : ''}`}
    >
      {workbench && <ThemeView slot="composer" busy={busy} />}
      <ChatAttachmentList attachments={attachments} onRemove={id => onAttachmentsChange(attachments.filter(item => item.id !== id))} />
      {workbench && attachmentPicker}
      <textarea
        ref={textareaRef}
        data-chat-composer-input="true"
        value={value}
        onChange={event => {
          setCursor({ text: event.target.value, caret: event.target.selectionStart });
          setAttachmentMenuOpen(false); setOpenPicker(null); setCommandIndex(0); setDismissedQuery(''); onChange(event.target.value);
        }}
        onSelect={event => {
          const { value: text, selectionStart, selectionEnd } = event.currentTarget;
          setCursor({ text, caret: selectionStart === selectionEnd ? selectionStart : -1 });
        }}
        aria-controls={commandMenuOpen && workbench ? menuId : undefined}
        aria-activedescendant={trigger && commandMenuOpen && resultCount ? menuId + '-' + selectedIndex : undefined}
        onBlur={clearPasteFallback}
        onPaste={event => {
          clearPasteFallback();
          if (!onPasteAttachments) return;
          const paste = getChatClipboardPaste(event.clipboardData);
          if (paste.kind === 'text') return;
          if (paste.kind === 'files') {
            event.preventDefault();
            event.stopPropagation();
          }
          void onPasteAttachments(paste.kind === 'files' ? paste.files : []);
        }}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (onPasteAttachments && !event.repeat && !event.altKey && !event.nativeEvent.isComposing
            && (((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') || (event.shiftKey && event.key === 'Insert'))) {
            // WebView2 may omit the paste event for Explorer's file-list format.
            clearPasteFallback();
            pasteFallback.current = window.setTimeout(() => { void onPasteAttachments([]); }, 80);
          }
          if (!event.shiftKey && trigger && commandMenuOpen) {
            if (resultCount && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault();
              setCommandIndex((selectedIndex + (event.key === 'ArrowDown' ? 1 : -1) + resultCount) % resultCount);
              return;
            }
            if (event.key === 'Escape') { event.preventDefault(); setDismissedQuery(value); return; }
            if (event.key === 'Tab' && resultCount) { event.preventDefault(); submit(); return; }
          }
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
          }
        }}
        rows={2}
        placeholder={busy ? (canAppendToActiveTurn ? '追加需求，在下一步应用' : '追加消息，等待当前任务完成') : workbench ? `${workbenchWelcome ? '描述你的想法' : '发送消息或创建任务'}，/ 命令${onChooseMention ? '，@ 智能体或引用' : ''}` : '发消息，或让 AI 使用灵感抽屉工具'}
        aria-label="聊天消息"
      />
      {!workbench && imageSettingsOpen && imageSettingsPanel}
      <div className={`chat-composer__footer ${modelOpen || attachmentMenuOpen || imageSettingsOpen ? 'is-menu-open' : ''}`}>
        {workbench && permissionControl}
        <div className="chat-composer__tools">
          {!workbench && attachmentPicker}
          <div className="chat-image-settings-anchor" ref={imageSettingsRef}>
            <button
              type="button"
              className="chat-image-settings-toggle"
              onClick={() => {
                setImageSettingsOpen(!imageSettingsOpen);
                setOpenPicker(null);
                setAttachmentMenuOpen(false);
                setDismissedQuery(value);
              }}
              aria-expanded={imageSettingsOpen}
              aria-controls={imageSettingsId}
              aria-label="图像生成设置"
              title="图像生成设置"
            >
              <SlidersHorizontal size={14} />
              <span>图像</span>
            </button>
            {workbench && imageSettingsOpen && imageSettingsPanel}
          </div>
          <div className="chat-model-picker" ref={modelPickerRef} data-has-effort={!!reasoning}>
            <button
              type="button"
              className="chat-model-trigger"
              onClick={() => {
                if (!modelOpen) void onRefreshModelOptions?.();
                setAttachmentMenuOpen(false);
                setOpenPicker(modelOpen ? null : 'effort');
              }}
              aria-haspopup={reasoning && openPicker !== 'llm' ? 'dialog' : 'menu'}
              aria-expanded={modelOpen}
              title={reasoning ? `${model} · 推理强度 · ${reasoning.value ?? '自动'}` : model && !isAutomaticChatModel(model) ? model : '选择模型'}
            >
              <span>{modelLabel}</span>
              {reasoning ? <span className="chat-model-trigger__effort">{reasoning.label}</span>
                : <ChevronDown size={12} className={modelOpen ? 'is-open' : ''} />}
            </button>
            {openPicker === 'effort' && reasoning ? (
              <ChatReasoningSelect {...reasoning} modelLabel={modelLabel} onChooseModel={() => setModelOpen(true)} />
            ) : modelOpen && (
              <div className="chat-model-menu" role="menu" aria-label="选择模型">
                {modelOptionsLoading && (
                  <div className="chat-model-menu__status">
                    <LoaderCircle size={11} className="chat-spin" />
                    <span>正在刷新模型…</span>
                  </div>
                )}
                {modelOptions.map(option => (
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={option === model}
                    className={option === model ? 'is-selected' : ''}
                    key={option}
                    onClick={() => {
                      if (option !== model && reasoningConversationId) clearReasoningPreference(reasoningConversationId);
                      onModelChange(option);
                      setModelOpen(false);
                    }}
                  >
                    <span>{option}</span>
                    {option === model && <Check size={12} />}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
        {busy && !hasDraft ? (
          <button type="button" className="chat-composer__send is-stop" onClick={onStop} disabled={!stoppable}
            aria-label={stoppable ? '停止生成' : '正在执行工具'} title={stoppable ? '停止生成' : '正在执行工具'}>
            {stoppable ? <Square size={11} fill="currentColor" aria-hidden="true" /> : <LoaderCircle size={14} className="chat-spin" aria-hidden="true" />}
          </button>
        ) : (
          <button type="button" className="chat-composer__send" onClick={submit} disabled={!hasDraft || importingAttachments}
            aria-label={busy ? '发送追加消息' : '发送'} title={!busy ? '发送' : canAppendToActiveTurn ? '追加到当前任务' : '加入待发送'}>
            <ArrowUp size={16} aria-hidden="true" />
          </button>
        )}
      </div>
      {importingAttachments && <div className="chat-composer__limit">
        <span role="status"><LoaderCircle size={11} className="chat-spin" /> 正在添加附件{attachmentImportProgress === undefined ? '…' : ` ${Math.round(attachmentImportProgress * 100)}%`}</span>
        {onCancelAttachmentImport && <button type="button" onClick={onCancelAttachmentImport}>取消</button>}
      </div>}
    </div>
    </>
  );
}
