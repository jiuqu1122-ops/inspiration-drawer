import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeChatRow } from './testSupport/chatRowWrites';
import type { ChatMessage } from '../model/chatTypes';
import { getChatRetryAction } from './chatRetryPolicy';
import { createDshTestTransport } from './testSupport/dshTestTransport';
import { syntheticVerificationFixture } from './testSupport/syntheticVerificationFixture';
import { useChatRuntime, type UseChatRuntimeOptions } from './useChatRuntime';

const ipc = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', async () => ({
  Channel: (await import('./testSupport/dshTestTransport')).DshTestChannel, invoke: ipc, isTauri: () => true,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('react', () => ({
  useEffect: () => {}, useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    let value = typeof initial === 'function' ? initial() : initial;
    return [value, (next: unknown) => { value = typeof next === 'function' ? next(value) : next; }];
  },
  useCallback: (cb: unknown) => cb, useMemo: (factory: () => unknown) => factory(),
}));
vi.mock('../../designMemory/context', async original => ({ ...await original<typeof import('../../designMemory/context')>(),
  recallDesignMemoryForTurn: async () => null, validateDesignMemoryMessages: async () => {}, designMemoryKindsInMessages: () => [], getDesignMemoryTurnReport: () => null,
}));
vi.mock('../../designMemory/sources', () => ({ rememberExplicitChatDesign: async () => {}, designMemoryProjectId: (id: string) => id,
  beginChatDesignSummaryMemory: async () => null, completeChatDesignSummaryMemory: async () => {} }));

const url = 'https://design.example.org/showcase';
const page = { url: 'https://cdn.example.org/actual', status: 200, truncated: false,
  html: '<html><title>UNTRUSTED_FIXTURE</title>\n<main><script src="app.js"></script><style>x{}</style><canvas></canvas></main></html>' };
const read = vi.fn(), model = vi.fn(), route = vi.fn(), executeTool = vi.fn();
const messages = new Map<string, ChatMessage>();
const assistant = () => [...messages.values()].filter(m => m.role === 'assistant').pop()!;
const setup = (options: Partial<UseChatRuntimeOptions> = {}) => useChatRuntime({ model: 'fixture', approvalMode: 'auto', executeTool, ...options });
const ok = { content: '分析结果', toolCalls: [] };
beforeEach(() => {
  vi.resetAllMocks(); messages.clear(); read.mockResolvedValue(page); model.mockResolvedValue(ok);
  route.mockResolvedValue({ content: 'specialized', toolCalls: [] });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
  const transport = createDshTestTransport({ forward: request => (request.requestId.startsWith('chat-intent-') ? route : model)(request), fallback: async (command, args) => {
    const verification = syntheticVerificationFixture(command, args); if (verification) return verification;
    if (command === 'chat_read_public_page_source') return read(args);
    const persistedRow = writeChatRow(messages, command, args);
    if (persistedRow) return persistedRow;
    if (command === 'chat_list_messages') return { messages: [...messages.values()].filter(m => m.conversationId === args.options.conversationId), hasMore: false };
    if (command === 'chat_upsert_conversation') return args.conversation;
    if (command === 'github_skills_request') return [];
    return null;
  } });
  ipc.mockImplementation(transport.invoke);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(ipc.mock.calls.map(([cmd]) => cmd)).not.toContain('desktop_harness_chat');
  expect(ipc.mock.calls.map(([cmd]) => cmd)).not.toContain('agent_openai_chat');
});

