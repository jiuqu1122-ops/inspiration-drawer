import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatComposer } from './ChatComposer';
import type { ChatDocumentSource } from './ChatDocumentPreview';
import type { ChatMessageList } from './ChatMessageList';
import type { ChatWorkbenchPreview } from './ChatWorkbenchPreview';
import type { ChatWorkspaceHome } from './ChatWorkspaceHome';
import { ChatView, type ChatViewProps } from './ChatView';
import { resolveChatPublicPageSourceTurn } from '../runtime/chatPublicPageSource';
import type { ChatMessage } from '../model/chatTypes';

type Composer = ComponentProps<typeof ChatComposer>;
const h = vi.hoisted(() => ({ state: new Map<string, unknown>(), composer: undefined as Composer | undefined,
  messages: undefined as ComponentProps<typeof ChatMessageList> | undefined,
  dock: undefined as ComponentProps<typeof ChatWorkbenchPreview> | undefined,
  workspace: undefined as ComponentProps<typeof ChatWorkspaceHome> | undefined,
  activeConversationId: '',
  savedModels: new Map<string, string>(), running: new Map<string, 'running'>(),
  applyModels: undefined as (() => void) | undefined, setModel: vi.fn(),
  drain: undefined as (() => void) | undefined, send: vi.fn(), stop: vi.fn(), steer: vi.fn(), insert: vi.fn(), nativeInsertion: false,
  open: vi.fn(), reviewRoute: vi.fn(), visibleUrl: vi.fn(), clipboard: vi.fn(), retryLast: vi.fn(),
  newConversation: vi.fn(), onNewConversationHandled: vi.fn(), startRailConversation: undefined as (() => void) | undefined }));

vi.mock('@tauri-apps/api/core', async load => ({ ...await load<typeof import('@tauri-apps/api/core')>(),
  isTauri: () => true,
  invoke: (command: string) => command === 'read_chat_clipboard_file_paths' ? h.clipboard() : Promise.reject(new Error(command)),
}));

// This repository runs Vitest in Node. Retain SSR state by React hook id across explicit renders,
// Capture the composer's callbacks and flush the effects under test without a native app.
vi.mock('react', async load => {
  const react = await load<typeof import('react')>();
  return { ...react, useState<T>(initial?: T | (() => T)) {
    const id = react.useId();
    if (!h.state.has(id)) h.state.set(id, typeof initial === 'function' ? (initial as () => T)() : initial);
    return [h.state.get(id), (value: T | ((previous: T) => T)) => h.state.set(id,
      typeof value === 'function' ? (value as (previous: T) => T)(h.state.get(id) as T) : value)];
  }, useEffect(callback: () => void, deps?: readonly unknown[]) {
    if (deps?.includes(h.send)) h.drain = callback;
    if (deps?.includes(h.setModel)) h.applyModels = callback;
    if (deps?.includes(h.onNewConversationHandled)) h.startRailConversation = callback;
  } };
});
vi.mock('./ChatComposer', async load => {
  const original = await load<typeof import('./ChatComposer')>();
  return { ...original, ChatComposer: (props: Composer) => { h.composer = props; return <original.ChatComposer {...props} />; } };
});
vi.mock('./ChatWorkspaceHome', () => ({ ChatBrowserStartPage: () => null,
  ChatWorkspaceHome: (props: ComponentProps<typeof ChatWorkspaceHome>) => { h.workspace = props; return null; } }));
vi.mock('./ChatMessageList', () => ({
  ChatMessageList: (props: ComponentProps<typeof ChatMessageList>) => { h.messages = props; return null; },
}));
vi.mock('./ChatWorkbenchPreview', async load => {
  const original = await load<typeof import('./ChatWorkbenchPreview')>();
  return { ...original, ChatWorkbenchPreview: (props: ComponentProps<typeof ChatWorkbenchPreview>) => {
    h.dock = props;
    return <original.ChatWorkbenchPreview {...props} />;
  } };
});
vi.mock('./ChatDocumentPreview', async load => {
  const original = await load<typeof import('./ChatDocumentPreview')>();
  return { ...original, ChatDocumentPreview: ({ conversationId, source, docked, onClose }: ComponentProps<typeof original.ChatDocumentPreview>) => (
    <button type="button" data-document-preview={docked ? 'dock' : 'compact'}
      data-conversation={conversationId} onClick={onClose}>{source.name}</button>
  ) };
});
vi.mock('../browser/useChatBrowserPreview', () => ({ useChatBrowserPreview: () => ({ open: h.open, getVisibleUrl: h.visibleUrl }) }));

