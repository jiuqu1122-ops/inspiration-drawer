import { describe, expect, it } from 'vitest';
import { getGeneratedFilesFromToolCall, getPublishedVideoFiles, type ChatMessage, type ChatToolCall } from '../model/chatTypes';
import { resolveDocumentGoal } from '../office/illustratedDocument';
import { resolvePresentationTurnText } from '../presentations/presentationTurn';
import { isChatFileDeliveryRequest } from '../presentations/chatPresentation';
import { buildChatPublicPageSourceContext, verifiedPublicPageAnswer } from './chatPublicPageSource';
import { finalizeOrphanedStreamingChatMessage, summarizeCompletedVisibleToolCalls, type ChatDeliveryContext } from './chatVisibleToolCompletion';
import { hasInterruptedWork, workArchiveText } from '../context/chatWorkArchive';
import { isPausedChatTask } from './chatPausedTask';

function call(toolName: string, result: unknown, args = {}, status: ChatToolCall['status'] = 'completed'): ChatToolCall {
  return { id: toolName, messageId: 'answer', toolName, status, createdAt: 1,
    resultJson: JSON.stringify(result), argumentsJson: JSON.stringify(args) };
}
const file = (name: string, format?: string) => ({ id: 'asset', name, path: '/fixture/' + name, format });
const image = call('generate_image', { media: [{ id: 'figure', type: 'image', path: '/fixture/figure.png' }] });
const claimed = '所有文件均已交付，请直接下载。';
const finish = (text: string, calls: ChatToolCall[] = [], context: ChatDeliveryContext = {}) =>
  summarizeCompletedVisibleToolCalls(calls, text, true, { finalText: claimed, ...context });