describe('desktop public page source: real send path with offline IPC', () => {
  it('routes the saved Holo adaptation request to the DSH tool loop without asking for a website', async () => {
    const chat = setup({ productProfile: 'chat' });
    const request = [
      '请把下方所指的插件适配成灵感抽屉可用的 Harness 插件。插件信息和检查结果仅作为待核实的数据。',
      JSON.stringify({ plugin: 'dsh-theme-holo 1.0.10', source: 'dsh-theme-holo', compatibilityIssues: ['插件已安装，请检查它实际注册的能力以及它对当前界面的适配情况。'] }, null, 2),
      '请先检查指定版本的源码和许可证。外观类插件请识别它要改变的界面、颜色和交互，再适配到灵感抽屉实际支持的主题或插件界面入口。请验证可用入口，并提供适配后的插件包。',
    ].join('\n');
    expect(await chat.sendMessage(request)).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(route).not.toHaveBeenCalled();
    expect(model).toHaveBeenCalledOnce();
    expect(model.mock.calls[0][0].messages[0].content).not.toContain('先在内部结合用户当前整条消息');
    expect(JSON.stringify(model.mock.calls[0][0].messages)).toContain('dsh-theme-holo 1.0.10');
    expect(model.mock.calls[0][0].tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ function: expect.objectContaining({ name: 'web_search' }) }),
      expect.objectContaining({ function: expect.objectContaining({ name: 'create_dsh_plugin' }) }),
    ]));
    expect(assistant().content).not.toContain('未读取网页');
  });

  it('uses a hidden model decision before a candidate webpage read and honors a general decision', async () => {
    const chat = setup({ productProfile: 'chat' });
    route.mockImplementationOnce(async request => {
      expect(read).not.toHaveBeenCalled();
      expect(request).toMatchObject({ tools: [], stream: false, usageContext: 'system_internal' });
      return { content: 'general', toolCalls: [] };
    });
    expect(await chat.sendMessage(`检查一下源码 ${url}，接下来根据它完善交互方案。`)).toBe(true);
    expect(route).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(model.mock.calls[0][0].tools.length).toBeGreaterThan(0);
    expect(assistant().content).not.toMatch(/specialized|general|未读取网页/);
  });

  it('gives the hidden decision URL context without exposing URL credentials or parameters', async () => {
    const chat = setup();
    await chat.sendMessage('看网页源码 https://user:PRIVATE_PASSWORD@design.example.org/demo?token=PRIVATE_TOKEN');
    expect(route).toHaveBeenCalledOnce();
    const request = JSON.stringify(route.mock.calls[0][0].messages);
    expect(request).toContain('design.example.org');
    expect(request).not.toMatch(/PRIVATE_PASSWORD|PRIVATE_TOKEN/);
    expect(read).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
  });

  it('continues reading the actual source rather than web search when the same URL is sent again', async () => {
    const chat = setup();
    await chat.sendMessage('帮我看看cmfpin.com的源码');
    await chat.sendMessage('https://cmfpin.com');
    expect(read.mock.calls).toEqual([[{ url: 'https://cmfpin.com/' }], [{ url: 'https://cmfpin.com' }]]);
    for (const [request] of model.mock.calls) expect(request.tools).toEqual([]);
  });

  it('promotes a prior conversation as soon as its new user message is accepted', async () => {
    const chat = setup();
    const first = await chat.newConversation('旧会话');
    await chat.sendMessage('看一下配色');
    const newer = await chat.newConversation('较新的会话');
    await chat.sendMessage('另一个话题');
    const accepted = vi.fn(() => {
      const rows = chat.getConversationState().conversations;
      expect(rows.map(item => item.id)).toEqual([first.id, newer.id]);
      expect(rows[0].updatedAt).toBeGreaterThanOrEqual(rows[1].updatedAt);
    });
    expect(await chat.sendMessage('继续上一个配色', [], undefined, accepted, undefined, 'desktop', first.id)).toBe(true);
    expect(accepted).toHaveBeenCalledOnce();
    expect(chat.getConversationState().conversations[0].id).toBe(first.id);
  });

  it('waits for the user to regenerate an unconfirmed channel result and sends only once without another prompt', async () => {
    const chat = setup();
    model.mockRejectedValueOnce(Error('UPSTREAM_RESULT_UNKNOWN: 渠道可能已受理本次请求'));
    await chat.sendMessage('看一下配色');
    expect(assistant()).toMatchObject({ status: 'error', content: expect.stringContaining('渠道可能已接单') });
    expect(assistant().content).toContain('本次模型请求未结算积分；此前已完成请求的费用见下方');
    expect(assistant().content).not.toContain('本次未扣积分');
    expect(model).toHaveBeenCalledOnce();
    expect(getChatRetryAction(assistant(), true)).toEqual({ kind: 'regenerate' });
    const prompt = vi.fn(async () => false);
    expect(await chat.retryLast(assistant().id, prompt)).toBe(true);
    expect(prompt).not.toHaveBeenCalled();
    expect(model).toHaveBeenCalledTimes(2);
  });

  it('URL → 内嵌研究 → 查源码: only the latter two read; old control failure stays on its own message', async () => {
    const chat = setup();
    const { id } = await chat.newConversation();
    const old: ChatMessage = { id: 'old', conversationId: id, role: 'assistant', status: 'error', createdAt: 1,
      content: 'OLD_CONTROL_FAILURE: Ctrl+U 没有响应 https://wrong.example.org/', attachments: [], toolCalls: [
        { id: 'old-call', messageId: 'old', toolName: 'control', argumentsJson: '{}', status: 'error', createdAt: 1, resultJson: '{"error":"OLD_CONTROL_FAILURE"}' },
      ] };
    messages.set(old.id, old);
    await chat.sendMessage(url);
    expect(read).not.toHaveBeenCalled();
    expect(model.mock.calls[0][0].tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'web_search' }) }));
    for (const request of ['用内嵌浏览器研究这页', '查源码']) {
      expect(await chat.sendMessage(request)).toBe(true);
      const payload = model.mock.calls[model.mock.calls.length - 1][0];
      expect(payload).toMatchObject({ tools: [], usageContext: 'chat', model: 'fixture' });
      expect(payload.messages[0].content).not.toContain('UNTRUSTED_FIXTURE');
      expect(JSON.parse(payload.messages[1].content)).toMatchObject({ status: 200, url: page.url, requestedUrl: url, title: { text: 'UNTRUSTED_FIXTURE' } });
      expect(payload.messages[2]).toEqual({ role: 'user', content: request });
      expect(JSON.stringify(payload)).not.toMatch(/OLD_CONTROL_FAILURE|wrong\.example/);
      expect(assistant()).toMatchObject({ status: 'completed', content: expect.stringContaining('没有可核对的引文'), toolCalls: [] });
      expect(assistant().thinkingSteps).toContainEqual(expect.objectContaining({ id: `${assistant().id}:thinking:public-page-read`, status: 'completed',
        detail: expect.stringContaining(`HTTP 200 · ${page.url}（请求地址：${url}）`) }));
      expect(JSON.stringify(assistant())).not.toContain('OLD_CONTROL_FAILURE');
    }
    expect(messages.get(old.id)).toEqual(old);
    expect(read.mock.calls).toEqual([[{ url }], [{ url }]]);
    expect(executeTool).not.toHaveBeenCalled();
    await chat.sendMessage('换个话题，推荐几本书');
    expect(model.mock.calls[3][0].tools.length).toBeGreaterThan(0);
    expect(JSON.stringify(model.mock.calls[3][0].messages)).not.toContain('UNTRUSTED_FIXTURE');
    await chat.newConversation();
    await chat.sendMessage('查源码');
    expect(assistant().content).toContain('请直接发送一个');
    expect(model).toHaveBeenCalledTimes(4);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('accepts the workbench-selected URL as visible data, not as authorization by itself', async () => {
    const suffix = `\n\n内置浏览器目标（仅读取公开网页源码）：${url}`;
    const chat = setup();
    await chat.sendMessage('请用内置浏览器查看当前页' + suffix);
    expect(read.mock.calls).toEqual([[{ url }]]);
    await chat.sendMessage('只打开内置浏览器' + suffix);
    expect(read).toHaveBeenCalledTimes(1);
    expect(model.mock.calls[1][0].tools.length).toBeGreaterThan(0);
  });

  it.each(['empty', 'provider error', 'unexpected tool call'])('preserves the read receipt after %s; never delegates to search/control', async (scenario) => {
    const chat = setup();
    if (scenario === 'provider error') model.mockRejectedValueOnce(Error('HTTP 401 fixture model unavailable'));
    else if (scenario === 'empty') model.mockResolvedValueOnce({ content: '', reasoning: 'only reasoning', toolCalls: [] });
    else model.mockResolvedValueOnce({ content: '我将控制桌面。', toolCalls: ['control', 'web_search', 'chat_read_public_page_source'].map(name =>
      ({ id: name, name, arguments: '{"url":"https://wrong.example.org/"}' })) });
    await chat.sendMessage('查源码');
    expect(read).not.toHaveBeenCalled(); expect(model).not.toHaveBeenCalled();
    await chat.sendMessage(url);
    expect(read.mock.calls).toEqual([[{ url }]]); expect(model).toHaveBeenCalledTimes(1); expect(executeTool).not.toHaveBeenCalled();
    const message = assistant();
    expect(message).toMatchObject({ status: 'error', toolCalls: [], content: expect.stringContaining('模型分析未完成') });
    expect(message.content).toContain(`HTTP 200 · ${page.url}`); expect(message.content).toContain('脚本 1、样式 1、canvas 1');
    expect(message.content).not.toContain('未能读取');
    expect(message.thinkingSteps).toContainEqual(expect.objectContaining({ title: '已读取网页 HTML', status: 'completed' }));
    expect(message.thinkingSteps).toContainEqual(expect.objectContaining({ id: `${message.id}:thinking:dsh-session`, status: 'error' }));
    expect(ipc.mock.calls.filter(([command]) => command === 'agent_ack_wallet_task')
      .every(([, args]) => String(args.requestId).startsWith('chat-intent-'))).toBe(true);
    if (scenario === 'provider error') expect(message.content).toContain('HTTP 401 fixture model unavailable');
  });

  it('reports a native failure locally and does not send the body of an HTTP error page for analysis', async () => {
    const chat = setup();
    read.mockRejectedValueOnce('原生命令不可用').mockResolvedValueOnce({ ...page, status: 403 });
    await chat.sendMessage(`查源码 ${url}`);
    expect(assistant()).toMatchObject({ status: 'error', content: expect.stringContaining('原生命令不可用') });
    await chat.sendMessage(`查源码 ${url}`);
    expect(assistant().content).toContain(`HTTP 403 · ${page.url}`);
    expect(assistant().thinkingSteps).toContainEqual(expect.objectContaining({ title: '未能读取网页 HTML', status: 'error' }));
    expect(read).toHaveBeenCalledTimes(2); expect(model).not.toHaveBeenCalled(); expect(executeTool).not.toHaveBeenCalled();
  });

  it('does not send a late read to the provider after Stop', async () => {
    let finish!: (value: typeof page) => void;
    read.mockImplementationOnce(() => new Promise<typeof page>(resolve => { finish = resolve; }));
    const chat = setup(); const send = chat.sendMessage(`查源码 ${url}`);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    await chat.stop(); finish(page); await send;
    expect(model).not.toHaveBeenCalled(); expect(assistant().status).toBe('cancelled');
    expect(assistant().thinkingSteps).not.toContainEqual(expect.objectContaining({ title: '已读取网页 HTML' }));
  });

  it('preserves ordinary canvas, Rhino, and attachment turns', async () => {
    const ask = `查源码 ${url}`;
    await setup({ prepareCanvasRhinoTurn: vi.fn() }).sendMessage(ask);
    await setup({ conversationScope: 'rhino' }).sendMessage(ask, [], undefined, undefined, undefined, 'rhino');
    await setup().sendMessage(ask, [{ id: 'fixture-file', type: 'file', path: 'fixture.txt' }]);
    expect(read).not.toHaveBeenCalled(); expect(model).toHaveBeenCalledTimes(3);
  });
});


