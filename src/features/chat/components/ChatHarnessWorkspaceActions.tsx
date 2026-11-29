import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ChatHarnessJobs } from './ChatHarnessJobs';

export function ChatHarnessWorkspaceActions({ conversationId, project, onReference }: { conversationId: string; project: string; onReference: (file: string) => void }) {
  const [jobs, setJobs] = useState(false);
  const [instructions, setInstructions] = useState<{ file: string; text: string; truncated: boolean }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const preview = async () => {
    if (instructions) { setInstructions(undefined); return; }
    setLoading(true); setError('');
    try { setInstructions(await invoke('desktop_harness_capability', {conversationId, request:{operation:'project_instructions_preview'}})); }
    catch (e) { setError(`未读取项目根目录的 AGENTS.md：${String(e)}`); }
    finally { setLoading(false); }
  };
  return <>
    <div className="chat-workspace-home__actions" aria-label="会话和上下文">
      <button type="button" aria-expanded={jobs} onClick={() => setJobs(!jobs)}>会话统计</button>
      {project && <button type="button" disabled={loading} aria-expanded={!!instructions} onClick={() => void preview()}>{loading ? '正在读取…' : '项目说明'}</button>}
    </div>
    {error && <p role="status" className="chat-workspace-home__error">{error}</p>}
    {instructions && <div className="chat-workspace-file"><strong>项目说明 · {instructions.file}</strong>
      <p>{instructions.truncated ? '预览已截断。' : ''}仅在本机预览，未发送给模型。</p><pre>{instructions.text}</pre>
      <button type="button" onClick={()=>onReference(instructions.file)}>在输入框引用</button></div>}
    {jobs && <ChatHarnessJobs conversationId={conversationId} />}
  </>;
}
