import { invoke } from '@tauri-apps/api/core';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { saveResultAs as save } from '../../settings/saveResultAs';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { AppWindow, Code2, Copy, File, Files, FolderOpen, Save } from 'lucide-react';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChatHistoryPopover, type HistoryMenuItem } from './ChatHistoryOverlays';

export function ModelFileLink({ href, path, children }: { href: string; path: string; children: ReactNode }) {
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
  const locate = run(() => revealItemInDir(path));
  const open = run(() => invoke('open_file', { path }));
  const name = path.split(/[\\/]/).pop()!;
  const ext = name.split('.').pop()!.toLowerCase();
  const saveCopy = run(async () => {
    const destination = await save({ defaultPath: name, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
    if (destination) await invoke('chat_save_model_copy', { path, destination });
  });
  const textModel = ['obj', 'gltf', 'step', 'stp', 'iges', 'igs', 'usda'].includes(ext);
  const items: HistoryMenuItem[] = [
    { label: '打开文件', icon: <File size={14} />, action: open },
    { label: '在 VS Code 中打开', icon: <Code2 size={14} />, action: run(() => invoke('chat_open_model_with', { path, application: 'vscode' })) },
    { label: '打开方式', icon: <AppWindow size={14} />, submenu: true, action: () => setChooser(true) },
    { label: '另存为…', icon: <Save size={14} />, divider: true, action: saveCopy },
    { label: '复制路径', icon: <Copy size={14} />, action: run(() => writeText(path)) },
    { label: textModel ? '复制文件内容' : '复制文件', icon: <Files size={14} />, action: run(async () => {
      if (textModel) await writeText(await invoke<string>('chat_read_model_text', { path }));
      else await invoke('copy_files_to_clipboard', { paths: [path] });
    }) },
    { label: '在资源管理器中显示', icon: <FolderOpen size={14} />, action: locate },
  ];
  return <>
    <a ref={link} href={href} title={'在文件夹中定位 · ' + path} aria-haspopup="menu"
      onClick={event => { event.preventDefault(); event.stopPropagation(); void locate(); }}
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
      }}>{children}</a>
    {menu && link.current && createPortal(<ChatHistoryPopover anchor={link.current} point={menu.point}
      label="模型文件操作" items={items} onBack={() => setChooser(false)} onClose={close}
      submenu={chooser ? { label: '打开方式', items: [
        { label: '默认应用', action: open },
        { label: '选择其他应用…', action: run(() => invoke('chat_open_model_with', { path, application: 'choose' })) },
      ] } : undefined} />, link.current.closest('.chat-shell, .chat-workbench-floating, .drawer-theme') ?? document.body)}
    {error && <span role="status">（{error}）</span>}
  </>;
}
