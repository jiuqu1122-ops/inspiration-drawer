import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { ArrowUpRight, Globe2, Package, RefreshCw, Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

type Localized = string | Record<string, string>;
type Index = { url: string; title?: Localized };
export type PluginMarketStatus = { available: boolean; enabled: boolean; indexes: Index[] };
type Version = {
  version: string;
  compatibility: { compatible: boolean; requirements?: Record<string, string> };
  install: { spec: string; registry?: string };
};
type Entry = {
  name: string;
  title?: Localized;
  description?: Localized;
  author?: string;
  homepage?: string;
  repository?: { url: string; directory?: string };
  metadata?: { category?: string; keywords?: string[] };
  walletCompatible?: boolean;
  defaultVersion?: string;
  installation: { status: string; installedVersion?: string };
  versions: Version[];
};
type Page = {
  url: string;
  title: Localized;
  nextOffset: number | null;
  fetchedAt: number;
  total: number;
  metadata?: { categories: Record<string, { title: Localized }> };
  entries: Entry[];
};
export type InstallRequest = { url: string; name: string; version: string; spec: string; registry?: string };

const publicSources = [
  { title: 'DSH Market', url: 'https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json', description: 'dsh-market 项目的公开索引，按用途浏览社区插件。' },
  { title: 'Open Plugin Market', url: 'https://dshopen.org/index.json', description: '开放社区维护，覆盖工具、界面和工作流等类别。' },
  { title: 'Silentforfar', url: 'https://silentforfar.github.io/dsh-market-index/index.json', description: '作者维护的小型合集，包含会话和截图工具。' },
];

export const pluginMarket = <T,>(operation: 'status' | 'enable' | 'sources' | 'search' | 'detail', args: object = {}) =>
  invoke<T>('desktop_harness_capability', { request: { operation: 'plugin_market_' + operation, ...args } });

const localized = (value?: Localized) => typeof value === 'string' ? value : value?.['zh-cn'] || value?.['zh-CN'] || value?.zh || value?.en || '';
const nameOf = (entry: Entry) => localized(entry.title) || entry.name;
const indexName = (index: Index) => localized(index.title) || publicSources.find(source => source.url === index.url)?.title || index.url;
const installationLabel: Record<string, string> = {
  installed: '已安装',
  provided: '随应用提供',
  'update-available': '有可用更新',
  'different-version': '已安装其他版本',
};

function entryStatus(entry: Entry) {
  return installationLabel[entry.installation.status]
    || (entry.walletCompatible === false ? '需要独立模型账户' : !entry.defaultVersion ? '版本不兼容' : '');
}

function openPluginLink(url: string) {
  const link = new URL(url);
  if (!['https:', 'http:'].includes(link.protocol) || link.username || link.password) throw new Error('无法打开此来源链接。');
  return openUrl(link.href);
}

export function pluginUsageExcerpt(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
  const usage = /^(?:(?:如何|怎么)使用|使用(?:方法|说明|方式|指南|步骤|示例)?|用法|快速(?:开始|上手)|usage|how to use|using the plugin|quick[ -]?start|getting started)(?=$|[\s:：])/i;
  let start = -1;
  let depth = 0;
  let fence = '';
  for (const [index, line] of lines.entries()) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = '';
      continue;
    }
    if (fence) continue;
    const match = heading.exec(line);
    if (!match) continue;
    if (start >= 0 && match[1].length <= depth) return usageText(lines.slice(start, index));
    if (start < 0 && usage.test(match[2].replace(/^[^\p{L}]+/u, ''))) {
      start = index + 1;
      depth = match[1].length;
    }
  }
  return start < 0 ? '' : usageText(lines.slice(start));
}