describe('terminal file delivery requires receipts for the current request', () => {
  const localBatch = '把这个文件里面的所有内部的图片上面都加入尺寸，尺寸统一成：17*20*0.5cm，所有的尺寸都是这个，在图片上面加入这个画尺寸的标注，但不要太影响图片里面的产品展示效果，全部做完后变成一个新的文件夹，但是还是要在这个文件目录下面';

  it.each(['run_command', 'todo_write'])('keeps a local batch result after %s without requesting a chat attachment', tool => {
    const result = finish(localBatch, [call(tool, { exitCode: 0 })], { finalText: '标注已完成，已保存到原目录下的「已标注」文件夹。' });
    expect(result).toBeNull();
    expect(isChatFileDeliveryRequest(localBatch)).toBe(false);
  });

  it.each(['需要一个新的文件夹', '全部保存到原文件夹下', '生成两个文件夹', '请输出两个文件夹', '要放到这个文件目录中'])('does not require receipts for a folder: %s', text => {
    expect(finish(text, [call('run_command', { exitCode: 0 })], { finalText: '已完成，已保存到新文件夹。' })).toBeNull();
    expect(isChatFileDeliveryRequest(text)).toBe(false);
  });

  it('still verifies explicit downloads and files alongside a folder destination', () => {
    expect(finish(localBatch + '，另外给我可下载的文件')).toMatchObject({ incomplete: true });
    expect(finish('请导出两个文件到原文件夹')).toMatchObject({ incomplete: true });
    expect(finish('保存到文件夹后给我一个文件')).toMatchObject({ incomplete: true });
  });

  it.each([
    ['出ppt', 'PPT 已经生成，可以下载。', 'pptx'],
    ['出ppt', '以下是逐页文字稿。', 'pptx'],
    ['帮我生成一个 .fig 文件', '可编辑设计文件已经生成，请下载。', 'sketch'],
    ['请生成 report.csv', 'The file is ready.', 'report.csv'],
    ['Create a file called "flight notes.xyz"', 'The file is ready.', 'flight notes.xyz'],
    ['帮我创建一个文件', '写好了。', '没有可确认交付的文件'],
    ['Create a PDF file', "I've saved the file.", 'pdf'],
    ['Deliver two separate files', 'Both files are ready for download.', '2'],
    ['请交付 补给.txt 和 轮值.csv', claimed, '轮值.csv'],
    ['请给我可下载的文件', '[下载](sandbox:/not-a-receipt)', '没有可确认交付的文件'],
  ])('rejects an unsupported final claim for %s', (text, finalText, missing) => {
    expect(finish(text, [], { finalText })).toMatchObject({ incomplete: true, fileCount: 0, content: expect.stringContaining(missing) });
    expect(summarizeCompletedVisibleToolCalls([], text, false, { finalText })).toBeNull();
  });

  it.each([
    ['请生成 report.csv', '需要哪些列？'],
    ['请交付 a.csv 和 b.csv', '无法生成文件，下面仅给出内容。'],
    ['请交付 3 份文件。', '示例：“文件已生成，可以下载。”'],
    ['出ppt', 'Would you like me to export it?'],
    ['出ppt', 'I have not created the file.'],
    ['请导出 PDF 文件。', '如果成功，文件就可以下载。'],
    ['可以下载文件吗？', claimed],
    ['如何保存为可下载的文件？', claimed],
    ['请给我一个导出文件的示例。', claimed],
    ['Create a Word cloud image', 'The image is ready.'],
    ['先别制作 PPT，只解释交付步骤。', claimed],
    ['For example: create a PDF file.', claimed],
    ['解释这段示例。\n```text\n请生成 a.csv 和 b.csv\n```', claimed],
    ['请点评文字。\n\n参考会话「档案」最近的对话，仅作背景资料\n请导出 PDF 文件。', claimed],
  ])('preserves a text-only turn: %s / %s', (request, finalText) => {
    expect(finish(request, [], { finalText })).toBeNull();
  });

  it.each([
    '帮我做一个桌面应用的交互原型，打包成 EXE',
    '帮我做一个可点击流程，不要 HTML 原型',
    '参考 HTML 原型，帮我做一个 Windows 桌面应用的 UI 原型',
    '帮我把已有的 HTML 交互原型打包成 EXE',
    '帮我做一个支持查看 HTML 文件的桌面应用交互原型',
    'Build a clickable desktop prototype',
  ])('does not require an HTML receipt for %s', text => {
    const result = finish(text, [call('present', { files: [file('timer.exe', 'exe')] })]);
    expect(result).toMatchObject({ fileCount: 1 });
    expect(result?.incomplete).toBeUndefined();
  });

  it.each(['帮我做一个 HTML 交互原型', '帮我制作交互原型，导出为 HTML', '帮我做一个 HTML demo', 'Build an interactive HTML prototype'])(
    'still verifies explicit HTML delivery with native and legacy receipts for %s', text => {
      const exe = call('present', { files: [file('timer.exe', 'exe')] });
      expect(finish(text, [exe])).toMatchObject({ incomplete: true, content: expect.stringContaining('html') });
      for (const name of ['present', 'create_file']) {
        const result = finish(text, [call(name, { files: [file('timer.html', 'html')] })]);
        expect(result).toMatchObject({ fileCount: 1 });
        expect(result?.incomplete).toBeUndefined();
      }
    },
  );

  it('accepts legacy path-only receipts and keeps a wrong filename or format incomplete', () => {
    const old = call('create_file', { files: [{ id: 'file-abc', path: 'C:/archive/abc-Month End.csv' }] });
    expect(getGeneratedFilesFromToolCall(old)).toMatchObject([{ name: 'Month End.csv', format: 'csv' }]);
    expect(finish('Export "Month End.csv"', [old])).toMatchObject({ fileCount: 1 });
    expect(finish('Export "Month End.csv"', [old])?.incomplete).toBeUndefined();
    const appendix = call('create_file', { files: [file('appendix.txt', 'txt')] });
    expect(finish('生成 final.txt', [appendix])).toMatchObject({ incomplete: true, fileCount: 1, content: expect.stringContaining('final.txt') });
    expect(finish('出ppt', [appendix])).toMatchObject({ incomplete: true, fileCount: 1, content: expect.stringContaining('pptx') });
    expect(finish('出ppt', [call('create_file', { files: [file('deck.PPTX')] })])?.incomplete).toBeUndefined();
  });

  it.each([
    call('web_search', { files: [file('deck.pptx', 'pptx')] }),
    call('create_file', { files: [file('deck.pptx', 'pptx')] }, {}, 'error'),
    call('create_file', { error: 'write failed', files: [file('deck.pptx', 'pptx')] }),
    call('create_file', { files: [{ name: 'deck.pptx', format: 'pptx', path: {} }] }),
    call('create_file', { reusedCompletedFile: true, originalToolCallId: 'another-turn' }),
  ])('rejects a missing or invalid file receipt (#%#)', receipt => {
    expect(finish('出ppt', [receipt])).toMatchObject({ incomplete: true, fileCount: 0 });
  });

  it('checks the actual embedded-image receipt for every requested document format', () => {
    const text = '请制作图文并茂的维修报告，交付 Word 和 PDF。';
    const doc = (name: string, embeddedImageCount: number) => call('create_file', {
      files: [{ ...file('guide.' + name, name), embeddedImageCount }],
    }, { documentImages: [{ imageAttachmentId: 'figure' }] });
    for (const calls of [[image], [image, doc('docx', 0)], [image, doc('docx', 1), doc('pdf', 0)]]) {
      expect(finish(text, calls)).toMatchObject({ incomplete: true, mediaCount: 1, content: expect.stringContaining('嵌图文件回执') });
    }
    const result = finish(text, [image, doc('docx', 1), doc('pdf', 1)]);
    expect(result).toMatchObject({ mediaCount: 1, fileCount: 2 });
    expect(result?.incomplete).toBeUndefined();
  });

  it('does not use a malformed sibling as evidence of the requested format', () => {
    const receipt = call('create_file', { files: [file('notes.txt', 'txt'), { name: 'deck.pptx', format: 'pptx', path: 123 }] });
    expect(finish('出ppt', [receipt])).toMatchObject({ incomplete: true, fileCount: 1, content: expect.stringContaining('pptx') });
  });

  it('uses a resolved conversation goal for the follow-up and counts only this turn’s outputs', () => {
    const message = (id: string, role: ChatMessage['role'], content: string, toolCalls: ChatToolCall[] = []): ChatMessage =>
      ({ id, role, content, toolCalls, conversationId: 'c', status: 'completed', attachments: [], createdAt: 1 });
    const history = [message('u', 'user', '制作一份 PPT'), message('a', 'assistant', '要哪种风格？')];
    const presentationText = resolvePresentationTurnText('开始做吧', history);
    expect(presentationText).toBeTruthy();
    expect(finish('开始做吧', [image], { presentationText })).toMatchObject({ incomplete: true, mediaCount: 1 });
    const newTopic = '生成一张海报';
    expect(finish(newTopic, [image], { presentationText: resolvePresentationTurnText(newTopic, history) })?.incomplete).toBeUndefined();

    const original = call('create_file', { files: [file('old.docx', 'docx')] }, { content: '原件正文' });
    const documentGoal = resolveDocumentGoal('我想要图文并茂', [message('old-answer', 'assistant', '', [original])], 'c', 'answer');
    expect(documentGoal?.source?.id).toBe('asset');
    expect(finish('我想要图文并茂', [image], { documentGoal })).toMatchObject({ incomplete: true, fileCount: 0, mediaCount: 1 });
  });

  it('accepts a turn-local format contract without a topic or tool-specific rule', () => {
    const context = { requiredFileFormats: ['.GPKG', 'csv'] };
    const index = call('create_file', { files: [file('index.csv')] });
    expect(finish('按刚才确认的格式交付', [index], context)).toMatchObject({ incomplete: true, content: expect.stringContaining('gpkg') });
    expect(finish('按刚才确认的格式交付', [index, call('create_file', { files: [file('map.gpkg')] })], context)?.incomplete).toBeUndefined();
    expect(finish('换个话题，解释坐标投影。')).toBeNull();
  });
});