const page = 'https://example.org/guide', other = 'https://example.net/changed';
const user = (content: string, conversationId = 'A'): ChatMessage => ({ id: content, conversationId, content, role: 'user',
  createdAt: 1, status: 'completed', attachments: [], toolCalls: [] });
function render(busy: boolean, messages: ChatMessage[] = [], id = 'A', variant: ChatViewProps['variant'] = 'drawer',
  rail?: { active: boolean; loading?: boolean; title: string }, permissionCard?: ChatViewProps['permissionCard']) {
  h.activeConversationId = id;
  h.dock = undefined;
  h.messages = undefined;
  h.workspace = undefined;
  const runtime = { activeConversationId: id, conversations: [], busy, stoppable: busy, retryLast: h.retryLast, canAppendToActiveTurn: busy && !h.nativeInsertion,
    canInsertIntoActiveTurn: busy && h.nativeInsertion, insertIntoActiveTurn: h.insert, stop: h.stop,
    getConversationState: () => ({ activeConversationId: h.activeConversationId }), messages, sendMessage: h.send, appendToActiveTurn: h.steer, reviewRequestRoute: h.reviewRoute,
    activityById: h.running, setConversationModel: h.setModel,
    activeConversation: h.savedModels.has(id) ? { id, model: h.savedModels.get(id) } : rail ? { id, title: rail.title } : undefined,
    loading: rail?.loading, newConversation: h.newConversation } as unknown as ChatViewProps['runtime'];
  return renderToStaticMarkup(<ChatView runtime={runtime} modelOptions={h.savedModels.size ? ['first', 'second'] : []}
    permissionCard={permissionCard} variant={variant} workbench={variant === 'canvas' ? undefined : { active: rail?.active ?? true, historyTarget: null, onHistorySelect: () => {}, onOpenModule: () => {},
    ...(rail ? { newConversationRequested: true, onNewConversationHandled: h.onNewConversationHandled } : {}),
    homePlugins: { entries: [{ id: 'ui-design', title: 'UI 设计' }], error: '', onOpen: () => {}, onRetry: () => {}, onPickerChange: () => {} } }}
    selectedItems={[]} onClose={() => {}} imageModel="" onImageModelChange={() => {}} imageAspectRatio="" onImageAspectRatioChange={() => {}}
    imageResolution="" onImageResolutionChange={() => {}} />);
}
function type(text: string, history: ChatMessage[]) {
  render(true, history);
  h.composer!.onChange(text);
  return render(true, history);
}
beforeEach(() => { h.state.clear(); h.drain = undefined; h.startRailConversation = undefined; h.nativeInsertion = false; vi.clearAllMocks();
  h.send.mockResolvedValue(true); h.steer.mockResolvedValue(true); h.insert.mockResolvedValue(true); h.reviewRoute.mockResolvedValue(true); });

beforeEach(() => {
  h.running.clear();
  h.savedModels.clear();
  h.setModel.mockImplementation((value: string, id: string) => { h.savedModels.set(id, value); return Promise.resolve(true); });
});

it.each(['drawer','canvas'] as const)('keeps mention drafts and command callbacks local to the visible %s conversation', variant => {
  render(false, [], 'A', variant);
  h.composer!.onChange('前文 @模型');
  render(false, [], 'B', variant);
  expect(h.composer!.value).toBe('');
  h.composer!.onChange('另一个草稿');
  render(false, [], 'A', variant);
  expect(h.composer!.value).toBe('前文 @模型');
  expect(h.composer!.mentions).toContainEqual(expect.objectContaining({
    name: 'Rhino 产品建模与验收', description: expect.stringContaining('犀牛'), label: '内置',
  }));
  expect(h.composer!.onChooseMention).toBeTypeOf('function');
  expect(h.composer!.onReference).toBeTypeOf('function');
  expect(h.composer!.onWorkspaceCommand).toBeTypeOf('function');
});

it('binds the reasoning picker to each visible canvas conversation and compact drawer', () => {
  render(false, [], 'A', 'canvas');
  expect(h.composer!.reasoningConversationId).toBe('A');
  render(false, [], 'B', 'canvas');
  expect(h.composer!.reasoningConversationId).toBe('B');
  render(false, [], 'C', 'drawer', { active: false, title: 'Chat' });
  expect(h.composer!.reasoningConversationId).toBe('C');
});

