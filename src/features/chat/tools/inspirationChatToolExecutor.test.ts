import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInspirationChatToolExecutor, resolveChatMediaCanvasInputIds } from './inspirationChatToolExecutor';
import { ChatImagePendingError, pendingImageNote } from './chatImageOutputOperation';
import { compactChatToolResult, compactChatToolResultForProvider } from './chatToolResult';
import { getSelectedChatSkill, loadChatSkills } from '../skills/chatSkills';

afterEach(() => vi.unstubAllGlobals());

const context = {
  userText: '执行测试',
  conversationId: 'conversation-1',
  messageId: 'message-1',
  recentMessages: [],
};

describe('image generation receipts', () => {
  const image = { media: [{ id: 'received', type: 'image', path: 'C:/fixture/image.png' }] };
  function fixture() {
    const generateMedia = vi.fn<() => Promise<unknown>>();
    const executor = createInspirationChatToolExecutor({
      executeExistingTool: vi.fn(), generateMedia, listWorkflowDescriptors: () => [], searchWeb: vi.fn(), createFile: vi.fn(),
    });
    return { generateMedia, executor };
  }

  it('keeps the original single request ID without changing ordinary errors', async () => {
    const { generateMedia, executor } = fixture();
    generateMedia.mockRejectedValueOnce(new ChatImagePendingError('job-A')).mockRejectedValueOnce(new Error('429 busy'));
    await expect(executor('edit_image', {}, context)).resolves.toMatchObject({
      partial: true, failed: 0, succeeded: 0, pendingCount: 1, error: expect.stringContaining('job-A'),
      pendingRequests: [{ index: 0, clientRequestId: 'job-A' }],
    });
    await expect(executor('edit_image', {}, context)).rejects.toThrow('429 busy');
    expect(generateMedia).toHaveBeenCalledTimes(2);
  });

  it('keeps a delivered image and two unresolved IDs without topping up or marking either as failed', async () => {
    const { generateMedia, executor } = fixture();
    generateMedia.mockResolvedValueOnce(image)
      .mockRejectedValueOnce(new ChatImagePendingError('job-B')).mockRejectedValueOnce(new ChatImagePendingError('job-C'));
    const receipt = await executor('generate_image', { count: 3 }, context);
    expect(generateMedia).toHaveBeenCalledTimes(3);
    expect(receipt).toMatchObject({
      ...image, requestedCount: 3, pendingCount: 2, failed: 0, succeeded: 1, failures: [], pendingNote: pendingImageNote,
      pendingRequests: [{ index: 1, clientRequestId: 'job-B' }, { index: 2, clientRequestId: 'job-C' }],
    });
  });

  it('preserves pending variant positions and actual failures through local and model compaction', async () => {
    const { generateMedia, executor } = fixture();
    generateMedia.mockRejectedValueOnce(new ChatImagePendingError('job-A')).mockResolvedValueOnce(image)
      .mockRejectedValueOnce(new Error('rejected'));
    const name = 'generate_image_variants';
    const receipt = await executor(name, { variants: ['A', 'B', 'C'].map(name => ({ name, prompt: 'option ' + name })) }, context);
    const provider = compactChatToolResultForProvider(name, compactChatToolResult(name, receipt));
    expect(generateMedia).toHaveBeenCalledTimes(3);
    expect(provider).toMatchObject({
      succeeded: 1, failed: 1, pendingCount: 1, pendingNote: pendingImageNote, pendingRequests: [{ index: 0, clientRequestId: 'job-A' }],
      results: [{ status: 'pending', variantIndex: 0 }, { status: 'completed', media: [{ id: 'received' }] }, { status: 'error', error: 'rejected' }],
    });
    expect(JSON.stringify(provider)).not.toContain('C:/fixture');
  });

  it('counts individual outputs within each attachment and preserves pending-only rows', async () => {
    const { generateMedia, executor } = fixture();
    generateMedia.mockResolvedValueOnce(image).mockRejectedValueOnce(new Error('rejected'))
      .mockRejectedValueOnce(new ChatImagePendingError('job-C')).mockRejectedValueOnce(new ChatImagePendingError('job-D'));
    const name = 'batch_image_operation';
    const receipt = await executor(name, { instruction: 'edit', outputCountPerImage: 2 }, {
      ...context, currentUserAttachments: ['A', 'B'].map(id => ({
        id, type: 'image', messageId: 'user', path: 'C:/fixture/' + id + '.png', createdAt: 1,
      })),
    });
    const provider = compactChatToolResultForProvider(name, compactChatToolResult(name, receipt));
    expect(generateMedia).toHaveBeenCalledTimes(4);
    expect(provider).toMatchObject({
      outputCounts: { requested: 4, succeeded: 1, failed: 1, pending: 2 }, pendingCount: 2, pendingNote: pendingImageNote,
      pendingRequests: [{ attachmentId: 'B', index: 0, clientRequestId: 'job-C' }, { attachmentId: 'B', index: 1, clientRequestId: 'job-D' }],
      results: [
        { attachmentId: 'A', status: 'partial', media: [{ id: 'received' }], failures: [{ index: 1, error: 'rejected' }] },
        { attachmentId: 'B', status: 'pending' },
      ],
    });
    expect(JSON.stringify(provider)).not.toContain('C:/fixture');
  });
});