describe('checking the actual output rather than a preview or a reference', () => {
  const present = (...names: string[]) => call('present', {
    source: 'dsh-native', nativeTool: 'present', files: names.map(name => file(name)),
  }, { files: names.map(path => ({ path })) });
  const preview = present('preview.png');
  const published = call('local_video', {
    source: 'local-render', media: [{ type: 'video', path: 'C:\\renders\\out.MP4', name: 'out.MP4' }],
  }, { operation: 'publish', path: 'renders/out.mp4' });

  it.each(['导出 out.mp4', '请导出 MP4 文件', 'Export as .mp4', '请交付一个文件'])('accepts a published local render for %s, shown once as media', request => {
    expect(getPublishedVideoFiles(published)).toEqual([{ name: 'out.MP4', path: 'C:\\renders\\out.MP4', format: 'mp4' }]);
    expect(getGeneratedFilesFromToolCall(published)).toEqual([]);
    const result = finish(request, [published]);
    expect(result).toMatchObject({ mediaCount: 1, fileCount: 0 });
    expect(result?.incomplete).toBeUndefined();
  });

  it('keeps the project and the published animation as independent requirements', () => {
    expect(finish('导出 .blend 和 MP4', [published])).toMatchObject({ incomplete: true, content: expect.stringContaining('blend') });
    expect(finish('导出 .blend 和 MP4', [present('scene.blend'), published])?.incomplete).toBeUndefined();
    expect(finish('请导出 final.mp4', [published])).toMatchObject({ incomplete: true, content: expect.stringContaining('final.mp4') });
  });

  it('rejects URLs, unrelated media, wrong sources, failed publication and non-publish observations', () => {
    const args = { operation: 'publish', path: 'out.mp4' };
    const output = { source: 'local-render', media: [{ type: 'video', path: '/tmp/out.mp4' }] };
    for (const candidate of [
      call('local_video', { ...output, media: [{ type: 'video', path: 'https://example.org/out.mp4' }] }, args),
      call('local_video', { ...output, media: [{ type: 'image', path: '/tmp/out.mp4' }] }, args),
      call('local_video', { ...output, source: 'reference' }, args),
      call('local_video', { ...output, error: 'failed' }, args),
      call('local_video', output, { ...args, operation: 'environment' }),
      call('local_video', output, args, 'error'),
      call('generate_video', output, args),
    ]) {
      expect(getPublishedVideoFiles(candidate)).toEqual([]);
      expect(finish('导出 out.mp4', [candidate])).toMatchObject({ incomplete: true, content: expect.stringContaining('out.mp4') });
    }
  });

  it.each([
    ['请导出 model.3dm 和 preview.png', 'model.3dm'],
    ['请导出「模型 A.3dm」和 preview.png', '模型 A.3dm'],
    ['交付 “鼠标.3MF”', '鼠标.3MF'],
    ['Export "part.7z"', 'part.7z'],
  ])('checks named artifacts with numeric-leading extensions for %s', (request, name) => {
    expect(finish(request, [preview])).toMatchObject({ incomplete: true, content: expect.stringContaining(name) });
    expect(finish(request, [preview, present(name)])?.incomplete).toBeUndefined();
  });

  it.each(['.blend', '3DM', 'MP4', 'EXE', 'ZIP', 'GLB', 'STEP'])('requires the explicitly requested %s format', format => {
    const request = '请导出 ' + format + ' 文件';
    const ext = format.replace(/^\./, '').toLowerCase();
    expect(finish(request, [preview])).toMatchObject({ incomplete: true, content: expect.stringContaining(ext) });
    expect(finish(request, [present('output.' + ext)])?.incomplete).toBeUndefined();
  });

  it.each(['如何导出 .blend？', '参考 model.3dm，导出 preview.png', '请生成 12.50', '先别生成 EXE'])('does not treat instructions, input examples or decimals as outputs for %s', request => {
    expect(finish(request, [preview])?.incomplete).toBeUndefined();
  });

  it.each(['office_render', 'document_render'])('retains %s previews on history cards without certifying the requested file', tool => {
    const rendered = call(tool, { files: [file('page.png')], media: [{ type: 'image', path: '/fixture/page.png' }],
      source: 'dsh-native', nativeTool: 'document_render' });
    expect(getGeneratedFilesFromToolCall(rendered)).toMatchObject([{ name: 'page.png' }]);
    expect(finish('请导出一个文件', [rendered])).toMatchObject({ incomplete: true, fileCount: 0 });
    const done = finish('请导出一个文件', [rendered, image, present('report.pdf')]);
    expect(done).toMatchObject({ mediaCount: 1, fileCount: 1 });
    expect(done?.incomplete).toBeUndefined();
  });

  it('uses the same validated file entries when showing cards and when checking completion', () => {
    const saved = file('kept.pdf');
    for (const failure of [{ error: 'failed' }, { outcomeUnknown: true }, { success: false }]) {
      const receipt = call('present', { files: [saved], ...failure });
      expect(getGeneratedFilesFromToolCall(receipt)).toEqual([]);
      expect(finish('导出 kept.pdf', [receipt])).toMatchObject({ incomplete: true, fileCount: 0 });
    }
    const partial = call('present', { files: [saved, { name: 'report.docx', path: {} },
      { name: 'report.docx', path: 'https://example.org/report.docx' }] });
    expect(getGeneratedFilesFromToolCall(partial).map(f => f.name)).toEqual(['kept.pdf']);
    expect(finish('请导出 report.docx', [partial])).toMatchObject({ incomplete: true, fileCount: 1 });
  });
});

