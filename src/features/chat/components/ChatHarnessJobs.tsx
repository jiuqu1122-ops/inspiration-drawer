import { useEffect, useRef, useState } from 'react';
import { cancelStatsJob, getStatsJob, isActiveStatsJob, runSessionStats, type StatsJob } from '../runtime/chatHarnessJobs';
import './chatHarnessJobs.css';

const statuses = { running: '统计中', stopping: '正在取消', completed: '统计完成', failed: '统计失败', killed: '已取消' } as const;

export function ChatHarnessJobs({ conversationId }: { conversationId: string }) {
  // A late IPC reply from the previous conversation cannot render into the new panel.
  return <SessionJobs key={conversationId} conversationId={conversationId} />;
}

function SessionJobs({ conversationId }: { conversationId: string }) {
  const [job, setJob] = useState<StatsJob | null>(null);
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState('');
  const [action, setAction] = useState<'start' | 'status' | 'cancel' | null>(null);
  const mounted = useRef(true);
  const locked = useRef(false);
  const scan = useRef<AbortController | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; scan.current?.abort(); };
  }, []);

  async function perform(which: NonNullable<typeof action>) {
    if (!conversationId.trim() || locked.current) return;
    locked.current = true;
    setError('');
    setAction(which);
    try {
      let next: StatsJob | null;
      if (which === 'start') {
        const controller = new AbortController();
        scan.current = controller;
        setJob(null);
        setChecked(false);
        next = await runSessionStats(conversationId, controller.signal, value => {
          if (mounted.current) setJob(value);
        });
      } else if (which === 'cancel' && job) next = await cancelStatsJob(conversationId, job.id);
      else next = await getStatsJob(conversationId);
      if (mounted.current) { setJob(next); setChecked(true); }
    } catch (reason) {
      // No automatic restart of a job whose start/page/cancel receipt was lost.
      if (mounted.current) setError(`${String(reason instanceof Error ? reason.message : reason)}（可查询状态）`);
    } finally {
      scan.current = null;
      locked.current = false;
      if (mounted.current) setAction(null);
    }
  }

  const canCancel = action === 'start' || (job && isActiveStatsJob(job) && !action);
  return <section className="chat-harness-jobs" aria-label="会话统计任务">
    <header className="chat-workspace-home__heading"><h2>会话统计</h2></header>
    <p>只读本机已保存的消息和工具执行记录，不调用模型，不产生用量。</p>
    <div className="chat-harness-jobs__actions">
      <button type="button" disabled={!conversationId.trim() || !!action || !!(job && isActiveStatsJob(job))}
        onClick={() => void perform('start')}>生成统计</button>
      <button type="button" disabled={!conversationId.trim() || !!action} onClick={() => void perform('status')}>查询状态</button>
      {(canCancel || action === 'cancel') && <button type="button" disabled={action === 'cancel'} onClick={() => {
        if (scan.current) { setAction('cancel'); scan.current.abort(); }
        else void perform('cancel');
      }}>取消任务</button>}
    </div>
    <p role="status">{!conversationId.trim() ? '请先打开会话。' : error || (action === 'cancel' ? '正在取消…'
      : action === 'status' ? '正在查询…' : job ? [statuses[job.status], job.progress || job.detail].filter(Boolean).join(' · ')
        : action === 'start' ? '正在创建任务…' : checked ? '没有保留的统计任务。' : '')}</p>
    {job?.result && <StatsResult result={job.result} finishedAt={job.finishedAt} />}
  </section>;
}

function StatsResult({ result: r, finishedAt }: { result: NonNullable<StatsJob['result']>; finishedAt?: number }) {
  return <div className="chat-harness-jobs__result">
    {r.limited && <p>已达到上限，仅统计最近 {r.messages.toLocaleString('zh-CN')} 条消息。</p>}
    <dl>{([
      ['消息', r.messages], ['正文字符', r.characters], ['工具调用', r.calls], ['已完成', r.completed],
      ['错误', r.failed], ['取消或拒绝', r.stopped], ['未结束', r.calls - r.completed - r.failed - r.stopped],
    ] as const).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value.toLocaleString('zh-CN')}</dd></div>)}</dl>
    <small>{finishedAt !== undefined && <>统计于 <time dateTime={new Date(finishedAt).toISOString()}>{new Date(finishedAt).toLocaleString('zh-CN', { hour12: false })}</time>。 </>}
      正文按 Unicode 码点计数；工具按分页读取时保存的状态归类。结果仅保留在本次运行中。</small>
  </div>;
}
