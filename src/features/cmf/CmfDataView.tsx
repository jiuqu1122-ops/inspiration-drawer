import { Check, ChevronDown, ChevronLeft, ChevronRight, Crosshair, Link2, Plus, Search, SwatchBook, Table2, Trash2, X } from 'lucide-react';
import { useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { confirm } from '../../app/components/AppConfirmation';
import { CmfMaterialLibrary } from './CmfMaterialLibrary';
import { assignSample, cmfRows, dataIssue, editCmfRow, removeCmfParts, type CmfDataField } from './cmfData';
import type { CmfProject } from './cmfProject';
import './cmfData.css';

type Props = {
  project: CmfProject;
  rows: ReturnType<typeof cmfRows>;
  disabled: boolean;
  setProject: Dispatch<SetStateAction<CmfProject>>;
  onAdd: () => void;
  onLocate: (partId: string, viewId?: string) => void;
};

const pageSize = 60;

function Swatch({ material }: Pick<Props['rows'][number], 'material'>) {
  const value = material?.hex || material?.color;
  const color = value && /^#[\da-f]{6}$/i.test(value) ? value : undefined;
  return <i className="cmf-data-swatch" aria-hidden="true" data-empty={!color} style={{ backgroundColor: color }}/>;
}

export function CmfDataView({ project, rows, disabled, setProject, onAdd, onLocate }: Props) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [checked, setChecked] = useState(new Set<string>());
  const [showLibrary, setShowLibrary] = useState(false);
  const [page, setPage] = useState(0);
  const [error, setError] = useState('');
  const scroll = useRef<HTMLDivElement>(null);
  const keywords = query.trim().toLowerCase().split(/\s+/);
  const items = rows.filter(row => keywords.every(word => row.keywords.includes(word)) &&
    (filter === 'all' || (filter === 'missing' ? row.missing.length > 0 : !row.views.length)));
  const selection = items.flatMap((row, index) => checked.has(row.part.id) ? [{ row, index }] : []);
  const selected = new Set(selection.map(({ row }) => row.part.id));
  const pages = Math.max(1, Math.ceil(items.length / pageSize));
  const current = Math.min(page, pages - 1);
  const visible = items.slice(current * pageSize, (current + 1) * pageSize);
  const complete = rows.filter(row => !row.missing.length).length;

  function clearSelection() {
    setChecked(new Set());
    setShowLibrary(false);
  }

  function reset() {
    clearSelection();
    setPage(0);
    setError('');
    scroll.current?.scrollTo(0, 0);
  }

  function toggle(id: string) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setChecked(next);
    if (!next.size) setShowLibrary(false);
  }

  function findRow(index: number) {
    setPage(Math.floor(index / pageSize));
    requestAnimationFrame(() => {
      const name = scroll.current?.querySelectorAll<HTMLInputElement>('.cmf-data-name input')[index % pageSize];
      name?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      name?.focus({ preventScroll: true });
      name?.select();
    });
  }

  function cell({ part, material }: Props['rows'][number], field: CmfDataField, label: string) {
    const value = (field === 'code' || field === 'name' || field === 'note' ? part[field] : material?.[field]) ?? '';
    const common = {
      'aria-label': part.code + ' ' + label, title: value || label, placeholder: '—', disabled,
      maxLength: field === 'note' ? 2000 : field === 'hex' ? 7 : 240, defaultValue: value,
    };
    function save(input: HTMLInputElement | HTMLTextAreaElement) {
      const next = input.value.trim();
      const issue = value === input.value ? '' : dataIssue(project, part, field, next);
      input.setCustomValidity(issue);
      setError(issue ? part.code + ' · ' + issue : '');
      if (issue || value === input.value) return;
      input.value = next;
      const id = crypto.randomUUID();
      setProject(previous => editCmfRow(previous, part.id, field, next, id));
    }
    return field === 'note' ? <textarea {...common} key={value} rows={1} onBlur={e => save(e.currentTarget)} onKeyDown={e => {
      if (!e.nativeEvent.isComposing && e.key === 'Escape') { e.currentTarget.value = value; e.currentTarget.blur(); }
    }}/> : <input {...common} key={value} onBlur={e => save(e.currentTarget)} onKeyDown={e => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === 'Escape') e.currentTarget.value = value;
      if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
    }}/>;
  }

  function add() {
    reset();
    setQuery('');
    setFilter('all');
    onAdd();
    findRow(rows.length);
  }

  return <section className="cmf-data" aria-label="部件数据表">
    <div className="cmf-data-tools">
      <div className="cmf-data-search"><Search/><input type="search" placeholder="搜索部件、色号或工艺" aria-label="搜索部件数据" value={query}
        onChange={e => { reset(); setQuery(e.target.value); }}/></div>
      <div className="cmf-data-filters" role="group" aria-label="部件筛选">
        {([['all', '全部', rows.length], ['missing', '待完善', rows.length - complete], ['unmarked', '未标注', rows.filter(row => !row.views.length).length]] as const)
          .map(([key, label, count]) => <button key={key} type="button" aria-pressed={filter === key}
            onClick={() => { if (filter !== key) { reset(); setFilter(key); } }}>{label} <small>{count}</small></button>)}
      </div>
      <button type="button" className="cmf-data-add" disabled={disabled || rows.length >= 1000} onClick={add}>
        <Plus/>添加部件
      </button>
    </div>
    {error && <p role="alert" className="cmf-message">{error}</p>}
    <div className="cmf-data-frame">
      <div className="cmf-data-scroll" ref={scroll}>
        <table aria-label="部件规格"><thead><tr>
          <th scope="col"><input type="checkbox" aria-label="选择全部筛选结果" title="选择全部筛选结果" disabled={!items.length || disabled}
            ref={node => { if (node) node.indeterminate = selected.size > 0 && selected.size < items.length; }}
            checked={!!items.length && selected.size === items.length}
            onChange={e => e.target.checked ? setChecked(new Set(items.map(row => row.part.id))) : clearSelection()}/></th>
          {['编号', '部件名称', '颜色 / 色号', 'HEX', '基材', '表面处理', '备注', '待完善', '定位视图'].map(title =>
            <th scope="col" key={title}>{title}</th>)}
        </tr></thead>
        <tbody>{visible.map(row => {
          const { part, material, missing, views } = row;
          return <tr key={part.id} data-selected={selected.has(part.id)}>
            <td><input type="checkbox" checked={selected.has(part.id)} aria-label={'选择 ' + part.code} disabled={disabled}
              onChange={() => toggle(part.id)}/></td>
            <td>{cell(row, 'code', '编号')}</td>
            <td className="cmf-data-name">{cell(row, 'name', '部件名称')}</td>
            <td><div className="cmf-data-color"><Swatch material={material}/>{cell(row, 'color', '颜色')}</div></td>
            <td>{cell(row, 'hex', '#RRGGBB')}</td>
            <td>{cell(row, 'material', '基材')}</td>
            <td>{cell(row, 'finish', '表面处理')}</td>
            <td>{cell(row, 'note', '备注')}</td>
            <td>{missing.length
              ? <span className="cmf-data-missing" title={missing.join('、')}>{missing.map(label => <span key={label}>{label}</span>)}</span>
              : <span className="cmf-data-complete" role="img" aria-label="已完善" title="已完善"><Check/></span>}</td>
            <td>{views.length > 1 ? <select aria-label={part.code + ' 定位视图'} disabled={disabled} value="" onChange={e => onLocate(part.id, e.target.value)}>
              <option disabled value="">{views.length} 个视图</option>{views.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select> : <button type="button" title={views[0]?.name ?? '去标注'} disabled={disabled} onClick={() => onLocate(part.id, views[0]?.id)}>
              <Crosshair/><span>{views[0]?.name ?? '去标注'}</span>
            </button>}</td>
          </tr>;
        })}</tbody></table>
        {!items.length && <div className="cmf-data-empty">
          {rows.length ? <><Search/><h3>没有匹配的部件</h3>
            <button type="button" onClick={() => { reset(); setQuery(''); setFilter('all'); }}>清除筛选</button></>
            : <><Table2/><h3>还没有部件</h3><p>添加部件或导入 BOM，开始填写 CMF 规格。</p></>}
        </div>}
      </div>
      {selected.size > 0 && <aside className="cmf-data-sidebar" aria-label="所选部件" data-library={showLibrary}>
        {showLibrary ? <>
          <div className="cmf-data-heading">
            <button type="button" title="返回已选部件" aria-label="关闭材质预设" onClick={() => setShowLibrary(false)}><ChevronLeft/></button>
            <h3>应用到 {selected.size} 个部件</h3>
          </div>
          <div className="cmf-data-library">
            <CmfMaterialLibrary canApply={!disabled} targetName={'所选 ' + selected.size + ' 个部件'}
              projectMaterials={rows.flatMap(row => row.material ?? [])} apply={sample => {
              const id = crypto.randomUUID();
              setProject(p => assignSample(p, selected, sample, id)); setShowLibrary(false);
            }}/>
          </div>
        </> : <>
          <div className="cmf-data-heading">
            <h3 aria-live="polite">已选部件 <small>{selected.size}</small></h3>
            <button type="button" className="cmf-data-clear" onClick={clearSelection}>取消选择</button>
          </div>
          <div className="cmf-data-bulk" role="group" aria-label="批量操作">
            <button type="button" className="cmf-primary" disabled={disabled} onClick={() => setShowLibrary(true)}>
              <SwatchBook/>套用材质预设<ChevronRight/>
            </button>
            <div className="cmf-data-link">
              <Link2/><select aria-label="批量关联工程材质" value="" disabled={disabled || !project.materials.length} onChange={e => {
                const materialId = e.target.value;
                if (materialId) setProject(p => ({ ...p, parts: p.parts.map(part => selected.has(part.id) ? { ...part, materialId } : part) }));
              }}>
                <option value="" disabled>关联工程材质</option>
                {project.materials.map(item => <option key={item.id} value={item.id}>{item.name} · {item.color}</option>)}
              </select><ChevronDown/>
            </div>
          </div>
          <ul className="cmf-data-selection" aria-label="选中清单">
            {selection.map(({ row: { part, material }, index }) => <li key={part.id}>
              <button type="button" disabled={disabled} title={'定位 ' + part.code + ' ' + part.name} onClick={() => findRow(index)}>
                <Swatch material={material}/><small>{part.code}</small><span>{part.name || '未命名部件'}</span>
              </button>
              <button type="button" disabled={disabled} aria-label={'取消选择 ' + part.code} title="从选择中移除" onClick={() => toggle(part.id)}><X/></button>
            </li>)}
          </ul>
          <button type="button" className="cmf-data-delete" disabled={disabled} onClick={async () => {
            if (!await confirm('删除所选 ' + selected.size + ' 个部件和对应的全部视图标注？')) return;
            setProject(p => removeCmfParts(p, selected)); reset();
          }}><Trash2/>删除部件</button>
        </>}
      </aside>}
    </div>
    <footer>
      <div className="cmf-data-progress"><i><span style={{ width: (rows.length ? 100 * complete / rows.length : 0) + '%' }}/></i>
        已完善 {complete} / {rows.length}
      </div>
      <span>表内修改仅影响当前行</span>
      {pages > 1 && <div className="cmf-data-pages">
        <button type="button" aria-label="上一页" disabled={!current} onClick={() => { scroll.current?.scrollTo(0, 0); setPage(current - 1); }}><ChevronLeft/></button>
        {current + 1} / {pages}
        <button type="button" aria-label="下一页" disabled={current + 1 >= pages} onClick={() => { scroll.current?.scrollTo(0, 0); setPage(current + 1); }}><ChevronRight/></button>
      </div>}
    </footer>
  </section>;
}
