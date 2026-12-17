import { invoke } from '@tauri-apps/api/core';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { saveResultAs as save } from '../../settings/saveResultAs';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { AppWindow, Code2, Copy, File, Files, Folder, FolderOpen, Save } from 'lucide-react';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChatHistoryPopover, type HistoryMenuItem } from './ChatHistoryOverlays';

export function ReplyFileLink({ href, path, children, model, conversationId, requestId, onPreviewHtml }: {
  href: string; path: string; children: ReactNode; model: boolean; conversationId?: string; requestId?: string; onPreviewHtml?: () => void;
}) {
  const link = useRef<HTMLAnchorElement>(null);
  const [menu, setMenu] = useState<{ point?: { x: number; y: number } }>();
  const [chooser, setChooser] = useState(false);
  const [error, setError] = useState('');
  const close = useCallback((restoreFocus = true) => {
    setMenu(undefined);
    setChooser(false);
    if (restoreFocus) link.current?.focus({ preventScroll: true });
  }, []);
  const run = (operation: () => Promise<unknown>) => async () => {
    close();
    setError('');
    try { await operation(); }
    catch (reason) { setError(String(reason || '文件操作失败')); }
  };
  const locate = run(() => model ? revealItemInDir(path) : invoke('chat_reveal_reply_path', { conversationId, path, ...(requestId && { requestId }) }));
  const open = run(() => invoke('open_file', { path }));
  const name = path.split(/[\\/]/).pop()!;
  const ext = name.split('.').pop()!.toLowerCase();
  const saveCopy = run(async () => {
    const destination = await save({ defaultPath: name, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
    if (destination) await invoke('chat_save_model_copy', { path, destination });
  });
  const textModel = ['obj', 'gltf', 'step', 'stp', 'iges', 'igs', 'usda'].includes(ext);
  const copyPath = { label: '复制路径', icon: <Copy size={14} />, action: run(() => writeText(path)) };
  const reveal = { label: '在资源管理器中显示', icon: <FolderOpen size={14} />, action: locate };
  const Icon = /\.[^./\\]+$/.test(path) ? File : Folder;
  const items: HistoryMenuItem[] = model ? [
    { label: '打开文件', icon: <File size={14} />, action: open },
    { label: '在 VS Code 中打开', icon: <Code2 size={14} />, action: run(() => invoke('chat_open_model_with', { path, application: 'vscode' })) },
    { label: '打开方式', icon: <AppWindow size={14} />, submenu: true, action: () => setChooser(true) },
    { label: '另存为…', icon: <Save size={14} />, divider: true, action: saveCopy },
    copyPath,
    { label: textModel ? '复制文件内容' : '复制文件', icon: <Files size={14} />, action: run(async () => {
      if (textModel) await writeText(await invoke<string>('chat_read_model_text', { path }));
      else await invoke('copy_files_to_clipboard', { paths: [path] });
    }) },
    reveal,
  ] : [reveal, copyPath];
  return <>
    <a ref={link} className="chat-reply-file-link" href={href} title={(onPreviewHtml ? '预览 HTML · ' : '在文件夹中定位 · ') + path} aria-haspopup="menu"
      onClick={event => { event.preventDefault(); event.stopPropagation(); if (onPreviewHtml) onPreviewHtml(); else void locate(); }}
      onContextMenu={event => {
        event.preventDefault();
        event.stopPropagation();
        setChooser(false);
        setMenu(event.clientX || event.clientY ? { point: { x: event.clientX, y: event.clientY } } : {});
      }}
      onKeyDown={event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault();
          event.stopPropagation();
          setChooser(false);
          setMenu({});
        }
      }}>
      <Icon size="0.95em" aria-hidden="true" />{children}
    </a>
    {menu && link.current && createPortal(<ChatHistoryPopover anchor={link.current} point={menu.point}
      label={model ? '模型文件操作' : '文件路径操作'} items={items} onBack={() => setChooser(false)} onClose={close}
      submenu={model && chooser ? { label: '打开方式', items: [
        { label: '默认应用', action: open },
        { label: '选择其他应用…', action: run(() => invoke('chat_open_model_with', { path, application: 'choose' })) },
      ] } : undefined} />, link.current.closest('.chat-shell, .chat-workbench-floating, .drawer-theme') ?? document.body)}
    {error && <span role="status">（{error}）</span>}
  </>;
}
