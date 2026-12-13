import { mkdtemp, rm } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import FsLocal from '@deepseek-ai/dsh-fs-local';
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionQuery from '@deepseek-ai/dsh-session-query-sqlite';
import Approval from '@deepseek-ai/dsh-user-approval';
import WorkingDirectory from '@deepseek-ai/dsh-working-directory';
import Subagents, { ROOT_AGENT_NAME } from '@deepseek-ai/dsh-subagent';
import * as ForkProvider from '@deepseek-ai/dsh-subagent-fork-in-process';
import * as SpawnProvider from '@deepseek-ai/dsh-subagent-spawn-in-process';
import AgentTeam from '@deepseek-ai/dsh-agent-team';
import { installTurnPresets, mountRootPreset } from './dsh-turn-presets.mjs';

const childTools = new Set(['subagent', 'fork_subagent', 'send_message']);
const controlTools = new Set([...childTools, 'list_agents', 'interrupt_agent']);
const teamTools = new Set(['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']);
const childNamePattern = /^[a-z][a-z0-9-]{0,31}$/u;
const textBlock = text => ({ type: 'text', text });
const toolError = message => ({ isError: true, error: { message }, content: [textBlock(message)] });

export async function installTurnDelegation(ctx, config, stateDirectory, options) {
  const { port, check, maxChildBytes } = options;
  const workingDirectory = options.workingDirectory ?? stateDirectory;
  await ctx.plugin(FsLocal, { cwd: workingDirectory });
  await ctx.plugin(WorkingDirectory, { defaultDirectory: workingDirectory });
  if (!options.persistenceMounted) await ctx.plugin(JsonlPersistence, { root: join(stateDirectory, 'sessions'), compression: 'none' });
  await ctx.plugin(SessionQuery, { path: ':memory:', openAt: 'never' });
  await ctx.plugin(Approval);
  await ctx.plugin(Subagents, { maxDepth: 1, maxActiveSubagents: 8 });
  await ctx.plugin(ForkProvider);
  await ctx.plugin(SpawnProvider);
  if (config.team) await ctx.plugin(AgentTeam, { maxTasks: 32 });
  await installTurnPresets(ctx, config.team);

  ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.origin !== 'subagent') return;
    const workspace = config.workspace;
    agent.ctx.tools.restrict({ allow: [] }); // Inherited tools only. Register the local capability below.
    if (!workspace) return;
    // The SDK schedules and commits these child tool steps. They consume
    // one-use results from the native wallet receipt, never read local paths
    // or expose parent tools, approvals or another delegation surface.
    agent.ctx.tools.register({
      name: workspace.name,
      description: workspace.description,
      parameters: { type: 'object' },
      output: { schema: { type: 'string' }, render: (_args, text) => [textBlock(text)] },
      execute: async (args, exec) => {
        const entry = grant?.pending?.shift();
        check(grant?.childId === agent.id && exec.agent?.id === agent.id && entry
          && isDeepStrictEqual(args, JSON.parse(entry.call.arguments)), 'Unauthorized child workspace tool');
        return entry.text;
      },
    });
  });

  let root;
  let grant;
  let childRequests = 0;
  let draining;
  const children = new Map();
  const settled = new Set();
  const drain = () => draining ??= root ? ctx.subagents.drainDescendants([root]) : Promise.resolve();
  ctx.on('subagent/end', info => {
    if (info.parentSessionId !== root?.id || info.id !== grant?.childId) return;
    grant.end = info;
    settled.add(info.id);
  });

  return {
    isLocal: name => controlTools.has(name) || (config.team && teamTools.has(name)),
    allowsNotice: message => message.source?.kind === 'subagent-settled' && settled.has(message.source.senderSessionId),
    setup: scope => mountRootPreset(ctx, scope),
    async bindRoot(agent) {
      root = agent;
      // alpha.4 owns durable names and cold-resume routing in the parent catalog.
      // Observing it does not load a child, prompt a model or replay an old run.
      const rows = await ctx.subagents.listDescendants(agent.id, port.signal);
      check(rows.length <= 64, 'Stored child catalog exceeds the native recovery budget');
      for (const row of rows) {
        check(row.kind === 'child' && row.mode === 'continuable' && row.depth === 1 && row.parentId === agent.id
          && childNamePattern.test(row.path) && row.path !== ROOT_AGENT_NAME && !children.has(row.path)
          && ![...children.values()].includes(row.id), 'Stored child catalog is corrupt, unavailable or exceeds the approved depth');
        children.set(row.path, row.id);
        // This only recognizes historical official notification attribution;
        // inactive catalog rows are never reported as successful completions.
        settled.add(row.id);
      }
      if (config.team) await ctx.agentTeams.setEnabled(agent, true, port.signal);
    },
    drain,
    async runGranted(call, signal, next) {
      check(!grant, 'Overlapping delegation grants');
      const startsChild = childTools.has(call.name);
      const args = JSON.parse(call.arguments);
      if (call.name === 'send_message' && !children.has(args.agent)) return toolError('Choose an existing child from list_agents.');
      if (startsChild) {
        const prompt = call.name === 'send_message' ? args.message : args.prompt;
        if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > maxChildBytes) {
          return toolError('The delegated task text is empty or exceeds the size limit.');
        }
      }

      const current = { ...call, signal, startsChild };
      grant = current;
      try {
        const result = await next();
        if (startsChild) await ctx.subagents.waitForTreeWork(root);
        signal.throwIfAborted();
        if (!startsChild || result.isError) return result;
        if (current.rejection) return toolError(current.rejection);
        check(current.end?.stopReason === 'completed' && current.childResult !== undefined,
          'DSH did not settle the authorized child request');
        const childText = current.end.lastAssistantMessage?.filter(block => block.type === 'text').map(block => block.text);
        check(childText?.length === 1 && childText[0] === current.childResult, 'Child settlement does not match the wallet receipt');
        return {
          ...result,
          content: [...result.content, textBlock(`Child ${current.childName} completed:\n${current.childResult}`),
            ...(current.drafts ? [textBlock(`Isolated draft proposals (not written):\n${JSON.stringify(current.drafts)}`)] : [])],
        };
      } catch (error) {
        // Stop admission and await every already admitted child before the
        // parent tears down its wallet adapter. No replacement model is started.
        if (current.childId) await drain().catch(() => {});
        throw error;
      } finally { grant = undefined; }
    },
    async requestChild(request) {
      const current = grant;
      const child = ctx.agents.get(request.sessionId);
      const follow = current?.childId !== undefined;
      check(current?.startsChild && (!follow || (current.childId === child?.id && current.pending?.length === 0 && current.childResult === undefined))
        && child?.session.header.parentSession === root?.id
        && request.provider === 'drawer' && request.model === root.options.model && !request.purpose
        && (!request.tools?.length || (request.tools.length === 1 && config.workspace && request.tools[0].name === config.workspace.name)),
      'Unauthorized child model request');
      const { self: childName } = ctx.subagents.namesOf(child);
      const args = JSON.parse(current.arguments);
      const known = children.get(childName);
      check(childNamePattern.test(childName) && childName !== ROOT_AGENT_NAME && (follow
        ? current.childName === childName && known === child.id
        : current.name === 'send_message'
        ? childName === args.agent && known === child.id
        : (args.name === undefined || childName === args.name) && known === undefined), 'Child identity does not match the authorized call');
      check(childRequests < 32, 'The native run child-model request budget is exhausted');
      check(children.has(childName) || children.size < 64, 'The persistent child catalog budget is exhausted');
      ++childRequests;
      current.childId = child.id;
      current.childName = childName;
      children.set(childName, child.id);
      // Persist descriptor/name publication and the child's accepted message
      // before its first billable native handoff. Native persists its authority
      // snapshot separately and will never reconstruct history from model text.
      await ctx.sessions.flush(root.session);
      await ctx.sessions.flush(child.session);
      const signal = AbortSignal.any([request.signal, current.signal]);
      const frame = await port.exchange({
        type: 'child_provider', round: current.round, callId: current.id, childId: child.id, childName,
      }, signal, ['child_result']);
      check(Object.keys(frame).every(key => ['type','requestId','round','callId','childId','result','toolReceipts','drafts','rejection'].includes(key))
        && frame.childId === child.id, 'Mismatched child wallet receipt');
      const { result } = frame;
      if (frame.rejection !== undefined) {
        const rejection = frame.rejection;
        check(rejection?.source === 'dsh-native' && rejection.toolsNotDispatched === true
          && rejection.code === 'MODEL_RESULT_REJECTED' && typeof rejection.message === 'string' && rejection.message.trim()
          && Buffer.byteLength(rejection.message) <= 4000 && result && typeof result.requestId === 'string'
          && frame.drafts === undefined && frame.toolReceipts === undefined, 'Invalid native child rejection');
        current.rejection = rejection.message;
        return { rejectedResult: result, failure: { code: rejection.code, message: rejection.message } };
      }
      check(result && typeof result.content === 'string' && Buffer.byteLength(result.content) <= maxChildBytes
        && Array.isArray(result.toolCalls) && result.toolCalls.length <= 16, 'Invalid tool-free child wallet receipt');
      if (result.toolCalls.length) {
        check(config.workspace && request.tools?.length === 1 && frame.drafts === undefined
          && Array.isArray(frame.toolReceipts) && frame.toolReceipts.length === result.toolCalls.length
          && result.toolCalls.every((call, i) => call.name === config.workspace.name && typeof call.id === 'string'
            && typeof call.arguments === 'string' && frame.toolReceipts[i]?.id === call.id && typeof frame.toolReceipts[i].text === 'string'),
        'Invalid tool-free child wallet receipt or missing child workspace receipt');
        current.pending = result.toolCalls.map((call, i) => ({ call, text: frame.toolReceipts[i].text }));
      } else {
        check(frame.toolReceipts === undefined && (frame.drafts === undefined || (config.workspace && follow)), 'Unexpected child workspace result');
        current.childResult = result.content;
        current.drafts = frame.drafts;
      }
      return result;
    },
  };
}

export function createDelegationStateDirectory(root = tmpdir()) {
  if (!isAbsolute(root)) throw new Error('Delegation state root must be absolute');
  return mkdtemp(join(root, 'drawer-dsh-turn-'));
}

export function removeDelegationStateDirectory(directory) {
  return rm(directory, { recursive: true, force: true, maxRetries: 2 });
}
