import { convertFileSrc } from '@tauri-apps/api/core';
import { File, Film, Image, StickyNote, Type, X } from 'lucide-react';
import type { FloatingNoteSnapshot } from '../../../types';

export function WorkbenchNotes({ notes, onShow, onClose }: {
  notes: { label: string; snapshot: FloatingNoteSnapshot | null }[];
  onShow: (label: string, snapshot: FloatingNoteSnapshot | null) => void;
  onClose: (label: string) => void;
}) {
  if (!notes.length) return (
    <div className="workbench-library-empty">
      <StickyNote />
      <h3>还没有便签</h3>
      <p>可以新建便签，或从素材菜单固定到桌面。</p>
    </div>
  );
  return (
    <ul className="workbench-notes" aria-label="桌面便签">
      {notes.map(({ label, snapshot }) => {
        const name = snapshot?.name || snapshot?.content?.trim().split('\n')[0] || '桌面便签';
        const type = snapshot?.type;
        const Icon = type === 'image' ? Image : type === 'video' ? Film : type === 'text' ? Type : File;
        const kind = type === 'image' ? '图片' : type === 'video' ? '视频' : type === 'text' ? '文字' : '文件';
        const thumb = snapshot?.thumbnail || (type === 'image' && (snapshot?.url || (snapshot?.path && convertFileSrc(snapshot.path))));
        return (
          <li key={label} className="workbench-note">
            <button type="button" className="workbench-note__open" title={name} onClick={() => onShow(label, snapshot)}>
              <span className="workbench-note__icon" aria-hidden="true">
                {thumb ? <img src={thumb} alt="" loading="lazy" draggable={false} /> : <Icon />}
              </span>
              <span className="workbench-note__title">{name}</span>
              <span className="workbench-note__kind">{snapshot?.noteMode === 'schedule' ? '日程' : kind}</span>
            </button>
            <button type="button" className="workbench-icon-button workbench-note__close"
              aria-label={`关闭便签 ${name}`} title="关闭便签" onClick={() => onClose(label)}><X /></button>
          </li>
        );
      })}
    </ul>
  );
}
