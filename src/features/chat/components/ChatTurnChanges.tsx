import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import type { ChatDocumentSource } from './ChatDocumentPreview';

type FileChange = { path: string; added: number; deleted: number; kind: string; selectable?: boolean };
type Summary = { files: FileChange[]; truncated: boolean };
export type ChangeHunk = { oldStart: number; newStart: number; lines: string[] };

export function ChatTurnChanges({ conversationId, requestId, onOpen }: {
  conversationId: string; requestId: string; onOpen?: (source: ChatDocumentSource, conversationId: string) => void;
}) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  useEffect(() => {
    let live = true;
    setSummary(null);
    void invoke<Summary | null>('desktop_turn_changes', { conversationId, requestId }).then(value => {
      if (live) setSummary(value);
    }).catch(() => {});
    return () => { live = false; };
  }, [conversationId, requestId]);
  if (!summary?.files.length) return null;
  return <details className="chat-turn-changes"><summary>查看本轮代码变更 · {summary.files.length}{summary.truncated ? '+' : ''} 个文件
    <span><b className="change-add">+{summary.files.reduce((n, f) => n + f.added, 0)}</b>&#x3000;<b className="change-delete">−{summary.files.reduce((n, f) => n + f.deleted, 0)}</b></span></summary>
    {!summary.truncated && summary.files.every(file => file.selectable) && <button type="button" disabled={pending} onClick={() => {
      setPending(true); setNotice('');
      void invoke<{ applied: string[]; error?: string }>('desktop_harness_capability', {
        conversationId, request: { operation: 'turn_change_revert_all', requestId },
      }).then(result => {
        setNotice(result.error
          ? `已处理 ${result.applied.length} 个文件。其余保留。 ${result.error}`
          : `已撤销 ${result.applied.length} 个文件的本轮改动。`);
        window.dispatchEvent(new CustomEvent('chat-turn-changes-updated', { detail: requestId }));
      }).catch(error => setNotice(String(error))).finally(() => setPending(false));
    }}>撤销本轮文件改动</button>}
    {notice && <p role="status">{notice}</p>}
    {summary.truncated && <p>显示前 {summary.files.length} 个文件，增删行数为所列文件合计。</p>}
    {summary.files.map((f, index) => <button key={f.path} type="button" disabled={f.kind !== 'text' || !onOpen}
      onClick={() => onOpen?.({ kind: 'changes', name: f.path, path: requestId, index }, conversationId)}>
      <span>{f.path}</span><small>{f.kind === 'text' ? `+${f.added}\u3000−${f.deleted}` : f.kind === 'binary' ? '二进制' : '无逐行预览'}</small></button>)}
  </details>;
}

export function ChatDiff({ hunks, children }: { hunks: ChangeHunk[]; children?: (index: number) => React.ReactNode }) {
  return <div className="chat-turn-diff">{hunks.length ? hunks.map((h, i) => {
    let before=h.oldStart, after=h.newStart;
    return <section key={i}>
    <header>@@ −{h.oldStart}&#x3000;+{h.newStart} @@{children?.(i)}</header>
    {h.lines.map((line, n) => <pre key={n} data-sign={line[0]}><i>{line[0]==='+' ? '' : before++}</i><i>{line[0]==='-' ? '' : after++}</i>{line}</pre>)}</section>;}) : '文件内容相同或为空'}</div>;
}

export function ChatReviewChanges({ conversationId, requestId, index, hunks }: {
  conversationId: string; requestId: string; index: number; hunks: ChangeHunk[];
}) {
  const [selection, setSelection] = useState<{ undone: number[] } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const request = (operation: string, values = {}) => invoke<{ undone: number[] } | null>('desktop_harness_capability', {
    conversationId, request: { operation, requestId, index, ...values },
  });
  useEffect(() => {
    let live = true;
    const load = () => void request('turn_change_selection').then(value => { if (live) setSelection(value); }).catch(() => {});
    const updated = (event: Event) => { if ((event as CustomEvent).detail === requestId) load(); };
    load();
    window.addEventListener('chat-turn-changes-updated', updated);
    return () => { live = false; window.removeEventListener('chat-turn-changes-updated', updated); };
  }, [conversationId, requestId, index]);
  async function update(revert: boolean, hunk?: number) {
    setPending(true); setError('');
    try {
      const value = await request('turn_change_apply', { revert, hunk });
      if (!value) throw new Error('当前工作区没有这份可编辑的变更记录。');
      setSelection(value);
    } catch (reason) { setError(String(reason)); }
    finally { setPending(false); }
  }
  return <>
    {selection && <div className="chat-review-actions">
      <button type="button" disabled={pending || selection.undone.length === hunks.length} onClick={() => void update(true)}>撤销此文件的本轮改动</button>
      <button type="button" disabled={pending || selection.undone.length === 0} onClick={() => void update(false)}>重新应用此文件</button>
    </div>}
    {error && <p role="alert" className="chat-document-preview__status">{error}</p>}
    <ChatDiff hunks={hunks}>{selection ? i => {
      const undone = selection.undone.includes(i);
      return <button type="button" disabled={pending} onClick={() => void update(!undone, i)}>{undone ? '应用此块' : '撤销此块'}</button>;
    } : undefined}</ChatDiff>
  </>;
}
