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
  drain: undefined as (() => void) | undefined, send: vi.fn(), steer: vi.fn(), insert: vi.fn(), nativeInsertion: false,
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
    canInsertIntoActiveTurn: busy && h.nativeInsertion, insertIntoActiveTurn: h.insert,
    getConversationState: () => ({ activeConversationId: h.activeConversationId }), messages, sendMessage: h.send, appendToActiveTurn: h.steer, reviewRequestRoute: h.reviewRoute,
    activeConversation: rail ? { id, title: rail.title } : undefined, loading: rail?.loading, newConversation: h.newConversation } as unknown as ChatViewProps['runtime'];
  return renderToStaticMarkup(<ChatView runtime={runtime} permissionCard={permissionCard} variant={variant} workbench={{ active: rail?.active ?? variant === 'drawer', historyTarget: null, onHistorySelect: () => {}, onOpenModule: () => {},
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

it('places the permission decision above the active conversation composer', () => {
  const card = { conversationId: 'A', reason: '需要连接 Blender。', resolve: vi.fn() };
  const renderCard = (id: string) => render(true, [user('读取场景。', id)], id, 'drawer', undefined, card);
  const html = renderCard('A');
  expect(html).toContain(card.reason);
  expect(html).toContain('保持当前权限');
  expect(html.indexOf('切换并继续')).toBeGreaterThan(0);
  expect(html.indexOf('切换并继续')).toBeLessThan(html.indexOf('aria-label="聊天消息"'));
  expect(renderCard('B')).not.toContain('切换并继续');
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
  it.each([true, false])('automatically inserts ordinary supplements and follows up only if unapplied (%s)', applied => {
    h.nativeInsertion = true;
    const text = '把按钮改成蓝色';
    expect(type(text, [])).toContain('title="追加到当前任务"');
    h.composer!.onSend();
    expect(h.insert).toHaveBeenCalledExactlyOnceWith('A', expect.any(String), text, expect.any(Function));
    expect(render(true)).toContain('1 条追加需求将在下一步插入');
    if (applied) h.insert.mock.calls[0][3]();
    render(false); h.drain!();
    expect(h.send).toHaveBeenCalledTimes(applied ? 0 : 1);
    if (!applied) expect(h.send.mock.calls[0][0]).toBe(text);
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
