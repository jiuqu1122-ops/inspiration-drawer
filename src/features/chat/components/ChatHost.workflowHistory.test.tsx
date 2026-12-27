import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildWorkflowResultCardData } from '../../workflowResult';
import type { ChatConversation } from '../model/chatTypes';
import { requestCanvasWorkflowConversation } from '../runtime/canvasWorkflowProgress';
import { setChatAccountScope } from '../storage/chatAccountScope';
import { getWorkflowChatBinding, saveWorkflowChatBinding } from '../storage/workflowChatStorage';
import { ChatHost } from './ChatHost';
import type { ChatViewProps } from './ChatView';

// Keep the real host, runtime, result-card storage and React effects. Stub only the native
// database, signed-in context, visibility and the view that would otherwise need a browser.
const native = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', async original => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke: native,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('../../cloudAccountContext', () => ({ useCloudAccount: () => ({ chatAccountKey: 'alice' }) }));
vi.mock('../runtime/canvasChatVisibility', () => ({ useCanvasChatVisibility: () => true }));
let view: ChatViewProps;
vi.mock('./ChatView', () => ({ ChatView: (props: ChatViewProps) => { view = props; return null; } }));

const old: ChatConversation = { id: 'canvas-chat-conversation-old', title: '旧工作流', model: 'model',
  updatedAt: 1, createdAt: 1, archived: false };
const result = buildWorkflowResultCardData({ workflowId: 'flow', workflowNodeId: 'node', workflowName: '旧工作流',
  status: 'success', completedAt: 2, completedSteps: 3, totalSteps: 3 });
const lookup = vi.fn<() => Promise<ChatConversation[]>>();
const notice = vi.fn();
let root: Root;
let canvasId: string;
let rows: ChatConversation[];
const writes = () => native.mock.calls.filter(([cmd]) => cmd === 'chat_upsert_conversation');
const binding = () => getWorkflowChatBinding(canvasId, 'node');
const run = () => requestCanvasWorkflowConversation('旧工作流', canvasId, 'node');
const mount = () => act(async () => {
  root.render(<ChatHost variant="canvas" canvasId={canvasId} visible onClose={vi.fn()} onNotice={notice}
    selectedItems={[]} executeTool={vi.fn()} model="model" imageModel="image" imageAspectRatio="auto" imageResolution="auto"
    onImageModelChange={vi.fn()} onImageAspectRatioChange={vi.fn()} onImageResolutionChange={vi.fn()} />);
});

beforeEach(() => {
  const store = new Map<string, string>();
  const localStorage = { getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value), removeItem: (key: string) => store.delete(key) };
  const win = Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, localStorage, setTimeout, clearTimeout });
  const doc = Object.assign(new EventTarget(), { nodeType: 9, defaultView: win, activeElement: null });
  Object.assign(win, { document: doc });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', nodeName: 'DIV',
    ownerDocument: doc, namespaceURI: 'http://www.w3.org/1999/xhtml' }) as unknown as HTMLElement);
  setChatAccountScope('alice');
  canvasId = crypto.randomUUID();
  saveWorkflowChatBinding({ canvasId, nodeId: 'node', conversationId: old.id, result });
  rows = Array.from({ length: 200 }, (_, index) => ({ ...old, id: `canvas-chat-conversation-${index}`, updatedAt: 500 - index }));
  lookup.mockReset().mockResolvedValue([old]);
  notice.mockReset();
  native.mockReset().mockImplementation(async (command, args) => {
    if (command === 'chat_list_conversations') {
      const { conversationId, scope, offset, limit } = args.options;
      expect(args.expectedAccountKey).toBe('alice');
      if (conversationId) {
        expect(conversationId).toBe(binding()?.conversationId);
        return lookup();
      }
      expect(scope).toBe('canvas');
      return rows.slice(offset, offset + Math.min(200, limit));
    }
    if (command === 'chat_list_messages') return { hasMore: false, messages: args.options.conversationId === old.id
      ? [{ id: 'message', conversationId: old.id, content: '原有正文', role: 'user', status: 'completed',
        createdAt: 1, toolCalls: [], attachments: [] }] : [] };
    if (command === 'chat_upsert_conversation') return args.conversation;
    if (command === 'chat_get_summary') return null;
    throw new Error(`Unexpected invocation: ${command}`);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  setChatAccountScope(null);
  vi.unstubAllGlobals();
});

