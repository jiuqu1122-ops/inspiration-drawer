import { uiPreferences } from '../../../utils/uiPreferences';
import { useEffect, useRef, useState } from 'react';
import { Archive, ArrowLeft, ArrowRight, File, Folder as FolderIcon, Maximize2, Search, X } from 'lucide-react';
import { RoundedSelect } from '../../../components/RoundedSelect';
import { DRAWER_ITEM_DRAG_TYPE } from '../../dragData';
import { listAssets } from '../../../services/assetsApi';
import { listFolders } from '../../../services/libraryApi';
import type { BufferItem, Folder } from '../../../types';
import { getDrawerFolderPathName, getDrawerFolderScopeIds } from '../../folderModel';
import { getPreviewPlaceholderSource } from '../../mediaSources';
import './drawerAssetWindow.css';

const pageSize = 36;
const sizeKey = 'drawer_floating_window_size';
const defaultSize = { width: 560, height: 360 };

function readFloatingSize() {
  try {
    const saved = JSON.parse(uiPreferences.getItem(sizeKey) || 'null');
    if (Number.isFinite(saved?.width) && Number.isFinite(saved?.height)) {
      return { width: Math.max(320, saved.width), height: Math.max(230, saved.height) };
    }
  } catch { /* Fall back to the default size. */ }
  return defaultSize;
}
export function DrawerAssetWindow({ initialFolder = 'all', onClose, onExpand, onPick, canPick, remaining = 6 }: {
  initialFolder?: string;
  onClose: () => void;
  onExpand?: (folder: string) => void;
  onPick?: (items: BufferItem[]) => void;
  canPick?: (item: BufferItem) => boolean;
  remaining?: number;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [size, setSize] = useState(readFloatingSize);
  const resize = useRef<{ pointerId: number; x: number; y: number; width: number; height: number }>(null);
  const resizeTo = (width: number, height: number) => {
    const bounds = dialog.current?.getBoundingClientRect();
    if (!bounds) return;
    setSize({
      width: Math.round(Math.min(window.innerWidth - bounds.left - 12, Math.max(320, width))),
      height: Math.round(Math.min(window.innerHeight - bounds.top - 12, Math.max(230, height))),
    });
  };
  useEffect(() => {
    if (!onPick) uiPreferences.setJSON(sizeKey, size);
  }, [onPick, size]);
  const [folders, setFolders] = useState<Folder[]>();
  const [folder, setFolder] = useState(initialFolder);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [rows, setRows] = useState<BufferItem[]>();
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<BufferItem[]>([]);
  const [detail, setDetail] = useState<BufferItem>();
  useEffect(() => {
    const el = dialog.current!;
    if (onPick) el.showModal(); else el.show();
    let cancelled = false;
    void listFolders('default').then(value => { if (!cancelled) setFolders(value); })
      .catch(e => { if (!cancelled) setError(String(e)); });
    return () => { cancelled = true; el.close(); };
  }, []);
  useEffect(() => {
    if (!folders) return;
    let cancelled = false;
    setRows(undefined); setError(''); setDetail(undefined);
    void listAssets({ library_id: 'default', ...(query.trim() ? { keyword: query.trim() }
      : folder === 'all' ? { folder_id: 'all' } : { folder_ids: [...getDrawerFolderScopeIds(folders, folder)] }),
      offset: page * pageSize, limit: pageSize + 1 }).then(result => { if (!cancelled) setRows(result); })
      .catch(e => { if (!cancelled) setError(String(e)); });
    return () => { cancelled = true; };
  }, [folders, folder, query, page]);
  useEffect(() => {
    if (onPick) return;
    const close = (e: PointerEvent) => {
      const target = e.target as Element;
      if (!dialog.current?.contains(target) && !target.closest('[data-module="drawer"]')) onClose();
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [onClose, onPick]);
  return <dialog ref={dialog} aria-label={onPick ? '添加抽屉文件' : '悬浮抽屉'} className="drawer-asset-window" data-picker={!!onPick}
    style={onPick ? undefined : size}
    onCancel={e => { e.preventDefault(); onClose(); }} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); onClose(); } }}>
    <header><Archive size={18}/><strong>{onPick ? '添加抽屉文件' : '收纳夹'}</strong>
      {onExpand && <button onClick={() => onExpand(folder)} title="全屏打开抽屉"><Maximize2 size={15}/>全屏</button>}
      <button aria-label="关闭抽屉" onClick={onClose}><X size={17}/></button>
    </header>
    <div className="drawer-asset-window__filters">
      <div className="drawer-asset-window__folder">
        <RoundedSelect inlineMenu aria-label="收纳夹文件夹" value={folder}
          icon={<FolderIcon size={15} aria-hidden="true" />}
          options={[{ value: 'all', label: '主抽屉' }, ...(folders || []).map(f => ({
            value: f.id, label: getDrawerFolderPathName(folders || [], f.id),
          }))]}
          onChange={value => { setFolder(value); setQuery(''); setPage(0); }}
          className="drawer-asset-window__folder-trigger" menuClassName="drawer-asset-window__folder-menu"
          optionClassName="drawer-asset-window__folder-option" />
      </div>
      <label><Search size={15}/><input placeholder="搜索全部素材" value={query} onChange={e => { setQuery(e.target.value); setPage(0); }}/></label>
    </div>
    {detail ? <div className="drawer-asset-window__detail"><button onClick={() => setDetail(undefined)}><ArrowLeft size={15}/>返回素材</button>
      {detail.type === 'image' ? <img alt={detail.name || '图片'} src={getPreviewPlaceholderSource({...detail, thumbnail: undefined})}/> : <p>{detail.content || detail.path || detail.name}</p>}</div>
    : <div className="drawer-asset-window__grid" aria-busy={!rows && !error}>{error || (!rows ? '正在读取…' : rows.length === 0 ? '暂无素材' : null)}
      {rows?.slice(0,pageSize).map(item => {
        const picked = selected.some(s => s.id === item.id);
        const name = item.name || (item.type === 'text' ? item.content.slice(0,40) : item.path?.split(/[\\/]/).pop()) || '未命名素材';
        return <button type="button" key={item.id} title={name} aria-pressed={onPick ? picked : undefined}
          draggable={!onPick && !item.isDirectory && ['image', 'video', 'file'].includes(item.type)}
          onDragStart={e => {
            if (!e.currentTarget.draggable) { e.preventDefault(); return; }
            e.dataTransfer.setData(DRAWER_ITEM_DRAG_TYPE, item.id);
            e.dataTransfer.effectAllowed = 'copy';
          }}
          disabled={!!onPick && !picked && (selected.length >= remaining || canPick?.(item) === false)}
          onClick={() => onPick ? setSelected(prev => picked ? prev.filter(s => s.id !== item.id) : [...prev, item]) : setDetail(item)}>
          {item.type === 'image' ? <img loading="lazy" draggable={false} src={getPreviewPlaceholderSource(item)} alt=""/> : <File size={25}/>}
          <span>{name}</span></button>;
      })}
    </div>}
    <footer><button aria-label="上一页" disabled={!page} onClick={() => setPage(page-1)}><ArrowLeft size={16}/></button>
      <span>第 {page+1} 页</span><button aria-label="下一页" disabled={!rows || rows.length <= pageSize} onClick={() => setPage(page+1)}><ArrowRight size={16}/></button>
      {onPick && <button className="drawer-asset-window__confirm" disabled={!selected.length} onClick={() => onPick(selected)}>添加{selected.length ? '（'+selected.length+'）' : ''}</button>}
      {!onPick && <button type="button" className="drawer-asset-window__resize" aria-label="调整浮窗大小" title="拖动调整浮窗大小"
        onPointerDown={e => {
          const bounds = dialog.current?.getBoundingClientRect();
          if (e.button !== 0 || !bounds) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          resize.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, width: bounds.width, height: bounds.height };
        }}
        onPointerMove={e => {
          const start = resize.current;
          if (start?.pointerId === e.pointerId) resizeTo(start.width + e.clientX - start.x, start.height + e.clientY - start.y);
        }}
        onLostPointerCapture={() => { resize.current = null; }}
        onKeyDown={e => {
          const dx = e.key === 'ArrowRight' ? 20 : e.key === 'ArrowLeft' ? -20 : 0;
          const dy = e.key === 'ArrowDown' ? 20 : e.key === 'ArrowUp' ? -20 : 0;
          const bounds = dialog.current?.getBoundingClientRect();
          if (!bounds || (!dx && !dy)) return;
          e.preventDefault();
          resizeTo(bounds.width + dx, bounds.height + dy);
        }}><svg width="15" height="15" viewBox="0 0 15 15" fill="none" aria-hidden="true"><path d="m4 13 9-9m-4 9 4-4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/></svg></button>}
    </footer>
  </dialog>;
}