it('returns to the saved model and submits it even when the catalog has another model first', async () => {
  h.savedModels.set('A', 'second');
  h.savedModels.set('B', 'first');
  render(false, [], 'A');
  expect(h.composer!.model).toBe('second');
  render(false, [], 'B');
  expect(h.composer!.model).toBe('first');
  render(false, [], 'A');
  h.composer!.onChange('继续');
  render(false, [], 'A');
  h.composer!.onSend();
  expect(h.send.mock.calls[0][2]).toBe('second');
  h.savedModels.set('A', 'removed');
  render(false, [], 'A');
  expect(h.composer!.model).toBe('removed');
  expect(h.composer!.modelOptions).toEqual(['first', 'second']);
});

it('defers model changes by conversation and releases steering when the owning turn finishes', () => {
  h.savedModels.set('A', 'first');
  h.savedModels.set('B', 'second');
  h.running.set('A', 'running');
  h.running.set('B', 'running');
  render(true, [], 'A');
  h.composer!.onModelChange('second');
  render(true, [], 'B');
  h.composer!.onModelChange('first');
  render(true, [], 'A');
  h.applyModels!();
  expect(h.setModel).not.toHaveBeenCalled();
  expect(h.composer!.model).toBe('second');
  expect(h.composer!.canAppendToActiveTurn).toBe(false);
  h.running.delete('A');
  render(true, [], 'B');
  h.applyModels!();
  expect(h.setModel.mock.calls).toEqual([['second', 'A']]);
  expect(h.composer!.model).toBe('first');
  h.running.delete('B');
  render(false, [], 'B');
  h.applyModels!();
  expect(h.setModel.mock.calls).toEqual([['second', 'A'], ['first', 'B']]);
  render(true, [], 'A');
  expect(h.composer!.model).toBe('second');
  expect(h.composer!.canAppendToActiveTurn).toBe(true);
});

it('lets an interrupted conversation retry directly from the message without a recovery panel', () => {
  const request = user('按参考图建模');
  const failed = { ...request, id: 'failed', role: 'assistant' as const, status: 'error' as const, content: 'HTTP 400' };
  const html = render(false, [request, failed]);
  expect(html).not.toMatch(/恢复中断的任务|确认任务恢复|chat-runtime-recovery/);
  expect(h.retryLast).not.toHaveBeenCalled();
  h.messages!.onRetry(failed.id);
  expect(h.retryLast).toHaveBeenCalledTimes(1);
  expect(h.retryLast).toHaveBeenCalledWith(failed.id, expect.any(Function), undefined);
});

it('identifies an explicit redraw only for the canvas image card', () => {
  const reply = { ...user('reply'), role: 'assistant' as const };
  for (const variant of ['canvas', 'drawer'] as const) {
    render(false, [reply], 'A', variant);
    h.messages!.onRegenerateMedia!({ id: 'cat', type: 'image', path: 'cat.png' }, reply.id);
    expect(h.retryLast).toHaveBeenLastCalledWith(reply.id, expect.any(Function), variant === 'canvas' ? 'cat' : undefined);
    h.messages!.onRetry(reply.id);
    expect(h.retryLast).toHaveBeenLastCalledWith(reply.id, expect.any(Function), undefined);
  }
});

it.each(['drawer', 'canvas'] as const)('places the permission popover above the active %s composer and preserves drafts', variant => {
  const card = { conversationId: 'A', reason: '需要连接 Blender。', resolve: vi.fn() };
  const renderCard = (id: string) => render(true, [user('读取场景。', id)], id, variant, undefined, card);
  render(true, [user('读取场景。')], 'A', variant);
  h.composer!.onChange('保留草稿');
  const attachment = { id: 'pending-file', type: 'file', path: 'D:/reference.stp' };
  h.composer!.onAttachmentsChange([attachment]);
  const html = renderCard('A');
  expect(html).toContain('chat-approval chat-permission-popover');
  expect(html).toContain('role="dialog" aria-label="会话权限确认"');
  expect(html).toContain('aria-label="会话权限"');
  expect(html).toMatch(/会话权限确认.*chat-prompt__header.*会话权限.*chat-prompt__close.*关闭并取消.*chat-approval__copy.*chat-approval__actions/s);
  expect(html).toContain(card.reason);
  expect(html).toContain('保持当前权限');
  expect(html.indexOf('切换并继续')).toBeGreaterThan(0);
  expect(html.indexOf('切换并继续')).toBeLessThan(html.indexOf('aria-label="聊天消息"'));
  expect(h.composer!.value).toBe('保留草稿');
  expect(h.composer!.attachments).toEqual([attachment]);
  render(true, [user('读取场景。')], 'A', variant);
  expect(h.composer!.value).toBe('保留草稿');
  expect(h.composer!.attachments).toEqual([attachment]);
  expect(renderCard('B')).not.toContain('切换并继续');
  expect(renderCard('B')).not.toContain('会话权限确认');
  expect(card.resolve).not.toHaveBeenCalled();
});

