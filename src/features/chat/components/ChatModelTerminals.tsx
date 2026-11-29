import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';

type TerminalRow = { terminalId: string; closed: boolean };
type TerminalSnapshot = { text: string; closed: boolean; error: string };
const request = <T,>(conversationId: string, operation: string, args = {}) =>
  invoke<T>('desktop_harness_capability', { conversationId, request: { operation, ...args } });

export function ChatModelTerminals({ conversationId }: { conversationId: string }) {
  const [rows, setRows] = useState<TerminalRow[]>([]);
  const [id, setId] = useState('');
  const [error, setError] = useState('');
  const [snapshot, setSnapshot] = useState<TerminalSnapshot>();
  const refresh = async () => {
    const rows = await request<TerminalRow[]>(conversationId, 'model_terminal_list');
    setRows(rows);
    setId(previous => rows.some(row => row.terminalId === previous) ? previous : rows[0]?.terminalId || '');
  };
  useEffect(() => {
    if (!id) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await request<TerminalSnapshot>(conversationId, 'model_terminal_inspect', { terminalId: id });
        if (!live) return;
        setSnapshot(result);
        if (!result.closed) timer = setTimeout(() => void poll(), 600);
      } catch (reason) { if (live) setError(String(reason)); }
    };
    void poll();
    return () => { live = false; clearTimeout(timer); };
  }, [id, conversationId]);
  return <details className="chat-model-terminals" onToggle={event => {
    if (event.currentTarget.open) void refresh().catch(reason => setError(String(reason)));
    else { setId(''); setSnapshot(undefined); }
  }}>
    <summary>AI 启动的终端</summary>
    <div>
      <button type="button" onClick={() => void refresh().catch(reason => setError(String(reason)))}>刷新</button>
      {rows.length ? <select aria-label="选择 AI 终端" value={id} onChange={event => { setSnapshot(undefined); setId(event.target.value); }}>
        {rows.map(row => <option key={row.terminalId} value={row.terminalId}>{row.terminalId.slice(0, 8)}{row.closed ? ' · 已退出' : ''}</option>)}
      </select> : <small>暂无终端</small>}
      {id && <button type="button" onClick={() => {
        setError('');
        void request(conversationId, 'model_terminal_stop', { terminalId: id }).then(() => {
          setSnapshot(undefined);
          return refresh();
        }).catch(reason => setError(String(reason)));
      }}>关闭终端</button>}
    </div>
    {snapshot && <pre aria-label="AI 终端输出">{snapshot.text.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g, '').trim() || '等待输出…'}</pre>}
    {(error || snapshot?.error) && <small role="alert">{error || snapshot?.error}</small>}
  </details>;
}