describe('rehydrating an interrupted DSH turn', () => {
  const row = (content: string, toolCalls: ChatToolCall[] = []): ChatMessage => ({
    id: 'answer', conversationId: 'chat', role: 'assistant', status: 'streaming', createdAt: 1,
    dshTurnId: 'native-request', content, attachments: [], toolCalls,
  });
  const notice = '上次任务已暂停，可在此对话中继续。';

  it('passes a verified renderer exit and ambiguous tool outcome to the next turn without exposing arguments', () => {
    const prior = row('', [
      { id: 'saved', messageId: 'answer', toolName: 'read', status: 'completed', createdAt: 2, argumentsJson: '{}' },
      { id: 'busy', messageId: 'answer', toolName: 'generate_image_variants', status: 'running', createdAt: 3, argumentsJson: 'PRIVATE' },
    ]);
    const result = finalizeOrphanedStreamingChatMessage(prior, 100, null, '', undefined, 'out_of_memory');
    expect(result.content).not.toMatch(/内存不足|失败|中断|报错/);
    expect(result.content).toContain('已完成 1 个步骤');
    expect(result.content).toContain('最后完成');
    expect(result.content).toContain('待核对');
    expect(result.thinkingSteps).toContainEqual(expect.objectContaining({
      id: 'answer:thinking:renderer-exit', detail: expect.stringContaining('内存不足'), status: 'completed',
    }));
    expect(result.toolCalls[0]).toBe(prior.toolCalls[0]);
    expect(hasInterruptedWork(result)).toBe(true);
    const context = workArchiveText([result], 'chat', 500);
    expect(context).toContain('内存不足');
    expect(context).toContain('generate_image_variants');
    expect(context).not.toContain('PRIVATE');
    expect(workArchiveText([result], 'other', 500)).toBe('');
    expect(finalizeOrphanedStreamingChatMessage(prior, 100, null, '', undefined, 'renderer_exited').content).not.toContain('内存不足');
  });

  it('recognizes a persisted turn ID before any round or thinking step', () => {
    const restored = finalizeOrphanedStreamingChatMessage(row(''), 100);
    expect(restored).toMatchObject({
      status: 'cancelled', dshTurnId: 'native-request', content: notice, toolCalls: [],
    });
    expect(isPausedChatTask(restored)).toBe(true);
    expect(isPausedChatTask({ ...restored, id: 'wrong-owner' })).toBe(false);
    expect(isPausedChatTask({ ...restored, thinkingSteps: [] })).toBe(false);
    expect(isPausedChatTask({ ...restored, status: 'completed' })).toBe(false);
  });

  it('retains the exact saved text and marks the turn unconfirmed on repeated opens', () => {
    const text = '回答第一段。\n\n  第二段保留缩进。';
    const restored = finalizeOrphanedStreamingChatMessage(row(text), 100);
    expect(restored).toMatchObject({ status: 'cancelled', content: notice + '\n\n已保存的回复片段\n\n' + text });
    expect(finalizeOrphanedStreamingChatMessage(restored, 200)).toBe(restored);
    const terminal: ChatMessage = { ...row(text), status: 'completed' };
    expect(finalizeOrphanedStreamingChatMessage(terminal, 100)).toBe(terminal);
  });

  it('retains an actual verified page answer, including the source quote and its location', async () => {
    const url = 'https://example.org/fixture';
    const context = await buildChatPublicPageSourceContext({ kind: 'reuse', requestText: '查看主内容标签', snapshot: {
      requestedUrl: url, page: { url, status: 200, truncated: false, html: '<main>Public evidence</main>' },
      expires: Date.now() + 60_000, focus: '',
    } });
    if (context.kind !== 'ready') throw new Error(context.reason);
    const quote = '<main>';
    const excerpt = context.excerpts.find(e => e.text.includes(quote))!;
    const verified = verifiedPublicPageAnswer(context, { requestId: 'native-request', toolCalls: [],
      content: JSON.stringify({ findings: [{ id: excerpt.id, quote, explanation: '主内容使用语义标签。' }] }),
    });
    expect(verified).toContain(quote); expect(verified).toContain('主内容使用语义标签。');
    const message = row(verified);
    message.thinkingSteps = [{ id: 'answer:thinking:public-page-read', type: 'context', title: '已读取网页 HTML', status: 'completed' }];
    const restored = finalizeOrphanedStreamingChatMessage(message, 100);
    expect(restored).toMatchObject({ status: 'cancelled', content: notice + '\n\n已保存的回复片段\n\n' + verified });
  });

  it('keeps the file card and the actual failed receipt but discards the unconfirmed artifact claim', () => {
    const written = call('create_file', { files: [file('first.csv', 'csv')] });
    const failed = { ...call('create_file', { error: 'fixture disk full' }, {}, 'error'), id: 'second-call' };
    const pending = { ...call('create_file', {}, {}, 'running'), id: 'third-call', resultJson: null };
    const message = row(claimed, [written, failed, pending]);
    const restored = finalizeOrphanedStreamingChatMessage(message, 100);
    expect(restored.status).toBe('cancelled'); expect(restored.content).toContain(notice);
    expect(restored.content).toContain('first.csv');
    expect(restored.content).not.toContain(claimed);
    expect(restored.toolCalls.flatMap(getGeneratedFilesFromToolCall).map(f => f.name)).toEqual(['first.csv']);
    expect(restored.toolCalls.slice(0, 2)).toEqual([written, failed]);
    expect(restored.toolCalls[2]).toMatchObject({ status: 'cancelled', resultJson: expect.stringContaining('"outcomeUnknown":true') });
    expect(pending.status).toBe('running');
  });

  it('discards a file delivery claim without a receipt even when no tool row survived', () => {
    const restored = finalizeOrphanedStreamingChatMessage(row(claimed), 100, null, '出ppt');
    expect(restored.status).toBe('cancelled'); expect(restored.content).toContain(notice);
    expect(restored.content).toContain('pptx'); expect(restored.content).not.toContain(claimed);
  });

  it('recognizes prior DSH history by its step or scoped tool ID when there is no turn ID', () => {
    const old = row('persisted text');
    delete old.dshTurnId;
    old.thinkingSteps = [{ id: 'answer:thinking:dsh-session', type: 'context', title: 'DSH', status: 'running' }];
    expect(finalizeOrphanedStreamingChatMessage(old, 100).content).toContain(notice);
    const onlyCall = { ...old, thinkingSteps: [], toolCalls: [{ ...image, id: 'dsh-r1-t1-uuid' }] };
    expect(finalizeOrphanedStreamingChatMessage(onlyCall, 100)).toMatchObject({ status: 'cancelled', content: expect.stringContaining(notice) });
  });

  it('retains partial tool facts while distinguishing a dispatched job from a queued approval', () => {
    const source = row('第一段文字已经保存。\n\n接下来核对各段样式。', [
      call('run_command', { jobId: 'existing-job' }, {}, 'running'),
      call('write', { dispatched: false }, {}, 'running'),
      call('create_file', {}, {}, 'awaiting-approval'),
    ]);
    const paused = finalizeOrphanedStreamingChatMessage(source, 10);
    expect(paused.content).toContain('第一段文字已经保存。');
    expect(paused.content).toContain('待核对');
    expect(paused.toolCalls.map(item => item.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(paused.toolCalls.map(item => JSON.parse(item.resultJson!))).toEqual([
      { jobId: 'existing-job', taskPaused: true, outcomeUnknown: true },
      { dispatched: false, taskPaused: true }, { taskPaused: true },
    ]);
    expect(source.toolCalls[0].status).toBe('running');
  });

  it('does not count a background launch or pending paid image as a completed result', () => {
    const launch = call('run_command', { source: 'dsh-native', nativeTool: 'run_command', kind: 'background', jobId: 'job-1', pending: true });
    const image = call('generate_image', { pendingRequests: [{ index: 0, clientRequestId: 'private-id' }] });
    const paused = finalizeOrphanedStreamingChatMessage(row('', [launch, image]), 10);
    expect(paused.content).toContain('待核对');
    expect(paused.content).not.toMatch(/已完成|private-id/);
    const archive = workArchiveText([paused], 'chat', 420);
    expect(archive).toContain('"savedSteps":0');
    expect(archive).toContain('"unconfirmedTools":["generate_image","run_command"]');
    expect(archive).not.toContain('private-id');
    const output = call('job_output', { source: 'dsh-native', nativeTool: 'job_output', job: { id: 'job-1', status: 'completed' } },
      { job_id: 'job-1' });
    const settled = finalizeOrphanedStreamingChatMessage(row('', [launch, output]), 10);
    expect(settled.content).toContain('已完成 1 个步骤');
    expect(settled.content).not.toContain('待核对');
  });
});
