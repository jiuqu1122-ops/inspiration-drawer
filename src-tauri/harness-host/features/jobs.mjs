import { Context } from '@deepseek-ai/cordis';
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local';
import JobController from '@deepseek-ai/dsh-api-job-controller';
import TypertRegistry from '@deepseek-ai/dsh-typert-registry';

// Human-only capability. No profile, Agent, model, tool executor, filesystem or network.
// An upstream owned JobSpec needs a live Agent. Instead, each (host directory, Drawer
// conversation) gets a PRIVATE Cordis root: an unowned job is never in a shared registry.
const sessions = new Map();
const MAX_SESSIONS = 16;
const PAGE_SIZE = 50;
const MAX_PAGES = 200;
const IDLE_MS = 60_000;
const TASK = 'session_stats';
const metrics = ['messages', 'characters', 'calls', 'completed', 'failed', 'stopped'];
const live = job => job.status === 'running' || job.status === 'stopping';
const invalid = () => new Error('无效的会话统计请求');
const missing = () => new Error('本会话中找不到此任务');

function fields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !allowed.includes(key))) throw invalid();
}

function validate(request) {
  const base = ['id', 'conversationId', 'operation']; // id is the native transport correlation id.
  switch (request?.operation) {
    case 'work_job_start':
      fields(request, [...base, 'task']);
      if (request.task !== TASK) throw invalid();
      break;
    case 'work_job_page': {
      if (Object.hasOwn(request, 'issue')) {
        fields(request, [...base, 'jobId', 'issue']);
        if (request.issue !== 'history_unavailable') throw invalid();
        break;
      }
      fields(request, [...base, 'jobId', 'page', 'hasMore', 'counts']);
      const c = request.counts;
      fields(c, metrics);
      if (!Number.isInteger(request.page) || request.page < 1 || request.page > MAX_PAGES
        || typeof request.hasMore !== 'boolean'
        || metrics.some(key => !Object.hasOwn(c, key) || !Number.isInteger(c[key]) || c[key] < 0 || c[key] > 0x7fffffff)
        || c.messages > PAGE_SIZE || (request.hasMore && c.messages !== PAGE_SIZE)
        || (!c.messages && (c.characters || c.calls)) || c.completed + c.failed + c.stopped > c.calls) throw invalid();
      break;
    }
    case 'work_job_status':
    case 'work_job_cancel': fields(request, [...base, 'jobId']); break;
    default: throw invalid();
  }
  const id = request.conversationId;
  if (typeof id !== 'string' || !id.trim() || Buffer.byteLength(id) > 160 || /[\u0000-\u001f\u007f]/u.test(id)) throw invalid();
  if ((request.operation !== 'work_job_start' && request.operation !== 'work_job_status') || Object.hasOwn(request, 'jobId')) {
    if (typeof request.jobId !== 'string' || !request.jobId.length || request.jobId.length > 160) throw invalid();
  }
}

async function mount(ctx) {
  await ctx.plugin(LocalJobRegistry, { maxConcurrentJobsPerOwner: 1, retainBytes: 2048, settledRetainBytes: 2048 });
  await ctx.plugin(TypertRegistry);
  await ctx.plugin(JobController, {});
  ctx.jobs.attachController('drawer-manual-session-stats');
}

function slotFor(key, create) {
  let slot = sessions.get(key);
  if (slot) {
    sessions.delete(key);
  } else {
    if (!create) return;
    if (sessions.size >= MAX_SESSIONS) {
      // Only evict an idle terminal registry; never drop a live job or an in-flight IPC receipt.
      const oldest = [...sessions].find(([, entry]) => !entry.pending && !entry.ctx.jobs.list().some(live));
      if (!oldest) throw new Error('进行中的会话任务太多，请稍后再试');
      sessions.delete(oldest[0]);
      void oldest[1].ctx.fiber.dispose().catch(() => {});
    }
    const ctx = new Context();
    slot = { ctx, pending: 0, tail: Promise.resolve(), input: undefined };
    slot.ready = mount(ctx).catch(async error => {
      sessions.delete(key);
      await ctx.fiber.dispose();
      throw error;
    });
  }
  sessions.set(key, slot);
  return slot;
}

