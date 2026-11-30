import { invoke } from '@tauri-apps/api/core';
import { useState } from 'react';

type Source = 'colorkit' | 'cmf-kb';
type Match = { color: { id: string; library: string; code: string; hex: string; hex_source?: string }; distance: { de2000: number } };
type Library = { id: string; display: string };
type ReferenceResult = { isError?: boolean; structuredContent?: { result?: string }; content?: Array<{ type: string; text?: string }> };

async function lookup(source: Source, action: string, value?: string, library?: string) {
  const result = await invoke<ReferenceResult>('desktop_harness_capability', { request: { operation: 'mcp_reference', source, action, value, library } });
  if (result.isError) throw new Error('服务没有返回参考资料，请检查输入后重试。');
  const text = result.structuredContent?.result ?? result.content?.filter(item => item.type === 'text').map(item => item.text ?? '').join('\n');
  if (!text?.trim()) throw new Error('服务没有返回参考资料。');
  return text;
}

export function CmfReferencePanel({ onClose, applyColor }: { onClose(): void; applyColor?: (hex: string, code: string) => void }) {
  const [source, setSource] = useState<Source>('colorkit');
  const [hex, setHex] = useState('#40688A');
  const [query, setQuery] = useState('');
  const [library, setLibrary] = useState('');
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [matches, setMatches] = useState<Match[]>([]);
  const [reference, setReference] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = async (action: string, value?: string) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const text = await lookup(source, action, value, library || undefined);
      if (source === 'cmf-kb') setReference(text);
      else {
        const payload = JSON.parse(text) as { libraries?: Library[]; results?: Match[] };
        if (action === 'libraries') setLibraries((payload.libraries ?? []).filter(row => typeof row?.id === 'string' && typeof row.display === 'string'));
        else setMatches((payload.results ?? []).filter(row => typeof row?.color?.hex === 'string' && /^#[\da-f]{6}$/i.test(row.color.hex)
          && typeof row.color.library === 'string' && typeof row.color.code === 'string' && Number.isFinite(row.distance?.de2000)));
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const entryIds = [...new Set([...reference.matchAll(/\bid=([\w-]+),\s*confidence=/g)].map(match => match[1]))];
  const sampling = /confidence\s*[:=]\s*(?:medium|low)\b|存疑|待验证|\[web\]/i.test(reference);
  return <section className="cmf-reference" aria-label="CMF 在线参考">
    <header className="cmf-actions">
      <button type="button" aria-pressed={source === 'colorkit'} disabled={busy} onClick={() => { setSource('colorkit'); setError(''); }}>ColorKit 色卡</button>
      <button type="button" aria-pressed={source === 'cmf-kb'} disabled={busy} onClick={() => { setSource('cmf-kb'); setError(''); }}>CMF 知识库</button>
      <button type="button" onClick={onClose}>关闭</button>
    </header>
    {source === 'colorkit' ? <>
      <form className="cmf-actions" onSubmit={event => { event.preventDefault(); void request('nearest', hex.trim()); }}>
        <label>HEX 颜色<input value={hex} maxLength={7} onChange={event => setHex(event.target.value)} /></label>
        <label>色库<select value={library} onChange={event => setLibrary(event.target.value)}><option value="">全部色库</option>
          {libraries.map(row => <option key={row.id} value={row.id}>{row.display}</option>)}</select></label>
        <button type="button" disabled={busy} onClick={() => void request('libraries')}>读取色库</button>
        <button disabled={busy || !/^#[\da-f]{6}$/i.test(hex.trim())}>匹配近似色</button>
      </form>
      {matches.map(({ color, distance }, index) => <div className="cmf-reference__color" key={`${color.id}-${index}`}>
        <i aria-hidden="true" style={{ background: color.hex }} /><span>{color.library.toUpperCase()} {color.code} · {color.hex} · ΔE00 {distance.de2000.toFixed(2)}{color.hex_source ? ` · ${color.hex_source}` : ''}</span>
        <button type="button" disabled={!applyColor} onClick={() => applyColor?.(color.hex, `${color.library.toUpperCase()} ${color.code}`)}>应用到部件</button>
      </div>)}
      {matches.length > 0 && <p>色差基于数字色值，实体颜色以打样为准。</p>}
    </> : <>
      <form className="cmf-actions" onSubmit={event => { event.preventDefault(); void request('search', query.trim()); }}>
        <label>材质或工艺<input value={query} maxLength={240} onChange={event => setQuery(event.target.value)} placeholder="例如 阳极氧化" /></label>
        <button disabled={busy || !query.trim()}>查询</button>
        <button type="button" disabled={busy} onClick={() => void request('types')}>查看知识库分类</button>
      </form>
      {sampling && <p>部分内容待打样验证。具体数值、法规和市场数据需核对权威来源。</p>}
      {reference && <pre className="cmf-reference__result">{reference}</pre>}
      {!!entryIds.length && <div className="cmf-actions">{entryIds.map(id => <button key={id} type="button" disabled={busy}
        onClick={() => void request('entry', id)}>查看 {id}</button>)}</div>}
    </>}
    {busy && <p role="status">正在查询…</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
