import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { checkPluginFileImport, requestedPluginDraft, validateChatPluginDraft } from './chatPluginDraft';
import { routeChatToolCall } from './chatToolRouter';
import * as layeredPsd from './chatLayeredPsd';

vi.mock('@tauri-apps/api/core', { spy: true });

describe('Chat tool router', () => {
  it('keeps Rhino document reads inside the active conversation and attachment reader', async () => {
    const context = { executionSource: 'rhino' as const, conversationId: 'one', messageId: 'turn', userText: '按图建模',
      recentMessages: [], signal: new AbortController().signal };
    const args = { attachmentId: 'drawing' };
    const input = { context, args, name: 'read_chat_attachment', executor: vi.fn(), workspacePermission: 'read_only' as const };
    const ipc = vi.mocked(invoke).mockResolvedValueOnce({ ...args, offset: 0, nextOffset: null, fileName: 'drawing.txt', text: '12 mm', totalBytes: 5 });
    try {
      await expect(routeChatToolCall(input)).resolves.toMatchObject({ requiresApproval: false, result: { text: '12 mm' } });
      expect(ipc).toHaveBeenCalledExactlyOnceWith('chat_read_attachment_page', { ...args, conversationId: 'one', offset: 0 });
      await expect(routeChatToolCall({ ...input, args: { ...args, conversationId: 'two' } })).rejects.toThrow('attachmentId');
      await expect(routeChatToolCall({ ...input, args: { ...args, path: 'C:/other.txt' } })).rejects.toThrow('attachmentId');
      await expect(routeChatToolCall({ ...input, context: { ...context, conversationId: '' } })).rejects.toThrow('所属');
      expect(ipc).toHaveBeenCalledOnce();
      expect(input.executor).not.toHaveBeenCalled();
    } finally { ipc.mockReset(); }
  });

  it('rejects a Rhino clarification without a live handler or with approval attached', async () => {
    const context = { executionSource: 'rhino' as const, conversationId: 'one', messageId: 'turn', toolCallId: 'q', userText: '', recentMessages: [] };
    const input = { context, name: 'ask_user_question', args: { questions: [] }, executor: vi.fn() };
    const openInteraction = vi.fn();
    await expect(routeChatToolCall(input)).rejects.toThrow('澄清');
    await expect(routeChatToolCall({ ...input, openInteraction, approved: true })).rejects.toThrow('澄清');
    await expect(routeChatToolCall({ ...input, openInteraction, context: { ...context, toolCallId: '' } })).rejects.toThrow('澄清');
    expect(openInteraction).not.toHaveBeenCalled();
    expect(input.executor).not.toHaveBeenCalled();
  });

  it('distinguishes imported geometry from a filename and size display', () => {
    const src = 'function Panel(e){ const file=e.target.files[0]; return file.name + file.size; }';
    const draft = { name: 'mesh-preview', description: 'Viewer', panel: { title: 'Viewer', source: src } };
    expect(() => checkPluginFileImport(draft, '导入箱壳 3D 模型推演')).toThrow('未发现读取模型内容');
    expect(() => checkPluginFileImport(draft, '列出文件名称和大小')).not.toThrow();
    expect(() => checkPluginFileImport({ ...draft, panel: { ...draft.panel, source: src.replace('file.name + file.size', 'file.arrayBuffer()') } }, '导入网格模型')).not.toThrow();
    const summaryOnly = { ...draft, panel: { ...draft.panel, source: src.replace('file.name + file.size', "file.text() + '未将网格用于变形计算'") } };
    expect(() => checkPluginFileImport(summaryOnly, '导入模型做偏差推演')).toThrow('导入的网格没有参与');
    expect(() => checkPluginFileImport(summaryOnly, '导入模型统计包围盒')).not.toThrow();
    expect(() => validateChatPluginDraft({ ...draft, version: 1, drawer: { entries: [] } })).toThrow('普通页面只需');
  });

  it.each([
    '\u5e2e\u6211\u751f\u6210\u4e00\u6bb5\u56fe\u7247\u63d0\u793a\u8bcd',
    'Write an image-generation prompt for a product render',
  ])('blocks image side effects for prompt-only requests: %s', async userText => {
    const executor = vi.fn();
    await expect(routeChatToolCall({
      name: 'generate_image',
      args: { prompt: 'A product render prompt' },
      context: { userText, conversationId: 'conversation-1', messageId: 'message-1', recentMessages: [] },
      executor,
    })).rejects.toThrow('not image generation');
    expect(executor).not.toHaveBeenCalled();
  });

  it.each(['generate_image', 'generate_video', 'enhance_image', 'enhance_video', 'interpolate_video', 'fuse_images'])('runs requested %s in workspace mode without a separate cost confirmation', async name => {
    const executor = vi.fn();
    const onExecuting = vi.fn();
    const context = { executionSource: 'desktop' as const, conversationId: 'chat-1', messageId: 'turn-1', userText: '处理这个素材', recentMessages: [] };
    const call = { name, args: { prompt: '处理这个素材' }, context, executor, onExecuting, approvalMode: 'ask' as const };
    expect((await routeChatToolCall({ ...call, workspacePermission: 'workspace' })).requiresApproval).toBe(false);
    expect(executor).toHaveBeenCalledOnce();
    expect(onExecuting).toHaveBeenCalledOnce();
    await routeChatToolCall({ ...call, workspacePermission: 'full' });
    expect(executor).toHaveBeenCalledTimes(2);
    await expect(routeChatToolCall({ ...call, workspacePermission: 'read_only', approved: true })).rejects.toThrow();
    expect(executor).toHaveBeenCalledTimes(2);
  });

  it('allows image generation when prompt writing is followed by an explicit render request', async () => {
    const executor = vi.fn(async () => ({ ok: true }));
    const result = await routeChatToolCall({
      name: 'generate_image',
      args: { prompt: 'A product render prompt' },
      context: {
        userText: '\u5148\u5e2e\u6211\u5199\u4e00\u6bb5\u56fe\u7247\u63d0\u793a\u8bcd\uff0c\u7136\u540e\u6309\u5b83\u751f\u6210\u4e00\u5f20\u56fe',
        conversationId: 'conversation-1', messageId: 'message-1', recentMessages: [],
      },
      executor,
    });
    expect(result.requiresApproval).toBe(false);
    expect(executor).toHaveBeenCalledOnce();
  });
  it('prepares the PSD quote and executes once without a fee approval while retaining read-only denial', async () => {
    const plan: layeredPsd.LayeredPsdProposal = { sourceId: 'source', sourceName: 'source.png', prompt: 'Separate the speaker',
      fileName: 'speaker.psd', requestId: 'layer-one', offer: { creditsPerRequest: '340', creditsPerOutputImage: '20' }, referenceUpload: false };
    const propose = vi.spyOn(layeredPsd, 'proposeLayeredPsd').mockResolvedValue(plan);
    try {
      const executor = vi.fn(async () => ({ chargedCredits: '40', files: [] }));
      const call = { name: 'create_layered_psd', args: { prompt: plan.prompt }, executor, approvalMode: 'ask' as const,
        context: { executionSource: 'desktop' as const, conversationId: 'chat-1', messageId: 'turn-1', userText: '把这张图做成PSD', recentMessages: [] } };
      await expect(routeChatToolCall({ ...call, workspacePermission: 'read_only', approved: true })).rejects.toThrow('仅允许查看');
      expect(propose).not.toHaveBeenCalled(); expect(executor).not.toHaveBeenCalled();
      await expect(routeChatToolCall({ ...call, workspacePermission: 'workspace' })).resolves.toMatchObject({
        requiresApproval: false, permission: { requiresConfirmation: false }, result: { chargedCredits: '40' },
      });
      expect(propose).toHaveBeenCalledOnce();
      expect(executor).toHaveBeenCalledExactlyOnceWith(call.name, call.args, { ...call.context, approvedLayeredPsd: plan });
      propose.mockRejectedValueOnce(new Error('钱包余额不足'));
      await expect(routeChatToolCall({ ...call, workspacePermission: 'workspace' })).rejects.toThrow('钱包余额不足');
      expect(executor).toHaveBeenCalledOnce();
    } finally { propose.mockRestore(); }
  });
  it('routes explicit agent creation to local storage without an extra approval', async () => {
    const executor = vi.fn(async () => ({ created: true, id: 'agent-1' }));
    const context = { userText: '创建一个产品设计智能体', conversationId: 'conversation-1', messageId: 'message-1', recentMessages: [] };
    const result = await routeChatToolCall({
      name: 'create_agent',
      args: { name: '产品设计师', description: '设计产品外观', triggers: ['外观'], instructions: '先分析需求。' },
      context, executor, approvalMode: 'ask',
    });
    expect(result.requiresApproval).toBe(false);
    expect(executor).toHaveBeenCalledOnce();
    await expect(routeChatToolCall({ name: 'create_agent', args: { name: '空' }, context, executor }))
      .rejects.toThrow('技能指令');
  });
  it('runs an explicit batch image operation without a second confirmation', async () => {
    const executor = vi.fn(async () => ({ ok: true }));
    const onExecuting = vi.fn();
    const result = await routeChatToolCall({
      name: 'batch_image_operation',
      args: {
        analysisSummary: '分别保持主体并统一增加英文说明。',
        instruction: '为每张图片独立排版并增加英文说明',
        mode: 'one_per_image',
      },
      context: {
        userText: '帮我把这几张图都排一下版',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        recentMessages: [],
      },
      executor,
      approvalMode: 'ask',
      onExecuting,
    });

    expect(result.requiresApproval).toBe(false);
    expect(onExecuting).toHaveBeenCalledOnce();
    expect(executor).toHaveBeenCalledOnce();
  });

  it('runs image generation after a short continuation without a second confirmation', async () => {
    const executor = vi.fn(async () => ({ ok: true }));
    const result = await routeChatToolCall({
      name: 'generate_image',
      args: { prompt: '按前面的方案制作完整作品集展板' },
      context: {
        userText: '开始',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        recentMessages: [],
      },
      executor,
      approvalMode: 'ask',
    });

    expect(result.requiresApproval).toBe(false);
    expect(executor).toHaveBeenCalledOnce();
  });

  it('blocks a merged count request when the user asked for independent semantic variants', async () => {
    const executor = vi.fn();
    await expect(routeChatToolCall({
      name: 'generate_image',
      args: { prompt: '方向 A；方向 B；方向 C', count: 3 },
      context: {
        userText: '生成三个不同方向，每个方向各自出一张图',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        recentMessages: [],
      },
      executor,
    })).rejects.toThrow('generate_image_variants');
    expect(executor).not.toHaveBeenCalled();
  });

  it('returns an explicit one-board count conflict before execution without rewriting the model request', async () => {
    const executor = vi.fn(async (_name, args: Record<string, unknown>) => args);
    const args = { prompt: '三个方案横向并排展示', count: 3 };
    await expect(routeChatToolCall({
      name: 'generate_image',
      args,
      context: {
        userText: '生成一张图，里面并排展示三个不同方案',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        recentMessages: [],
      },
      executor,
    })).rejects.toThrow('count=1');
    expect(args.count).toBe(3);
    expect(executor).not.toHaveBeenCalled();
  });

  it.each([
    ['生成三种配色，不要拼在一张图里，分开给我。', 3],
    ['生成两个不同方案，不要拼图。', 2],
    ['生成两张图，每一张图都要包含两种配色方案。', 2],
  ] as const)('keeps the requested count and variants for %s', async (userText, count) => {
    const context = { userText, conversationId: 'chat', messageId: 'turn', recentMessages: [] };
    const executor = vi.fn(async (_name, args: Record<string, unknown>) => args);
    await routeChatToolCall({ name: 'generate_image', args: { prompt: '方案', count }, context, executor });
    expect(executor).toHaveBeenCalledWith('generate_image', expect.objectContaining({ count }), expect.any(Object));
    const variants = Array.from({ length: count }, (_, i) => ({ name: 'v' + i, prompt: 'p' + i }));
    await routeChatToolCall({ name: 'generate_image_variants', args: { variants }, context, executor });
    expect(executor).toHaveBeenCalledWith('generate_image_variants', expect.objectContaining({ variants }), expect.any(Object));
  });

  it('rejects an independent-variants tool when the user explicitly requested one comparison board', async () => {
    await expect(routeChatToolCall({
      name: 'generate_image_variants',
      args: {
        sharedRequirements: '统一布局',
        variants: [{ name: 'A', prompt: '方案 A' }, { name: 'B', prompt: '方案 B' }],
      },
      context: {
        userText: '把两个不同方向放在同一张图里对比',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        recentMessages: [],
      },
      executor: vi.fn(),
    })).rejects.toThrow('同一张图');
  });

  it('runs a requested workflow without a separate cost confirmation', async () => {
    const executor = vi.fn(async () => ({ ok: true }));
    const result = await routeChatToolCall({
      name: 'run_workflow',
      args: { workflowId: 'workflow-1', inputIds: [] },
      context: {
        userText: '运行这个工作流',
        executionSource: 'desktop',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        recentMessages: [],
      },
      executor,
      workspacePermission: 'workspace',
      approvalMode: 'ask',
    });

    expect(result.requiresApproval).toBe(false);
    expect(executor).toHaveBeenCalledOnce();
  });

  it('routes workflow creation as a safe write and does not run it', async () => {
    const executor = vi.fn(async () => ({ workflowId: 'workflow-1' }));
    const steps = [{ id: 'image-1', type: 'image-generator', label: '主视觉', prompt: '生成产品主视觉' }];
    const result = await routeChatToolCall({
      name: 'create_workflow',
      args: { label: '产品主视觉工作流', steps },
      context: {
        userText: '创建一个产品主视觉工作流',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        recentMessages: [],
      },
      executor,
      approvalMode: 'ask',
    });
    expect(result.requiresApproval).toBe(false);
    expect(result.permission.riskLevel).toBe('safe_write');
    expect(executor).toHaveBeenCalledWith('create_workflow', { label: '产品主视觉工作流', steps }, expect.any(Object));
  });

  it('accepts the legacy selected-shapes alias from persisted Chat sessions', async () => {
    const executor = vi.fn(async (name: string) => ({ name }));
    const result = await routeChatToolCall({
      name: 'get_canvas_selected_shapes',
      args: {},
      context: {
        userText: 'read current canvas selection',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        recentMessages: [],
      },
      executor,
      approvalMode: 'auto',
    });

    expect(executor).toHaveBeenCalledWith('get_canvas_selection', {}, expect.any(Object));
    expect(result.result).toEqual({ name: 'get_canvas_selection' });
  });
});