// Fixed producer. The existing native history reader supplies one page of numeric counts
// at a time. Only the producer owns this input; job ids, lifecycle, output and kill belong to DSH.
function startStats(slot, conversationId) {
  const jobs = slot.ctx.jobs;
  const previous = jobs.list(conversationId)[0];
  if (previous && !live(previous)) jobs.remove(previous.id, conversationId);
  return jobs.start({
    kind: 'session-stats', label: '本会话文本与执行统计',
    run(job) {
      const { promise: done, resolve } = Promise.withResolvers();
      const totals = Object.fromEntries(metrics.map(key => [key, 0]));
      let nextPage = 1;
      let timer;
      const finish = outcome => { clearTimeout(timer); slot.input = undefined; resolve(outcome); };
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => finish({ status: 'failed', detail: '会话记录读取超时，请重新生成。' }), IDLE_MS);
        timer.unref(); // If the UI/host exits, no orphan timer holds the process open.
      };
      slot.input = request => {
        if (request.issue === 'history_unavailable') {
          finish({ status: 'failed', detail: '未能读取本会话的下一页记录。' });
          return true;
        }
        if (request.page !== nextPage) throw new Error('会话统计页不连续或已接收');
        nextPage++;
        for (const key of metrics) totals[key] += request.counts[key];
        if (!request.hasMore || request.page === MAX_PAGES) {
          // One small final record in the official ring; human status reads never consume it.
          job.append(JSON.stringify({ ...totals, limited: request.hasMore }), { channel: 'log' });
          finish({ status: 'completed' });
          return true;
        }
        job.updateProgress(`已统计 ${totals.messages} 条消息（${request.page} 页）`);
        arm();
        return false;
      };
      job.updateProgress('正在读取本机会话记录');
      arm();
      return { done, cancel: () => finish({ status: 'killed' }) };
    },
  });
}

function project(ctx, sessionId, view) {
  const { id, status, progress, startedAt, finishedAt } = view;
  const result = status === 'completed' ? JSON.parse(ctx.jobs.readAt(id, 0, sessionId).chunks[0].text) : undefined;
  return { id, status, startedAt, finishedAt, progress, detail: status === 'failed' ? view.detail : undefined, result };
}

async function operate(slot, request) {
  const { ctx } = slot;
  const { conversationId: sessionId, jobId, operation } = request;
  if (operation === 'work_job_start') {
    const id = startStats(slot, sessionId);
    return project(ctx, sessionId, ctx.jobs.get(id, sessionId));
  }
  if (operation === 'work_job_status' && jobId === undefined) {
    // Adapt the official human roster to a single local IPC snapshot. Returning closes its subscription.
    for await (const frame of ctx.jobController.list({ sessionId }, new AbortController().signal)) {
      return frame.jobs.length ? project(ctx, sessionId, frame.jobs[0]) : null;
    }
    return null;
  }
  const view = ctx.jobs.get(jobId, sessionId); // In this conversation's private registry only.
  if (operation === 'work_job_status') return project(ctx, sessionId, view);
  if (operation === 'work_job_cancel') {
    ctx.jobController.kill({ sessionId, jobId }); // Human kill, not a model tool call.
  } else {
    if (!live(view) || !slot.input) throw new Error('统计任务已结束，未接收此页');
    if (!slot.input(request)) return project(ctx, sessionId, ctx.jobs.get(jobId, sessionId));
  }
  return project(ctx, sessionId, await ctx.jobs.wait(jobId, 1000, sessionId));
}

export async function handleJobs(request, { directory }) {
  validate(request);
  if (typeof directory !== 'string' || !directory) throw invalid();
  const slot = slotFor(JSON.stringify([directory, request.conversationId]), request.operation === 'work_job_start');
  if (!slot) {
    if (request.operation === 'work_job_status' && request.jobId === undefined) return null;
    throw missing();
  }
  // Serialize only short registry commands, never the history scan. A cancel can interleave between pages.
  slot.pending++;
  const result = slot.tail.then(async () => { await slot.ready; return operate(slot, request); });
  slot.tail = result.catch(() => {});
  try { return await result; } catch (error) {
    if (error?.code === 'JOB_LIMIT_REACHED') throw new Error('本会话已有进行中的统计任务，请先查询状态或取消');
    if (error?.code === 'JOB_NOT_FOUND') throw missing();
    throw error;
  } finally { slot.pending--; }
}
