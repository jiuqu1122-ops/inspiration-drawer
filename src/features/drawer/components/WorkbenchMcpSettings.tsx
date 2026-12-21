import { invoke } from '@tauri-apps/api/core';
import { confirm } from '../../../app/components/AppConfirmation';
import { useEffect, useRef, useState } from 'react';
import { mcpProbeSummary, mcpStateDiagnostic, type McpProbeResult, type McpServerState } from './mcpDiagnostics';
import { keyshotInstallSummary, keyshotLocalGuide, keyshotProbeSummary, type KeyshotInstall, type KeyshotPackage, type KeyshotProbe } from './keyshotSettings';

import { editServer, figmaUrl, formEntry, newServer, type Draft, type Entry, type Servers } from './mcpServerForm';
type ServerState = McpServerState;
const request = <T,>(operation: string, args?: object) => invoke<T>('desktop_harness_capability', { request: { operation, ...args } });
const stateLabels: Record<string, string> = { connected: '已连接', ready: '已连接', connecting: '连接中', reconnecting: '重连中',
  disabled: '已停用', failed: '连接失败', disconnected: '已断开', stopped: '已停止', closed: '已关闭',
  'waiting-authorization': '需要授权', 'waiting-credentials': '缺少凭据' };
const presets = { colorkit: { label: 'ColorKit 色卡', url: 'https://color.samw39.space/mcp/color/' },
  'cmf-kb': { label: 'CMF 知识库', url: 'https://color.samw39.space/mcp/cmf/' } };

