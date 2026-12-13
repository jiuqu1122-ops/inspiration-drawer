// Blocking questions only. No profile plugins, agents, model adapter, inbox, or approval service.
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Context } from '@deepseek-ai/cordis';
import Projection from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools, { projectToolSchema } from '@deepseek-ai/dsh-tools';
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import UserQuestions from '@deepseek-ai/dsh-user-questions';
import * as AskUser from '@deepseek-ai/dsh-tool-ask-user';
import { z } from 'zod';

const version = '0.2.3-alpha.4';
const toolName = 'ask_user_question';
const lifetime = 5 * 60_000;
const live = new Map(); // At most one prompt per native conversation; never persisted or restored.
const bySignal = new WeakMap();
let runtime;

async function start() {
  const require = createRequire(import.meta.url);
  for (const name of ['cordis', 'dsh-session-projection', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-registry-native', 'dsh-user-questions', 'dsh-tool-ask-user']) {
    if (require(`@deepseek-ai/${name}/package.json`).version !== (name === 'cordis' ? '4.2.0-alpha.3' : version)) {
      throw new Error('澄清工具与锁定的 Harness 版本不一致');
    }
  }
  const ctx = new Context();
  try {
    await ctx.plugin(Projection);
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false });
    await ctx.plugin(Tools);
    await ctx.plugin(NativeRegistry);
    await ctx.plugin(UserQuestions);
    await ctx.plugin(AskUser, { mode: 'legacy' }); // No timeout-to-continued / late agent.steer().
    ctx.on('user-questions/request', (request, next) => {
      const slot = bySignal.get(request.signal);
      if (!slot || slot.displayed || request.agent || request.wait || request.questions.some(q => q.intent)) return next();
      request.signal.throwIfAborted();
      slot.displayed = request.questions;
      slot.ready.resolve({ interactionId: slot.token, questions: structuredClone(request.questions), expiresAt: slot.expiresAt });
      return slot.reply.promise;
    });
    const tool = ctx.tools.get(toolName);
    if (!tool) throw new Error('官方澄清工具未注册');
    const schema = projectToolSchema(tool, true);
    return { tool, schema };
  } catch (error) { await ctx.fiber.dispose(); throw error; }
}

const text = max => z.string().min(1).max(max).refine(s => Boolean(s.trim()));
const unique = list => new Set(list).size === list.length;
const identity = text(160).refine(s => !/[\u0000-\u001f\u007f]/u.test(s));
const args = z.strictObject({ questions: z.array(z.strictObject({
  id: text(80), question: text(600), header: text(80).optional(), multi_select: z.boolean().optional(),
  options: z.array(z.strictObject({ label: text(120), description: text(300).optional() })).max(8)
    .refine(items => unique(items.map(o => o.label))).optional(),
})).min(1).max(4).refine(items => unique(items.map(q => q.id))) });
const answerBatch = z.array(z.strictObject({ id: text(80), selected: z.array(text(120)).max(8), custom: text(1000).optional() })).min(1).max(4);
const base = { conversationId: identity, id: z.string().optional() }; // id belongs to the stdio transport.
const owner = { ...base, callId: identity, messageId: identity };
const ticket = { ...owner, interactionId: z.uuid() };
const frames = z.discriminatedUnion('operation', [
  z.strictObject({ ...base, operation: z.literal('interaction_schema') }),
  z.strictObject({ ...owner, operation: z.literal('interaction_open'), args }),
  z.strictObject({ ...ticket, operation: z.literal('interaction_answer'), answers: answerBatch }),
  z.strictObject({ ...ticket, operation: z.literal('interaction_cancel') }),
]);

function checkAnswers(questions, answers) {
  const items = new Map(answers.map(a => [a.id, a]));
  if (items.size !== answers.length || answers.length !== questions.length) throw new Error('回答必须与本批题目一一对应');
  return questions.map(q => {
    const a = items.get(q.id);
    if (!a || !unique(a.selected) || a.selected.some(label => !q.options?.some(o => o.label === label))
      || (!q.multiSelect && a.selected.length + Number(a.custom !== undefined) > 1)
      || (!a.selected.length && !a.custom)) throw new Error('请为每道题选择有效选项或填写回答');
    return a;
  });
}

function close(slot) {
  if (live.get(slot.key) !== slot) return;
  live.delete(slot.key); // Consume before any asynchronous settlement.
  slot.controller.abort();
  slot.reply.reject(new Error('澄清已取消或过期'));
}

async function open(key, frame, hostSignal) {
  const { tool } = await (runtime ??= start());
  hostSignal?.throwIfAborted();
  if (live.has(key) || live.size >= 16) throw new Error('已存在待回答的澄清题或已达到上限');
  const slot = { key, callId: frame.callId, messageId: frame.messageId, token: randomUUID(), controller: new AbortController(),
    expiresAt: Date.now() + lifetime, ready: Promise.withResolvers(), reply: Promise.withResolvers() };
  const signal = slot.controller.signal;
  live.set(key, slot);
  bySignal.set(signal, slot);
  const abandon = () => close(slot);
  hostSignal?.addEventListener('abort', abandon, { once: true });
  const expiry = setTimeout(abandon, lifetime).unref();
  // The only human-duration wait lives inside the official tool, never in an IPC request.
  void slot.reply.promise.catch(() => {}); // Cancellation may precede waterfall dispatch.
  slot.done = Promise.resolve().then(() => tool.execute(frame.args, { signal })).finally(() => {
    clearTimeout(expiry);
    hostSignal?.removeEventListener('abort', abandon);
    bySignal.delete(signal);
    if (live.get(key) === slot) live.delete(key);
  });
  void slot.done.then(() => slot.ready.reject(new Error('未收到官方澄清题')), slot.ready.reject);
  return slot.ready.promise;
}

export async function handleInteraction(request, { directory, signal }) {
  signal?.throwIfAborted();
  const parsed = frames.safeParse(request);
  if (!parsed.success || !directory) throw new Error('无效的澄清请求');
  const f = parsed.data;
  if (f.operation === 'interaction_schema') return structuredClone((await (runtime ??= start())).schema);
  const key = JSON.stringify([directory, f.conversationId]);
  if (f.operation === 'interaction_open') return open(key, f, signal);
  const slot = live.get(key);
  if (!slot || !slot.displayed || slot.token !== f.interactionId || slot.callId !== f.callId || slot.messageId !== f.messageId) {
    throw new Error('澄清题不属于当前调用或已失效');
  }
  if (Date.now() >= slot.expiresAt) { close(slot); throw new Error('澄清题已过期'); }
  if (f.operation === 'interaction_cancel') {
    close(slot);
    await slot.done.catch(() => {});
    return { cancelled: true };
  }
  const answers = checkAnswers(slot.displayed, f.answers);
  live.delete(key);
  slot.reply.resolve({ answers });
  return slot.done; // Return the official tool's result, not the renderer's RPC payload.
}
