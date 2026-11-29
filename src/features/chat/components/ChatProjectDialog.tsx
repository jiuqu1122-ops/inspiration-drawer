import { open } from '@tauri-apps/plugin-dialog';
import { Folder, FolderOpen, X } from 'lucide-react';
import { useId, useState } from 'react';
import { ChatHistoryDialog } from './ChatHistoryOverlays';

export function ChatProjectDialog({ onDismiss, onCreate, project }: {
  onDismiss: () => void;
  onCreate: (name: string, folder: string) => void | Promise<void>;
  project?: { name: string; folder?: string };
}) {
  const nameId = useId();
  const title = project ? '编辑项目' : '创建项目';
  const [name, setName] = useState(project?.name ?? '');
  const [folder, setFolder] = useState(project?.folder ?? '');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    if (!name.trim() || pending) return;
    setPending(true);
    setError('');
    try {
      await onCreate(name.trim(), folder);
      onDismiss();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setPending(false); }
  };
  const chooseFolder = async () => {
    setPending(true);
    setError('');
    try {
      const result = await open({ directory: true, multiple: false, title: '选择项目源文件夹' });
      if (typeof result === 'string') setFolder(result);
    } catch (reason) { setError(String(reason)); }
    finally { setPending(false); }
  };

  return <ChatHistoryDialog title={title} onDismiss={onDismiss} dismissDisabled={pending}>
    <header className="workbench-history-dialog__header">
      <h2>{title}</h2>
      <button type="button" className="workbench-history__icon" aria-label="关闭" disabled={pending} onClick={onDismiss}><X /></button>
    </header>
    <form onSubmit={event => { event.preventDefault(); void submit(); }}>
      <label htmlFor={nameId}>项目名称</label>
      <div className="workbench-field workbench-history-dialog__input">
        <Folder />
        <input id={nameId} value={name} placeholder="例如，产品设计" maxLength={40} autoFocus
          onChange={event => { setName(event.currentTarget.value); setError(''); }} />
      </div>
      <div className="workbench-history-dialog__field-label">源文件夹 <span>可选</span></div>
      <div className="workbench-history-dialog__source">
        <FolderOpen />
        <div>
          <strong title={folder}>{folder ? folder.split(/[\\/]/).filter(Boolean).pop() || folder : '本地文件夹'}</strong>
          <small title={folder}>{folder || '项目内的对话可使用此文件夹'}</small>
        </div>
        <button type="button" className="workbench-control workbench-control--outlined" disabled={pending}
          onClick={() => void chooseFolder()}>{folder ? '更换' : '选择文件夹'}</button>
        {folder && <button type="button" className="workbench-history__icon" aria-label="移除源文件夹" disabled={pending}
          onClick={() => setFolder('')}><X /></button>}
      </div>
      {error && <p className="workbench-history-dialog__error" role="alert">{error}</p>}
      <footer>
        <button type="button" className="workbench-control" disabled={pending} onClick={onDismiss}>取消</button>
        <button type="submit" className="workbench-control workbench-control--primary" disabled={!name.trim() || pending}>{project ? '保存' : title}</button>
      </footer>
    </form>
  </ChatHistoryDialog>;
}