function parseMcpConfig(text: string) {
  const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
  let input: unknown;
  try { input = JSON.parse(text); } catch { throw new Error('JSON 格式有误，请检查引号和逗号，或改用上面的添加服务器。'); }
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

export function McpConnectionDetails({ builtin, entry, state, toolCount, hasResult, localScript }: {
  builtin: boolean; entry?: Entry; state: string; toolCount?: number; hasResult?: boolean; localScript?: boolean;
}) {
  const label = stateLabels[state] ?? state;
  const service = state === 'connected' || state === 'ready' ? 'MCP 服务可用' : 'MCP 服务 · ' + label;
  return <>
    <p>{builtin ? '1.1.1 · ' + service : formatConnection(entry) + ' · ' + label}
      {toolCount !== undefined ? ` · ${toolCount} 个工具` : ''}</p>
    {builtin && !hasResult && <p>与 KeyShot 应用的通信尚未核实。首次使用请将连接脚本安装到 KeyShot 资源目录的 Scripts 文件夹。
      {localScript ? keyshotLocalGuide : '请到 KeyShot 脚本控制台运行 MCP start。升级后若保留了旧版，请先运行 MCP stop，再运行 MCP start - Drawer。'}</p>}
  </>;
}

export function WorkbenchMcpSettings() {
  const [servers, setServers] = useState<Servers>({});
  const [keyshot, setKeyshot] = useState<KeyshotPackage | boolean>(false);
  const hasKeyshot = typeof keyshot === 'boolean' ? keyshot : keyshot.available;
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
    const [config, next, bundled] = await Promise.all([request<Servers>('mcp_config'), request<ServerState[]>('mcp_list'),
      request<KeyshotPackage | boolean>('mcp_keyshot_status', { describePreset: true }).catch(() => false)]);
    setKeyshot(bundled);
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
    const entry = formEntry(draft);
    await update(name, entry, draft.original ?? null);
    setDraft(undefined); setNotice(`已保存 ${name} 的配置，是否连接成功请查看状态或测试连接。`);
  };

  const statusByName = new Map(states.map(state => [state.name, state.status]));
  const names = [...new Set([...Object.keys(servers), ...states.map(state => state.name)])].sort((a, b) => a.localeCompare(b));
  const visible = names.filter(name => `${name} ${formatConnection(Object.prototype.hasOwnProperty.call(servers, name) ? servers[name] : undefined)}`.toLowerCase().includes(query.trim().toLowerCase()));
  const setField = (field: keyof Entry, value: string | string[]) => setDraft(current => current && ({ ...current, entry: { ...current.entry, [field]: value } }));
  const pickPath = async (directory: boolean) => {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({ multiple: false, directory });
    if (typeof selected === 'string') setField(directory ? 'cwd' : 'command', selected);
  };
  const local = draft?.entry.transport === 'stdio';
  const args = draft?.entry.args ?? [];
  const fieldTitle = local ? '环境变量' : '请求头';
  const willStart = local && draft?.entry.enabled !== false;
  return <div className="workbench-mcp">
    <p>连接测试检查服务器与工具列表。点击已启用的预置 KeyShot 测试按钮还会只读检查应用和场景，设置页只显示测试结果。工作区和只读会话仅提供获准的 ColorKit、CMF 查询工具。其他 MCP 工具需要会话完全权限，连接成功不会自动扩大权限。</p>
    <div className="workbench-harness-settings__form">
      <label className="workbench-field"><input aria-label="搜索 MCP 服务器" placeholder="搜索服务器" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <button type="button" className="workbench-control workbench-control--primary" disabled={Boolean(busy)}
        onClick={() => setDraft(newServer('streamable-http'))}>添加服务器</button>
      <button type="button" className="workbench-control" disabled={Boolean(busy)} onClick={() => void run('refresh', refresh)}>刷新状态</button>
    </div>
    <div className="workbench-harness-settings__form">
      {Object.entries(presets).filter(([name]) => !Object.prototype.hasOwnProperty.call(servers, name)).map(([name, preset]) =>
        <button key={name} type="button" className="workbench-control" disabled={Boolean(busy)} onClick={() => void run(name, async () => {
          await update(name, { transport: 'streamable-http', url: preset.url }); setNotice(`已添加 ${preset.label}。`);
        })}>添加 {preset.label}</button>)}
    </div>
    {draft && <form className="workbench-mcp__editor" onSubmit={event => { event.preventDefault(); void run('save', saveDraft); }}>
      <fieldset disabled={Boolean(busy)}>
        {!draft.original && <div className="workbench-harness-settings__form">
          <span>快速填写</span>
          <button type="button" className="workbench-control" onClick={() => setDraft(newServer('figma'))}>Figma 桌面版</button>
          {hasKeyshot ? !servers.keyshot && <button type="button" className="workbench-control" onClick={() => void run('keyshot', async () => {
            await request('mcp_entry', { name: 'keyshot', expected: null, preset: 'keyshot' });
            await refresh(); setDraft(undefined); setNotice('已恢复预置 KeyShot MCP。');
          })}>恢复预置 KeyShot</button> : <button type="button" className="workbench-control" onClick={() => setDraft(newServer('keyshot'))}>KeyShot</button>}
        </div>}
        <div className="workbench-mcp__pair">
          <label>名称<input placeholder="例如 blender" value={draft.name} disabled={Boolean(draft.original)} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
          <label>连接方式<select value={draft.entry.transport} disabled={Boolean(draft.original)}
            onChange={event => setDraft(newServer(event.target.value === 'stdio' ? 'stdio' : 'streamable-http', draft.name))}>
            <option value="streamable-http">服务器网址（HTTP）</option><option value="stdio">本机程序（stdio）</option>
          </select></label>
        </div>
        {local ? <>
          {draft.name === 'keyshot' && !hasKeyshot && <p>先安装 KeyShot MCP，再选择安装环境 Scripts 文件夹中的 keyshot-mcp.exe。打开 KeyShot，在脚本控制台的 Scripts 中运行 MCP start。</p>}
          <div className="workbench-mcp__line">
            <label>启动程序<input value={draft.entry.command ?? ''} onChange={event => setField('command', event.target.value)} placeholder="例如 python 或 npx" /></label>
            <button type="button" className="workbench-control" onClick={() => void run('pick', () => pickPath(false))}>选择程序</button>
          </div>
          <div>
            <div>启动参数（可选）</div>
            <p>每项填一个参数，路径里有空格也不用加引号。例如先填 -m，再添加一项填 blender_mcp。</p>
          </div>
          {args.map((value, i) => <div key={i} className="workbench-mcp__line">
            <input aria-label={`启动参数 ${i + 1}`} value={value} onChange={event => setField('args', args.map((item, index) => index === i ? event.target.value : item))} />
            <button type="button" className="workbench-control" aria-label={`移除参数 ${i + 1}`} onClick={() => setField('args', args.filter((_, index) => index !== i))}>移除</button>
          </div>)}
          <button type="button" className="workbench-control" onClick={() => setField('args', [...args, ''])}>＋ 添加参数</button>
          <div className="workbench-mcp__line">
            <label>工作目录（可选）<input value={draft.entry.cwd ?? ''} onChange={event => setField('cwd', event.target.value)} placeholder="使用默认目录" /></label>
            <button type="button" className="workbench-control" onClick={() => void run('pick', () => pickPath(true))}>选择文件夹</button>
          </div>
        </> : <>
          <label>服务器地址<input type="url" value={draft.entry.url ?? ''} onChange={event => setField('url', event.target.value)} placeholder="https://example.com/mcp" /></label>
          {draft.entry.url === figmaUrl && <p>打开 Figma 桌面应用，在设计文件中切换到开发模式，启用桌面 MCP 服务器。需有 Dev 或 Full 席位。</p>}
        </>}
        <details>
          <summary>{fieldTitle}（可选，{draft.fields.length} 项）</summary>
          <p>仅按服务说明填写。配置保存在本机，请勿填入明文密码或密钥。</p>
          {draft.fields.map(([key, value], i) => <div key={i} className="workbench-mcp__line">
            <div className="workbench-mcp__pair">
              <input aria-label={`${fieldTitle}名称 ${i + 1}`} placeholder="名称" value={key}
                onChange={event => setDraft({ ...draft, fields: draft.fields.map((pair, index) => i === index ? [event.target.value, value] : pair) })} />
              <input aria-label={`${fieldTitle}值 ${i + 1}`} placeholder="值" type="password" autoComplete="off" value={value}
                onChange={event => setDraft({ ...draft, fields: draft.fields.map((pair, index) => i === index ? [key, event.target.value] : pair) })} />
            </div>
            <button type="button" className="workbench-control" onClick={() => setDraft({ ...draft, fields: draft.fields.filter((_, index) => index !== i) })}>移除</button>
          </div>)}
          <button type="button" className="workbench-control" onClick={() => setDraft({ ...draft, fields: [...draft.fields, ['', '']] })}>＋ 添加{fieldTitle}</button>
        </details>
        {willStart && <p>保存会在本机运行以上程序，请核对来源。</p>}
        {error && <p role="alert">{error}</p>}
        <div className="workbench-harness-settings__form">
          <button className="workbench-control workbench-control--primary">{willStart ? '保存并启动' : '保存服务器'}</button>
          <button type="button" className="workbench-control" onClick={() => { setDraft(undefined); setError(''); }}>取消</button>
        </div>
      </fieldset>
    </form>}
    <div className="workbench-mcp__servers" aria-label="MCP 服务器列表">
      {visible.map(name => {
        const entry = Object.prototype.hasOwnProperty.call(servers, name) ? servers[name] : undefined;
        const runtime = statusByName.get(name);
        const diagnostic = mcpStateDiagnostic(states.find(row => row.name === name));
        const state = entry?.enabled === false ? 'disabled' : runtime?.state ?? 'disconnected';
        // Older hosts only return availability. Retain their display without enabling new probes.
        const builtin = name === 'keyshot' && hasKeyshot && entry?.transport === 'stdio'
          && (typeof keyshot === 'boolean' ? /[\\/]ks[\\/]launch\.py$/i.test(entry.args?.[3] ?? '') : keyshot.preset);
        const verifyApplication = builtin && typeof keyshot !== 'boolean' && entry.enabled !== false;
        const localScript = builtin && typeof keyshot !== 'boolean' && keyshot.localScript === true;
        return <div key={name} className="workbench-settings__row">
          <div><h4>{builtin ? 'KeyShot MCP · 预置' : name}</h4>
            <McpConnectionDetails builtin={builtin} entry={entry} state={state} toolCount={runtime?.toolCount}
              hasResult={Boolean(testResults[name])} localScript={localScript} />
            {diagnostic && <p role="status">{diagnostic}</p>}
            {testResults[name] && <p role="status">{testResults[name]}</p>}</div>
          <div className="workbench-harness-settings__form">
            {builtin && <button type="button" className="workbench-control" disabled={Boolean(busy)} onClick={() => void run(name, async () => {
              const { open } = await import('@tauri-apps/plugin-dialog');
              const directory = await open({ directory: true, multiple: false, title: '选择 KeyShot 资源目录下的 Scripts 文件夹' });
              if (typeof directory !== 'string') return;
              const result = await request<KeyshotInstall>('mcp_keyshot_scripts', { directory });
              setTestResults(previous => ({ ...previous, [name]: keyshotInstallSummary(result) }));
            })}>安装连接脚本</button>}
            <button type="button" className="workbench-control" disabled={Boolean(busy)} onClick={() => void run(name, async () => {
              try {
                setTestResults(previous => ({ ...previous, [name]: '' }));
                const summary = verifyApplication
                  ? keyshotProbeSummary(await request<KeyshotProbe>('mcp_probe', { name, verifyApplication: true }), localScript)
                  : (builtin ? 'MCP 服务' : '') + mcpProbeSummary(await request<McpProbeResult>('mcp_probe', { name }));
                setTestResults(previous => ({ ...previous, [name]: summary }));
              } finally { await refreshStatus(); }
            })}>{entry?.transport === 'stdio' && entry.enabled === false ? (builtin ? '启动并测试 MCP 服务' : '启动并测试')
              : (verifyApplication ? '测试服务、应用和场景' : '测试连接')}</button>
            {entry && <>
              <button type="button" className="workbench-control" disabled={Boolean(busy)} onClick={() => setDraft(editServer(name, entry))}>编辑</button>
              <button type="button" className="workbench-control" disabled={Boolean(busy)} onClick={() => void run(name, async () => {
                const enabled = entry.enabled === false;
                await update(name, { ...entry, enabled });
              })}>{entry.enabled === false ? (entry.transport === 'stdio' ? '启用并启动' : '启用') : '停用'}</button>
              <button type="button" className="workbench-control" disabled={Boolean(busy) || entry.enabled === false} onClick={() => void run(name, async () => {
                setTestResults(previous => ({ ...previous, [name]: '' }));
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
      <summary>高级 JSON 配置（可选）</summary>
      {advanced !== undefined && <form className="workbench-mcp__editor" onSubmit={event => { event.preventDefault(); void run('advanced', async () => {
        const updated = parseMcpConfig(advanced.text);
        const removed = Object.keys(advanced.expected).filter(name => !Object.prototype.hasOwnProperty.call(updated, name));
        if (!await confirm((removed.length ? `将移除 ${removed.join('、')}。\n` : '') + '应用这份配置？启用的 stdio 服务会在本机启动进程。', { title: '保存 MCP 设置' })) return;
        await request('mcp_save', { servers: updated, expectedServers: advanced.expected });
        setTestResults({});
        await refresh(); setAdvanced({ text: JSON.stringify(updated, null, 2), expected: updated }); setNotice('已应用服务器配置。');
      }); }}>
        <p>这里会替换整份服务器列表。只添加一台请使用上方表单。</p>
        <textarea aria-label="MCP 服务器高级配置" rows={8} value={advanced.text} spellCheck={false} onChange={event => setAdvanced({ ...advanced, text: event.target.value })} />
        <button className="workbench-control" disabled={Boolean(busy)}>应用 JSON</button>
      </form>}
    </details>
    {busy && <p role="status">正在处理…</p>}
    {notice && <p role="status">{notice}</p>}
    {!draft && error && <p role="alert">{error}</p>}
  </div>;
}