it('opens a new conversation when a rail request reaches the chat page', async () => {
  const focusOnNextFrame = vi.fn();
  vi.stubGlobal('requestAnimationFrame', focusOnNextFrame);
  try {
    const history = [user('已有消息')];
    render(false, history, 'A', 'drawer', { active: false, title: '旧会话' });
    h.startRailConversation!();
    render(false, history, 'A', 'drawer', { active: true, loading: true, title: '旧会话' });
    h.startRailConversation!();
    expect(h.newConversation).not.toHaveBeenCalled();

    render(false, history, 'A', 'drawer', { active: true, title: '旧会话' });
    h.startRailConversation!();
    await vi.waitFor(() => expect(h.onNewConversationHandled).toHaveBeenCalledOnce());
    expect(h.newConversation).toHaveBeenCalledOnce();
    expect(focusOnNextFrame).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps recorded Token usage in its own conversation and updates it while a reply runs', () => {
  const previous: ChatMessage = { ...user('previous reply'), role: 'assistant', usage: { inputTokens: 123, outputTokens: 45 } };
  const pending: ChatMessage = { ...user('next reply'), role: 'assistant', status: 'streaming' };
  const queued = render(true, [previous, pending]);
  expect(queued).toContain('上次记录');
  expect(queued).toContain('末次用量');
  expect(queued).toContain('123 输入 Token');
  expect(queued).toContain('45 输出 Token');
  const running = render(true, [previous, { ...pending, usage: { inputTokens: 321, outputTokens: 0 } }]);
  expect(running).toContain('321 输入 Token');
  expect(running).toContain('0 输出 Token');
  expect(running).not.toContain('上次记录');
  expect(render(true, [previous], 'B')).toContain('等待 Token 用量');
  const unmetered = render(false, [{ ...pending, status: 'completed' }]);
  expect(unmetered).toContain('暂无 Token 用量');
  expect(unmetered).not.toContain('0 输出 Token');
});

it('shows the scope of recorded requests and distinguishes partial counts from a total', () => {
  const base = { ...user('reply'), role: 'assistant' as const };
  const first = { inputTokens: 100, outputTokens: 5, cachedTokens: 50 };
  const second = { inputTokens: 20, outputTokens: 12, cachedTokens: 10 };
  const total = render(false, [{ ...base, usage: { inputTokens: 120, outputTokens: 17, cachedTokens: 60,
    tokensByRequest: { first, second }, settledCredits: '0.87' } }]);
  expect(total).toContain('2 次调用 · 合计');
  expect(total).toContain('已结算 0.87 积分');
  expect(total).not.toContain('含生图');
  const withImages = render(false, [{ ...base, usage: { settledCredits: '55.5968', imageCredits: '20' } }]);
  expect(withImages).toContain('已结算 55.5968 积分（含生图 20 积分）');
  expect(total).toContain('缓存命中 50%');
  expect(total).toContain('120 输入 Token');
  expect(total).toContain('17 输出 Token');
  expect(total).not.toContain('末次用量');
  const partial = render(false, [{ ...base, usage: { inputTokens: 100, outputTokens: 5, tokensByRequest: { first, third: {} } } }]);
  expect(partial).toContain('2 次调用 · 部分用量');
  expect(partial).not.toContain('缓存命中');
  const creditsOnly = render(false, [{ ...base, usage: { settledCredits: '0', tokensByRequest: { first: {} } } }]);
  expect(creditsOnly).toContain('未返回 Token');
  expect(creditsOnly).not.toContain('0 输出 Token');
});

it('keeps the existing empty draft when the rail is clicked again', async () => {
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  try {
    render(false, [], 'A', 'drawer', { active: true, title: '新对话' });
    h.startRailConversation!();
    await vi.waitFor(() => expect(h.onNewConversationHandled).toHaveBeenCalledOnce());
    expect(h.newConversation).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('shows the four navigation shortcuts below the composer only on the Chat welcome page', () => {
  const welcome = render(false);
  const shortcuts = welcome.match(/<nav class="chat-home-modules"[^>]*>.*?<\/nav>/u)?.[0];
  expect(shortcuts).toMatch(/<span>画布<\/span>.*<span>抽屉<\/span>.*<span>CMF<\/span>.*<span>浏览器<\/span>/u);
  expect(welcome.indexOf('<textarea')).toBeLessThan(welcome.indexOf(shortcuts!));
  expect(welcome).toContain('aria-label="插件快捷入口及添加"');
  expect(welcome).toContain('aria-label="添加或管理快捷入口"');
  expect(welcome).toContain('UI 设计');
  const rhinoTile = welcome.indexOf('aria-label="rhino纹样插件"');
  expect(rhinoTile).toBeGreaterThan(welcome.indexOf('aria-label="UI 设计"'));
  expect(rhinoTile).toBeLessThan(welcome.indexOf('aria-label="添加或管理快捷入口"'));
  expect(welcome).toContain('侧边栏组件');
  expect(welcome).toContain('日程');
  expect(render(false, [user('已有消息')])).not.toContain('chat-home-modules');
  expect(render(false, [], 'A', 'canvas')).not.toContain('chat-home-modules');
});

it('adds Explorer clipboard paths as removable Chat attachments and sends the original paths with the draft', async () => {
  const pdf = 'C:\\fixtures\\参考报告.pdf';
  const excel = 'C:\\fixtures\\样品.xlsx';
  const archive = 'C:\\fixtures\\ui-design.tgz';
  h.clipboard.mockResolvedValueOnce([pdf, excel, pdf, archive]);
  render(false);
  h.composer!.onChange('按附件整理');
  await h.composer!.onPasteAttachments!([]);
  const html = render(false);
  expect(html).toContain('移除 参考报告.pdf');
  expect(html).toContain('移除 样品.xlsx');
  expect(h.composer!.value).toBe('按附件整理');
  expect(html).toContain('移除 ui-design.tgz');
  expect(h.composer!.attachments.map(file => file.path)).toEqual([pdf, excel, archive]);
  expect(h.send).not.toHaveBeenCalled();
  h.composer!.onSend();
  expect(h.send.mock.calls[0][1]).toMatchObject([
    { type: 'file', path: pdf }, { type: 'file', path: excel }, { type: 'file', path: archive },
  ]);
});

describe('real ChatView.send + ChatComposer busy routing', () => {
  it('moves a preparation-time question to the same assistant as soon as native accepts insertions', async () => {
    const progress: ChatMessage = { ...user('正在准备'), role: 'assistant', status: 'streaming' };
    h.steer.mockResolvedValueOnce(false);
    type('现在进行到哪了？', [progress]);
    h.composer!.onSend();
    await Promise.resolve();
    render(true, [progress]);
    expect(h.messages!.messages.map(row => row.content)).toEqual(['现在进行到哪了？', '正在准备']);
    expect(h.insert).not.toHaveBeenCalled();
    h.nativeInsertion = true;
    render(true, [progress]); h.drain!();
    expect(h.insert).toHaveBeenCalledExactlyOnceWith('A', expect.any(String), '现在进行到哪了？', expect.any(Function), [], expect.any(Number));
    await Promise.resolve();
    render(true, [progress]); h.drain!();
    expect(h.insert).toHaveBeenCalledOnce();
    h.insert.mock.calls[0][3]();
    render(false); h.drain!();
    expect(h.send).not.toHaveBeenCalled();
  });

  it('places successive supplements above live progress immediately and keeps that order across receipts and reload', async () => {
    h.nativeInsertion = true;
    h.insert.mockResolvedValue(true);
    const original = user('整理需求');
    const progress: ChatMessage = { ...user('任务进度'), role: 'assistant', status: 'streaming' };
    const history = [original, progress];
    const supplements: ChatMessage[] = [];
    for (const text of ['修改颜色', '保留尺寸']) {
      type(text, history);
      h.composer!.onSend();
      const [, id, , , , createdAt] = h.insert.mock.calls[supplements.length];
      supplements.push({ ...user(text), id: `chat-user-steering-${id}`, createdAt });
      render(true, history);
      expect(h.messages!.messages.map(row => row.id)).toEqual([original, ...supplements, progress].map(row => row.id));
      expect(h.messages!.messages[supplements.length].createdAt).toBe(createdAt);
      await Promise.resolve();
    }
    const applied = [...history, ...supplements];
    render(true, applied);
    expect(h.messages!.messages).toEqual([original, ...supplements, progress]);
    for (const call of h.insert.mock.calls) call[3]();
    render(true, applied);
    expect(h.messages!.messages).toEqual([original, ...supplements, progress]);
    const done: ChatMessage = { ...progress, status: 'completed', content: '完成' };
    h.state.clear();
    render(false, [original, done, ...supplements]);
    expect(h.messages!.messages).toEqual([original, ...supplements, done]);
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each(['streaming', 'error', 'cancelled'] as const)('groups paged supplements only with their own %s assistant', status => {
    const reply: ChatMessage = { ...user('reply'), role: 'assistant', status,
      toolCalls: [{ id: 'tool', messageId: 'reply', toolName: 'exec', argumentsJson: '{}', status: 'awaiting-approval', createdAt: 1 }] };
    const supplement = user('chat-user-steering-1');
    const later = Array.from({ length: 100 }, (_, index) => [user('next' + index), { ...user('answer' + index), role: 'assistant' as const }]).flat();
    render(false, [supplement, ...later]);
    expect(h.messages!.messages).toEqual([supplement, ...later]);
    const history = [reply, supplement, ...later];
    render(false, history);
    expect(h.messages!.messages).toEqual([supplement, reply, ...later]);
    expect(history[0]).toBe(reply);
    const other = { ...supplement, conversationId: 'B' };
    render(false, [reply, other]);
    expect(h.messages!.messages).toEqual([reply, other]);
  });

  it.each([true, false])('never resends an accepted native supplement, including before its next round (%s)', async applied => {
    h.nativeInsertion = true;
    const text = '把按钮改成蓝色';
    expect(type(text, [])).toContain('title="追加到当前任务"');
    h.composer!.onSend();
    expect(h.insert).toHaveBeenCalledExactlyOnceWith('A', expect.any(String), text, expect.any(Function), [], expect.any(Number));
    expect(render(true)).toContain('1 条追加需求将在下一步插入');
    if (applied) h.insert.mock.calls[0][3]();
    await Promise.resolve();
    if (!applied) expect(render(true)).toContain('已收到 1 条补充，等待模型处理');
    render(false); h.drain!();
    expect(h.send).not.toHaveBeenCalled();
    const html = render(false, [user('设计应用')]);
    if (applied) expect(html).not.toContain('无需重发');
    else {
      expect(html).toContain('无需重发');
      expect(h.messages!.messages.map(message => message.content)).toContain(text);
      h.composer!.onChange('只做说明');
      render(false); h.composer!.onSend();
      expect(h.send.mock.calls.map(call => call[0])).toEqual(['只做说明']);
    }
  });

  it('waits for the insertion outcome and sends once after a definite native refusal on success', async () => {
    let finish!: (accepted: boolean) => void;
    h.nativeInsertion = true;
    h.insert.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    type('把颜色改成蓝色', []); h.composer!.onSend();
    render(false); h.drain!();
    expect(h.send).not.toHaveBeenCalled();
    finish(false);
    await Promise.resolve();
    render(false); h.drain!();
    expect(h.send.mock.calls.map(call => call[0])).toEqual(['把颜色改成蓝色']);
  });

  it.each(['cancelled', 'error'] as const)('pauses independent follow-ups on %s and leaves newer drafts alone', async status => {
    const running = { ...user('model'), role: 'assistant' as const, status: 'streaming' as const };
    const finished = { ...running, status };
    h.nativeInsertion = true;
    h.insert.mockResolvedValueOnce(false);
    type('再渲染两个角度', [running]); h.composer!.onSend();
    await Promise.resolve();
    render(true, [running]); h.composer!.onChange('新草稿');
    render(false, [finished]); h.drain!();
    expect(h.send).not.toHaveBeenCalled();
    expect(render(false, [finished])).toContain('取回草稿');
    expect(h.composer!.value).toBe('新草稿');
    expect(render(false, [], 'B')).not.toContain('取回草稿');
  });

  it('submits a second question in order while the same assistant is still running', async () => {
    h.nativeInsertion = true;
    const progress: ChatMessage = { ...user('执行中'), role: 'assistant', status: 'streaming' };
    let accept!: (ok: boolean) => void;
    h.insert.mockReturnValueOnce(new Promise<boolean>(resolve => { accept = resolve; }));
    type('第一条', [progress]); h.composer!.onSend();
    type('第二条', [progress]); h.composer!.onSend();
    render(true, [progress]); h.drain!();
    expect(h.insert).toHaveBeenCalledOnce();
    accept(true);
    await Promise.resolve();
    render(true, [progress]); h.drain!();
    expect(h.insert.mock.calls.map(call => call[2])).toEqual(['第一条', '第二条']);
    await Promise.resolve();
    for (const call of h.insert.mock.calls) call[3]();
    render(false); h.drain!();
    expect(h.send).not.toHaveBeenCalled();
  });

  it('keeps later directions behind a pending native submission instead of overtaking it', async () => {
    h.nativeInsertion = true;
    const first = '使用这个材质';
    const second = '然后导出预览';
    type(first, []); h.composer!.onSend();
    expect(type(second, [])).toContain('加入待发送');
    h.composer!.onSend();
    expect(h.insert).toHaveBeenCalledTimes(1);
    h.insert.mock.calls[0][3]();
    await Promise.resolve();
    render(false); h.drain!();
    expect(h.send.mock.calls.map(call => call[0])).toEqual([second]);
  });

  it('keeps the queue paused after a manual stop even when the last tool reports success', async () => {
    h.nativeInsertion = true;
    h.insert.mockResolvedValueOnce(false);
    type('继续渲染', []); h.composer!.onSend();
    render(true); h.composer!.onStop();
    await Promise.resolve();
    expect(h.stop).toHaveBeenCalledExactlyOnceWith('A');
    expect(render(false, [{ ...user('已有成品'), role: 'assistant' }])).toContain('取回草稿');
    h.drain!();
    expect(h.send).not.toHaveBeenCalled();
  });

  it('does not restore a persisted message into the draft when later processing fails', async () => {
    h.send.mockImplementationOnce(async (_text, _attachments, _model, accepted) => {
      accepted({ conversationId: 'A', assistantMessageId: 'saved' });
      return false;
    });
    render(false); h.composer!.onChange('做一个模型');
    render(false); h.composer!.onSend();
    await Promise.resolve();
    render(false);
    expect(h.composer!.value).toBe('');
  });

  it.each([
    { text: `查源码 ${page}`, history: [], webview: false },
    { text: '查源码', history: [user(page)], webview: false },
    { text: '用内嵌浏览器研究这个网页', history: [user(page)], webview: true },
  ])('queues $text, advertises the queue, and dispatches the same URL only for the originating conversation', async ({ text, history, webview }) => {
    h.nativeInsertion = true;
    const html = type(text, history);
    expect(html).toContain('title="加入待发送"');
    expect(html).toContain('placeholder="追加消息，等待当前任务完成"');
    h.composer!.onSend();
    if (webview) await vi.waitFor(() => expect(h.open).toHaveBeenCalledOnce());
    expect(h.steer).not.toHaveBeenCalled(); expect(h.insert).not.toHaveBeenCalled(); expect(h.send).not.toHaveBeenCalled();
    expect(h.open).toHaveBeenCalledTimes(webview ? 1 : 0);
    // A different conversation finishing must not drain this queue. The old URL is bound at send time.
    render(false, [user(other, 'B')], 'B'); h.drain!();
    expect(h.send).not.toHaveBeenCalled();
    render(false, [user(other)]); h.drain!();
    expect(h.send).toHaveBeenCalledOnce();
    const [content, , , , , executionSource, conversationId] = h.send.mock.calls[0];
    expect([executionSource, conversationId]).toEqual(['desktop', 'A']);
    expect(resolveChatPublicPageSourceTurn(user(content), [user(other)])).toMatchObject({ kind: 'read', url: page });
    expect(h.open).toHaveBeenCalledTimes(webview ? 1 : 0);
  });
  it('keeps a request in regular chat when the browser candidate is rejected by the model', async () => {
    h.reviewRoute.mockImplementationOnce(async () => {
      expect(h.open).not.toHaveBeenCalled();
      return false;
    });
    const request = `请用内置浏览器查看 ${page} 上的版式，给我整理两套设计方案。`;
    type(request, []);
    render(false);
    h.composer!.onSend();
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    expect(h.send.mock.calls[0][0]).toBe(request);
    expect(h.open).not.toHaveBeenCalled();
  });
  it('preserves the ordinary append affordance and active-turn steering', () => {
    const html = type('把按钮改成蓝色', [user(page)]);
    expect(html).toContain('title="追加到当前任务"');
    expect(html).toContain('placeholder="追加需求，在下一步应用"');
    h.composer!.onSend();
    expect(h.steer).toHaveBeenCalledExactlyOnceWith('把按钮改成蓝色');
    expect(h.open).not.toHaveBeenCalled(); expect(h.send).not.toHaveBeenCalled();
  });
});


it.each([false, true])('binds a queued natural source follow-up to its own read step (changed=%s)', changed => {
  const source: ChatMessage = { ...user('prior text is not evidence'), id: 'answer', role: 'assistant',
    thinkingSteps: [{ id:'answer:thinking:public-page-read', type:'context', title:'正在只读获取网页 HTML', status:'running' }] };
  const ask = '那鼠标移动时，具体是哪一行在处理？';
  expect(type(ask, [source])).toContain('加入待发送'); h.composer!.onSend();
  expect(h.steer).not.toHaveBeenCalled();
  render(false, changed ? [source, user('换个话题')] : [source]); h.drain!();
  if (changed) expect(h.send).not.toHaveBeenCalled(); else expect(h.send.mock.calls[0][0]).toBe(ask);
});

describe('document preview routing', () => {
  const pdf: ChatDocumentSource = { kind: 'generated', path: 'C:/fixture/brief.pdf', name: 'Brief.pdf' };
  const docx: ChatDocumentSource = { kind: 'project', path: 'reports/decision.docx', name: 'Decision.docx' };
  const note: ChatDocumentSource = { kind: 'generated', path: 'C:/fixture/note.markdown', name: 'Note.markdown' };

  it('opens generated and project documents in the existing resizable dock and reuses a duplicate tab', () => {
    const history = [user('brief')];
    render(false, history);
    h.messages!.onPreviewDocument!(pdf, 'A');
    expect(render(false, history)).toContain('aria-label="调整预览宽度"');
    expect(h.dock!.mode).toBe('document');
    expect(h.dock!.documents?.tabs.map(tab => tab.source)).toEqual([pdf]);

    h.workspace!.onPreviewDocument!(docx);
    render(false, history);
    h.workspace!.onPreviewDocument!(docx);
    expect(render(false, history)).toContain('data-document-preview="dock" data-conversation="A">Decision.docx');
    const documents = h.dock!.documents!;
    expect(documents.tabs.map(tab => tab.source)).toEqual([pdf, docx]);
    expect(documents.activeId).toBe(documents.tabs[1].id);
    documents.onSelect(documents.tabs[0].id);
    expect(render(false, history)).toContain('data-document-preview="dock" data-conversation="A">Brief.pdf');
    h.dock!.documents!.onClose(documents.tabs[0].id);
    expect(render(false, history)).toContain('data-document-preview="dock" data-conversation="A">Decision.docx');
    h.dock!.documents!.onClose(documents.tabs[1].id);
    expect(render(false, history)).not.toContain('data-document-preview');
    expect(h.dock!.mode).toBe('workspace');
  });

  it('rejects stale workspace events and files from another conversation', () => {
    const first = [user('brief')];
    render(false, first);
    h.messages!.onPreviewDocument!(pdf, 'A');
    render(false, first);
    const staleWorkspace = h.workspace!.onPreviewDocument!;
    const second = [user('second chat', 'B')];
    expect(render(false, second, 'B')).not.toContain('Brief.pdf');
    staleWorkspace(docx);
    h.messages!.onPreviewDocument!(pdf, 'A');
    expect(render(false, second, 'B')).not.toContain('data-document-preview');
    h.messages!.onPreviewDocument!(note, 'B');
    const html = render(false, second, 'B');
    expect(html).toContain('data-document-preview="dock" data-conversation="B">Note.markdown');
    expect(html).not.toContain('Brief.pdf');
    expect(html).not.toContain('Decision.docx');
  });

  it('uses the compact preview in Canvas without opening a workbench dock', () => {
    const history = [user('note')];
    render(false, history, 'A', 'canvas');
    h.messages!.onPreviewDocument!(note, 'A');
    const html = render(false, history, 'A', 'canvas');
    expect(html).toContain('data-document-preview="compact" data-conversation="A">Note.markdown');
    expect(html).not.toContain('aria-label="调整预览宽度"');
    expect(h.dock).toBeUndefined();
    expect(render(false, [user('other canvas', 'B')], 'B', 'canvas')).not.toContain('Note.markdown');
  });
});

it('shows the selected agent beside mode before sending and only in its own chat', () => {
  const records: Record<string,string> = {
    drawer_chat_skills_v1: JSON.stringify([{ id: 'design', name: '工业设计调研助手', instructions: '协助调研' }]),
    drawer_chat_skill_selection_v1: JSON.stringify({ A: 'design' }),
  };
  vi.stubGlobal('localStorage', { getItem: (key: string) => records[key] ?? null });
  try {
    expect(render(false, [], 'A')).toContain('当前智能体：工业设计调研助手，点击切换');
    expect(render(false, [], 'B')).not.toContain('当前智能体：工业设计调研助手，点击切换');
  } finally { vi.unstubAllGlobals(); }
});