it('reopens a later page and restores the old conversation and card even after a filtered refresh omits it', async () => {
  rows.push(old);
  await mount();
  expect(view.runtime.conversations).toHaveLength(201);
  expect(view.runtime.activeConversationId).toBe(old.id);
  expect(view.runtime.messages[0].content).toBe('原有正文');
  expect(view.workflowResult).toEqual(result);
  await act(async () => view.runtime.selectConversation(rows[0].id));
  rows.pop();
  await act(async () => view.runtime.searchConversations('其他'));
  expect(view.runtime.conversations).toHaveLength(200);
  await act(async () => run());
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(view.runtime.activeConversationId).toBe(old.id);
  expect(view.workflowResult).toEqual(result);
  expect(binding()).toMatchObject({ conversationId: old.id, result });
  expect(writes()).toHaveLength(0);
  expect(notice).not.toHaveBeenCalled();
});

it.each(['archived', 'read error', 'wrong ID', 'changed account'])('preserves a saved binding on %s', async reason => {
  run();
  if (reason === 'archived') lookup.mockResolvedValue([{ ...old, archived: true }]);
  if (reason === 'read error') lookup.mockRejectedValue(new Error('database busy'));
  if (reason === 'wrong ID') lookup.mockResolvedValue([rows[0]]);
  if (reason === 'changed account') lookup.mockImplementation(async () => { setChatAccountScope('bob'); return []; });
  await mount();
  expect(lookup).toHaveBeenCalledOnce();
  expect(writes()).toHaveLength(0);
  if (reason === 'changed account') {
    expect(binding()).toBeUndefined();
    setChatAccountScope('alice');
  } else expect(notice).toHaveBeenCalledOnce();
  expect(binding()).toMatchObject({ conversationId: old.id, result });
});

it('does not create a conversation if the stored binding cannot be read', async () => {
  const read = localStorage.getItem;
  const blocked = vi.spyOn(localStorage, 'getItem').mockImplementation(key => {
    if (key.includes('workflow-chat-bindings')) throw new Error('blocked');
    return read(key);
  });
  run();
  await mount();
  blocked.mockRestore();
  expect(notice).toHaveBeenCalledWith(expect.stringContaining('暂时无法读取工作流会话记录'));
  expect(writes()).toHaveLength(0);
  expect(binding()).toMatchObject({ conversationId: old.id, result });
});

it('creates a new conversation for an unbound node without changing a sibling binding', async () => {
  requestCanvasWorkflowConversation('新工作流', canvasId, 'sibling');
  await mount();
  expect(getWorkflowChatBinding(canvasId, 'sibling')?.conversationId).toBe(view.runtime.activeConversationId);
  expect(binding()).toMatchObject({ conversationId: old.id, result });
  expect(writes()).toHaveLength(1);
});

it('replaces a confirmed deleted binding only on a new run and reuses the replacement', async () => {
  lookup.mockResolvedValue([]);
  await mount();
  expect(writes()).toHaveLength(0);
  await act(async () => run());
  const replacement = view.runtime.activeConversation!;
  expect(replacement.id).not.toBe(old.id);
  expect(binding()?.conversationId).toBe(replacement.id);
  lookup.mockResolvedValue([replacement]);
  await act(async () => run());
  expect(view.runtime.activeConversationId).toBe(replacement.id);
  expect(writes()).toHaveLength(1);
});
