import { invoke } from '@tauri-apps/api/core';
import { chatLookupDelay, isTransientChatBudgetFailure, waitForChatLookup } from './chatLookup';
import { validateChatRuntimeContextBudget, type ChatRuntimeContextBudget } from '../context/chatRuntimeContext';

const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
type ReasoningEffort = typeof levels[number];
const key = (conversationId: string) => `drawer_chat_reasoning_v1:${conversationId}`;

// A send can discover a revocation while the model picker is closed. Reuse
// that validated budget instead of issuing a second metadata request.
type RevocationListener = (conversationId: string, budget: ChatRuntimeContextBudget) => void;
const revocationListeners = new Set<RevocationListener>();
export function onReasoningRevoked(listener: RevocationListener) {
  revocationListeners.add(listener);
  return () => { revocationListeners.delete(listener); };
}

export function reasoningOptions(budget: ChatRuntimeContextBudget) {
  const enabled = budget.supportedReasoningEfforts;
  return budget.canonicalModelId && Array.isArray(enabled) ? levels.filter(level => enabled.includes(level)) : [];
}

export function hasReasoningPreference(conversationId: string) {
  try { return !!localStorage.getItem(key(conversationId)); } catch { return false; }
}

export function clearReasoningPreference(conversationId: string) {
  if (!hasReasoningPreference(conversationId)) return;
  try { localStorage.removeItem(key(conversationId)); } catch { return; }
}

export function saveReasoningPreference(conversationId: string, budget: ChatRuntimeContextBudget, selected: string) {
  const effort = reasoningOptions(budget).find(level => level === selected);
  if (!effort) return clearReasoningPreference(conversationId);
  const { accountId, model, canonicalModelId } = budget;
  try { localStorage.setItem(key(conversationId), JSON.stringify({ accountId, model, canonicalModelId, effort })); }
  catch { return; }
}

// Read the user's choice before any async work. Validate against the fresh
// server budget when it arrives, without deleting a later turn's selection.
export function captureReasoningPreference(conversationId: string, model?: string) {
  try {
    const raw = localStorage.getItem(key(conversationId));
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (model && saved?.model !== model) return;
    return (budget: ChatRuntimeContextBudget): ReasoningEffort | undefined => {
      if (saved?.accountId === budget.accountId && saved.model === budget.model && saved.canonicalModelId === budget.canonicalModelId) {
        const effort = reasoningOptions(budget).find(level => level === saved.effort);
        if (effort) return effort;
      }
      try {
        if (localStorage.getItem(key(conversationId)) === raw) {
          clearReasoningPreference(conversationId);
          for (const listener of revocationListeners) listener(conversationId, budget);
        }
      } catch { /* Storage can be disabled while a request is in flight. */ }
    };
  } catch { /* Invalid or unavailable preferences never enable reasoning. */ }
  clearReasoningPreference(conversationId);
}

export function reasoningPreference(conversationId: string, budget: ChatRuntimeContextBudget) {
  return captureReasoningPreference(conversationId)?.(budget);
}

export async function readChatModelBudget(conversationId: string, model: string, refresh: boolean) {
  return validateChatRuntimeContextBudget(await invoke('desktop_runtime_context_budget',
    { conversationId, model, ...(refresh && { refresh: true }) }), model);
}

// Kept separate from the picker and manual summaries. Only a live, stoppable
// turn can own a long wait. The caller has not submitted its model request yet.
export async function readTurnBudget(conversationId: string, model: string, refresh: boolean, turn: {
  signal: AbortSignal;
  accountId: string | null;
  current: () => boolean;
  status: (label?: string) => void;
}) {
  const { signal, current, accountId, status } = turn;
  const changed = '钱包账户已切换，本轮未提交模型请求。';
  const slow = setTimeout(() => status('正在连接模型服务'), 2_000);
  let attempt = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      if (!current()) throw new Error(changed);
      try {
        const budget = await waitForChatLookup(signal, () => readChatModelBudget(conversationId, model, refresh));
        signal.throwIfAborted();
        if (!current() || (accountId && budget.accountId !== accountId)) throw new Error(changed);
        return budget;
      } catch (error) {
        if (!isTransientChatBudgetFailure(error) || !current()) throw error;
        clearTimeout(slow);
        status('正在重新连接模型服务 · 第 ' + (attempt + 1) + ' 次');
        await chatLookupDelay(signal, attempt++);
      }
    }
  } finally {
    clearTimeout(slow);
    status();
  }
}
