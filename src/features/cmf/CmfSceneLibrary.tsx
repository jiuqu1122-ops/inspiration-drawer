import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { ArrowUpRight, BookOpen, Check, ChevronRight, Copy, Maximize2, Plus, Search, Star, X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { fetchCmfReference, needsSampling, readCmfEntry } from './cmfReference';
import { materialKey, type CmfSample } from './cmfLibraryModel';
import { filterSceneSamples, sceneGroups, sceneSamples, type SceneSample } from './cmfSceneCatalog';
import { CmfSceneSwatch } from './CmfSceneSwatch';
import './cmfSceneLibrary.css';

type Props = {
  items: CmfSample[];
  query: string;
  setQuery: (value: string) => void;
  initialScene?: string;
  currentKey?: string;
  canApply: boolean;
  targetName?: string;
  apply: (sample: SceneSample) => void;
  create?: (sample: SceneSample) => void;
  copy: (sample: SceneSample) => void;
  star: (sample: CmfSample) => void;
  drag?: (event: DragEvent, sample: SceneSample) => void;
  error: string;
};

function SceneSource({ sample }: { sample: SceneSample }) {
  const [entry, setEntry] = useState<ReturnType<typeof readCmfEntry>>();
  const [status, setStatus] = useState<'idle'|'loading'|'failed'>('idle');
  const [visible, setVisible] = useState(false);
  async function toggle() {
    if (entry) { setVisible(!visible); return; }
    setStatus('loading');
    try {
      const text = await fetchCmfReference('cmf-kb', 'entry', { value: sample.reference });
      setEntry(readCmfEntry(text, { id: sample.reference, category: sample.category, title: sample.material,
        confidence: sample.confidence, summary: '' }));
      setVisible(true);
      setStatus('idle');
    } catch { setStatus('failed'); }
  }
  return <div className="cmf-scene-source">
    <button type="button" onClick={() => void toggle()} disabled={status === 'loading'} aria-expanded={visible}>
      <BookOpen/>{status === 'loading' ? '正在读取…' : visible ? '收起词条' : status === 'failed' ? '重试读取词条' : '查看知识库依据'}
      <ChevronRight/>
    </button>
    <small>{sample.reference} · 置信度 {sample.confidence}{sample.sources.length > 0 && ' [' + sample.sources.join(', ') + ']'}</small>
    {status === 'failed' && <p role="status">暂时无法连接 CMF 知识库，仍可使用样本。</p>}
    {visible && entry && <article><b>{entry.title}</b>
      {needsSampling(entry.confidence, entry.body) && <p>待打样验证</p>}
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{ img: () => null, a: ({ children }) => <span>{children}</span> }}>
        {entry.body}
      </ReactMarkdown>
    </article>}
  </div>;
}

const groupNames = new Map(sceneGroups.map(group => [group.id, group.name]));
const categories = [...new Set(sceneSamples.map(sample => sample.category))];
const allScenes = [{ id: '', name: '全部场景', description: '' }, ...sceneGroups];

