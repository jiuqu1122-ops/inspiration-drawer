import { invoke } from '@tauri-apps/api/core';
import { confirm } from '../../../app/components/AppConfirmation';
import { useEffect, useRef, useState } from 'react';
import { mcpProbeSummary, mcpStateDiagnostic, type McpProbeResult, type McpServerState } from './mcpDiagnostics';

type Transport = 'streamable-http' | 'stdio';
type Entry = Record<string, unknown> & { transport: Transport; enabled?: boolean; command?: string; url?: string; cwd?: string; args?: string[] };
type Servers = Record<string, Entry>;
type ServerState = McpServerState;
type Draft = { name: string; original?: Entry; entry: Entry; args: string };
const request = <T,>(operation: string, args?: object) => invoke<T>('desktop_harness_capability', { request: { operation, ...args } });
const stateLabels: Record<string, string> = { connected: '已连接', ready: '已连接', connecting: '连接中', reconnecting: '重连中',
  disabled: '已停用', failed: '连接失败', disconnected: '已断开', stopped: '已停止', closed: '已关闭',
  'waiting-authorization': '需要授权', 'waiting-credentials': '缺少凭据' };
const presets = { colorkit: { label: 'ColorKit 色卡', url: 'https://color.samw39.space/mcp/color/' },
  'cmf-kb': { label: 'CMF 知识库', url: 'https://color.samw39.space/mcp/cmf/' } };

function parseMcpConfig(text: string) {
  const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
  const input: unknown = JSON.parse(text);
  if (!isRecord(input)) throw new Error('配置须为以服务器名为键的 JSON 对象。');
  const rows = Object.keys(input).length === 1 && isRecord(input.mcpServers) && !input.mcpServers.transport ? input.mcpServers : input;
  return Object.fromEntries(Object.entries(rows).map(([name, value]) => {
    if (!isRecord(value)) throw new Error(`${name} 的配置应为对象。`);
    const transport = value.transport ?? (typeof value.url === 'string' ? 'streamable-http' : typeof value.command === 'string' ? 'stdio' : undefined);
    return [name, { ...value, transport }];
  })) as Servers;
}

const formatConnection = (entry?: Entry) => {
  if (!entry) return '插件提供';
  if (entry.transport === 'stdio') return `本地进程 · ${entry.command?.split(/[\\/]/).pop() || '未设置命令'}`;
  try { return `HTTP · ${new URL(entry.url ?? '').hostname}`; } catch { return 'HTTP · 未设置地址'; }
};

function requiresApproval(entry: Entry) {
  return entry.enabled !== false && entry.transport === 'stdio';
}

