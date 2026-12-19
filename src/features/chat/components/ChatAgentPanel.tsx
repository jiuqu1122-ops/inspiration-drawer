import { GithubSkillManager } from './GithubSkillManager';
import { open } from '@tauri-apps/plugin-dialog';
import { Bot, Check, ExternalLink, FileText, FileUp, Github, Pencil, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  CHAT_AGENT_KNOWLEDGE_EXTENSIONS,
  CHAT_AGENT_KNOWLEDGE_MAX_FILES,
  importChatAgentKnowledgeFile,
  openChatAgentKnowledgeFile,
  removeChatAgentKnowledgeFiles,
  type ChatAgentKnowledgeFile,
} from '../skills/chatAgentKnowledge';
import {
  createChatSkill,
  importChatSkillMarkdown,
  isChatAutoMatchEnabled,
  loadChatSkills,
  MAX_CHAT_SKILL_INSTRUCTION_LENGTH,
  MAX_SHARED_SKILL_MARKDOWN_LENGTH,
  removeChatSkill,
  saveChatSkill,
  selectChatSkill,
  setChatAutoMatchEnabled,
  type ChatSkill,
} from '../skills/chatSkills';
import { getSelectedDshSkill, selectDshSkill } from '../skills/dshSelectedSkill';
import { discoverDshProjectSkill, selectDshProjectSkill } from '../tools/dshWorkspaceTools';

type PendingKnowledgeFile = { path: string; name: string };
type Editor = {
  id?: string;
  updatedAt?: number;
  name: string;
  description: string;
  triggers: string;
  instructions: string;
  knowledgeFiles: Array<ChatAgentKnowledgeFile | PendingKnowledgeFile>;
  canEditKnowledge: boolean;
};
const blankEditor = (): Editor => ({
  name: '', description: '', triggers: '', instructions: '', knowledgeFiles: [], canEditKnowledge: true,
});
const isPendingFile = (file: Editor['knowledgeFiles'][number]): file is PendingKnowledgeFile => 'path' in file;
const errorMessage = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

async function cleanUpUnreferencedFiles(files: readonly ChatAgentKnowledgeFile[]) {
  if (!files.length) return;
  const referenced = new Set(loadChatSkills().flatMap(skill => skill.knowledgeFiles?.map(file => file.id) ?? []));
  const ids = files.map(file => file.id).filter(id => !referenced.has(id));
  if (ids.length) await removeChatAgentKnowledgeFiles(ids);
}