export function CmfSceneLibrary({ items, query, setQuery, initialScene, currentKey, canApply, targetName,
  apply, create, copy, star, drag, error }: Props) {
  const [scene, setScene] = useState(initialScene || '');
  const [category, setCategory] = useState('');
  const [selected, setSelected] = useState('');
  const [expanded, expand] = useState(initialScene !== undefined);
  const dialog = useRef<HTMLDialogElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => filterSceneSamples(query, scene, category), [query, scene, category]);
  const current = shown.find(item => item.id === selected) ?? shown[0];
  const favorites = useMemo(() => new Set(items.filter(item => item.favorite).map(materialKey)), [items]);
  const group = allScenes.find(entry => entry.id === scene) ?? allScenes[0];
  useEffect(() => {
    if (!expanded) return;
    const node = dialog.current!;
    node.showModal();
    grid.current?.querySelector('button[aria-pressed=true]')?.scrollIntoView({block: 'nearest'});
    return () => node.close();
  }, [expanded]);
  useEffect(() => {
    if (!selected) grid.current?.scrollTo(0, 0);
  }, [scene, category, query, selected]);
  const reset = () => { setScene(''); setCategory(''); setQuery(''); setSelected(''); };
  const choose = (id: string) => { setScene(id); setSelected(''); };
  const filter = <select aria-label="按场景筛选" value={scene} onChange={event => choose(event.target.value)}>
    {allScenes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
  </select>;
  const empty = <div className="cmf-pane-empty"><p>没有匹配的场景材质</p><button type="button" onClick={reset}>清除筛选</button></div>;
  const favorite = (sample: SceneSample) => {
    const active = favorites.has(materialKey(sample));
    const label = active ? '取消收藏' : '收藏样本';
    return <button className="cmf-scene-star" type="button" aria-pressed={active} title={label} aria-label={label + ' ' + sample.name}
      onClick={() => {
        const { id, name, material, finish, color, hex, category } = sample;
        star({ id, name, material, finish, color, hex, category, favorite: active });
      }}><Star fill={active ? 'currentColor' : 'none'}/></button>;
  };
  function inspect(item: SceneSample) { setSelected(item.id); expand(true); }
  return <>
    <div className="cmf-scene-compact">
      <div className="cmf-scene-filter">{filter}
        <button type="button" title="打开场景材质库" onClick={() => expand(true)}><Maximize2/>浏览</button>
      </div>
      {category && <button type="button" className="cmf-category-clear" onClick={() => setCategory('')}>{category}<X/></button>}
      {drag && <p className="cmf-library__hint">拖到产品图上标注，或拖到卡片上替换。</p>}
      {allScenes.slice(1).map(({ id, name }) => {
        const entries = shown.filter(item => item.scene === id);
        return entries.length > 0 && <section key={id}>
          <h4><span>{name}</span><small>{entries.length}</small></h4>
          <div className="cmf-scene-tiles">{entries.map(sample => {
            const action = canApply ? '应用' : '查看';
            return <div key={sample.id} className="cmf-scene-tile" data-current={currentKey === materialKey(sample)}
              draggable={!!drag} onDragStart={e => drag?.(e, sample)}>
              <button className="cmf-scene-pick" type="button" title={[sample.part,sample.name,sample.finish].join(' · ')}
                aria-label={action + ' ' + sample.part + ' ' + sample.name}
                onClick={() => canApply ? apply(sample) : inspect(sample)}>
                <span className="cmf-scene-chip"><CmfSceneSwatch texture={sample.texture} hex={sample.hex}/></span>
                <b>{sample.part}</b><small>{sample.material}</small>
              </button>
              {favorite(sample)}
              <button className="cmf-scene-detail" type="button" aria-label={'查看详情 ' + sample.part} title="查看材质详情"
                onClick={() => inspect(sample)}><ArrowUpRight/></button>
            </div>;
          })}</div>
        </section>;
      })}
      {!shown.length && empty}
    </div>
    {expanded && <dialog ref={dialog} aria-label="场景材质库" className="cmf-scene-browser"
      onKeyDown={event => event.stopPropagation()} onCancel={event => { event.preventDefault(); expand(false); }}>
      <header>
        <h2>场景材质库</h2>
        <div className="cmf-scene-search"><Search/><input type="search" placeholder="搜索场景、部件、材质或工艺"
          aria-label="搜索场景材质" value={query} onChange={event => {setSelected(''); setQuery(event.target.value);}}/></div>
        <button type="button" aria-label="关闭场景材质库" onClick={() => expand(false)}><X/></button>
      </header>
      <div className="cmf-scene-body">
        <nav aria-label="应用场景">{allScenes.map(item =>
          <button key={item.id} type="button" aria-pressed={scene === item.id} onClick={() => choose(item.id)}>
            {item.name}<small>{item.id ? sceneSamples.filter(s => s.scene === item.id).length : sceneSamples.length}</small>
          </button>)}</nav>
        <div className="cmf-scene-center">
          <div className="cmf-scene-toolbar"><div><h3>{group.name}<small>{shown.length} 款</small></h3>
            {group.description && <p>{group.description}</p>}</div>
            {filter}
            <select aria-label="筛选基材类别" value={category} onChange={event => {setSelected(''); setCategory(event.target.value);}}>
              <option value="">全部材质</option>
              {categories.map(value => <option key={value} value={value}>{value}</option>)}
            </select>
          </div>
          <div className="cmf-scene-grid" ref={grid}>{shown.map(sample =>
            <button key={sample.id} aria-pressed={sample === current} type="button" onClick={() => setSelected(sample.id)}>
              <span className="cmf-scene-chip">
                <CmfSceneSwatch texture={sample.texture} hex={sample.hex}/>
                {favorites.has(materialKey(sample)) && <Star fill="currentColor"/>}
                {currentKey === materialKey(sample) && <span><Check/>当前材质</span>}
              </span>
              <b>{sample.name}</b><small>{sample.part} · {sample.finish}</small>
            </button>)}
            {!current && empty}
          </div>
        </div>
        {current && <section className="cmf-scene-info" key={current.id}>
          <div className="cmf-scene-spec">
            <div className="cmf-scene-chip"><CmfSceneSwatch texture={current.texture} hex={current.hex}/></div>
            <h3>{current.name}{favorite(current)}</h3>
            <p>{groupNames.get(current.scene)} · {current.part}</p>
            <dl>
              <dt>模拟色</dt><dd>{current.color} <code>{current.hex}</code></dd>
              <dt>基材</dt><dd>{current.material}</dd>
              <dt>工艺</dt><dd>{current.finish}</dd>
            </dl>
            <b>打样建议</b><p>{current.note}</p>
            <SceneSource sample={current}/>
          </div>
          <footer>
            {error && <p role="alert">{error}</p>}
            <button type="button" title="复制后编辑" aria-label="复制到我的样本" onClick={() => copy(current)}><Copy/></button>
            <button type="button" className="cmf-primary" disabled={!canApply && !create}
              onClick={() => { if (canApply) apply(current); else create?.(current); expand(false); }}>
              {canApply ? <><Check/>应用{targetName ? '到' + targetName : '到选中部件'}</> :
                create ? <><Plus/>新建部件并应用</> : '请先选择部件'}
            </button>
          </footer>
        </section>}
      </div>
    </dialog>}
  </>;
}
