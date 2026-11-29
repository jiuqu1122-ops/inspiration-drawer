import {
  CheckSquare, Download, LoaderCircle, MessageSquare,
  Move, Pin, Sparkles, SquarePen, Trash2, Upload,
} from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import type { DrawerTabType } from '../../../types/drawer';
import { WorkbenchSearchDisclosure } from './WorkbenchSearchField';

type LibrarySelection = {
  count: number;
  onSelectAll: () => void;
  onExport: () => void;
  onMove: () => void;
  onDelete: () => void;
  onCancel: () => void;
};

export function DrawerLibraryToolbar({
  title, search, tabs, activeTab, onTabChange, onImport,
  onWriteIdea, onOpenDrawerChat, onBeginSelection, pin,
  classificationOn, onToggleClassification, classification, progress, selection,
}: {
  title: string;
  search: ComponentProps<typeof WorkbenchSearchDisclosure>;
  tabs: { id: DrawerTabType; label: string }[];
  activeTab: DrawerTabType;
  onTabChange: (tab: DrawerTabType) => void;
  onImport: () => void;
  onWriteIdea: () => void;
  onOpenDrawerChat: () => void;
  onBeginSelection: () => void;
  pin?: { active: boolean; toggle: () => void };
  classificationOn: boolean;
  onToggleClassification: () => void;
  classification?: ReactNode;
  progress?: { completed: number; total: number; failed: number };
  selection?: LibrarySelection;
}) {
  return (
    <header className="workbench-library-header" data-drawer-header="true">
      <div className="workbench-library-header__top">
        <h2 className="workbench-library-header__title" title={title}>{title}</h2>
        <div className="workbench-library-header__actions">
          <WorkbenchSearchDisclosure {...search} />
          <button type="button" className="workbench-icon-button" onClick={onWriteIdea} title="写下灵感" aria-label="写下灵感"><SquarePen aria-hidden="true" /></button>
          <button type="button" className="workbench-control" onClick={onImport}>
            <Upload />导入素材
          </button>
          {pin && <button type="button" className="workbench-icon-button" aria-pressed={pin.active}
            aria-label={pin.active ? '收回抽屉' : '钉住抽屉'} onClick={pin.toggle}><Pin /></button>}
        </div>
      </div>
      {selection ? (
        <div className="workbench-library-toolbar" role="group" aria-label="批量素材操作">
          <span className="workbench-library-toolbar__selection" role="status">已选 {selection.count} 项</span>
          <div className="workbench-library-header__actions">
            <button type="button" className="workbench-control" onClick={selection.onSelectAll}>全选</button>
            <button type="button" className="workbench-control" disabled={!selection.count} onClick={selection.onExport}><Download />导出</button>
            <button type="button" className="workbench-control" disabled={!selection.count} onClick={selection.onMove}><Move />移动</button>
            <button type="button" className="workbench-control" disabled={!selection.count} onClick={selection.onDelete}><Trash2 />删除</button>
            <button type="button" className="workbench-control" disabled={!selection.count} onClick={onOpenDrawerChat}><MessageSquare />发给 Chat</button>
            <button type="button" className="workbench-control" onClick={selection.onCancel}>取消</button>
          </div>
        </div>
      ) : (
        <div className="workbench-library-toolbar">
          <div className="workbench-library-toolbar__types" role="group" aria-label="素材类型">
            {tabs.map(tab => (
              <button key={tab.id} type="button" className="workbench-control"
                aria-pressed={activeTab === tab.id} onClick={() => onTabChange(tab.id)}>{tab.label}</button>
            ))}
          </div>
          <div className="workbench-library-header__actions">
            {progress && <span className="workbench-library-analysis" data-drawer-analysis-progress="true" role="progressbar"
              aria-label="分析抽屉图片" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.completed}
              title={`分析图片 ${progress.completed} / ${progress.total}${progress.failed ? `，失败或待重试 ${progress.failed}` : ''}`}>
              <LoaderCircle aria-hidden="true" />
              <span>{progress.completed}/{progress.total}</span>
            </span>}
            <button type="button" className="workbench-control" onClick={onBeginSelection}><CheckSquare />多选</button>
            <button type="button" className="workbench-control workbench-library-classify" aria-pressed={classificationOn}
              onClick={onToggleClassification}><Sparkles />智能分类</button>
          </div>
        </div>
      )}
      {classification}
    </header>
  );
}
