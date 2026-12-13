import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkflowResultCard } from '../components/WorkflowResultCard';
import { useCanvasAgentRuntime } from './useCanvasAgentRuntime';
import { buildWorkflowResultCardData } from './workflowResult';
import { getWorkflowChatBinding, saveWorkflowChatBinding } from './chat/storage/workflowChatStorage';

vi.mock('@tauri-apps/api/core', async original => ({
  ...await original<typeof import('@tauri-apps/api/core')>(),
  invoke: vi.fn().mockResolvedValue({ retainHistory: true }),
}));
afterEach(() => vi.unstubAllGlobals());

const binding = { canvasId: 'canvas', nodeId: 'node', conversationId: 'chat' };
const running = buildWorkflowResultCardData({ workflowId: 'flow', workflowNodeId: 'node', workflowName: '工作流',
  completedAt: 1, completedSteps: 0, totalSteps: 3, status: 'running' });

it('restores a partial progress card without unmounting the chat or marking zero steps as completed', () => {
  const raw = JSON.stringify([{ ...binding, result: { workflowId: 'flow', workflowName: '工作流', completedSteps: 0, totalSteps: 3, status: 'running', analysisResults: [] } }]);
  const restored = getWorkflowChatBinding('canvas', 'node', { getItem: () => raw })!;
  const html = renderToStaticMarkup(createElement(WorkflowResultCard, { result: restored.result! }));
  expect(html).toContain('0/3');
});

it('keeps the same conversation available when the progress snapshot exceeds WebView storage quota', () => {
  let data = '[]';
  const storage = { getItem: () => data, setItem: (_key: string, value: string) => {
    if (value.length > 100) throw new DOMException('full', 'QuotaExceededError');
    data = value;
  } };
  saveWorkflowChatBinding(binding, storage);
  saveWorkflowChatBinding({ ...binding, result: running }, storage);
  expect(getWorkflowChatBinding('canvas', 'node', storage)).toMatchObject({ ...binding, result: { status: 'running', completedSteps: 0 } });
  expect(JSON.parse(data)).toEqual([binding]);
});

it('keeps the mounted agent alive when a running workflow fills history storage', async () => {
  const values = new Map<string, string>();
  let attempts = 0;
  const notice = vi.fn();
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (value.includes('workflow_result')) { attempts++; throw new DOMException('full', 'QuotaExceededError'); }
      values.set(key, value);
    } });
  const win = Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, setTimeout, clearTimeout });
  const doc = Object.assign(new EventTarget(), { nodeType: 9, defaultView: win, activeElement: null });
  Object.assign(win, { document: doc });
  vi.stubGlobal('window', win); vi.stubGlobal('document', doc); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', nodeName: 'DIV', ownerDocument: doc, namespaceURI: 'http://www.w3.org/1999/xhtml' });
  const root = createRoot(container as unknown as HTMLElement);
  let runtime!: ReturnType<typeof useCanvasAgentRuntime>;
  function Probe() { runtime = useCanvasAgentRuntime({ getContext: vi.fn(), executeTool: vi.fn(), onNotice: notice }); return null; }
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => runtime.appendWorkflowResult(running));
    await act(async () => runtime.appendWorkflowResult({ ...running, completedSteps: 1 }));
    expect(attempts).toBe(2);
    expect(notice).toHaveBeenCalledTimes(1);
  } finally { await act(async () => root.unmount()); }
});
