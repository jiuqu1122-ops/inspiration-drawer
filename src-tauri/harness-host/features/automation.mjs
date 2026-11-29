import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import {
  ScheduleId, createAtScheduleRecord, createEveryScheduleRecord, createDailyScheduleRecord,
  createWeeklyScheduleRecord, createCronScheduleRecord, isRecurringScheduleRecord, resolveRecurringOccurrence,
} from '@deepseek-ai/dsh-schedule';

const MAX_TASKS = 100;
const MAX_RUNS = 120;
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const uuid = /^[a-f0-9-]{36}$/;
const desktopConversation = /^chat-conversation-[\w-]{1,140}$/;
const activeRun = run => run.status === 'running' || run.status === 'queued';
const instant = now => new Date(now).toISOString();
let queue = Promise.resolve();

function ruleFor(id, spec, now) {
  const { title, prompt, kind, timeZone, time, date, minutes, weekdays, expression } = spec ?? {};
  if (typeof title !== 'string' || !title.trim() || title.length > 120 || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000) {
    throw new Error('请输入任务名称和执行指令，指令最多 8000 字。');
  }
  const localTime = typeof time === 'string' && /^\d\d:\d\d(?::\d\d)?$/.test(time) ? (time.length === 5 ? `${time}:00` : time) : '';
  const local = { time: localTime, time_zone: typeof timeZone === 'string' && timeZone.length <= 80 ? timeZone : '' };
  switch (kind) {
    case 'at': return createAtScheduleRecord(id, prompt, { ...local, date: typeof date === 'string' && date.length === 10 ? date : '' }, now, title);
    case 'every': {
      if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 10080) throw new Error('间隔须为 1 至 10080 分钟。');
      return createEveryScheduleRecord(id, prompt, minutes * 60, now, title);
    }
    case 'daily': return createDailyScheduleRecord(id, prompt, local, now, title);
    case 'weekly': return createWeeklyScheduleRecord(id, prompt, { ...local, weekdays }, now, title);
    case 'cron': return createCronScheduleRecord(id, prompt, { expression: typeof expression === 'string' && expression.length <= 200 ? expression : '', time_zone: local.time_zone }, now, title);
    default: throw new Error('请选择有效的运行频率。');
  }
}

function cleanSpec(input) {
  const { title, prompt, kind, timeZone, time, date, minutes, weekdays, expression, target, conversationId } = input ?? {};
  if (!['reuse', 'new', 'existing'].includes(target) || (target === 'existing' && !desktopConversation.test(conversationId ?? ''))) {
    throw new Error('请选择有效的桌面对话。');
  }
  if (typeof title !== 'string' || typeof prompt !== 'string') throw new Error('请输入任务名称和执行指令。');
  const spec = { title, prompt, kind, target };
  if (target === 'existing') spec.conversationId = conversationId;
  if (kind === 'every') spec.minutes = minutes;
  else spec.timeZone = timeZone;
  if (kind === 'cron') spec.expression = expression;
  else if (kind !== 'every') spec.time = time;
  if (kind === 'at') spec.date = date;
  if (kind === 'weekly') spec.weekdays = weekdays;
  return spec;
}

async function load(file) {
  let raw;
  try { raw = await readFile(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, tasks: [], runs: [] };
    throw error;
  }
  const state = JSON.parse(raw);
  if (state?.version !== 1 || !Array.isArray(state.tasks) || !Array.isArray(state.runs)) throw new Error('无法读取自动化任务记录。');
  return state;
}

const list = state => ({ tasks: state.tasks.map(({ record, ...task }) => ({ ...task, nextAt: task.status === 'enabled' ? record.scheduledAt : undefined })),
  runs: state.runs.map(({ prompt: _prompt, owner: _owner, availableAt: _availableAt, ...run }) => run) });

function addRun(state, task, scheduledAt, availableAt) {
  const id = randomUUID();
  const { target, conversationId, title, prompt } = task.spec;
  const run = { id, taskId: task.id, title, prompt, status: 'queued', scheduledAt, availableAt, createConversation: target !== 'existing',
    conversationId: target === 'existing' ? conversationId : `chat-conversation-automation-${target === 'new' ? id : task.id}` };
  state.runs.unshift(run);
  while (state.runs.length > MAX_RUNS) {
    const oldestFinished = state.runs.findLastIndex(row => terminal.has(row.status));
    if (oldestFinished < 0) break;
    state.runs.splice(oldestFinished, 1);
  }
  return run;
}