describe('direct plugin drafts', () => {
  const context = { userText: '', conversationId: 'chat-conversation-one', messageId: 'answer', toolCallId: 'turn',
    executionSource: 'desktop' as const, productProfile: 'chat' as const, recentMessages: [] };
  const args = { name: 'draft-tool', description: 'Counter', source: 'export function apply(ctx) {}' };
  it.each([
    ['创建一个灵感抽屉插件', 'save'],
    ['给灵感抽屉开发一个插件并安装', 'install'],
    ['帮我写一个插件，做好后直接使用', 'install'],
    ['帮我写个插件并使用', 'install'],
    ['创建一个插件，需要提供安装指南', 'save'],
    ['开发一个插件，先不要启用', 'save'],
    ['做一个插件，使用 React 和 JavaScript', 'save'],
    ['build and install a Drawer plugin', 'install'],
    ['create a plugin without installing it', 'save'],
    ['帮我安装这个插件', undefined],
    ['帮我开发一个 Chrome 插件', undefined],
    ['把 Chrome 插件适配到灵感抽屉', 'save'],
    ['不要做一个新插件', undefined],
    ['如何开发插件？', undefined],
    ['不要保存插件，只要讲解', undefined],
  ])('uses only the requested action for %s', (userText, expected) => {
    expect(requestedPluginDraft({ ...context, userText: userText! })).toBe(expected);
  });
  it('uses the last user request to clarify a plugin host without carrying authorization into unrelated work', () => {
    const prior = { id: 'u', role: 'user' as const, conversationId: context.conversationId,
      content: '能把刚才的工具接进我常用的软件，当成一个扩展吗？', status: 'completed' as const, createdAt: 1, attachments: [], toolCalls: [] };
    const intent = (userText: string) => requestedPluginDraft({ ...context, recentMessages: [prior], userText });
    expect(intent('对，就装进灵感抽屉。')).toBe('install');
    expect(intent('继续帮我写报告')).toBeUndefined();
    expect(requestedPluginDraft({ ...context, recentMessages: [{ ...prior, role: 'assistant' }], userText: '好的，安装' })).toBeUndefined();
  });
  it('does not create an archive from unsolicited model output', async () => {
    const executor = vi.fn();
    await expect(routeChatToolCall({ name: 'create_dsh_plugin', args, context: { ...context, userText: '检查当前的插件' },
      workspacePermission: 'full', executor })).rejects.toThrow('没有明确要求');
    expect(executor).not.toHaveBeenCalled();
  });
  it('still runs native syntax and panel checks before writing in full mode', async () => {
    const ipc = vi.mocked(invoke).mockReset().mockResolvedValueOnce('C:/fixture')
      .mockResolvedValueOnce({ prepared: false, repair: { section: 'source', message: '脚本有误' } });
    const executor = vi.fn();
    try {
      await expect(routeChatToolCall({ name: 'create_dsh_plugin', args, context: { ...context, userText: '给我做一个插件并安装' },
        workspacePermission: 'full', executor })).rejects.toThrow('脚本有误');
      expect(executor).not.toHaveBeenCalled();
      expect(ipc).toHaveBeenCalledTimes(2);
    } finally { ipc.mockReset(); }
  });
});

