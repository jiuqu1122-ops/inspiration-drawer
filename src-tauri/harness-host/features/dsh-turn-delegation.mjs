import { mkdtemp, rm } from 'node:fs/promises';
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
  const { port, check, maxChildRounds, maxChildBytes } = options;
  await ctx.plugin(FsLocal, { cwd: stateDirectory });
  await ctx.plugin(WorkingDirectory, { defaultDirectory: stateDirectory });
  await ctx.plugin(JsonlPersistence, { root: join(stateDirectory, 'sessions'), compression: 'none' });
  await ctx.plugin(SessionQuery, { path: ':memory:', openAt: 'never' });
  await ctx.plugin(Approval);
  await ctx.plugin(Subagents, { maxDepth: 1, maxActiveSubagents: 8 });
  await ctx.plugin(ForkProvider);
  await ctx.plugin(SpawnProvider);
  if (config.team) await ctx.plugin(AgentTeam, { maxTasks: 32 });
  await installTurnPresets(ctx, config.team);

  ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.origin === 'subagent') agent.ctx.tools.restrict({ allow: [] });
  });

  let root;
  let grant;
  let childRounds = 0;
  const children = new Map();
  const settled = new Set();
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
      if (config.team) await ctx.agentTeams.setEnabled(agent, true, port.signal);
    },
    async runGranted(call, signal, next) {
      check(!grant, 'Overlapping delegation grants');
      const startsChild = childTools.has(call.name);
      const args = JSON.parse(call.arguments);
      if (startsChild && childRounds >= maxChildRounds) return toolError('The delegated model request limit has been reached.');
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
        check(current.end?.stopReason === 'completed' && current.childResult !== undefined,
          'DSH did not settle the authorized child request');
        const childText = current.end.lastAssistantMessage?.filter(block => block.type === 'text').map(block => block.text);
        check(childText?.length === 1 && childText[0] === current.childResult, 'Child settlement does not match the wallet receipt');
        return {
          ...result,
          content: [...result.content, textBlock(`Child ${current.childName} completed:\n${current.childResult}`)],
        };
      } finally { grant = undefined; }
    },
    async requestChild(request) {
      const current = grant;
      const child = ctx.agents.get(request.sessionId);
      check(current?.startsChild && !current.childId && child?.session.header.parentSession === root?.id
        && request.provider === 'drawer' && request.model === root.options.model && !request.purpose
        && !request.tools?.length && childRounds < maxChildRounds, 'Unauthorized child model request');
      const { self: childName } = ctx.subagents.namesOf(child);
      const args = JSON.parse(current.arguments);
      const known = children.get(childName);
      check(childNamePattern.test(childName) && childName !== ROOT_AGENT_NAME && (current.name === 'send_message'
        ? childName === args.agent && known === child.id
        : (args.name === undefined || childName === args.name) && known === undefined), 'Child identity does not match the authorized call');
      current.childId = child.id;
      current.childName = childName;
      children.set(childName, child.id);
      childRounds++;
      const signal = AbortSignal.any([request.signal, current.signal]);
      const frame = await port.exchange({
        type: 'child_provider', round: current.round, callId: current.id, childId: child.id, childName,
      }, signal, ['child_result']);
      check(Object.keys(frame).length === 6 && frame.childId === child.id, 'Mismatched child wallet receipt');
      const { result } = frame;
      check(result && typeof result.content === 'string' && Buffer.byteLength(result.content) <= maxChildBytes
        && Array.isArray(result.toolCalls) && result.toolCalls.length === 0, 'Invalid tool-free child wallet receipt');
      current.childResult = result.content;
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