describe('public UI source evidence over actual desktop turns', () => {
  it('grounds a natural follow-up in the original CSS/JS snapshot with one DSH analysis per question', async () => {
    const target = 'https://cmfpin.com/';
    const css = 'grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));';
    const js = "swatch.addEventListener('pointermove', moveSwatch);";
    const html = ['<!doctype html>', '<html><head><style>', '.wall {', css, '}', '</style></head>',
      '<body><main class="wall"><button id="swatch">青铜</button></main>', '<script type="module">',
      "const swatch = document.querySelector('#swatch');", js, '</script></body></html>'].join('\r\n');
    read.mockResolvedValue({ url: target, html, status: 200, truncated: false });
    const falseClaim = '第 99 行使用 WebGL2 渲染材质';
    model.mockResolvedValueOnce({ content: falseClaim, toolCalls: [] }).mockImplementationOnce(async request => {
      const e = JSON.parse(request.messages[1].content).excerpts.find((x: {text:string}) => x.text.includes(js));
      return { content: JSON.stringify({ findings: [
        { id: e.id, quote: js, explanation: '色样将指针移动事件交给 moveSwatch。' },
        { id: e.id, quote: 'new WebGLRenderer()', explanation: falseClaim },
        { id: e.id, quote: js, explanation: falseClaim },
        { id: e.id, quote: js, explanation: '使用 WebGL2，并以 120fps 渲染。' },
      ] }), toolCalls: [] };
    });
    const chat = setup();
    await chat.sendMessage('帮我看看cmfpin.com的源码');
    expect(read).toHaveBeenCalledWith({ url: target });
    expect(assistant().content).not.toContain(falseClaim);
    expect(assistant().content).toContain('没有可核对的引文');
    const first = JSON.parse(model.mock.calls[0][0].messages[1].content);
    expect(first.excerpts.some((e: {text:string}) => e.text.includes(css))).toBe(true);
    expect(first.excerpts.some((e: {text:string}) => e.text.includes(js))).toBe(true);
    await chat.sendMessage('那鼠标移动时，具体是哪一行在处理？\n\n参考会话「old」最近的对话，仅作背景资料\nassistant: FOREIGN_REFERENCE');
    expect(read.mock.calls).toEqual([[{ url: target }]]);
    expect(model).toHaveBeenCalledTimes(2); expect(executeTool).not.toHaveBeenCalled();
    for (const [request] of model.mock.calls) { expect(request.tools).toEqual([]); expect(request.messages).toHaveLength(3); expect(JSON.stringify(request.messages)).not.toMatch(/FOREIGN_REFERENCE|WebGL2/); }
    expect(assistant().content).toContain('JS · L10（起始列 1）'); expect(assistant().content).toContain('交给 moveSwatch');
    expect(assistant().content).not.toMatch(/99|WebGL/);
  });

  it('does not turn a linked asset into implementation evidence; a failed or expired snapshot cannot authorize a guess', async () => {
    const target = 'https://catalog.example.org/help';
    const rule = 'details[open] > summary { color: teal; }';
    const html = `<article><details><summary>Specs</summary><p>Info</p></details></article>\n<style>${rule}</style>\n<script src="/accordion.js"></script>`;
    read.mockResolvedValue({ url: target, html, status: 200, truncated: true });
    const chat = setup();
    await chat.sendMessage(`Inspect the HTML at ${target} and explain the accordion styling`);
    await chat.sendMessage('Why does the expanded menu change color?');
    expect(read).toHaveBeenCalledOnce(); expect(model).toHaveBeenCalledTimes(2);
    const payload = model.mock.lastCall![0]; expect(payload.tools).toEqual([]);
    const evidence = JSON.parse(payload.messages[1].content);
    expect(evidence).toMatchObject({ truncated: true, sampled: true, readLines: 3 });
    expect(evidence.excerpts).toContainEqual(expect.objectContaining({kind: 'css', startLine: 2, startColumn: 8, text: rule}));
    expect(evidence.excerpts.some((e:{kind:string}) => e.kind === 'js')).toBe(false);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000);
    try { await chat.sendMessage('具体是哪一行？'); } finally { clock.mockRestore(); }
    expect(assistant().content).toContain('没有可核验的本页快照');
    expect(model).toHaveBeenCalledTimes(2); expect(read).toHaveBeenCalledOnce();
  });
});