describe('agent creation write guard', () => {
  const args = { name: 'An agent', description: 'A reusable assistant', triggers: ['research'], instructions: 'Analyze the task.' };
  const context = { conversationId: 'intent-test', messageId: 'assistant-current', recentMessages: [] };
  it.each([
    '我做了个玄学事务所的智能体，帮我做一个封面',
    '帮我做一个智能体的封面',
    '不要创建智能体，帮我做个封面',
    'Make a cover for my research agent',
  ])('rejects a model-misrouted persistence call before any executor write: %s', async userText => {
    const executor = vi.fn();
    await expect(routeChatToolCall({ name: 'create_agent', args, context: { ...context, userText }, executor, approved: true, approvalMode: 'auto' })).rejects.toThrow('没有要求新建智能体');
    expect(executor).not.toHaveBeenCalled();
  });
  it('preserves agent-purpose clarification using real conversation history', async () => {
    const executor = vi.fn(async () => ({ created: true }));
    const messages = [
      { id: 'u', conversationId: 'intent-test', role: 'user' as const, content: '帮我创建一个技能', status: 'completed' as const, createdAt: 1, attachments: [], toolCalls: [] },
      { id: 'a', conversationId: 'intent-test', role: 'assistant' as const, content: '你希望这个技能负责什么任务？', status: 'completed' as const, createdAt: 2, attachments: [], toolCalls: [] },
    ];
    const result = await routeChatToolCall({ name: 'create_agent', args, context: { ...context, userText: '负责产品外观分析', recentMessages: messages }, executor });
    expect(result.requiresApproval).toBe(false);expect(executor).toHaveBeenCalledOnce();
  });
  it('asks before keeping a proposed knowledge file and rejects cross-chat or explicitly excluded files', async () => {
    const executor = vi.fn(async () => ({ created: true }));
    const attachment = { id: 'manual', messageId: 'upload', type: 'file' as const, path: 'C:/fixture/maintenance.pdf', createdAt: 1 };
    const upload = { id: 'upload', conversationId: context.conversationId, role: 'user' as const, content: '', status: 'completed' as const,
      createdAt: 1, attachments: [attachment], toolCalls: [] };
    const request = { name: 'create_agent', args: { ...args, knowledgeAttachmentIds: [attachment.id] }, executor,
      workspacePermission: 'workspace' as const, approvalMode: 'auto' as const,
      context: { ...context, executionSource: 'desktop' as const, recentMessages: [upload], userText: '帮我创建一个维护智能体' } };
    await expect(routeChatToolCall(request)).resolves.toMatchObject({ requiresApproval: true, proposal: { knowledgeFiles: ['maintenance.pdf'] } });
    await expect(routeChatToolCall({ ...request, context: { ...request.context, conversationId: 'other-chat' }, approved: true })).rejects.toThrow('当前对话');
    await expect(routeChatToolCall({ ...request, context: { ...request.context, userText: '帮我创建维护智能体，但不要保存知识库。' }, approved: true })).rejects.toThrow('用户要求不保存');
    expect(executor).not.toHaveBeenCalled();
    await expect(routeChatToolCall({ ...request, approved: true })).resolves.toMatchObject({ result: { created: true } });
    expect(executor).toHaveBeenCalledOnce();
    executor.mockClear();
    for (const suffix of ['', '，但不要保存知识库或启用', '，保存为知识库智能体']) {
      const routed = await routeChatToolCall({ ...request, workspacePermission: 'full',
        context: { ...request.context, userText: request.context.userText + suffix } });
      expect(routed.requiresApproval).toBe(false);
      expect(executor).toHaveBeenLastCalledWith('create_agent', args, expect.anything());
    }
    await routeChatToolCall({ ...request, workspacePermission: 'full',
      context: { ...request.context, userText: '帮我创建一个维护智能体，并把附件加入知识库' } });
    expect(executor).toHaveBeenLastCalledWith('create_agent', request.args, expect.anything());
    const privateUpload = { ...upload, id: 'private', attachments: [{ ...attachment, messageId: 'private', id: 'private-doc', path: 'C:/private/finance.pdf' }] };
    await expect(routeChatToolCall({ ...request, approved: true,
      context: { ...request.context, recentMessages: [{ ...upload, id: 'wrong-owner' }] } })).rejects.toThrow('当前对话');
    await routeChatToolCall({ ...request, workspacePermission: 'full',
      args: { ...request.args, knowledgeAttachmentIds: [attachment.id, 'private-doc'], activate: true },
      context: { ...request.context, recentMessages: [privateUpload, upload],
        userText: '请创建一个维护智能体，并把 maintenance.pdf 加入知识库，先不要启用。' } });
    expect(executor).toHaveBeenLastCalledWith('create_agent', { ...request.args, activate: false }, expect.anything());
    await expect(routeChatToolCall({ ...request, workspacePermission: 'full',
      context: { ...request.context, conversationId: 'other-chat' } })).rejects.toThrow('当前对话');
  });
});
