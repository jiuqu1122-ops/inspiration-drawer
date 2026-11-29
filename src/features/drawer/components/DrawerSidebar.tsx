import { invoke } from '@tauri-apps/api/core';
import { Archive, ChevronRight, ExternalLink, HardDrive, Monitor, Plus, X } from 'lucide-react';
import { type DragEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import type { BufferItem, Folder } from '../../../types';
import type { DrawerFolderTreeEntry } from '../../folderModel';
import { useWorkbenchSearchDisclosure, WorkbenchSearchField, WorkbenchSearchToggle } from './WorkbenchSearchField';

export type DrawerSidebarScope = {
  activeFolderId: string;
  canvasMode: boolean;
  mainDrawerItemCount: number;
  grid: boolean;
  visibleFolderEntries: DrawerFolderTreeEntry[];
  allFolderEntries: DrawerFolderTreeEntry[];
  renderFolder: (folder: Folder, index: number, depth: number, onOpen: (id: string) => void) => ReactNode;
  onOpenFolder: (id: string) => void;
  onCreateFolder: () => void;
  onMainPointerEnter: () => void;
  onMainPointerLeave: () => void;
  onMainPointerUp: () => void;
  onMainPointerDown: (event: PointerEvent) => void;
  finishMainPress: () => void;
  onMainDragOver: (event: DragEvent) => void;
  onMainDragLeave: (event: DragEvent) => void;
  onMainDrop: (event: DragEvent) => void;
  onOpenMain: (event: MouseEvent<HTMLButtonElement>) => void;
  quickAccessItems: BufferItem[];
  onOpenQuickAccess: (item: BufferItem, event: MouseEvent<HTMLButtonElement>) => void;
  onRemoveQuickAccess: (item: BufferItem) => void;
};

export function DrawerSidebar({ scope, overlay = false }: { scope: DrawerSidebarScope; overlay?: boolean }) {
  const search = useWorkbenchSearchDisclosure();
  const term = search.query.trim().toLocaleLowerCase();
  const folders = term
    ? scope.allFolderEntries.filter(({ folder }) => folder.name.toLocaleLowerCase().includes(term))
    : scope.visibleFolderEntries;
  return (
    <div className="workbench-library-sidebar" data-drawer-sidebar="true" data-overlay={overlay}>
      <header className="workbench-library-sidebar__heading">
        <h2>收纳夹</h2>
        <div className="workbench-heading-actions">
          <WorkbenchSearchToggle label="搜索收纳夹" expanded={search.expanded} onToggle={search.toggle} buttonRef={search.toggleRef} />
          <button type="button" className="workbench-icon-button" aria-label="新建文件夹" title="新建文件夹" onClick={scope.onCreateFolder}><Plus /></button>
        </div>
      </header>
      {search.expanded && <WorkbenchSearchField label="搜索收纳夹" value={search.query}
        onChange={search.setQuery} onDismiss={search.dismiss} autoFocus />}
      <nav className="workbench-library-sidebar__list" aria-label="素材文件夹">
        {!term && <div className="workbench-library-sidebar__home"
          data-folder-drop-id="all" data-folder-drop-name="主抽屉"
          onPointerEnter={scope.onMainPointerEnter} onPointerLeave={scope.onMainPointerLeave}
          onPointerUp={scope.onMainPointerUp} onPointerDown={scope.onMainPointerDown} onPointerCancel={scope.finishMainPress}
          onDragEnter={scope.onMainDragOver} onDragOver={scope.onMainDragOver}
          onDragLeave={scope.onMainDragLeave} onDrop={scope.onMainDrop}>
          <button type="button" className="workbench-library-row workbench-library-sidebar__root"
            aria-current={!scope.canvasMode && scope.activeFolderId === 'all' ? 'page' : undefined}
            title={scope.canvasMode ? '把主抽屉的图片或视频加入画布' : '长按进入画布'}
            onClick={scope.onOpenMain} onPointerUp={scope.finishMainPress} onPointerLeave={scope.finishMainPress}>
            <Archive /><span className="workbench-library-row__name">主抽屉</span><small>{scope.mainDrawerItemCount}</small>
          </button>
        </div>}
        <div className="workbench-library-sidebar__folders" data-layout={!overlay && scope.grid ? 'grid' : 'list'}>
          {folders.map(({ folder, depth }, index) => (
            <div key={folder.id}>{scope.renderFolder(folder, index, term ? 0 : depth, scope.onOpenFolder)}</div>
          ))}
        </div>
        {!!term && !folders.length && <p className="workbench-panel__detail">没有匹配的文件夹</p>}
        {!overlay && !term && <details className="workbench-library-sidebar__quick" open>
          <summary>快速访问<ChevronRight /></summary>
          <button type="button" className="workbench-library-row" onClick={() => void invoke('open_file', { path: 'SYSTEM_COMPUTER' }).catch(() => {})}><HardDrive />此电脑</button>
          <button type="button" className="workbench-library-row" onClick={() => void invoke('open_file', { path: 'SYSTEM_DESKTOP' }).catch(() => {})}><Monitor />桌面</button>
          {scope.quickAccessItems.map(item => {
            const name = item.name || item.content || item.path || '快速访问';
            return <div className="workbench-library-sidebar__shortcut" key={item.id}>
              <button type="button" className="workbench-library-row" title={name} onClick={event => scope.onOpenQuickAccess(item, event)}>
                <ExternalLink /><span className="workbench-library-row__name">{name}</span>
              </button>
              <button type="button" className="workbench-icon-button" title="取消快速访问" aria-label={`取消快速访问 ${name}`}
                onClick={() => scope.onRemoveQuickAccess(item)}><X /></button>
            </div>;
          })}
        </details>}
      </nav>
    </div>
  );
}
