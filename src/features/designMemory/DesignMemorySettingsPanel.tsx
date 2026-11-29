import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ListFilter, RefreshCw, Search } from 'lucide-react';
import { RoundedSelect } from '../../components/RoundedSelect';
import { DesignMemoryGraphView } from './DesignMemoryGraphView';
import { connectDesignMemoryEvents, designMemory } from './storage';
import { DEFAULT_DESIGN_MEMORY_SETTINGS, memorySwitch, type DesignMemoryKind, type DesignMemoryRecord, type DesignMemoryScope } from './types';

const labels: Record<DesignMemoryKind, string> = { 'drawer-image': '抽屉图片记忆', 'chat-design': 'Chat 设计记忆' };

/** Mount inside the existing settings page. It never reads originals or scans chat histories. */
export function DesignMemorySettingsPanel({
  onOpenSource, onIndexExisting,
}: {
  onOpenSource?: (record: DesignMemoryRecord) => void;
  onIndexExisting?: (kind: DesignMemoryKind) => Promise<{ processed: number; written: number }>;
}) {
  const [settings, setSettings] = useState(DEFAULT_DESIGN_MEMORY_SETTINGS);
  const [kind, setKind] = useState<DesignMemoryKind>('drawer-image');
  const [scope, setScope] = useState<DesignMemoryScope | 'all'>('all');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [view, setView] = useState<'list' | 'graph'>('list');
  const [selected, setSelected] = useState<string>();
  const [rows, setRows] = useState<DesignMemoryRecord[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<{ kind: DesignMemoryKind; message: string } | null>(null);
  const [switching, setSwitching] = useState<DesignMemoryKind[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [confirmation, setConfirmation] = useState<{ type: 'delete'; row: DesignMemoryRecord } | { type: 'clear'; kind: DesignMemoryKind } | null>(null);
  const loadVersion = useRef(0);
  const filter = useMemo(() => ({ query, scope: scope === 'all' ? undefined : scope }), [query, scope]);
  const filterKey = JSON.stringify([kind, query, scope]);
  const activeFilter = useRef(filterKey);
  activeFilter.current = filterKey;
  const graphRecords = useMemo(() => rows.slice(0, 30), [rows]);
  const selectedRecord = graphRecords.find(record => record.id === selected) ?? graphRecords[0];

  const refresh = useCallback(async () => {
    const version = ++loadVersion.current;
    const [nextSettings, page] = await Promise.all([designMemory.getSettings(), designMemory.list(kind, 0, 30, filter)]);
    if (version !== loadVersion.current || activeFilter.current !== filterKey) return;
    setSettings(nextSettings); setRows(page.records); setHasMore(page.hasMore);
  }, [kind, filter, filterKey]);
  useEffect(() => {
    let active = true;
    setLoading(true); setRows([]); setHasMore(false); setSelected(undefined); setEditingId(null); setConfirmation(null);
    void connectDesignMemoryEvents();
    const load = async () => {
      try {
        await refresh();
        if (active && activeFilter.current === filterKey) setError('');
      } catch (error) { if (active && activeFilter.current === filterKey) setError(String(error)); }
      finally { if (active && activeFilter.current === filterKey) setLoading(false); }
    };
    void load();
    const unsubscribe = designMemory.subscribe(() => { void load(); });
    return () => { active = false; loadVersion.current += 1; unsubscribe(); };
  }, [filterKey, refresh]);
  const action = async (task: () => Promise<unknown>, reload = true) => {
    if (busy) return;
    setBusy(true); setError('');
    try { await task(); if (reload) await refresh(); }
    catch (error) { setError(String(error)); }
    finally { setBusy(false); }
  };

  const toggleKind = async (value: DesignMemoryKind, enabled: boolean) => {
    if (switching.includes(value)) return;
    setSwitching(previous => [...previous, value]); setError('');
    if (!enabled) setSettings(previous => ({ ...previous, [value === 'drawer-image' ? 'drawerImage' : 'chatDesign']: { ...memorySwitch(previous, value), enabled: false } }));
    try { setSettings(await designMemory.setEnabled(value, enabled)); }
    catch (error) { setError(String(error)); }
    finally { setSwitching(previous => previous.filter(kind => kind !== value)); }
  };

  return (
    <section className="workbench-memory" aria-label="管理设计记忆">
      <div className="workbench-memory__switches">
        {(['drawer-image', 'chat-design'] as const).map(value => (
          <label key={value} className="workbench-settings__row workbench-memory__switch-row">
            <span className="workbench-memory__switch-label">
              <strong>{labels[value]}</strong>
              <small>
                {value === 'drawer-image'
                  ? '复用图片分析中的造型、CMF 和风格。'
                  : '记住明确表达的设计要求，复用当前会话摘要。'}
              </small>
            </span>
            <input
              type="checkbox" role="switch" className="sr-only"
              aria-label={labels[value]} checked={memorySwitch(settings, value).enabled} disabled={switching.includes(value)}
              onChange={event => { void toggleKind(value, event.target.checked); }}
            />
            <span className="workbench-memory__switch" aria-hidden="true" />
          </label>
        ))}
      </div>
      <details className="workbench-memory__help">
        <summary><ChevronDown size={13} />记忆如何使用</summary>
        <p>两类记忆默认关闭，记录保存在本机。设计对话只向当前模型提供相关记忆，不额外调用模型或计费，也不自动扫描历史。</p>
        <p>收藏不等于喜欢。关闭会停止该类记忆的读写，取消正在使用它的回复，并保留已有记忆。清空仅删除记忆，原素材和对话保留。手动纠正的内容会保留。</p>
      </details>
      <div className="workbench-memory__toolbar">
        <h4>已保存的记忆{!loading && !error && <span className="workbench-memory__count">
          {hasMore ? '已加载' : '共'} {rows.length} 条
        </span>}</h4>
        <RoundedSelect aria-label="记忆类型" value={kind} disabled={busy} icon={<ListFilter size={14} aria-hidden="true" />}
          className="workbench-control workbench-control--outlined workbench-picker" menuClassName="workbench-picker-menu" menuMinWidth={126}
          options={[{ value: 'drawer-image', label: '抽屉图片' }, { value: 'chat-design', label: 'Chat 对话' }]}
          onChange={value => {
            if (value === kind) return;
            setKind(value as DesignMemoryKind); setRows([]); setEditingId(null); setConfirmation(null);
          }} />
        <button type="button" className="workbench-icon-button" aria-label="刷新记忆" title="刷新记忆" disabled={busy} onClick={() => { void action(refresh, false); }}><RefreshCw size={14} /></button>
      </div>
      <div className="workbench-memory__filters">
        <form className="workbench-memory__search workbench-field" role="search" onSubmit={event => { event.preventDefault(); setQuery(search.trim()); }}>
          <input type="search" data-workbench-field-input="true" aria-label="搜索已保存的记忆" placeholder="搜索已保存的记忆" disabled={busy} maxLength={200} value={search}
            onChange={event => { setSearch(event.target.value); if (!event.target.value) setQuery(''); }} />
          <button type="submit" className="workbench-icon-button" aria-label="搜索记忆" disabled={busy}><Search size={14} aria-hidden="true" /></button>
        </form>
        <RoundedSelect aria-label="记忆范围" value={scope} disabled={busy}
          className="workbench-control workbench-control--outlined workbench-picker" menuClassName="workbench-picker-menu"
          options={[{ value: 'all', label: '所有范围' }, { value: 'project', label: '项目记忆' }, { value: 'long-term', label: '全局记忆' }]}
          onChange={value => setScope(value as DesignMemoryScope | 'all')} />
        <div className="workbench-memory__view" role="group" aria-label="记忆视图">
          <button type="button" className="workbench-control" aria-pressed={view === 'list'} onClick={() => setView('list')}>列表</button>
          <button type="button" className="workbench-control" aria-pressed={view === 'graph'} onClick={() => setView('graph')}>关系图</button>
        </div>
      </div>
      <div className="workbench-memory__actions">
        {onIndexExisting && <button type="button" className="workbench-control"
          title={!memorySwitch(settings, kind).enabled ? '请先明确开启对应记忆' : '只复用已有分析、设计陈述和摘要'}
          disabled={busy || switching.includes(kind) || !memorySwitch(settings, kind).enabled}
          onClick={() => { void action(async () => {
            if (!memorySwitch(await designMemory.getSettings(), kind).enabled) throw new Error('请先开启对应记忆');
            const isImage = kind === 'drawer-image';
            setNotice({ kind, message: isImage ? '正在整理已分析的图片…' : '正在整理已有设计对话…' });
            try {
              const result = await onIndexExisting(kind);
              setNotice({ kind, message: `已检查 ${result.processed} ${isImage ? '张图片' : '段对话'}，新增或更新 ${result.written} 条${labels[kind]}。` });
            } catch (error) { setNotice(null); throw error; }
          }); }}>
          {busy ? '正在处理…' : `整理已有${kind === 'drawer-image' ? '图片资料' : '设计对话'}`}
        </button>}
        <button type="button" className="workbench-control" disabled={busy || !rows.length || !!query || scope !== 'all'} onClick={() => setConfirmation({ type: 'clear', kind })}>清空此类记忆</button>
      </div>
      {notice?.kind === kind && <p role="status" className="workbench-memory__notice">{notice.message}</p>}
      {error && <p role="alert" className="workbench-memory__notice">记忆操作未完成。{error}</p>}
      {confirmation && (
        <div role="alertdialog" aria-label="确认删除记忆" className="workbench-memory__confirm">
          <p>{confirmation.type === 'clear' ? `确定清空全部${labels[confirmation.kind]}？` : '确定删除这条记忆？'}原素材和聊天记录将保留。</p>
          <div className="workbench-memory__actions">
            <button type="button" className="workbench-control workbench-control--danger" disabled={busy} onClick={() => {
              void action(async () => {
                if (confirmation.type === 'clear') await designMemory.clear(confirmation.kind);
                else await designMemory.delete(confirmation.row);
                setConfirmation(null); setEditingId(null);
              });
            }}>确认{confirmation.type === 'clear' ? '清空' : '删除'}</button>
            <button type="button" className="workbench-control" disabled={busy} onClick={() => setConfirmation(null)}>取消</button>
          </div>
        </div>
      )}
      {!rows.length && !error && <p className="workbench-memory__empty">{loading ? '正在读取记忆…'
        : query || scope !== 'all' ? '没有符合当前筛选条件的记忆。'
        : !memorySwitch(settings, kind).enabled ? '此类记忆已关闭。可在上方开启后整理已有资料。'
        : kind === 'drawer-image' ? '暂无记忆。可整理分析过的图片，或等下次图片分析后再查看。'
        : '暂无记忆。可整理已有设计对话，或在 Chat 中明确表达你的设计要求。'}</p>}
      {view === 'graph' && <DesignMemoryGraphView records={graphRecords} selectedId={selectedRecord?.id}
        onSelect={id => { setSelected(id); setEditingId(null); setConfirmation(null); }} />}
      <ul className="workbench-memory__list" aria-label="已保存的设计记忆">
        {(view === 'graph' ? selectedRecord ? [selectedRecord] : [] : rows).map(row => (
          <li key={row.id}>
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h4>{row.title}</h4>
                <p className="workbench-memory__meta">
                  {row.kind === 'drawer-image' ? '图片特征（非用户偏好）' : row.evidence === 'conversation-summary' ? '对话摘要（非逐项确认事实）' : '用户明确陈述'}
                  {' · '}{row.scope === 'project' ? `项目：${row.projectId}` : row.kind === 'drawer-image' ? '全库参考' : '长期偏好'}
                  {row.userCorrected ? ' · 已手动纠正' : ''}
                </p>
              </div>
            </div>
            {editingId === row.id ? (
              <div className="mt-3">
                <textarea className="workbench-memory__edit" aria-label="纠正记忆内容" value={draft} maxLength={8000} onChange={event => setDraft(event.target.value)} />
                <div className="workbench-memory__actions">
                  <button type="button" className="workbench-control workbench-control--primary" disabled={busy || !draft.trim()} onClick={() => { void action(async () => { await designMemory.correct(row, draft); setEditingId(null); }); }}>保存纠正</button>
                  <button type="button" className="workbench-control" disabled={busy} onClick={() => setEditingId(null)}>取消</button>
                </div>
              </div>
            ) : <p className="workbench-memory__body">{row.content}</p>}
            <details className="workbench-memory__help"><summary><ChevronDown size={13} />来源详情</summary><p>
              来源：{row.attribution.label} · {row.sourceId}
              {row.attribution.messageIds?.length ? ` · 消息 ${row.attribution.messageIds.join('、')}` : ''}
              {row.attribution.throughMessageId ? ` · 摘要截至 ${row.attribution.throughMessageId}` : ''}
              {row.attribution.analyzedAt ? ` · 分析于 ${row.attribution.analyzedAt}` : ''}
            </p></details>
            <div className="workbench-memory__actions">
              {onOpenSource && <button type="button" className="workbench-control" onClick={() => onOpenSource(row)}>
                {row.kind === 'drawer-image' ? '查看原图' : '打开原对话'}
              </button>}
              <button type="button" className="workbench-control" disabled={busy} onClick={() => { setEditingId(row.id); setDraft(row.content); }}>纠正</button>
              <button type="button" className="workbench-control" disabled={busy} onClick={() => setConfirmation({ type: 'delete', row })}>删除</button>
            </div>
          </li>
        ))}
      </ul>
      {view === 'list' && hasMore && <button type="button" className="workbench-control" disabled={busy} onClick={() => {
        void action(async () => {
          const version = loadVersion.current;
          const page = await designMemory.list(kind, rows.length, 30, filter);
          if (activeFilter.current !== filterKey || loadVersion.current !== version) return;
          setRows(previous => [...previous, ...page.records]); setHasMore(page.hasMore);
        }, false);
      }}>加载更多</button>}
    </section>
  );
}