function claim(state, owner, account, now) {
  let changed = false;
  for (const run of state.runs) {
    if (run.status !== 'running') continue;
    if (run.owner === owner) return { changed, result: null };
    run.status = 'interrupted';
    run.finishedAt = instant(now);
    changed = true;
  }
  let next = state.runs.findLast(run => run.status === 'queued' && run.availableAt <= now);
  if (!next) {
    const due = state.tasks.filter(task => task.status === 'enabled' && Date.parse(task.record.scheduledAt) <= now
        && !state.runs.some(run => run.taskId === task.id && activeRun(run)))
      .sort((a, b) => a.record.scheduledAt.localeCompare(b.record.scheduledAt))[0];
    if (!due) return { changed, result: null };
    const occurrence = isRecurringScheduleRecord(due.record) ? resolveRecurringOccurrence(due.record, now) : { occurrenceAt: due.record.scheduledAt };
    if (occurrence.nextScheduledAt) due.record = { ...due.record, scheduledAt: occurrence.nextScheduledAt };
    else due.status = 'ended';
    next = addRun(state, due, occurrence.occurrenceAt, now);
  }
  next.status = 'running';
  next.owner = owner;
  next.startedAt = instant(now);
  return { changed: true, result: { id: next.id, account, title: next.title, prompt: next.prompt,
    conversationId: next.conversationId, createConversation: next.createConversation } };
}

function update(state, request, now) {
  const { operation, taskId, revision, action, owner, runId } = request;
  if (operation === 'automation_list') return { changed: false, result: list(state) };
  if (operation === 'automation_claim' || operation === 'automation_finish') {
    if (!uuid.test(owner ?? '')) throw new Error('无效的自动化运行标识。');
    if (operation === 'automation_claim') return claim(state, owner, request.account, now);
    const run = state.runs.find(row => row.id === runId && row.owner === owner && row.status === 'running');
    if (!run) return { changed: false, result: null };
    if (action === 'busy') {
      run.status = 'queued';
      run.availableAt = now + 15000;
    } else {
      if (!terminal.has(action)) throw new Error('无效的自动化运行结果。');
      run.status = action;
      run.finishedAt = instant(now);
    }
    return { changed: true, result: null };
  }
  const task = state.tasks.find(row => row.id === taskId);
  if (taskId && (!task || task.revision !== revision)) throw new Error('任务已经更改，请刷新后重试。');
  if (operation === 'automation_save') {
    if (state.tasks.length >= MAX_TASKS && !task) throw new Error('自动化任务已达上限。');
    if (task && state.runs.some(run => run.taskId === task.id && activeRun(run))) throw new Error('任务正在排队或执行，请先等待结束。');
    const id = task?.id ?? randomUUID();
    const spec = cleanSpec(request.spec);
    const timingFields = ['kind', 'timeZone', 'time', 'date', 'minutes', 'weekdays', 'expression'];
    const sameTiming = task && timingFields.every(field => JSON.stringify(task.spec[field]) === JSON.stringify(spec[field]));
    const record = sameTiming ? { ...task.record, title: spec.title.trim(), prompt: spec.prompt.trim() } : ruleFor(ScheduleId(id), spec, now);
    if (sameTiming && (!record.title || record.title.length > 120 || !record.prompt || record.prompt.length > 8000)) throw new Error('任务名称或指令无效。');
    const saved = { id, spec: { ...spec, title: record.title, prompt: record.prompt }, record,
      status: task?.status === 'paused' ? 'paused' : sameTiming ? task.status : 'enabled', revision: randomUUID() };
    state.tasks = [...state.tasks.filter(row => row.id !== id), saved];
    return { changed: true, result: { id, status: saved.status, nextAt: saved.status === 'enabled' ? record.scheduledAt : undefined } };
  }
  if (operation !== 'automation_action' || !task) throw new Error('无效的自动化任务操作。');
  if (action === 'run') {
    if (state.runs.some(run => run.taskId === task.id && activeRun(run))) throw new Error('该任务已经排队或正在运行。');
    addRun(state, task, instant(now), now);
  } else if (action === 'resume' && task.status === 'paused') {
    if (Date.parse(task.record.scheduledAt) <= now) {
      if (!isRecurringScheduleRecord(task.record)) throw new Error('设定时间已过，请编辑任务后再开启。');
      const { nextScheduledAt } = resolveRecurringOccurrence(task.record, now);
      if (!nextScheduledAt) throw new Error('找不到下一次运行时间。');
      task.record = { ...task.record, scheduledAt: nextScheduledAt };
    }
    task.status = 'enabled';
  } else if (action === 'pause' || action === 'remove') {
    if (state.runs.some(run => run.taskId === task.id && run.status === 'running')) throw new Error('任务正在执行，请先在对话中停止或等待结束。');
    for (const run of state.runs.filter(run => run.taskId === task.id && run.status === 'queued')) {
      run.status = 'cancelled';
      run.finishedAt = instant(now);
    }
    if (action === 'remove') state.tasks = state.tasks.filter(row => row.id !== task.id);
    else if (task.status === 'enabled') task.status = 'paused';
  } else throw new Error('无效的自动化任务操作。');
  task.revision = randomUUID();
  return { changed: true, result: list(state) };
}

export function handleAutomation(request, { directory, now = Date.now }) {
  if (!/^[a-f0-9]{64}$/.test(request.account ?? '')) throw new Error('请先登录钱包。');
  const run = queue.then(async () => {
    const file = join(directory, `${request.account}.json`);
    const state = await load(file);
    const { changed, result } = update(state, request, now());
    if (changed) {
      await mkdir(directory, { recursive: true });
      await writeFileAtomic(file, JSON.stringify(state), { mode: 0o600 });
    }
    return result;
  });
  queue = run.catch(() => {});
  return run;
}
