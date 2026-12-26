import { useState, type DragEvent } from 'react';
import { Copy, Ellipsis, Pencil, Plus, Search, Star, Trash2 } from 'lucide-react';
import { confirm } from '../../app/components/AppConfirmation';
import { cmfMaterialName, type CmfMaterial } from './cmfProject';
import { CmfSceneSwatch } from './CmfSceneSwatch';
import { CmfSceneLibrary } from './CmfSceneLibrary';
import { materialTexture, sceneSamples, type SceneSample } from './cmfSceneCatalog';
import {
  libraryKey, materialKey, readLibrary, sampleGroups, swatchHex, toggleFavorite, usedSamples, validHex, type CmfSample,
} from './cmfLibraryModel';
import './cmfPane.css';
import './cmfLibrary.css';

type Props = {
  current?: CmfMaterial;
  projectMaterials?: readonly CmfMaterial[];
  canApply: boolean;
  apply: (sample: CmfMaterial) => void;
  onSampleDrag?: (event: DragEvent, sample: CmfMaterial) => void;
  preferScenes?: boolean;
  initialScene?: string;
  onCreatePart?: (sample: SceneSample) => void;
  targetName?: string;
};
type Scope = 'scene' | 'library' | 'favorites' | 'project';

function sampleTitle(item: CmfMaterial) {
  return item.name || cmfMaterialName(item) || '未命名材质';
}

