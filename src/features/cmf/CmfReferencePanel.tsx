import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { ArrowLeft, BookOpen, Check, ChevronRight, Copy, Pipette, Plus, Search, SwatchBook, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  cmfReferenceCategories, colorCode, colorSource, fetchCmfReference, needsSampling, normalizeReferenceHex,
  readCmfCategories, readCmfEntry, readCmfSearch, readColorLibraries, readColorMatches,
  type CmfReferenceCategory, type ColorLibrary, type ColorMatch, type KnowledgeHit,
} from './cmfReference';

type ColorTarget = { id: string; name: string; code: string };
type ColorProps = {
  targets: readonly ColorTarget[];
  targetId: string;
  targetHex?: string;
  canApply: boolean;
  onTarget: (id: string) => void;
  onAddTarget: () => void;
  onApply: (hex: string, code: string) => void;
};

function message(error: unknown) {
  return typeof error === 'string' ? error : error instanceof Error ? error.message : '查询失败，请重试。';
}

function ColorReference({ active, targets, targetId, targetHex, canApply, onTarget, onAddTarget, onApply }: ColorProps & { active: boolean }) {
  const [hex, setHex] = useState(targetHex ?? '#40688A');
  const normalized = normalizeReferenceHex(hex);
  const [library, setLibrary] = useState('');
  const [section, setSection] = useState('');
  const [libraries, setLibraries] = useState<ColorLibrary[]>();
  const [libraryError, setLibraryError] = useState('');
  const [loadingLibraries, setLoadingLibraries] = useState(false);
  const loading = useRef(false);
  const [result, setResult] = useState<{ hex: string; library: string; section: string; items: ColorMatch[] }>();
  const [selected, setSelected] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const current = result?.items[selected];
  const domain = libraries?.find(item => item.id === library);
  const filtersChanged = result && (result.hex !== normalized || result.library !== library || result.section !== section);
  async function loadLibraries() {
    if (loading.current) return;
    loading.current = true;
    setLoadingLibraries(true);
    setLibraryError('');
    try { setLibraries(readColorLibraries(await fetchCmfReference('colorkit', 'libraries'))); }
    catch (error) { setLibraryError(message(error)); }
    finally { loading.current = false; setLoadingLibraries(false); }
  }
  useEffect(() => { if (active && !libraries && !libraryError) void loadLibraries(); }, [active, libraries, libraryError]);
  useEffect(() => { setFeedback(''); }, [targetId]);

  async function match() {
    if (!normalized || busy) return;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const items = readColorMatches(await fetchCmfReference('colorkit', 'nearest', {
        value: normalized, library: library || undefined, section: section || undefined,
      }));
      setResult({ hex: normalized, library, section, items });
      setSelected(0);
    } catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  }

  return <div className="cmf-reference__body" hidden={!active}>
    <div className="cmf-reference__controls">
      <form onSubmit={event => { event.preventDefault(); void match(); }}>
        <label htmlFor="cmf-reference-hex">源颜色</label>
        <div className="cmf-reference__hex">
          <input type="color" aria-label="打开颜色选择器" value={normalized || '#40688A'}
            onChange={event => setHex(event.target.value.toUpperCase())} />
          <input id="cmf-reference-hex" value={hex} placeholder="#40688A" spellCheck={false} maxLength={9}
            aria-invalid={Boolean(hex && !normalized)} onChange={event => setHex(event.target.value)} />
        </div>
        {hex && !normalized && <small>输入六位 HEX，例如 #40688A。</small>}
        {targetHex && <button className="cmf-reference__quiet" type="button" onClick={() => setHex(targetHex)}>
          <Pipette />使用部件当前色
        </button>}
        <label>色库<select aria-label="色库" value={library} onChange={event => { setLibrary(event.target.value); setSection(''); }}>
          <option value="">{loadingLibraries ? '正在加载色库…' : '全部色库'}</option>
          {libraries?.map(item => <option key={item.id} value={item.id}>{item.display}</option>)}
        </select></label>
        {Boolean(domain?.sections?.length) && <label>分区<select aria-label="分区" value={section} onChange={event => setSection(event.target.value)}>
          <option value="">全部分区</option>
          {domain?.sections?.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
        </select></label>}
        {libraryError && <div className="cmf-reference__error" role="status">{libraryError}
          <button type="button" onClick={() => void loadLibraries()}>重试加载色库</button>
        </div>}
        <button className="cmf-primary" disabled={busy || !normalized}><Search />{busy ? '正在匹配…' : '匹配色卡'}</button>
      </form>
      <div className="cmf-reference__target">
        {targets.length ? <label>应用到部件<select aria-label="应用到部件" value={targetId} onChange={event => onTarget(event.target.value)}>
          <option value="">选择部件</option>
          {targets.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}
        </select></label> : <button type="button" onClick={onAddTarget}><Plus />新建部件</button>}
        {!canApply && <small>{targetId ? '先完成当前部件的编辑，再应用色卡。' : '可以先查色号，再选择部件应用。'}</small>}
      </div>
    </div>
    <div className="cmf-reference__results" aria-busy={busy}>
      {error && <p className="cmf-reference__error" role="alert">{error}</p>}
      {!result ? <div className="cmf-reference__empty">
        <SwatchBook /><h3>查找最接近的色卡</h3><p>选取颜色或粘贴 HEX，按需指定色库与分区。</p>
      </div> : <>
        <div className="cmf-reference__heading">
          <h3>匹配结果 <span>{result.items.length}</span></h3>
          {filtersChanged && <small>筛选已更改，请重新匹配。</small>}
        </div>
        {current ? <>
          <div className="cmf-reference__compare">
            <div><i style={{ background: result.hex }} /><span>源颜色 <code>{result.hex}</code></span></div>
            <div><i style={{ background: current.color.hex }} /><span>{colorCode(current)} <code>{current.color.hex}</code></span></div>
          </div>
          <ul className="cmf-reference__matches">
            {result.items.map((item, index) => <li key={item.color.id || index}>
              <button type="button" aria-pressed={index === selected} onClick={() => { setSelected(index); setFeedback(''); }}>
                <i style={{ background: item.color.hex }} />
                <span><b>{colorCode(item)}</b><small>{item.color.section || colorSource(item.color.hex_source) || item.color.hex}</small></span>
                <small title="数字色差 ΔE00">ΔE00 {item.distance.de2000.toFixed(2)}</small>
              </button>
            </li>)}
          </ul>
          <div className="cmf-reference__actions">
            <p>{colorSource(current.color.hex_source) && `${colorSource(current.color.hex_source)} · `}实体颜色以色卡和打样为准。</p>
            <button type="button" title="复制色号和 HEX" onClick={() => void writeText(`${colorCode(current)} ${current.color.hex}`)
              .then(() => setFeedback('已复制色号和 HEX。'), () => setFeedback('复制失败。'))}><Copy />复制</button>
            <button type="button" className="cmf-primary" disabled={busy || !canApply || Boolean(filtersChanged)} onClick={() => {
              onApply(current.color.hex, colorCode(current));
              setFeedback(`已应用到 ${targets.find(item => item.id === targetId)?.name ?? '所选部件'}。`);
            }}><Check />应用所选色</button>
          </div>
          <small className="cmf-reference__feedback" role="status">{feedback}</small>
        </> : <div className="cmf-reference__empty"><h3>没有找到匹配色</h3><p>试试换一个色库，或选「全部色库」。</p></div>}
      </>}
    </div>
  </div>;
}

const suggested = ['阳极氧化', '注塑', '喷砂'];

function KnowledgeReference({ active }: { active: boolean }) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<CmfReferenceCategory | ''>('');
  const [counts, setCounts] = useState<Map<string, number>>();
  const [catalogError, setCatalogError] = useState('');
  const loading = useRef(false);
  const [results, setResults] = useState<ReturnType<typeof readCmfSearch> & { term: string }>();
  const [visibleCount, setVisibleCount] = useState(10);
  const [entry, setEntry] = useState<ReturnType<typeof readCmfEntry> & { hit: KnowledgeHit }>();
  const [crumbs, setCrumbs] = useState<NonNullable<typeof entry>[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const scroll = useRef<HTMLDivElement>(null);
  const lastResultId = useRef('');

  async function loadCounts() {
    if (loading.current) return;
    loading.current = true;
    setCatalogError('');
    try { setCounts(readCmfCategories(await fetchCmfReference('cmf-kb', 'types'))); }
    catch (error) { setCatalogError(message(error)); }
    finally { loading.current = false; }
  }
  useEffect(() => { if (active && !counts && !catalogError) void loadCounts(); }, [active, counts, catalogError]);

  async function search(term: string, type: CmfReferenceCategory | '') {
    if (busy || (!term.trim() && !type)) return;
    setBusy(true);
    setError('');
    setCategory(type);
    setEntry(undefined);
    setCrumbs([]);
    setResults(undefined);
    try {
      const text = await fetchCmfReference('cmf-kb', 'search', { value: term.trim(), category: type || undefined });
      setResults({ ...readCmfSearch(text), term: term.trim() });
      setVisibleCount(10);
      if (scroll.current) scroll.current.scrollTop = 0;
    } catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  }

  async function open(hit: KnowledgeHit) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const text = await fetchCmfReference('cmf-kb', 'entry', { value: hit.id });
      const next = readCmfEntry(text, hit);
      if (entry) setCrumbs(current => [...current.slice(-14), entry]);
      setEntry({ hit, ...next });
      if (scroll.current) scroll.current.scrollTop = 0;
    } catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  }

  return <div className="cmf-reference__body" hidden={!active}>
    <aside className="cmf-reference__controls">
      <form onSubmit={event => { event.preventDefault(); void search(query, category); }}>
        <label>关键词<input placeholder="材料、工艺或表面处理" value={query} maxLength={240}
          onChange={event => setQuery(event.target.value)} /></label>
        <button className="cmf-primary" disabled={busy || (!query.trim() && !category)}><Search />搜索词条</button>
      </form>
      <nav className="cmf-reference__categories" aria-label="知识库分类">
        <button type="button" aria-pressed={!category} disabled={busy} onClick={() => {
          if (query.trim()) void search(query, '');
          else { setCategory(''); setResults(undefined); setEntry(undefined); setError(''); }
        }}>全部分类{counts && <small>{[...counts.values()].reduce((sum, count) => sum + count, 0)}</small>}</button>
        {(Object.keys(cmfReferenceCategories) as CmfReferenceCategory[]).map(key =>
          <button key={key} type="button" aria-pressed={key === category} disabled={busy} onClick={() => void search(query, key)}>
            {cmfReferenceCategories[key]}{counts?.has(key) && <small>{counts.get(key)}</small>}
          </button>)}
      </nav>
      {catalogError && <div className="cmf-reference__error" role="status">{catalogError}
        <button type="button" onClick={() => void loadCounts()}>重试加载分类</button>
      </div>}
    </aside>
    <div className="cmf-reference__results" ref={scroll} aria-busy={busy}>
      {error && <p className="cmf-reference__error" role="alert">{error}</p>}
      {entry ? <article className="cmf-reference__entry">
        <button type="button" onClick={() => {
          setEntry(crumbs[crumbs.length - 1]);
          setCrumbs(crumbs.slice(0, -1));
          setError('');
          if (crumbs.length === 0) requestAnimationFrame(() =>
            scroll.current?.querySelector<HTMLButtonElement>(`[data-cmf-hit="${CSS.escape(lastResultId.current)}"]`)?.focus());
        }}><ArrowLeft />{crumbs.length ? '返回上一词条' : '返回搜索结果'}</button>
        <div className="cmf-reference__entry-meta">{entry.hit.category && <span>{entry.hit.category}</span>}
          <span>{entry.hit.id}</span><span>来源置信度 {entry.confidence || '未标明'}</span></div>
        <h3>{entry.title}</h3>
        <p className="cmf-reference__verification">{needsSampling(entry.confidence, entry.body)
          ? '待打样验证。具体数值、法规和市场信息需核对权威来源。'
          : '具体数值、法规和市场信息需核对权威来源。'}</p>
        <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{ img: () => null, a: ({ children }) => <span>{children}</span> }}>
          {entry.body}
        </ReactMarkdown>
        {!!entry.related.length && <nav className="cmf-reference__related" aria-label="相关词条">
          <h4>相关词条</h4>
          {entry.related.map(id => <button key={id} type="button" disabled={busy}
            onClick={() => void open({ id, title: id, category: '', confidence: '', summary: '' })}>{id}<ChevronRight /></button>)}
        </nav>}
      </article> : busy ? <div className="cmf-reference__empty" role="status"><p>正在查找词条…</p></div> : results ? <>
        <div className="cmf-reference__heading">
          <h3>{results.term ? `“${results.term}”` : category && cmfReferenceCategories[category]} <span>{results.total} 条</span></h3>
          {category && results.term && <small>{cmfReferenceCategories[category]}</small>}
        </div>
        {results.items.length ? <ul className="cmf-reference__hits">
          {results.items.slice(0, visibleCount).map(hit => <li key={hit.id}>
            <button type="button" data-cmf-hit={hit.id} onClick={() => { lastResultId.current = hit.id; void open(hit); }}>
              <span><small>{hit.category} · {needsSampling(hit.confidence, hit.summary) ? '待打样验证' : `置信度 ${hit.confidence}`}</small>
                <b>{hit.title}</b><span>{hit.summary}</span></span><ChevronRight />
            </button>
          </li>)}
        </ul> : <div className="cmf-reference__empty"><h3>没有找到词条</h3><p>缩短关键词，或切回全部分类再试。</p></div>}
        {results.items.length > visibleCount && <button type="button" onClick={() => setVisibleCount(value => value + 10)}>显示更多结果</button>}
      </> : <div className="cmf-reference__empty"><BookOpen /><h3>找材料与工艺资料</h3><p>输入关键词，也可以直接浏览左侧分类。</p>
        <div>{suggested.map(term => <button key={term} type="button" onClick={() => { setQuery(term); void search(term, ''); }}>{term}</button>)}</div>
      </div>}
    </div>
  </div>;
}

export function CmfReferencePanel({ onClose, onOpenMcpSettings, ...color }: ColorProps & {
  onClose: () => void;
  onOpenMcpSettings?: () => void;
}) {
  const [source, setSource] = useState<'color' | 'knowledge'>('color');
  return <div className="cmf-reference-anchor">
    <section className="cmf-reference" aria-label="色卡与知识库" onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
    }}>
      <header className="cmf-reference__header">
        <button type="button" aria-pressed={source === 'color'} onClick={() => setSource('color')}><SwatchBook />ColorKit 色卡</button>
        <button type="button" aria-pressed={source === 'knowledge'} onClick={() => setSource('knowledge')}><BookOpen />CMF 知识库</button>
        <div className="cmf-reference__header-end">
          {onOpenMcpSettings && <button type="button" onClick={onOpenMcpSettings}>服务设置</button>}
          <button type="button" aria-label="关闭色卡与知识库" title="关闭" onClick={onClose}><X /></button>
        </div>
      </header>
      <ColorReference {...color} active={source === 'color'} />
      <KnowledgeReference active={source === 'knowledge'} />
    </section>
  </div>;
}
