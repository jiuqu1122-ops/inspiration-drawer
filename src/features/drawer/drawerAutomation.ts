import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useSyncExternalStore } from 'react';

export type AutomationSpec = {
  title: string;
  prompt: string;
  kind: 'at' | 'every' | 'daily' | 'weekly' | 'cron';
  target: 'reuse' | 'new' | 'existing';
  conversationId?: string;
  timeZone?: string;
  date?: string;
  time?: string;
  minutes?: number;
  weekdays?: number[];
  expression?: string;
};
export type AutomationTask = { id: string; spec: AutomationSpec; revision: string; status: 'enabled' | 'paused' | 'ended'; nextAt?: string };
export type AutomationRunResult = 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'busy';
export type AutomationRun = { id: string; title: string; prompt: string; conversationId: string; account: string; createConversation: boolean };
export type AutomationCatalog = { tasks: AutomationTask[]; runs: { id: string; taskId: string; title: string; conversationId: string;
  status: 'queued' | 'running' | Exclude<AutomationRunResult, 'busy'>; scheduledAt: string; startedAt?: string; finishedAt?: string }[] };

const call = <T,>(operation: string, data = {}) => invoke<T>('desktop_harness_capability', { request: { operation, ...data } });
const changed = 'drawer-automation-changed';
const publish = () => window.dispatchEvent(new Event(changed));
export const subscribeAutomation = (listener: () => void) => {
  window.addEventListener(changed, listener);
  return () => window.removeEventListener(changed, listener);
};
export const defaultAutomationTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
export const listAutomation = () => call<AutomationCatalog>('automation_list');
export type AutomationEditorPreset = { date?: string; taskId?: string };
export async function saveAutomation(spec: AutomationSpec, task?: AutomationTask) {
  const saved = await call<{ id: string; nextAt?: string; status: AutomationTask['status'] }>('automation_save', { spec,
    ...(task ? { taskId: task.id, revision: task.revision } : {}) });
  publish();
  return saved;
}
export async function actOnAutomation(task: AutomationTask, action: 'run' | 'pause' | 'resume' | 'remove') {
  const catalog = await call<AutomationCatalog>('automation_action', { taskId: task.id, revision: task.revision, action });
  publish();
  return catalog;
}

const weekdays = ['一', '二', '三', '四', '五', '六', '日'];
export function describeAutomation(spec: AutomationSpec) {
  if (spec.kind === 'every') return `每 ${spec.minutes} 分钟`;
  const zone = spec.timeZone ? `（${spec.timeZone}）` : '';
  if (spec.kind === 'daily') return `每天 ${spec.time}${zone}`;
  if (spec.kind === 'weekly') return `周${spec.weekdays?.map(day => weekdays[day - 1]).join('、')} ${spec.time}${zone}`;
  if (spec.kind === 'cron') return `${spec.expression}${zone}`;
  return `${spec.date} ${spec.time}${zone} · 一次`;
}

let chatSelection = { id: '', sequence: 0 };
const chatSelectionListeners = new Set<() => void>();
export function requestAutomationConversation(id: string) {
  chatSelection = { id, sequence: chatSelection.sequence + 1 };
  chatSelectionListeners.forEach(listener => listener());
}
export const useAutomationConversation = () => useSyncExternalStore(listener => {
  chatSelectionListeners.add(listener);
  return () => chatSelectionListeners.delete(listener);
}, () => chatSelection);

export function useDrawerAutomationRunner(account: string | null, execute: (run: AutomationRun) => Promise<AutomationRunResult>) {
  const owner = useRef<{ account: string; id: string } | undefined>(undefined);
  const receipts = useRef(new Map<string, { runId: string; action: AutomationRunResult }>());
  const running = useRef(false);
  const executeRef = useRef(execute);
  executeRef.current = execute;
  useEffect(() => {
    if (!account) return;
    if (owner.current?.account !== account) owner.current = { account, id: crypto.randomUUID() };
    const ownerId = owner.current.id;
    let disposed = false;
    const finish = async () => {
      const receipt = receipts.current.get(ownerId);
      if (!receipt) return;
      await call('automation_finish', { owner: ownerId, ...receipt });
      receipts.current.delete(ownerId);
      publish();
    };
    const check = async () => {
      if (disposed || running.current) return;
      running.current = true;
      try {
        await finish();
        if (disposed) return;
        const run = await call<AutomationRun | null>('automation_claim', { owner: ownerId });
        if (!run) return;
        publish();
        const action = disposed ? 'busy' : await executeRef.current(run).catch(() => 'failed' as const);
        receipts.current.set(ownerId, { runId: run.id, action });
        await finish();
      } catch (error) {
        console.warn('自动化调度暂不可用', error);
      } finally {
        running.current = false;
      }
    };
    const timer = window.setInterval(() => void check(), 8000);
    const unsubscribe = subscribeAutomation(() => void check());
    void check();
    return () => {
      disposed = true;
      unsubscribe();
      window.clearInterval(timer);
    };
  }, [account]);
}