function usageText(lines: string[]): string {
  const excerpt = lines.map(line => line
    .replace(/^\s*(?:`{3,}|~{3,}).*$/, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, '$1$2')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return excerpt.length <= 900 ? excerpt : `${excerpt.slice(0, 897).trimEnd()}…`;
}

function PluginDetails({ entry, category, source, indexUrl, busy, onClose, onOpenLink, onInstall }: {
  entry: Entry;
  category: string;
  source: string;
  indexUrl: string;
  busy: boolean;
  onClose: () => void;
  onOpenLink: (url: string) => void;
  onInstall: (version: Version) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [selection, setSelection] = useState(entry.defaultVersion || entry.versions[0]?.version || '');
  const [instructions, setInstructions] = useState<{ version: string; text: string }>();
  const version = entry.versions.find(item => item.version === selection);
  const canInstall = entry.installation.status === 'not-installed';
  const needsAdaptation = entry.walletCompatible === false || version?.compatibility.compatible === false;
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    if (!selection) return;
    let current = true;
    void pluginMarket<string>('detail', { url: indexUrl, name: entry.name, version: selection }).then(markdown => {
      if (current) setInstructions({ version: selection, text: pluginUsageExcerpt(markdown) });
    }, () => {});
    return () => { current = false; };
  }, [indexUrl, entry.name, selection]);
  return <dialog ref={dialog} className="workbench-market-detail" aria-label={nameOf(entry)} onCancel={onClose}>
    <header className="workbench-market-detail__header">
      <span className="workbench-market__mark"><Package size={19} /></span>
      <div><h3>{nameOf(entry)}</h3><p>{entry.name}</p></div>
      <button type="button" className="workbench-control" aria-label="关闭插件详情" onClick={onClose}><X size={17} /></button>
    </header>
    <p className="workbench-market-detail__description">{localized(entry.description) || '此来源未提供插件简介。'}</p>
    {instructions?.version === selection && instructions.text && <section className="workbench-market-detail__usage" aria-label="使用方法">
      <h4>使用方法</h4><p>{instructions.text}</p>
    </section>}
    <dl className="workbench-market-detail__facts">
      <div><dt>来源</dt><dd>{source}</dd></div>
      {entry.author && <div><dt>作者</dt><dd>{entry.author}</dd></div>}
      {category && <div><dt>类别</dt><dd>{category}</dd></div>}
      {entryStatus(entry) && <div><dt>状态</dt><dd>{entryStatus(entry)} {entry.installation.installedVersion}</dd></div>}
      {version && <div><dt>版本</dt><dd><select aria-label="插件版本" value={selection} disabled={busy} onChange={event => setSelection(event.target.value)}>
        {entry.versions.map(item => <option key={item.version} value={item.version}>{item.version}{item.compatibility.compatible ? '' : ' · 不兼容'}</option>)}
      </select></dd></div>}
      {version?.compatibility.requirements?.['engines.dsh'] && <div><dt>所需 Harness</dt><dd>{version.compatibility.requirements['engines.dsh']}</dd></div>}
    </dl>
    {!!entry.metadata?.keywords?.length && <p className="workbench-market-detail__keywords">{entry.metadata.keywords.slice(0, 10).join(' · ')}</p>}
    <footer className="workbench-market-detail__footer">
      {entry.repository?.url && <button type="button" className="workbench-control" disabled={busy} onClick={() => onOpenLink(entry.repository!.url)}>源码 <ArrowUpRight size={13} /></button>}
      {entry.homepage && entry.homepage !== entry.repository?.url && <button type="button" className="workbench-control" disabled={busy} onClick={() => onOpenLink(entry.homepage!)}>插件主页 <ArrowUpRight size={13} /></button>}
      {canInstall && version && <button type="button" className="workbench-control workbench-control--primary" disabled={busy} onClick={() => onInstall(version)}>{needsAdaptation ? '检查并适配' : '安装插件'}</button>}
    </footer>
  </dialog>;
}

export function WorkbenchPluginDiscover({ market, busy, run, onMarketChange, onInstall }: {
  market: PluginMarketStatus;
  busy: boolean;
  run: (action: () => Promise<void>) => Promise<void>;
  onMarketChange: (state: PluginMarketStatus) => void;
  onInstall: (request: InstallRequest) => Promise<boolean>;
}) {
  const [source, setSource] = useState('');
  const [selected, setSelected] = useState('');
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [page, setPage] = useState<Page>();
  const [detailName, setDetailName] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const current = market.indexes.find(index => index.url === selected) ?? market.indexes[0];
  const currentUrl = market.enabled ? current?.url : undefined;

  useEffect(() => {
    setLoadError('');
    if (!currentUrl) { setPage(undefined); setLoading(false); return; }
    let currentRequest = true;
    setLoading(true);
    void pluginMarket<Page>('search', { url: currentUrl, text: query, category, refresh: refresh > 0 }).then(next => {
      if (currentRequest) setPage(next);
    }, reason => {
      if (currentRequest) setLoadError(String(reason));
    }).finally(() => { if (currentRequest) setLoading(false); });
    return () => { currentRequest = false; };
  }, [currentUrl, query, category, refresh]);

  const chooseIndex = (url: string) => {
    setSelected(url);
    setText('');
    setQuery('');
    setCategory('');
    setRefresh(0);
    setDetailName('');
    setPage(undefined);
  };
  const addSource = (url: string) => run(async () => {
    const enabled = market.enabled ? market : await pluginMarket<PluginMarketStatus>('enable', { enabled: true });
    if (!market.enabled) onMarketChange(enabled);
    const urls = enabled.indexes.map(index => index.url);
    const state = urls.includes(url) ? enabled : await pluginMarket<PluginMarketStatus>('sources', { urls: [...urls, url] });
    onMarketChange(state);
    chooseIndex(state.indexes.find(index => index.url === url)?.url ?? state.indexes[state.indexes.length - 1]?.url ?? '');
    setSource('');
  });
  const toggle = () => run(async () => {
    const state = await pluginMarket<PluginMarketStatus>('enable', { enabled: !market.enabled });
    onMarketChange(state);
    setDetailName('');
  });
  const loadMore = (shown: Page) => run(async () => {
    const next = await pluginMarket<Page>('search', {
      url: shown.url, text: query, category, offset: shown.nextOffset, fetchedAt: shown.fetchedAt,
    });
    if (shown.fetchedAt === next.fetchedAt) setPage({ ...next, entries: [...shown.entries, ...next.entries] });
    else setRefresh(value => value + 1);
  });
  const install = (shown: Page, entry: Entry, version: Version) => run(async () => {
    const { spec, registry } = version.install;
    if (!await onInstall({ url: shown.url, name: entry.name, version: version.version, spec, registry })) return;
    setDetailName('');
    setRefresh(value => value + 1);
  });

  const shown = page?.url === currentUrl ? page : undefined;
  const categories = shown?.metadata?.categories ?? {};
  const detail = shown?.entries.find(entry => entry.name === detailName);
  const categoryOf = (entry: Entry) => localized(categories[entry.metadata?.category ?? '']?.title);
  const disabled = busy || loading || !market.available;
  return <section className="workbench-market" aria-label="插件商城">
    <header className="workbench-market__header">
      <h3>发现插件</h3>
      <details className="workbench-market__sources">
        <summary>管理来源</summary>
        <div className="workbench-market__source-editor">
          <button type="button" className="workbench-control" disabled={disabled} onClick={() => void toggle()}>{market.enabled ? '停用插件发现' : '启用插件发现'}</button>
          <form className="workbench-harness-settings__form" onSubmit={event => { event.preventDefault(); if (source.trim()) void addSource(source.trim()); }}>
            <label className="workbench-field"><input type="url" aria-label="插件索引地址" placeholder="粘贴插件索引 URL" value={source} onChange={event => setSource(event.target.value)} /></label>
            <button className="workbench-control workbench-control--outlined" disabled={disabled || !source.trim()}>添加来源</button>
          </form>
          {market.enabled && market.indexes.map(index => <div className="workbench-market__source-row" key={index.url}>
            <span title={index.url}>{indexName(index)}</span>
            <button type="button" className="workbench-control" aria-label={'移除来源 ' + indexName(index)} disabled={disabled} onClick={() => void run(async () => {
              const state = await pluginMarket<PluginMarketStatus>('sources', { urls: market.indexes.filter(item => item.url !== index.url).map(item => item.url) });
              onMarketChange(state);
              if (current?.url === index.url) chooseIndex('');
            })}>移除</button>
          </div>)}
          {currentUrl && publicSources.filter(item => !market.indexes.some(index => index.url === item.url)).map(item => <div className="workbench-market__source-row" key={item.url}>
            <span>{item.title}</span><button type="button" className="workbench-control" disabled={disabled} onClick={() => void addSource(item.url)}>添加</button>
          </div>)}
        </div>
      </details>
    </header>

    {!currentUrl && <div className="workbench-market__source-grid" aria-label="公开插件源">
      {publicSources.map(item => <article key={item.url} className="workbench-market__source-card">
        <span className="workbench-market__mark"><Globe2 size={18} /></span>
        <div><h4>{item.title}</h4><p>{item.description}</p></div>
        <button type="button" className="workbench-control workbench-control--outlined" disabled={disabled} onClick={() => void addSource(item.url)}>添加并浏览</button>
      </article>)}
    </div>}

    {currentUrl && <form className="workbench-market__toolbar" onSubmit={event => {
      event.preventDefault();
      const next = text.trim();
      if (next === query) setRefresh(value => value + 1);
      else { setRefresh(0); setQuery(next); }
    }}>
      <select aria-label="插件来源" value={currentUrl} disabled={disabled} onChange={event => chooseIndex(event.target.value)}>
        {market.indexes.map(index => <option key={index.url} value={index.url}>{indexName(index)}</option>)}
      </select>
      {Object.keys(categories).length > 0 && <select aria-label="插件类别" value={category} disabled={disabled} onChange={event => { setRefresh(0); setCategory(event.target.value); }}>
        <option value="">全部类别</option>
        {Object.entries(categories).map(([id, label]) => <option key={id} value={id}>{localized(label.title) || id}</option>)}
      </select>}
      <div className="workbench-market__search-group">
        <label className="workbench-field workbench-search">
          <Search aria-hidden="true" />
          <input aria-label="搜索插件" placeholder="搜索插件名称或用途" value={text} maxLength={200} onChange={event => setText(event.target.value)} />
        </label>
        <button className="workbench-control workbench-control--outlined" disabled={disabled}>搜索</button>
        <button type="button" className="workbench-control" aria-label="刷新来源" title="刷新来源" disabled={disabled} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={15} /></button>
      </div>
    </form>}

    {!market.available && <p role="status">当前运行包无法浏览插件商城。</p>}
    {loading && <p role="status">正在读取插件列表…</p>}
    {loadError && <div className="workbench-market__result-bar"><p role="alert">无法读取插件来源。{loadError}</p>
      <button type="button" className="workbench-control" disabled={disabled} onClick={() => setRefresh(value => value + 1)}>重试</button></div>}
    {shown && !loading && !loadError && <>
      <p className="workbench-market__total">{localized(shown.title)} · {shown.total} 个插件</p>
      {!shown.entries.length && <p role="status">没有匹配的插件，试试其他关键词或类别。</p>}
      <div className="workbench-market__cards">
        {shown.entries.map(entry => <button key={entry.name} type="button" className="workbench-market__card" onClick={() => setDetailName(entry.name)}>
          <span className="workbench-market__card-head"><span className="workbench-market__mark"><Package size={18} /></span><strong>{nameOf(entry)}</strong></span>
          <span className="workbench-market__description">{localized(entry.description) || '暂无简介'}</span>
          <span className="workbench-market__card-foot">
            <span>{[categoryOf(entry), entry.defaultVersion || entry.versions[0]?.version].filter(Boolean).join(' · ')}</span>
            <span>{entryStatus(entry) || '查看详情'}</span>
          </span>
        </button>)}
      </div>
      {shown.nextOffset !== null && <button type="button" className="workbench-control workbench-control--outlined workbench-market__more" disabled={disabled} onClick={() => void loadMore(shown)}>加载更多</button>}
      {detail && <PluginDetails key={detail.name} entry={detail} category={categoryOf(detail)} source={localized(shown.title)} indexUrl={shown.url} busy={disabled}
        onClose={() => setDetailName('')} onOpenLink={url => void run(() => openPluginLink(url))}
        onInstall={version => void install(shown, detail, version)} />}
    </>}
  </section>;
}