export function WorkbenchMcpSettings() {
  const [servers, setServers] = useState<Servers>({});
  const [states, setStates] = useState<ServerState[]>([]);
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState<Draft>();
  const [advanced, setAdvanced] = useState<{ text: string; expected: Servers }>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [testResults, setTestResults] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState('');
  const locked = useRef(false);
  const refreshStatus = async () => setStates(await request<ServerState[]>('mcp_list'));
  const refresh = async () => {
    const [config, next] = await Promise.all([request<Servers>('mcp_config'), request<ServerState[]>('mcp_list')]);
    setServers(config); setStates(next);
  };
  const run = async (key: string, action: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true; setBusy(key); setError(''); setNotice('');
    try { await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { locked.current = false; setBusy(''); }
  };
  useEffect(() => {
    void run('load', refresh);
    const timer = window.setInterval(() => {
      if (!locked.current) void refreshStatus().catch(() => {});
    }, 3500);
    return () => window.clearInterval(timer);
  }, []);

  const update = async (name: string, entry: Entry | null, expected = Object.prototype.hasOwnProperty.call(servers, name) ? servers[name] : null) => {
    await request('mcp_entry', { name, entry, expected });
    await refresh();
    setTestResults(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== name)));
  };
  const saveDraft = async () => {
    if (!draft) return;
    const name = draft.name.trim();
    if (!/^[\w-]{1,32}$/.test(name)) throw new Error('服务器名可包含英文字母、数字、下划线和连字符，最多 32 个字符。');
    if (!draft.original && Object.prototype.hasOwnProperty.call(servers, name)) throw new Error('已存在同名服务器。');
    const { transport, command, url, cwd, args: _args, ...extras } = draft.entry;
    let entry: Entry;
    if (transport === 'stdio') {
      if (!command?.trim()) throw new Error('请输入本地启动命令。');
      const args: unknown = JSON.parse(draft.args || '[]');
      if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw new Error('启动参数须为 JSON 字符串数组。');
      entry = { ...extras, transport, command: command.trim(), args, ...(cwd?.trim() && { cwd: cwd.trim() }) };
    } else {
      let endpoint: URL;
      try { endpoint = new URL(url?.trim() ?? ''); } catch { throw new Error('请输入有效的 HTTP 地址。'); }
      if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('请输入不含账号密码的 HTTP 地址。');
      entry = { ...extras, transport, url: endpoint.href };
    }
    if (requiresApproval(entry) && !await confirm('保存后会在本机启动此服务器。确定继续？', { title: '保存 MCP 服务器' })) return;
    await update(name, entry, draft.original ?? null);
    setDraft(undefined); setNotice(`已保存 ${name} 的配置，是否连接成功请查看状态或测试连接。`);
  };

  const statusByName = new Map(states.map(state => [state.name, state.status]));
  const names = [...new Set([...Object.keys(servers), ...states.map(state => state.name)])].sort((a, b) => a.localeCompare(b));
  const visible = names.filter(name => `${name} ${formatConnection(Object.prototype.hasOwnProperty.call(servers, name) ? servers[name] : undefined)}`.toLowerCase().includes(query.trim().toLowerCase()));
  const setField = (field: keyof Entry, value: string) => setDraft(current => current && ({ ...current, entry: { ...current.entry, [field]: value } }));
  return <div className="workbench-mcp">
    <p>连接测试只检查服务器与工具列表。工作区和只读会话仅提供获准的 ColorKit、CMF 查询工具；其他 MCP 工具需要会话完全权限，连接成功不会自动扩大权限。</p>
    <div className="workbench-harness-settings__form">
      <label className="workbench-field"><input aria-label="搜索 MCP 服务器" placeholder="搜索服务器" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <button type="button" className="workbench-control workbench-control--primary" disabled={Boolean(busy)}
        onClick={() => setDraft({ name: '', entry: { transport: 'streamable-http' }, args: '[]' })}>添加服务器</button>
      <button type="button" className="workbench-control" disabled={Boolean(busy)} onClick={() => void run('refresh', refresh)}>刷新状态</button>
    </div>
    <div className="workbench-harness-settings__form">
      {Object.entries(presets).filter(([name]) => !Object.prototype.hasOwnProperty.call(servers, name)).map(([name, preset]) =>
        <button key={name} type="button" className="workbench-control" disabled={Boolean(busy)} onClick={() => void run(name, async () => {
          await update(name, { transport: 'streamable-http', url: preset.url }); setNotice(`已添加 ${preset.label}。`);
        })}>添加 {preset.label}</button>)}
    </div>
    {draft && <form className="workbench-mcp__editor" onSubmit={event => { event.preventDefault(); void run('save', saveDraft); }}>
      <label>服务器名<input value={draft.name} disabled={Boolean(draft.original)} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
      <label>连接方式<select value={draft.entry.transport} disabled={Boolean(draft.original)} onChange={event => setField('transport', event.target.value)}>
        <option value="streamable-http">Streamable HTTP</option><option value="stdio">本地进程（stdio）</option>
      </select></label>
      {draft.entry.transport === 'stdio' ? <>
        <label>启动命令<input value={draft.entry.command ?? ''} onChange={event => setField('command', event.target.value)} placeholder="例如 python" /></label>
        <label>工作目录<input value={draft.entry.cwd ?? ''} onChange={event => setField('cwd', event.target.value)} /></label>
        <label>启动参数<textarea value={draft.args} onChange={event => setDraft({ ...draft, args: event.target.value })} rows={2} spellCheck={false} /></label>
      </> : <label>服务器地址<input type="url" value={draft.entry.url ?? ''} onChange={event => setField('url', event.target.value)} placeholder="https://example.com/mcp/" /></label>}
      <div className="workbench-harness-settings__form">
        <button className="workbench-control workbench-control--primary" disabled={Boolean(busy)}>保存服务器</button>
        <button type="button" className="workbench-control" onClick={() => setDraft(undefined)}>取消</button>
      </div>
    </form>}
    <div className="workbench-mcp__servers" aria-label="MCP 服务器列表">
      {visible.map(name => {
        const entry = Object.prototype.hasOwnProperty.call(servers, name) ? servers[name] : undefined;
        const runtime = statusByName.get(name);
        const diagnostic = mcpStateDiagnostic(states.find(row => row.name === name));
        const state = entry?.enabled === false ? 'disabled' : runtime?.state ?? 'disconnected';
        return <div key={name} className="workbench-settings__row">
          <div><h4>{name}</h4><p>{formatConnection(entry)} · {stateLabels[state] ?? state}
            {runtime?.toolCount !== undefined ? ` · ${runtime.toolCount} 个工具` : ''}</p>
            {diagnostic && <p role="status">{diagnostic}</p>}
            {testResults[name] && <p role="status">{testResults[name]}</p>}</div>
          <div className="workbench-harness-settings__form">
            <button type="button" className="workbench-control" disabled={Boolean(busy)} onClick={() => void run(name, async () => {
              if (entry?.transport === 'stdio' && !await confirm('测试会启动此服务器的本地进程。确定继续？', { title: '测试 MCP 连接' })) return;
              try {
                const probe = await request<McpProbeResult>('mcp_probe', { name });
                setTestResults(previous => ({ ...previous, [name]: mcpProbeSummary(probe) }));
              } finally { await refreshStatus(); }
            })}>测试连接</button>
            {entry && <>
              <button type="button" className="workbench-control" disabled={Boolean(busy)} onClick={() => setDraft({ name, original: entry, entry, args: JSON.stringify(entry.args ?? [], null, 2) })}>编辑</button>
              <button type="button" className="workbench-control" disabled={Boolean(busy)} onClick={() => void run(name, async () => {
                const enabled = entry.enabled === false;
                if (enabled && entry.transport === 'stdio' && !await confirm('启用后会启动本机进程。确定继续？', { title: '启用 MCP 服务器' })) return;
                await update(name, { ...entry, enabled });
              })}>{entry.enabled === false ? '启用' : '停用'}</button>
              <button type="button" className="workbench-control" disabled={Boolean(busy) || entry.enabled === false} onClick={() => void run(name, async () => {
                await request('mcp_restart', { name }); await refreshStatus();
              })}>重连</button>
              <button type="button" className="workbench-control" disabled={Boolean(busy)} onClick={() => void run(name, async () => {
                if (await confirm(`移除服务器 ${name}？`, { title: '移除 MCP 服务器' })) await update(name, null);
              })}>移除</button>
            </>}
          </div>
        </div>;
      })}
      {!visible.length && !busy && <p>{names.length ? '没有匹配的服务器。' : '还没有配置 MCP 服务器。'}</p>}
    </div>
    <details onToggle={event => setAdvanced(event.currentTarget.open ? { text: JSON.stringify(servers, null, 2), expected: servers } : undefined)}>
      <summary>高级 JSON 配置</summary>
      {advanced !== undefined && <form className="workbench-mcp__editor" onSubmit={event => { event.preventDefault(); void run('advanced', async () => {
        const updated = parseMcpConfig(advanced.text);
        if (!await confirm('应用这份配置？启用的 stdio 服务会在本机启动进程。', { title: '保存 MCP 设置' })) return;
        await request('mcp_save', { servers: updated, expectedServers: advanced.expected });
        await refresh(); setAdvanced({ text: JSON.stringify(updated, null, 2), expected: updated }); setNotice('已应用服务器配置。');
      }); }}>
        <textarea aria-label="MCP 服务器高级配置" rows={8} value={advanced.text} spellCheck={false} onChange={event => setAdvanced({ ...advanced, text: event.target.value })} />
        <button className="workbench-control" disabled={Boolean(busy)}>应用 JSON</button>
      </form>}
    </details>
    {busy && <p role="status">正在处理…</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
