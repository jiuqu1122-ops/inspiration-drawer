import { invoke } from '@tauri-apps/api/core';
import { parseChatToolResult, type ChatMessage } from '../model/chatTypes';
import type { WorkspacePermission, WorkspacePreferences } from './chatWorkspace';
import { chatLookupDelay, waitForChatLookup } from './chatLookup';

// An opt-in binding for the desktop projection only. DSH owns interruption detection
// and the continuation text. Never persist a provider payload or a tool command here.
export type ResumeBinding = {
  runId: string;
  userId: string;
  assistantId: string;
  accountId: string;
  profile: 'canvas' | 'chat';
  canvasId?: string;
  model: string;
  permission: WorkspacePermission;
  approval: 'ask' | 'auto';
  preferences: WorkspacePreferences;
  projectRevision: string;
  interrupted?: boolean;
  ask: boolean;
};
export type ChatResume = ResumeBinding & { continuation: string };
type Candidate = Pick<ChatResume, 'runId' | 'accountId' | 'continuation' | 'ask'> & { startedAt: number };
type CompletedReply = Pick<ChatResume, 'runId' | 'accountId'> & { completedText: string };
type PendingReply = Pick<ChatResume, 'runId' | 'accountId'> & { pending: true; retryAfterMs?: number };
const key = (id: string) => 'drawer_chat_resume_v1:' + id;

export function sameResumePreferences(binding: ResumeBinding, current: WorkspacePreferences) {
  const { mode, goal, planning } = binding.preferences;
  return current.mode === mode && current.goal === goal && current.planning === planning;
}

export function readResumeBinding(id: string, runId?: string): ResumeBinding | undefined {
  if (!runId) return;
  try {
    const value = JSON.parse(localStorage.getItem(key(id)) || 'null');
    if (value?.runId === runId && value.userId && value.assistantId && value.accountId && value.projectRevision && typeof value.ask === 'boolean'
      && value.preferences && (value.profile === 'chat' || value.profile === 'canvas' && value.canvasId)) return value;
  } catch { /* A damaged or missing binding never authorizes a new request. */ }
}

export function saveResumeBinding(id: string, binding: ResumeBinding) {
  try { localStorage.setItem(key(id), JSON.stringify(binding)); }
  catch { /* Storage failures must not break an interactive turn. */ }
}

export function clearResumeBinding(id: string, runId?: string) {
  if (!readResumeBinding(id, runId)) return;
  try { localStorage.removeItem(key(id)); } catch { /* Native cancellation still applies. */ }
}

export function settledChatReceipts(message: ChatMessage) {
  return message.toolCalls.every(call => {
    if (call.status !== 'completed') return false;
    const receipt = parseChatToolResult(call.resultJson) as Record<string, unknown> | null;
    return receipt?.outcomeUnknown !== true && receipt?.code !== 'NATIVE_EXECUTION_OUTCOME_UNKNOWN';
  });
}

// Called only for an inactive tail before SQLite streaming state is normalized.
// A confirmed orphan may be reopened later, for instance after switching back to its canvas.
export function recordInterruptedChat(message: ChatMessage) {
  if (message.role !== 'assistant' || message.status !== 'streaming') return;
  const binding = readResumeBinding(message.conversationId, message.dshTurnId);
  if (!binding || binding.assistantId !== message.id) return;
  if (!settledChatReceipts(message)) clearResumeBinding(message.conversationId, binding.runId);
  else saveResumeBinding(message.conversationId, { ...binding, interrupted: true });
}

export async function readChatResume(conversationId: string, binding: ResumeBinding, monitor: {
  signal: AbortSignal;
  current: () => boolean;
  onPending: () => void;
}): Promise<ChatResume | CompletedReply | undefined> {
  const { signal, current: isCurrent, onPending } = monitor;
  let candidate: Candidate | CompletedReply | PendingReply | null;
  let attempt = 0;
  for (;;) {
    if (!isCurrent()) return;
    candidate = await waitForChatLookup(signal, () => invoke<Candidate | CompletedReply | PendingReply | null>(
      'desktop_dsh_resume_candidate', { conversationId, runId: binding.runId }));
    if (!isCurrent() || !candidate || candidate.runId !== binding.runId || candidate.accountId !== binding.accountId) return;
    if (!('pending' in candidate)) break;
    const { pending, retryAfterMs = 0 } = candidate;
    if (pending !== true || !Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0 || retryAfterMs > 0x7fffffff) return;
    if (!attempt) onPending();
    await chatLookupDelay(signal, attempt++, retryAfterMs);
  }
  const current = readResumeBinding(conversationId, binding.runId);
  if (!current?.interrupted || current.accountId !== candidate.accountId) return;
  if ('completedText' in candidate) {
    if (typeof candidate.completedText === 'string' && candidate.completedText.trim()) return candidate;
    return;
  }
  // A pending receipt never grants permission to start a different paid run.
  if (attempt) return;
  if (typeof candidate.ask !== 'boolean' || typeof candidate.continuation !== 'string' || !candidate.continuation.trim()) return;
  if (candidate.ask && !current.ask) saveResumeBinding(conversationId, { ...current, ask: true });
  return { ...binding, ask: current.ask || candidate.ask, continuation: candidate.continuation };
}
