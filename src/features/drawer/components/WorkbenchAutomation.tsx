import { confirm } from '../../../app/components/AppConfirmation';
import { useEffect, useState, type FormEvent } from 'react';
import { chatConversationInScope, listChatConversations } from '../../chat/storage/chatStorage';
import type { ChatConversation } from '../../chat/model/chatTypes';
import { actOnAutomation, defaultAutomationTimeZone, describeAutomation, listAutomation, saveAutomation, subscribeAutomation,
  type AutomationCatalog, type AutomationEditorPreset, type AutomationSpec, type AutomationTask } from '../drawerAutomation';

const emptyCatalog: AutomationCatalog = { tasks: [], runs: [] };
const taskStatus = { enabled: '已开启', paused: '已暂停', ended: '已结束' };
const runStatus = { queued: '排队中', running: '运行中', completed: '已完成', cancelled: '已取消', failed: '失败', interrupted: '已中断' };
const modes: Record<AutomationSpec['kind'], string> = { at: '仅一次', every: '固定间隔', daily: '每天', weekly: '每周', cron: 'Cron' };
const days = ['一', '二', '三', '四', '五', '六', '日'];
const formatDateTime = (instant: string) => new Date(instant).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
const initialSpec = (): AutomationSpec => {
  const date = new Date(Date.now() + 3600000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return { kind: 'at', title: '', prompt: '', target: 'reuse', timeZone: defaultAutomationTimeZone(),
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}`, weekdays: [1], minutes: 60 };
};

export function WorkbenchAutomation({ openConversation, openCalendar, preset }: { openConversation: (id: string) => void;
  openCalendar: (instant: string) => void; preset?: AutomationEditorPreset }) {
  const [catalog, setCatalog] = useState<AutomationCatalog>(emptyCatalog);
  const [conversations, setConversations] = useState<ChatConversation[]>([]);
  const [editor, setEditor] = useState<{ spec: AutomationSpec; task?: AutomationTask } | undefined>(() => preset?.date
    ? { spec: { ...initialSpec(), date: preset.date } } : undefined);
  const [presetTaskId, setPresetTaskId] = useState(preset?.taskId);
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let stopped = false;
    let latest = 0;
    const refresh = async () => {
      const request = ++latest;
      try {
        const next = await listAutomation();
        if (!stopped && latest === request) { setCatalog(next); setLoading(false); }
      } catch (error) {
        if (!stopped && latest === request) { setMessage(String(error)); setLoading(false); }
      }
    };
    const unsubscribe = subscribeAutomation(() => void refresh());
    void refresh();
    void listChatConversations('', 500).then(rows => {
      if (!stopped) setConversations(rows.filter(row => !row.archived && chatConversationInScope(row, 'desktop')));
    }).catch(() => {});
    return () => { stopped = true; unsubscribe(); };
  }, []);
  useEffect(() => {
    if (!presetTaskId || loading) return;
    const task = catalog.tasks.find(row => row.id === presetTaskId);
    if (task) setEditor({ task, spec: { ...initialSpec(), ...task.spec } });
    setPresetTaskId(undefined);
  }, [presetTaskId, loading, catalog.tasks]);
  const run = async (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try { await operation(); } catch (error) { setMessage(String(error)); } finally { setBusy(false); }
  };
  const update = (patch: Partial<AutomationSpec>) => setEditor(current => current && { ...current, spec: { ...current.spec, ...patch } });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!editor) return;
    void run(async () => {
      await saveAutomation(editor.spec, editor.task);
      setEditor(undefined);
    });
  };
  const action = (task: AutomationTask, operation: 'run' | 'pause' | 'resume' | 'remove') => void run(async () => {
    if (operation === 'remove' && !await confirm(`删除「${task.spec.title}」并停止后续运行？`, { title: '删除自动化', kind: 'warning' })) return;
    if (operation === 'run' && !await confirm(`立即执行「${task.spec.title}」？这次执行使用钱包模型，原计划时间照常。`, { title: '立即运行', kind: 'info' })) return;
    setCatalog(await actOnAutomation(task, operation));
  });
  const spec = editor?.spec;
  const conversationsById = new Map(conversations.map(row => [row.id, row.title]));
  return <section className="workbench-automation" aria-busy={busy || loading}>
    <div className="workbench-automation__header">
      <p>应用运行时按计划执行，每次运行沿用钱包模型计费。</p>
      {!editor && <button type="button" className="workbench-control workbench-control--primary" onClick={() => setEditor({ spec: initialSpec() })}>新建任务</button>}
    </div>
    {message && <p role="alert" className="workbench-automation__error">{message}</p>}
    {editor && spec && <form onSubmit={submit} className="workbench-automation__editor">
      <h3>{editor.task ? '编辑任务' : '新建任务'}</h3>
      <label>任务名称<input required maxLength={120} value={spec.title} onChange={e => update({ title: e.target.value })} /></label>
      <label>执行指令<textarea required maxLength={8000} rows={4} value={spec.prompt} onChange={e => update({ prompt: e.target.value })} /></label>
      <div className="workbench-automation__fields">
        <label>运行频率<select value={spec.kind} onChange={e => update({ kind: e.target.value as AutomationSpec['kind'] })}>
          {Object.entries(modes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        <label>执行对话<select value={spec.target} onChange={e => update({ target: e.target.value as AutomationSpec['target'] })}>
          <option value="reuse">使用同一个专用对话</option><option value="new">每次新建对话</option><option value="existing">选择已有对话</option>
        </select></label>
        {spec.target === 'existing' && <label>已有对话<select required value={spec.conversationId || ''} onChange={e => update({ conversationId: e.target.value })}>
          <option value="" disabled>选择对话</option>
          {spec.conversationId && !conversationsById.has(spec.conversationId) && <option value={spec.conversationId}>原有对话</option>}
          {conversations.map(row => <option key={row.id} value={row.id}>{row.title}</option>)}
        </select></label>}
        {spec.kind === 'every' ? <label>间隔（分钟）<input type="number" required min={1} max={10080} value={spec.minutes ?? ''}
          onChange={e => update({ minutes: e.target.value ? e.target.valueAsNumber : undefined })} /></label> :
          <label>时区<input required maxLength={80} placeholder="Asia/Shanghai" value={spec.timeZone || ''} onChange={e => update({ timeZone: e.target.value })} /></label>}
        {spec.kind === 'at' && <label>日期<input required type="date" value={spec.date || ''} onChange={e => update({ date: e.target.value })} /></label>}
        {['at', 'daily', 'weekly'].includes(spec.kind) && <label>时间<input required type="time" step={1} value={spec.time || ''} onChange={e => update({ time: e.target.value })} /></label>}
        {spec.kind === 'cron' && <label>Cron 表达式<input required maxLength={200} value={spec.expression || ''} placeholder="0 17 * * 5" onChange={e => update({ expression: e.target.value })} /></label>}
      </div>
      {spec.kind === 'weekly' && <div className="workbench-automation__actions" role="group" aria-label="每周运行日">
        {days.map((day, index) => { const value = index + 1; const selected = spec.weekdays?.includes(value) ?? false;
          return <button type="button" className="workbench-control workbench-control--outlined" aria-pressed={selected} key={day}
            onClick={() => update({ weekdays: selected ? spec.weekdays?.filter(row => row !== value) : [...spec.weekdays ?? [], value].sort() })}>周{day}</button>;
        })}
      </div>}
      <div className="workbench-automation__actions"><button type="button" className="workbench-control" disabled={busy} onClick={() => setEditor(undefined)}>取消</button>
        <button className="workbench-control workbench-control--primary" disabled={busy || (spec.kind === 'weekly' && !spec.weekdays?.length)}>{editor.task ? '保存更改' : '保存并开启'}</button></div>
    </form>}
    <div className="workbench-automation__tasks">
      {!loading && !catalog.tasks.length && !editor && <p>还没有自动化任务。</p>}
      {catalog.tasks.map(task => <article key={task.id} className="workbench-automation__row">
        <div><h3>{task.spec.title}</h3><p>{taskStatus[task.status]} · {describeAutomation(task.spec)}{task.nextAt && ` · 下次 ${formatDateTime(task.nextAt)}`}</p></div>
        <div className="workbench-automation__actions">
          {task.nextAt && <button type="button" className="workbench-control" onClick={() => openCalendar(task.nextAt!)}>日程中查看</button>}
          <button type="button" className="workbench-control" disabled={busy} onClick={() => action(task, 'run')}>立即运行</button>
          <button type="button" className="workbench-control" disabled={busy} onClick={() => setEditor({ task, spec: { ...initialSpec(), ...task.spec } })}>编辑</button>
          {task.status !== 'ended' && <button type="button" className="workbench-control" disabled={busy} onClick={() => action(task, task.status === 'enabled' ? 'pause' : 'resume')}>{task.status === 'enabled' ? '暂停' : '恢复'}</button>}
          <button type="button" className="workbench-control" disabled={busy} onClick={() => action(task, 'remove')}>删除</button>
        </div>
      </article>)}
    </div>
    {catalog.runs.length > 0 && <div className="workbench-automation__history"><h3>运行记录</h3>
      {catalog.runs.map(entry => <div key={entry.id} className="workbench-automation__row">
        <div><h4>{entry.title}</h4><p>{runStatus[entry.status]} · {formatDateTime(entry.scheduledAt)}</p></div>
        {entry.startedAt && entry.status !== 'queued' && <button type="button" className="workbench-control" onClick={() => openConversation(entry.conversationId)}>查看对话</button>}
      </div>)}
    </div>}
  </section>;
}
