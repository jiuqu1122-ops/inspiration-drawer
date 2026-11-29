import { invoke } from '@tauri-apps/api/core';
import { parseChatToolResult, type ChatToolCall } from '../model/chatTypes';

export const PROJECT_PLUGIN_REVIEW = 'project_plugin_review';
export const isProjectPluginReview = (call: ChatToolCall) => call.toolName === 'finish_task' && call.status === 'error'
  && (parseChatToolResult(call.resultJson) as { kind?: string } | null)?.kind === PROJECT_PLUGIN_REVIEW;

export function projectCommandReceipt(call: ChatToolCall, round: number) {
  if (call.toolName !== 'local_project' || !['completed', 'error'].includes(call.status)) return;
  const args = parseChatToolResult(call.argumentsJson) as { operation?: string; path?: string; command?: string } | null;
  if (args?.operation !== 'run') return;
  const receipt = parseChatToolResult(call.resultJson) as {
    exitCode?: number; timedOut?: boolean; stdout?: string; stderr?: string; error?: string;
  } | null;
  if (typeof receipt?.exitCode !== 'number' && receipt?.timedOut !== true) return;
  const text = (value: unknown, limit: number) => typeof value === 'string' ? value.slice(0, limit) : undefined;
  return { tool: call.toolName, callId: call.id, round, command: text(args.command, 512), directory: text(args.path, 256),
    exitCode: receipt?.exitCode, timedOut: receipt?.timedOut === true,
    stdout: text(receipt?.stdout, 1400), stderr: text(receipt?.stderr, 1400) };
}

type CommandReceipt = NonNullable<ReturnType<typeof projectCommandReceipt>>;
type PluginFeedback = { plugin: string; status: 'checked' | 'timed-out' | 'unavailable'; feedback?: string; needsReview?: true };

export function createProjectPluginEvents({ conversationId, requestId, workspace, signal, observe, review }: {
  conversationId: string; requestId: string; workspace: string; signal: AbortSignal; observe: boolean; review: boolean;
}) {
  const commands: CommandReceipt[] = [];
  let lastReview: { count: number; checks: PluginFeedback[] } | undefined;
  async function dispatch(phase: 'observe' | 'review', receipts: CommandReceipt[]): Promise<PluginFeedback[]> {
    if (signal.aborted) return [];
    const result = await invoke<PluginFeedback[]>('desktop_harness_capability', {
      conversationId, request: { operation: 'plugin_project_event', requestId, workspace, phase, receipts },
    }).catch(() => [{ plugin: '项目插件', status: 'unavailable' as const }]);
    return !signal.aborted && Array.isArray(result) ? result : [];
  }
  return {
    async observe(call: ChatToolCall, round: number) {
      const receipt = projectCommandReceipt(call, round);
      if (!receipt || signal.aborted) return [];
      commands.push(receipt);
      return observe ? dispatch('observe', [receipt]) : [];
    },
    async review() {
      if (!review || !commands.length || signal.aborted) return { count: 0, checks: [] as PluginFeedback[] };
      if (lastReview?.count === commands.length) return lastReview;
      lastReview = { count: commands.length, checks: await dispatch('review', commands.slice(-4)) };
      return lastReview;
    },
  };
}