function SampleEditor({ initial, editing, onSave, onCancel }: {
  initial: CmfSample; editing: boolean; onSave: (sample: CmfSample) => void; onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const hex = draft.hex ?? '';
  const invalid = !!hex && !validHex.test(hex);
  const swatch = invalid ? undefined : swatchHex(draft);
  const fields = { name: '样本名称', category: '分类', color: '色名', material: '材质', finish: '表面处理' };
  return <form className="cmf-library__editor" onKeyDown={e => {
    if (e.key === 'Escape' && !e.nativeEvent.isComposing) { e.stopPropagation(); onCancel(); }
  }} onSubmit={e => {
    e.preventDefault();
    if (invalid || !draft.name.trim() || !draft.category.trim()) return;
    onSave({ ...draft, name: draft.name.trim(), category: draft.category.trim(), hex: hex || undefined });
  }}>
    <h3>{editing ? '编辑样本' : '新增材质样本'}</h3>
    {(Object.keys(fields) as (keyof typeof fields)[]).map(key => <label key={key}>{fields[key]}
      <input type="text" required={key === 'name' || key === 'category'} autoFocus={key === 'name'}
        pattern={key === 'name' || key === 'category' ? '.*\\S.*' : undefined} maxLength={240}
        value={draft[key]} onChange={e => setDraft({ ...draft, [key]: e.target.value })}/>
    </label>)}
    <div className="cmf-library__hex">
      <input type="color" aria-label="选取色值" value={swatch || '#888e97'} data-empty={!swatch}
        onChange={e => setDraft({ ...draft, hex: e.target.value })}/>
      <input type="text" aria-label="HEX 色值" placeholder="#RRGGBB" value={hex} maxLength={7} aria-invalid={invalid}
        onChange={e => setDraft({ ...draft, hex: e.target.value || undefined })}/>
    </div>
    {invalid && <p role="alert">请输入 # 加六位色值，或留空。</p>}
    <div className="cmf-actions">
      <button type="submit" className="cmf-primary" disabled={invalid}>保存样本</button>
      <button type="button" onClick={onCancel}>取消</button>
    </div>
  </form>;
}

export function CmfMaterialLibrary({ current, projectMaterials, canApply, apply, onSampleDrag, preferScenes, initialScene, onCreatePart, targetName }: Props) {
  const [items, setItems] = useState(readLibrary);
  const [scope, setScope] = useState<Scope>(preferScenes ? 'scene' : 'library');
  const [openingScene, setOpeningScene] = useState(initialScene);
  const [category, setCategory] = useState('');
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState<CmfSample>();
  const [expanded, setExpanded] = useState<string>();
  const [error, setError] = useState('');

  function store(next: CmfSample[]) {
    try {
      localStorage.setItem(libraryKey, JSON.stringify(next));
      setItems(next);
      setError('');
      return true;
    } catch {
      setError('未能保存到本机材质库，请检查存储空间。');
      return false;
    }
  }
  function selectScope(next: Scope) {
    setOpeningScene(undefined);
    setScope(next);
    setCategory('');
    setExpanded(undefined);
  }
  function add(source?: CmfMaterial, category = '自定义') {
    const { name, color, hex, material, finish } = source ?? { name: '', color: '', hex: '#888e97', material: '', finish: '' };
    setDraft({ id: crypto.randomUUID(), name, color, hex, material, finish, category });
  }

  if (draft) {
    const editing = items.some(item => item.id === draft.id);
    return <section className="cmf-library">
      <SampleEditor initial={draft} editing={editing} onSave={sample => {
        const next = editing ? items.map(item => item.id === sample.id ? sample : item) : [sample, ...items];
        if (store(next)) {
          setDraft(undefined);
          setQuery('');
          selectScope('library');
          setCategory(sample.category);
        }
      }} onCancel={() => { setDraft(undefined); setError(''); }}/>
      {error && <p role="alert">{error}</p>}
    </section>;
  }

  const favorites = items.filter(sample => sample.favorite);
  const used = usedSamples(projectMaterials ?? [], items);
  const fromProject = scope === 'project';
  const samples = fromProject ? used : scope === 'favorites' ? favorites : items;
  const categories = [...new Set(samples.map(sample => sample.category))];
  const compact = categories.length > 11 || categories.some(label => label.length > 3);
  const active = categories.includes(category) ? category : '';
  const currentKey = current && materialKey(current);
  const groups = sampleGroups(samples, query, active, fromProject);
  const scopes: [Scope, string, number][] = [['scene', '场景', sceneSamples.length], ['library', '样本', items.length], ['favorites', '收藏', favorites.length]];
  if (projectMaterials) scopes.push(['project', '工程', used.length]);

  return <section className="cmf-library" aria-label="材质库">
    <div className="cmf-pane-search">
      <Search aria-hidden="true"/>
      <input type="search" aria-label="搜索材质" placeholder={scope === 'scene' ? '场景、部件或材质' : '搜索材质或工艺'} value={query} onChange={e => setQuery(e.target.value)}/>
      <button type="button" title="新增材质样本" aria-label="新增材质样本" onClick={() => add(undefined, active || '自定义')}><Plus/></button>
    </div>
    <div className="cmf-pane-filters" role="group" aria-label="材质来源">
      {scopes.map(([key, label, count]) => <button type="button" key={key} aria-pressed={scope === key}
        onClick={() => selectScope(key)}>{label}<small>{count}</small></button>)}
    </div>
    {scope === 'scene' ? <>
      {error && <p role="alert">{error}</p>}
      <CmfSceneLibrary items={items} query={query} setQuery={setQuery} initialScene={openingScene}
        currentKey={currentKey} canApply={canApply} apply={apply} drag={onSampleDrag} targetName={targetName}
        create={onCreatePart} copy={sample => { setOpeningScene(undefined); add(sample, sample.category); }}
        star={sample => store(toggleFavorite(items, sample, true))} error={error}/>
    </> : <>
    {!fromProject && categories.length > 1 && <div className="cmf-library__filter" data-compact={compact}>
      <div role="group" aria-label="材质分类">
        {['', ...categories].map(value => <button key={value} type="button" aria-pressed={value === active}
          title={value || '全部分类'} onClick={() => setCategory(value)}><span>{value || '全部'}</span></button>)}
      </div>
      <select aria-label="材质分类" value={active} onChange={e => setCategory(e.target.value)}>
        <option value="">全部分类</option>
        {categories.map(value => <option key={value} value={value}>{value}</option>)}
      </select>
    </div>}
    {current && !fromProject && <button type="button" className="cmf-library__save" onClick={() => add(current)}>
      <Plus/>将当前材质存入库
    </button>}
    {onSampleDrag && <p className="cmf-library__hint">拖到产品图新建标注，拖到卡片替换材质。</p>}
    {error && <p role="alert">{error}</p>}
    {groups.map(([title, entries]) => <section key={title}>
      <h4><span title={title}>{title}</span><small>{entries.length}</small></h4>
      {entries.map(sample => {
        const name = sampleTitle(sample);
        const swatch = swatchHex(sample);
        const description = [sample.material, sample.finish].filter(Boolean).join(' · ') || sample.color || swatch;
        const tooltip = [name, sample.color, swatch, sample.material, sample.finish].filter(Boolean).join(' · ');
        const star = sample.favorite ? '取消收藏' : fromProject ? '收藏到材质库' : '收藏样本';
        const open = expanded === sample.id;
        return <div key={sample.id} className="cmf-library__row" data-current={!!currentKey && materialKey(sample) === currentKey}>
          <div className="cmf-sample" title={tooltip} draggable={!!onSampleDrag} onDragStart={e => onSampleDrag?.(e, sample)}>
            <button type="button" disabled={!canApply} aria-label={'应用 ' + name} onClick={() => apply(sample)}>
              {swatch ? <CmfSceneSwatch texture={materialTexture(sample)} hex={swatch} className="cmf-sample-sphere"/> : <span className="cmf-swatch" data-empty="true"/>}
              <span><b>{name}</b>{description && <small>{description}</small>}</span>
            </button>
          </div>
          <div className="cmf-library__tools">
            <button type="button" aria-pressed={!!sample.favorite} title={star} aria-label={star + ' ' + name}
              onClick={() => store(toggleFavorite(items, sample, fromProject))}><Star fill={sample.favorite ? 'currentColor' : 'none'}/></button>
            {fromProject
              ? <button type="button" title="另存为样本" aria-label={'另存为样本 ' + name} onClick={() => add(sample, sample.category)}><Plus/></button>
              : <button type="button" title="管理样本" aria-label={'管理样本 ' + name} aria-expanded={open}
                onClick={() => setExpanded(open ? undefined : sample.id)}><Ellipsis/></button>}
          </div>
          {!fromProject && open && <div className="cmf-library__actions">
            <button type="button" title="编辑样本" onClick={() => setDraft(sample)}><Pencil/><span>编辑</span></button>
            <button type="button" title="复制样本" onClick={() => add({ ...sample, name: name.slice(0, 237) + ' 副本' }, sample.category)}><Copy/><span>复制</span></button>
            <button type="button" title="移除库中样本" onClick={async () => {
              if (await confirm('从本机材质库移除「' + name + '」？已应用的工程材质会保留。')) {
                if (store(items.filter(item => item.id !== sample.id))) setExpanded(undefined);
              }
            }}><Trash2/><span>移除</span></button>
          </div>}
        </div>;
      })}
    </section>)}
    {!groups.length && <div className="cmf-pane-empty">
      {query.trim() ? <><p>没有匹配的材质</p><button type="button" onClick={() => { setQuery(''); setCategory(''); }}>清除筛选</button></>
        : fromProject ? <p>给部件指定材质后，即可在此复用。</p>
        : scope === 'favorites' ? <p>点样本旁的星标，收藏常用材质。</p>
        : <p>点击上方加号，新增材质样本。</p>}
    </div>}
    </>}
  </section>;
}