describe('inspiration Chat tool executor', () => {
  it('saves a naturally requested agent into the same library and can activate it', async () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    });
    vi.stubGlobal('window', { dispatchEvent: () => true });
    const executor = createInspirationChatToolExecutor({
      executeExistingTool: vi.fn(), generateMedia: vi.fn(), listWorkflowDescriptors: () => [],
      searchWeb: vi.fn(), createFile: vi.fn(),
    });
    const args = { name: '产品设计师', description: '负责产品外观和 CMF', triggers: ['产品外观', 'CMF'], instructions: '先分析需求，再使用 image_gen.imagegen 给出三个方向。\n```python\nprint("unsupported")\n```', activate: true };
    const executionContext = { ...context, userText: '帮我创建一个产品设计智能体并启用' };
    const result = await executor('create_agent', args, executionContext) as Record<string, unknown>;
    expect(result.created).toBe(true);
    expect(result.activated).toBe(true);
    expect(loadChatSkills()).toHaveLength(1);
    expect(getSelectedChatSkill(context.conversationId)?.name).toBe('产品设计师');
    expect(loadChatSkills()[0].instructions).toContain('generate_image');
    expect(loadChatSkills()[0].instructions).not.toContain('print("unsupported")');
    const duplicate = await executor('create_agent', args, executionContext) as Record<string, unknown>;
    expect(duplicate.created).toBe(false);
    expect(loadChatSkills()).toHaveLength(1);
  });
  it('runs the real web-search bridge with a bounded result count', async () => {
    const searchWeb = vi.fn(async () => ({ results: [] }));
    const executor = createInspirationChatToolExecutor({
      executeExistingTool: vi.fn(),
      generateMedia: vi.fn(),
      listWorkflowDescriptors: () => [],
      searchWeb,
      createFile: vi.fn(),
    });
    await executor('web_search', { query: '今天的 AI 新闻', limit: 99 }, context);
    expect(searchWeb).toHaveBeenCalledWith('今天的 AI 新闻', 10);
    await executor('web_search', { query: '新闻', sourceDomain: null }, context);
    expect(searchWeb).toHaveBeenLastCalledWith('新闻', 6);
    await executor('web_search', { query: '  annual outlook  ', limit: 4, sourceDomain: 'Research.Example.ORG.' }, context);
    expect(searchWeb).toHaveBeenLastCalledWith('annual outlook', 4, 'research.example.org');
  });

  it.each(['', 'https://example.org', 'example.org:443', 'example.org/path', 'example.org other.org', 'example.org@other.org', '127.0.0.1', 'site:example.org', 42])(
    'rejects invalid source domain %j without making an unrestricted search', async sourceDomain => {
      const searchWeb = vi.fn();
      const executor = createInspirationChatToolExecutor({
        executeExistingTool: vi.fn(), generateMedia: vi.fn(), listWorkflowDescriptors: () => [], searchWeb, createFile: vi.fn(),
      });
      await expect(executor('web_search', { query: 'outlook', sourceDomain }, context)).rejects.toThrow('sourceDomain');
      expect(searchWeb).not.toHaveBeenCalled();
    },
  );

  it('reuses the existing canvas context executor', async () => {
    const executeExistingTool = vi.fn(async () => ({ selected: [] }));
    const executor = createInspirationChatToolExecutor({
      executeExistingTool,
      generateMedia: vi.fn(),
      listWorkflowDescriptors: () => [],
      searchWeb: vi.fn(),
      createFile: vi.fn(),
    });
    await executor('get_canvas_selection', {}, context);
    expect(executeExistingTool).toHaveBeenCalledWith(
      'app_get_context',
      { scopes: ['canvas'], detail: 'compact' },
      { userRequest: '执行测试' },
    );
  });

  it('caps asset searches before calling the existing asset search', async () => {
    const executeExistingTool = vi.fn(async () => ({ inspirationCandidates: [] }));
    const executor = createInspirationChatToolExecutor({
      executeExistingTool,
      generateMedia: vi.fn(),
      listWorkflowDescriptors: () => [],
      searchWeb: vi.fn(),
      createFile: vi.fn(),
    });
    await executor('search_assets', { query: '蓝色汽车', limit: 99 }, context);
    expect(executeExistingTool).toHaveBeenCalledWith(
      'drawer_search_inspirations',
      { query: '蓝色汽车', topK: 8 },
      { userRequest: '执行测试' },
    );
  });

  it('delegates media generation without creating a canvas node itself', async () => {
    const generateMedia = vi.fn(async () => ({ media: [{ id: 'image-1' }] }));
    const executor = createInspirationChatToolExecutor({
      executeExistingTool: vi.fn(),
      generateMedia,
      listWorkflowDescriptors: () => [],
      searchWeb: vi.fn(),
      createFile: vi.fn(),
    });
    await executor('generate_image', { prompt: '未来主义建筑' }, context);
    expect(generateMedia).toHaveBeenCalledWith('generate_image', { prompt: '未来主义建筑', count: 1 }, context);
  });

  it('keeps video generation on the existing media-generation bridge', async () => {
    const generateMedia = vi.fn(async () => ({ media: [{ id: 'video-1' }] }));
    const executor = createInspirationChatToolExecutor({
      executeExistingTool: vi.fn(),
      generateMedia,
      listWorkflowDescriptors: () => [],
      searchWeb: vi.fn(),
      createFile: vi.fn(),
    });
    await executor('generate_video', { prompt: '产品展示视频' }, context);
    expect(generateMedia).toHaveBeenCalledWith('generate_video', { prompt: '产品展示视频' }, context);
  });

  it.each([
    ['interpolate_video', 'frame-interpolation'],
    ['enhance_image', 'image-enhancement'],
    ['enhance_video', 'video-enhancement'],
    ['fuse_images', 'image-fusion'],
  ])('maps %s to the shared canvas media executor', async (toolName, toolType) => {
    const executeExistingTool = vi.fn(async () => ({ ok: true }));
    const executor = createInspirationChatToolExecutor({
      executeExistingTool,
      generateMedia: vi.fn(),
      listWorkflowDescriptors: () => [],
      searchWeb: vi.fn(),
      createFile: vi.fn(),
      getCanvasItems: () => [],
      getSelectedCanvasIds: () => [],
    });
    await executor(toolName, {}, context);
    expect(executeExistingTool).toHaveBeenCalledWith(
      'canvas_create_media_tool',
      { toolType, inputIds: [], autoRun: true },
      { userRequest: '执行测试' },
    );
  });

  it('resolves a Chat media id by provenance before falling back to the selected valid media', () => {
    const makeVideo = (id: string): import('../../canvasModel').CanvasImageItem => ({
      id,
      item: { id: `${id}-item`, type: 'video', content: id, createdAt: 1 },
      x: 0, y: 0, width: 320, height: 240,
    });
    const generated = {
      ...makeVideo('chat-video-node'),
      chatGeneratedMedia: { mediaId: 'chat-video-1', assetId: 'asset-video-1', mediaType: 'video' as const, generatedAt: 2 },
    };
    const selected = makeVideo('selected-video-node');
    expect(resolveChatMediaCanvasInputIds({
      canvasItems: [selected, generated],
      selectedIds: [selected.id],
      toolType: 'frame-interpolation',
      mediaId: 'chat-video-1',
    })).toEqual([generated.id]);
  });

  it('runs batch image jobs through the existing media generator one image at a time', async () => {
    const generateMedia = vi.fn(async (_name, args: Record<string, unknown>) => ({
      media: [{ id: String((args.referenceImages as string[])[0]), path: 'C:\\generated.png' }],
    }));
    const executor = createInspirationChatToolExecutor({
      executeExistingTool: vi.fn(),
      generateMedia,
      listWorkflowDescriptors: () => [],
      searchWeb: vi.fn(),
      createFile: vi.fn(),
    });
    const result = await executor('batch_image_operation', {
      instruction: '逐张改善构图',
      mode: 'one_per_image',
    }, {
      ...context,
      currentUserAttachments: [1, 2, 3].map(index => ({
        id: `attachment-${index}`,
        messageId: 'user-message',
        type: 'image',
        path: `C:\\source-${index}.png`,
        createdAt: index,
      })),
    }) as { succeeded: number };
    expect(result.succeeded).toBe(3);
    expect(generateMedia).toHaveBeenCalledTimes(3);
    expect(generateMedia.mock.calls.map(call => call[1].referenceImages)).toEqual([
      ['C:\\source-1.png'],
      ['C:\\source-2.png'],
      ['C:\\source-3.png'],
    ]);
  });

  it('runs different visual directions as independent count-one image jobs', async () => {
    const generateMedia = vi.fn(async (_name, args: Record<string, unknown>) => ({
      media: [{ id: String(args.prompt), path: 'C:\\generated.png' }],
    }));
    const executor = createInspirationChatToolExecutor({
      executeExistingTool: vi.fn(),
      generateMedia,
      listWorkflowDescriptors: () => [],
      searchWeb: vi.fn(),
      createFile: vi.fn(),
    });
    const result = await executor('generate_image_variants', {
      sharedRequirements: '保持同一个参考主体',
      variants: [
        { name: '自然方向', prompt: '天然材料与暖色' },
        { name: '科技方向', prompt: '金属材料与冷色' },
      ],
      referenceImages: ['C:\\reference.png'],
    }, context) as { succeeded: number };

    expect(result.succeeded).toBe(2);
    expect(generateMedia).toHaveBeenCalledTimes(2);
    expect(generateMedia.mock.calls.every(call => call[0] === 'generate_image')).toBe(true);
    expect(generateMedia.mock.calls.every(call => call[1].count === 1)).toBe(true);
    expect(generateMedia.mock.calls.every(call => (
      JSON.stringify(call[1].referenceImages) === JSON.stringify(['C:\\reference.png'])
    ))).toBe(true);
  });

  it('applies and then runs an existing workflow', async () => {
    const executeExistingTool = vi.fn(async (name: string) => (
      name === 'canvas_apply_workflow' ? { nodeId: 'workflow-node-1' } : { completed: true }
    ));
    const executor = createInspirationChatToolExecutor({
      executeExistingTool,
      generateMedia: vi.fn(),
      listWorkflowDescriptors: () => [],
      searchWeb: vi.fn(),
      createFile: vi.fn(),
    });
    await executor('run_workflow', { workflowId: 'workflow-1', inputIds: ['asset-1'] }, context);
    expect(executeExistingTool.mock.calls.map(call => call[0])).toEqual([
      'canvas_apply_workflow',
      'canvas_run_workflow',
    ]);
  });

  it('creates and saves a workflow without running it', async () => {
    const executeExistingTool = vi.fn(async () => ({ workflowId: 'workflow-1', nodeId: 'node-1' }));
    const executor = createInspirationChatToolExecutor({
      executeExistingTool,
      generateMedia: vi.fn(),
      listWorkflowDescriptors: () => [],
      searchWeb: vi.fn(),
      createFile: vi.fn(),
    });
    const steps = [{ id: 'image-1', type: 'image-generator', label: '主视觉', prompt: '生成产品主视觉' }];
    await executor('create_workflow', { label: '产品主视觉工作流', steps }, context);
    expect(executeExistingTool).toHaveBeenCalledWith('canvas_create_workflow', {
      label: '产品主视觉工作流',
      hint: undefined,
      steps,
      inputIds: [],
      autoRun: false,
    }, { userRequest: '执行测试' });
  });

  it('adds the active conversation id when creating a file', async () => {
    const createFile = vi.fn(async () => ({ files: [] }));
    const executor = createInspirationChatToolExecutor({
      executeExistingTool: vi.fn(),
      generateMedia: vi.fn(),
      listWorkflowDescriptors: () => [],
      searchWeb: vi.fn(),
      createFile,
    });
    await executor('create_file', { fileName: '报告.docx', format: 'docx', content: '# 报告' }, context);
    expect(createFile).toHaveBeenCalledWith({
      fileName: '报告.docx',
      format: 'docx',
      content: '# 报告',
      conversationId: 'conversation-1',
    });
  });
});