export function ChatAgentPanel({
  conversationId, skills, selectedSkill, canvas, onClose, onChange,
}: {
  conversationId: string;
  skills: ChatSkill[];
  selectedSkill?: ChatSkill;
  canvas: boolean;
  onClose: () => void;
  onChange: () => void;
}) {
  const titleId = useId();
  const knowledgeTitleId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [operation, setOperation] = useState<'pick' | 'open' | 'save' | 'delete'>();
  const [error, setError] = useState('');
  const [pendingDelete, setPendingDelete] = useState('');
  const [importedSkillId, setImportedSkillId] = useState('');
  const [githubInstallOpen, setGithubInstallOpen] = useState(false);
  const [native, setNative] = useState<Awaited<ReturnType<typeof discoverDshProjectSkill>>>();
  const [nativeLoading, setNativeLoading] = useState(true);
  const [nativeSelecting, setNativeSelecting] = useState(false);
  const conversationRef = useRef(conversationId);
  conversationRef.current = conversationId;
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    let disposed = false;
    setNative(undefined);
    setNativeLoading(true);
    void discoverDshProjectSkill(conversationId).then(result => {
      if (!disposed) { setNative(result); setNativeLoading(false); }
    });
    return () => { disposed = true; };
  }, [conversationId]);
  const nativeSelection = getSelectedDshSkill(conversationId);
  const activate = (id: string | null) => {
    selectDshSkill(conversationId);
    selectChatSkill(conversationId, id);
    onChange();
    onClose();
  };

  const activateNative = async (name: string, provider: string, description: string) => {
    if (nativeSelecting || !native) return;
    setNativeSelecting(true);
    setError('');
    try {
      await selectDshProjectSkill(conversationId, native.projectRevision, name, provider);
      if (conversationRef.current !== conversationId) return;
      selectChatSkill(conversationId, null);
      selectDshSkill(conversationId, { name, provider, description, projectRevision: native.projectRevision });
      onChange();
      onClose();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setNativeSelecting(false); }
  };

  const edit = (skill: ChatSkill) => {
    setEditor({
      id: skill.id,
      updatedAt: skill.updatedAt,
      name: skill.name,
      description: skill.description,
      triggers: skill.triggers.join('，'),
      instructions: skill.instructions,
      knowledgeFiles: [...(skill.knowledgeFiles ?? [])],
      canEditKnowledge: skill.sourceFile !== 'project:SKILL.md',
    });
    setError('');
  };
  const chooseKnowledgeFiles = async () => {
    if (!editor || operation || editor.knowledgeFiles.length >= CHAT_AGENT_KNOWLEDGE_MAX_FILES) return;
    setOperation('pick');
    setError('');
    try {
      const selected = await open({ multiple: true, title: '添加知识库文件', filters: [
        { name: '知识库文档', extensions: [...CHAT_AGENT_KNOWLEDGE_EXTENSIONS] },
      ] });
      if (!selected || !mounted.current) return;
      const alreadySelected = new Set(editor.knowledgeFiles.filter(isPendingFile).map(file => file.path));
      const paths = [...new Set(Array.isArray(selected) ? selected : [selected])].filter(path => !alreadySelected.has(path));
      if (editor.knowledgeFiles.length + paths.length > CHAT_AGENT_KNOWLEDGE_MAX_FILES) {
        throw new Error(`每个智能体最多可添加 ${CHAT_AGENT_KNOWLEDGE_MAX_FILES} 个知识库文件，请减少本次选择的文件。`);
      }
      const files = paths.map(path => {
        const name = path.split(/[\\/]/).pop() || path;
        const extension = name.match(/\.([^.]+)$/)?.[1]?.toLowerCase();
        if (!extension || !CHAT_AGENT_KNOWLEDGE_EXTENSIONS.includes(extension)) {
          throw new Error(`“${name}”的文件格式不受支持。`);
        }
        return { path, name };
      });
      setEditor(current => current && { ...current, knowledgeFiles: [...current.knowledgeFiles, ...files] });
    } catch (cause) {
      if (mounted.current) setError(errorMessage(cause));
    } finally {
      if (mounted.current) setOperation(undefined);
    }
  };
  const openKnowledgeFile = async (file: ChatAgentKnowledgeFile) => {
    if (operation) return;
    setOperation('open');
    setError('');
    try {
      await openChatAgentKnowledgeFile(file.id);
    } catch (cause) {
      if (mounted.current) setError(`无法打开“${file.name}”。${errorMessage(cause)}`);
    } finally {
      if (mounted.current) setOperation(undefined);
    }
  };
  const save = async () => {
    if (!editor || operation) return;
    setOperation('save');
    setError('');
    const imported: ChatAgentKnowledgeFile[] = [];
    let removed: ChatAgentKnowledgeFile[];
    try {
      const findExisting = () => editor.id ? loadChatSkills().find(skill => skill.id === editor.id) : undefined;
      const assertCurrent = (existing?: ChatSkill) => {
        if (editor.id && (!existing || existing.updatedAt !== editor.updatedAt)) {
          throw new Error('智能体已在别处更新或删除，请重新打开编辑。');
        }
      };
      const existing = findExisting();
      assertCurrent(existing);
      const skill = createChatSkill(
        editor.name, editor.description, editor.instructions,
        editor.triggers.split(/[,，、\n]/), existing,
      );
      const knowledgeFiles: ChatAgentKnowledgeFile[] = [];
      for (const file of editor.knowledgeFiles) {
        if (!isPendingFile(file)) {
          knowledgeFiles.push(file);
          continue;
        }
        let stored: ChatAgentKnowledgeFile;
        try {
          stored = await importChatAgentKnowledgeFile(file.path);
        } catch (cause) {
          throw new Error(`无法导入“${file.name}”。${errorMessage(cause)}`);
        }
        imported.push(stored);
        if (!mounted.current) throw new Error('编辑面板已关闭。');
        knowledgeFiles.push(stored);
      }
      assertCurrent(findExisting());
      const keptIds = new Set(knowledgeFiles.map(file => file.id));
      removed = (existing?.knowledgeFiles ?? []).filter(file => !keptIds.has(file.id));
      saveChatSkill({ ...skill, knowledgeFiles });
    } catch (cause) {
      let message = errorMessage(cause);
      try {
        await cleanUpUnreferencedFiles(imported);
      } catch (cleanupError) {
        message += ` 本次导入的文件未能全部清理。${errorMessage(cleanupError)}`;
      }
      if (mounted.current) {
        setError(message);
        setOperation(undefined);
      }
      return;
    }
    setEditor(null);
    setImportedSkillId('');
    try {
      onChange();
      await cleanUpUnreferencedFiles(removed);
    } catch (cause) {
      if (mounted.current) setError(`智能体已保存，但有旧知识库文件未能清理。${errorMessage(cause)}`);
    } finally {
      if (mounted.current) setOperation(undefined);
    }
  };
  const deleteSkill = async (skill: ChatSkill) => {
    if (operation) return;
    setOperation('delete');
    setError('');
    try {
      const existing = loadChatSkills().find(current => current.id === skill.id);
      removeChatSkill(skill.id);
      setPendingDelete('');
      onChange();
      try {
        await cleanUpUnreferencedFiles(existing?.knowledgeFiles ?? []);
      } catch (cause) {
        if (mounted.current) setError(`智能体已删除，但有知识库文件未能清理。${errorMessage(cause)}`);
      }
    } catch (cause) {
      if (mounted.current) setError(errorMessage(cause));
    } finally {
      if (mounted.current) setOperation(undefined);
    }
  };
  const importFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      if (!/\.md$/i.test(file.name)) throw new Error('请选择 .md 格式的技能文件。');
      if (file.size > MAX_SHARED_SKILL_MARKDOWN_LENGTH * 4) throw new Error('Markdown 文件过大，请精简后再导入。');
      const skill = importChatSkillMarkdown(await file.text(), file.name);
      saveChatSkill(skill);
      setImportedSkillId(skill.id);
      edit(skill);
      onChange();
    } catch (cause) { setError(String(cause instanceof Error ? cause.message : cause)); }
  };

  return <div className="chat-agent-panel" role="dialog" aria-labelledby={titleId} onKeyDown={event => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.stopPropagation();
    if (operation !== 'save' && operation !== 'pick') onClose();
  }}>
    <header className="chat-agent-panel__header">
      <h2 id={titleId}>{editor ? (editor.id ? '编辑智能体' : '新建智能体') : '智能体和 Skills'}</h2>
      <button type="button" className="chat-icon-button" onClick={onClose} disabled={operation === 'save' || operation === 'pick'} aria-label="关闭智能体面板"><X size={15} /></button>
    </header>
    <input ref={fileRef} type="file" accept=".md,text/markdown" hidden onChange={event => void importFile(event)} />
    <div className="chat-agent-panel__body">
      {!editor && error && <p className="chat-agent-panel__error" role="alert">{error}</p>}
      {importedSkillId && <p className="chat-agent-panel__notice" role="status">内容已导入，可在下方检查和调整。</p>}
      {editor ? <div className="chat-agent-panel__editor">
        <label>名称<input autoFocus value={editor.name} disabled={!!operation} maxLength={80} onChange={event => setEditor({ ...editor, name: event.target.value })} placeholder="例如：产品外观设计师" /></label>
        <label>适用场景<input value={editor.description} disabled={!!operation} maxLength={240} onChange={event => setEditor({ ...editor, description: event.target.value })} /></label>
        <label>触发关键词<input value={editor.triggers} disabled={!!operation} onChange={event => setEditor({ ...editor, triggers: event.target.value })} placeholder="用逗号隔开" /></label>
        {skills.find(skill => skill.id === editor.id)?.conversionNotes.map(note => <p className="chat-agent-panel__note" key={note}>{note}</p>)}
        <label>技能指令<textarea rows={7} disabled={!!operation} maxLength={MAX_CHAT_SKILL_INSTRUCTION_LENGTH} value={editor.instructions} onChange={event => setEditor({ ...editor, instructions: event.target.value })} placeholder="写下角色、工作步骤和输出要求" /></label>
        {editor.canEditKnowledge && <section className="chat-agent-panel__knowledge" aria-labelledby={knowledgeTitleId} aria-busy={!!operation}>
          <div className="chat-agent-panel__knowledge-header">
            <h3 id={knowledgeTitleId}>知识库文件</h3>
            <span>{editor.knowledgeFiles.length} / {CHAT_AGENT_KNOWLEDGE_MAX_FILES}</span>
            <button type="button" className="chat-agent-panel__knowledge-add"
              disabled={!!operation || editor.knowledgeFiles.length >= CHAT_AGENT_KNOWLEDGE_MAX_FILES}
              onClick={chooseKnowledgeFiles}><Plus size={13} aria-hidden="true" />添加文件</button>
          </div>
          <p>智能体会按问题检索文件内容。</p>
          {editor.knowledgeFiles.length > 0 && <ul className="chat-agent-panel__knowledge-list">
            {editor.knowledgeFiles.map(file => {
              const pending = isPendingFile(file);
              return <li key={pending ? file.path : file.id}>
                <FileText size={14} aria-hidden="true" />
                <div className="chat-agent-panel__knowledge-file">
                  <span title={file.name}>{file.name}</span>
                  {pending ? <small>待保存</small> : file.warnings?.map((warning, index) => <small key={index}>{warning}</small>)}
                </div>
                {!pending && <button type="button" className="chat-agent-panel__icon" title="打开文件" aria-label={`打开 ${file.name}`}
                  disabled={!!operation} onClick={() => openKnowledgeFile(file)}><ExternalLink size={13} aria-hidden="true" /></button>}
                <button type="button" className="chat-agent-panel__icon" aria-label={`移除 ${file.name}`} disabled={!!operation}
                  onClick={() => {
                    setEditor({ ...editor, knowledgeFiles: editor.knowledgeFiles.filter(item => item !== file) });
                    setError('');
                  }}><X size={13} aria-hidden="true" /></button>
              </li>;
            })}
          </ul>}
        </section>}
      </div> : <>
        <div className="chat-agent-panel__list">
          <label className="chat-agent-panel__auto">
            <input type="checkbox" checked={isChatAutoMatchEnabled()} onChange={event => {
              try { setChatAutoMatchEnabled(event.currentTarget.checked); onChange(); }
              catch { setError('无法保存自动匹配设置。'); }
            }} />
            <span>自动匹配智能体<small>仅本轮匹配名称或触发词。手动选择优先。内置技能、外部包和带知识库的智能体需手动选择。</small></span>
          </label>
          <div className={`chat-agent-panel__item${!selectedSkill && !nativeSelection ? ' is-selected' : ''}`}>
            <button type="button" className="chat-agent-panel__select" aria-pressed={!selectedSkill && !nativeSelection} onClick={() => activate(null)}>
              <Bot size={14} aria-hidden="true" /><span>通用 Chat</span>{!selectedSkill && !nativeSelection && <Check size={13} aria-hidden="true" />}
            </button>
          </div>
          {nativeLoading && <p className="chat-agent-panel__notice" role="status">正在读取 DSH 技能目录…</p>}
          {!nativeLoading && !native && <p className="chat-agent-panel__notice">DSH 技能目录暂时不可用。</p>}
          {native?.complete === false && <p className="chat-agent-panel__notice">有部分技能目录暂时无法读取。</p>}
          {native?.userSkills.map(skill => {
            const selected = nativeSelection?.name === skill.name && nativeSelection.provider === skill.provider;
            return <div className={`chat-agent-panel__item${selected ? ' is-selected' : ''}`} key={`${skill.provider}:${skill.name}`}>
              <button type="button" className="chat-agent-panel__select" aria-pressed={selected} disabled={nativeSelecting}
                onClick={() => void activateNative(skill.name, skill.provider, skill.description)}>
                <Bot size={14} aria-hidden="true" /><span><strong>{skill.name}</strong><small>{skill.description}</small></span>
                {selected && <Check size={13} aria-hidden="true" />}
              </button>
            </div>;
          })}
          {skills.filter(skill => canvas || skill.sourceFile !== 'project:SKILL.md').map(skill => {
            const selected = selectedSkill?.id === skill.id;
            const installedPackage = skill.source === 'github';
            const disabled = skill.disabled || skill.github?.enabled === false;
            const description = skill.description || (skill.source === 'imported' ? `来自 ${skill.sourceFile || 'Markdown'}` : '');
            return <div className={`chat-agent-panel__item${selected ? ' is-selected' : ''}`} key={skill.id}>
              <button type="button" className="chat-agent-panel__select" aria-pressed={selected} disabled={disabled || nativeSelecting} onClick={() => activate(skill.id)}>
                {installedPackage ? <Github size={14} aria-hidden="true" /> : <Bot size={14} aria-hidden="true" />}
                <span>
                  <strong>{skill.name}</strong>
                  {disabled ? <small>已禁用</small> : description && <small>{skill.source === 'builtin' && '内置 · '}{description}</small>}
                  {skill.source === 'builtin' && skill.guide && <small>示例「{skill.guide.example}」</small>}
                </span>
                {selected && <Check size={13} aria-hidden="true" />}
              </button>
              {!installedPackage && skill.source !== 'builtin' && <>
                <button type="button" className="chat-agent-panel__icon" onClick={() => edit(skill)} disabled={!!operation} title="编辑智能体" aria-label={`编辑${skill.name}`}><Pencil size={12} /></button>
                <button type="button" className="chat-agent-panel__icon" onClick={() => setPendingDelete(skill.id)} disabled={!!operation} title="删除智能体" aria-label={`删除${skill.name}`}><Trash2 size={12} /></button>
              </>}
              {pendingDelete === skill.id && <div className="chat-agent-panel__delete"><span>删除“{skill.name}”？</span><button type="button" disabled={!!operation} onClick={() => setPendingDelete('')}>取消</button><button type="button" disabled={!!operation} onClick={() => deleteSkill(skill)}>删除</button></div>}
            </div>;
          })}
        </div>
        <GithubSkillManager conversationId={conversationId} selectedId={selectedSkill?.id} onChange={onChange} open={githubInstallOpen} onOpenChange={setGithubInstallOpen} />
      </>}
    </div>
    {editor && operation === 'save' && <p className="chat-agent-panel__notice" role="status">正在保存智能体和知识库文件…</p>}
    {editor && operation === 'open' && <p className="chat-agent-panel__notice" role="status">正在打开知识库文件…</p>}
    {editor && error && <p className="chat-agent-panel__error chat-agent-panel__editor-error" role="alert">{error}</p>}
    {editor ? <footer className="chat-agent-panel__editor-actions">
      <button type="button" disabled={!!operation} onClick={() => { setEditor(null); setError(''); setImportedSkillId(''); }}>取消</button>
      <button type="button" className="is-primary" disabled={!!operation} onClick={save}>保存智能体</button>
    </footer> : <footer className="chat-agent-panel__actions" aria-label="添加智能体">
      <button type="button" disabled={!!operation} onClick={() => { setEditor(blankEditor()); setError(''); }}><Plus size={13} />新建智能体</button>
      {canvas && <button type="button" disabled={!!operation} onClick={() => fileRef.current?.click()}><FileUp size={13} />导入 .md</button>}
      <button type="button" aria-expanded={githubInstallOpen} onClick={() => setGithubInstallOpen(open => !open)}>
        <Github size={13} />管理 GitHub 技能
      </button>
    </footer>}
  </div>;
}
