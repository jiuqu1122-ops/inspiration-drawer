import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import SessionStore from '@deepseek-ai/dsh-session-store';
import PersistedSessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import { SessionCommandController } from './session-commands.mjs';

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = frame => process.stdout.write(`${JSON.stringify(frame)}\n`);
const ctx = new Context();
const provider = Promise.withResolvers();
// A cancelled or closed transport may settle before the adapter starts.
void provider.promise.catch(() => {});
let controller;
let request;
let agent;
let completedResult;
let providerDispatched = false;
let cancelled = false;
const rejectTransport = () => provider.reject(new Error('Model transport closed'));

class DrawerModelAdapter extends LlmAdapter {
  async *stream({ signal }) {
    signal?.throwIfAborted();
    if (providerDispatched) throw new Error('Only one priced provider handoff is allowed per request');
    providerDispatched = true;
    const onAbort = () => provider.reject(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      send({ type: 'provider', requestId: request.requestId });
      const result = await provider.promise;
      if (result.content) {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: result.content };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: result.content } };
      }
      // Return provider tool calls to the Drawer product workflows with their original metadata.
      completedResult = result;
      yield { type: 'finish', reason: { kind: 'stop' } };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

async function run(frame) {
  request = frame;
  const system = frame.messages.filter(message => message.role === 'system' && typeof message.content === 'string')
    .map(message => message.content).join('\n\n');
  const user = frame.messages.findLast(message => message.role === 'user');
  const text = typeof user?.content === 'string' ? user.content : Array.isArray(user?.content)
    ? user.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
    : '';
  await ctx.plugin(LlmRuntime);
  await ctx.plugin(SessionStore);
  await ctx.plugin(PersistedSessionData);
  await ctx.plugin(SessionProjection);
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: system });
  await ctx.plugin(ToolRuntime);
  await ctx.plugin(NativeToolRegistry);
  await ctx.plugin(AgentRegistry);
  await ctx.plugin(AgentLoop, { agents: [] });
  const registered = new Set();
  for (const { function: tool } of frame.tools) {
    if (!tool?.name || registered.has(tool.name)) continue;
    ctx.tools.register({
      name: tool.name,
      description: tool.description || '',
      parameters: tool.parameters || { type: 'object' },
      output: { schema: { type: 'object' }, render: () => [] },
      async execute() { throw new Error('Tool execution is owned by Inspiration Drawer'); },
    });
    registered.add(tool.name);
  }
  ctx.llm.registerAdapter(['drawer'], new DrawerModelAdapter());
  controller = new SessionCommandController(ctx, null, process.cwd());
  const sessionId = createHash('sha256').update(frame.sessionId).digest('hex');
  const handle = await ctx.agents.create({ sessionId, agentOptions: { provider: 'drawer', model: frame.model || 'default' } });
  agent = handle.agent;
  if (cancelled) return;
  const idle = Promise.withResolvers();
  const dispose = ctx.on('agent/status', event => {
    if (event.agent === agent && event.status === 'idle') idle.resolve();
  });
  try {
    agent.followup(createUserMessage({ content: [{ type: 'text', text: text || '继续处理当前会话。' }], source: { kind: 'user' } }));
    await idle.promise;
  } finally {
    dispose();
  }
}

input.on('line', line => {
  let frame;
  try { frame = JSON.parse(line); } catch { rejectTransport(); return; }
  if (!request && frame.type === 'start') {
    void run(frame).then(() => send({ type: 'done', requestId: request.requestId, cancelled, result: completedResult }), error => {
      send({ type: 'error', requestId: request.requestId, error: String(error) });
    }).finally(async () => {
      input.close();
      await ctx.fiber.dispose();
      process.stdin.pause();
    });
    return;
  }
  if (frame.requestId !== request?.requestId) return;
  if (frame.type === 'result') {
    if (frame.error) provider.reject(new Error('Model response failed'));
    else provider.resolve(frame.result);
  } else if (frame.type === 'cancel') {
    cancelled = true;
    if (agent) controller.cancel({ sessionId: agent.session.id });
  }
});
input.on('close', rejectTransport);