it('executes a six-output Chat tool request as six independent n=1 jobs',async()=>{
 let sequence=0;
 const generateMedia=vi.fn(async()=>({media:[{id:'generated-'+(++sequence),path:'C:/fixture/image-'+sequence+'.png',type:'image'}]}));
 const executor=createInspirationChatToolExecutor({executeExistingTool:vi.fn(),generateMedia,listWorkflowDescriptors:()=>[],searchWeb:vi.fn(),createFile:vi.fn()});
 const result=await executor('generate_image',{prompt:'six separate results',count:6},context) as any;
 expect(generateMedia).toHaveBeenCalledTimes(6);expect(result.media).toHaveLength(6);expect(result.partial).toBe(false);
 expect(generateMedia.mock.calls.every(call=>(call as any)[1].count===1)).toBe(true);
});


it('keeps at most ten active jobs even when React recreates executors between conversations',async()=>{
 const releases:Array<()=>void>=[];let active=0,peak=0,id=0;
 const generateMedia=vi.fn(async()=>{active++;peak=Math.max(peak,active);const slot=++id;await new Promise<void>(resolve=>releases.push(resolve));active--;return {media:[{id:String(slot),path:'C:/fixture/'+slot+'.png',type:'image'}]};});
 const input={executeExistingTool:vi.fn(),generateMedia,listWorkflowDescriptors:()=>[],searchWeb:vi.fn(),createFile:vi.fn()};
 const first=createInspirationChatToolExecutor(input)('generate_image',{prompt:'fixture',count:10},context);
 const second=createInspirationChatToolExecutor(input)('generate_image',{prompt:'fixture',count:10},{...context,conversationId:'second'});
 await vi.waitFor(()=>expect(releases).toHaveLength(10));expect(generateMedia).toHaveBeenCalledTimes(10);
 releases.splice(0).forEach(release=>release());await vi.waitFor(()=>expect(releases).toHaveLength(10));
 releases.splice(0).forEach(release=>release());await Promise.all([first,second]);expect(peak).toBe(10);expect(generateMedia).toHaveBeenCalledTimes(20);
});
