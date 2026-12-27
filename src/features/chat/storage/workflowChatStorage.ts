import type { WorkflowResultCardData } from '../../agentModel';
import { normalizeWorkflowResultCardData } from '../../workflowResult';
import { chatAccountStorageKey } from './chatAccountScope';

const KEY = 'inspiration-workflow-chat-bindings-v1';
export type WorkflowChatBinding = { canvasId: string; nodeId: string; conversationId: string; result?: WorkflowResultCardData };
type BindingStorage = Pick<Storage, 'getItem' | 'setItem'>;
const unavailable: BindingStorage = { getItem: () => null, setItem: () => { throw new Error('Storage unavailable'); } };
const pending = new WeakMap<Pick<Storage, 'getItem'>, Map<string, WorkflowChatBinding[]>>();

function browserStorage() {
  try { return window.localStorage ?? unavailable; } catch { return unavailable; }
}

function mergeBindings(base: WorkflowChatBinding[], updates: WorkflowChatBinding[]) {
  return base.filter(item => !updates.some(other => item.canvasId === other.canvasId && item.nodeId === other.nodeId)).concat(updates);
}

function storedBindings(storage: Pick<Storage, 'getItem'>): WorkflowChatBinding[] {
  const raw = storage.getItem(chatAccountStorageKey(KEY));
  if (raw === null) return [];
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value)) throw new Error('工作流会话记录格式不正确。');
  return value.filter(item => item && typeof item.canvasId === 'string'
    && typeof item.nodeId === 'string' && typeof item.conversationId === 'string');
}

function bindingSnapshot(storage: Pick<Storage, 'getItem'>) {
  let stored: WorkflowChatBinding[] = [];
  let failed = storage === unavailable;
  try { stored = storedBindings(storage); } catch { failed = true; }
  const rows = mergeBindings(stored, pending.get(storage)?.get(chatAccountStorageKey(KEY)) ?? []).map(({ canvasId, nodeId, conversationId, result }) => ({
    canvasId, nodeId, conversationId, result: normalizeWorkflowResultCardData(result) ?? undefined,
  }));
  return { rows, failed };
}

export function readWorkflowChatBindings(storage: Pick<Storage, 'getItem'> = browserStorage()): WorkflowChatBinding[] {
  return bindingSnapshot(storage).rows;
}

export function saveWorkflowChatBinding(binding: WorkflowChatBinding, storage: BindingStorage = browserStorage()) {
  const key = chatAccountStorageKey(KEY);
  const queue = pending.get(storage) ?? new Map<string, WorkflowChatBinding[]>();
  const updates = mergeBindings(queue.get(key) ?? [], [binding]);
  try {
    const bindings = mergeBindings(storedBindings(storage), updates);
    storage.setItem(key, JSON.stringify(bindings));
    queue.delete(key);
  } catch {
    // A full cache must not interrupt the React effect or create another conversation on the next run.
    queue.set(key, updates);
    pending.set(storage, queue);
  }
}

export function getWorkflowChatBinding(canvasId: string, nodeId?: string, storage: Pick<Storage, 'getItem'> = browserStorage()) {
  const { rows, failed } = bindingSnapshot(storage);
  const binding = rows.filter(item => item.canvasId === canvasId && (!nodeId || item.nodeId === nodeId)).slice(-1)[0];
  // Pending updates can still identify a chat, but a failed read cannot prove it is unbound.
  if (failed && !binding) throw new Error('暂时无法读取工作流会话记录，请稍后重试。');
  return binding;
}
