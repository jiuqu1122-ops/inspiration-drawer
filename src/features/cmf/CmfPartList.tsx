import { useEffect, useRef, useState, type DragEvent } from 'react';
import { Check, Plus, Search } from 'lucide-react';
import type { cmfRows } from './cmfData';
import { swatchHex } from './cmfLibraryModel';
import type { CmfPart, CmfView } from './cmfProject';
import './cmfPane.css';

type Props = {
  rows: ReturnType<typeof cmfRows>;
  view?: CmfView;
  draft?: CmfPart;
  selectedId: string;
  disabled: boolean;
  renaming: string;
  setRenaming: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onSelect: (id: string) => void;
  onAdd: () => void;
  onPartDrag?: (event: DragEvent, partId: string) => void;
};

export function filterParts({ rows, draft, view }: Pick<Props, 'rows' | 'draft' | 'view'>, query: string, unmarked: boolean) {
  const source = draft ? [...rows, { part: draft, material: undefined, keywords: (draft.code + ' ' + draft.name).toLowerCase() }] : rows;
  const marked = new Set(view?.marks.map(mark => mark.partId));
  const words = query.trim().toLowerCase().split(/\s+/);
  const matches = source.filter(row => words.every(word => row.keywords.includes(word)));
  const pending = matches.filter(row => !marked.has(row.part.id));
  return { visible: unmarked ? pending : matches, marked, total: matches.length, pending: pending.length };
}

export function CmfPartList(props: Props) {
  const { rows, view, draft, selectedId, disabled, renaming, setRenaming, onRename, onSelect, onAdd, onPartDrag } = props;
  const [query, setQuery] = useState('');
  const [unmarked, setUnmarked] = useState(false);
  const selected = useRef<HTMLLIElement>(null);
  const { visible, marked, total, pending } = filterParts(props, query, unmarked);

  useEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);

  function clear() {
    setQuery('');
    setUnmarked(false);
  }

  return <section className="cmf-part-list" aria-label="部件列表">
    <div className="cmf-pane-search">
      <Search aria-hidden="true"/>
      <input aria-label="搜索部件、材质或色号" type="search" placeholder="部件、材质或色号" value={query}
        onChange={event => setQuery(event.target.value)}/>
      <button type="button" title="添加部件" aria-label="添加部件" disabled={disabled || rows.length >= 1000}
        onClick={() => { clear(); onAdd(); }}><Plus/></button>
    </div>
    <div className="cmf-pane-filters" role="group" aria-label="当前视图部件筛选">
      <button type="button" aria-pressed={!unmarked} onClick={() => setUnmarked(false)}>全部<small>{total}</small></button>
      <button type="button" aria-pressed={unmarked} title="只看当前视图未标注的部件"
        onClick={() => setUnmarked(true)}>未标注<small>{pending}</small></button>
    </div>
    {!!visible.length && <ul>{visible.map(({ part, material }) => {
      const isDraft = draft?.id === part.id;
      const swatch = material && swatchHex(material);
      const spec = material && [material.material, material.color || material.hex, material.finish].filter(Boolean).join(' · ');
      const detail = spec || material?.name || '未指定材质';
      const status = view && (marked.has(part.id) ? '已标注' : '未标注');
      const title = [part.code + ' ' + part.name, detail, status, !isDraft && '双击或按 F2 重命名'].filter(Boolean).join('\n');
      return <li key={part.id} ref={selectedId === part.id ? selected : undefined}>
        {renaming === part.id ? <input autoFocus aria-label="重命名部件" defaultValue={part.name} maxLength={240}
          onFocus={event => event.currentTarget.select()} onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') { event.stopPropagation(); event.currentTarget.value = part.name; }
            if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur();
          }} onBlur={event => {
            const name = event.currentTarget.value.trim();
            if (name && name !== part.name) onRename(part.id, name);
            setRenaming('');
          }}/> : <button type="button" title={title} disabled={disabled} aria-pressed={selectedId === part.id}
          draggable={!!onPartDrag} onDragStart={event => onPartDrag?.(event, part.id)}
          onClick={() => onSelect(part.id)} onDoubleClick={() => { if (!isDraft) setRenaming(part.id); }}
          onKeyDown={event => {
            if (event.key === 'F2' && !isDraft) { event.preventDefault(); setRenaming(part.id); }
          }}>
          <span className="cmf-swatch" style={{ backgroundColor: swatch }} data-empty={!swatch}/>
          <span className="cmf-part-list__text">
            <span><code>{part.code}</code><b>{part.name || '未命名部件'}</b></span>
            <small>{detail}</small>
          </span>
          {status && <span className="cmf-part-list__mark" role="img" aria-label={status} data-marked={marked.has(part.id)}>
            {marked.has(part.id) && <Check/>}
          </span>}
        </button>}
      </li>;
    })}</ul>}
    {!visible.length && <div className="cmf-pane-empty">
      {!draft && !rows.length ? <p>点击上方加号添加部件，或导入 BOM。</p>
        : <><p>{query.trim() ? '没有匹配的部件' : '当前视图已全部标注'}</p>
          <button type="button" onClick={clear}>显示全部部件</button></>}
    </div>}
  </section>;
}
