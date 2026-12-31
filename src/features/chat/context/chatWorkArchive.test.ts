import { describe, expect, it } from 'vitest';
import type { ChatMessage, ChatToolCall } from '../model/chatTypes';
import { estimateChatTokens } from './chatContextBudget';
import { buildChatContext, buildSummaryRequestMessages } from './chatContextBuilder';
import { chatRuntimeTaskState, composeChatRuntimeTurn, type PreparedChatRuntimeContext } from './chatRuntimeContext';
import { isChatSummaryTurn } from './chatSearchArchive';
import { upsertChatThinkingStep } from '../runtime/chatThinkingRuntime';
import { workArchiveText } from './chatWorkArchive';
import { finalizeOrphanedStreamingChatMessage } from '../runtime/chatVisibleToolCompletion';

const message = (id: string, role: ChatMessage['role'], content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id, role, conversationId: 'thread', content, createdAt: 100, status: 'completed', toolCalls: [], attachments: [], ...extra,
});
const call = (toolName: string, result: unknown, extra: Partial<ChatToolCall> = {}): ChatToolCall => ({
  id: 'dsh-r1-t1-' + toolName, messageId: 'reply', status: 'completed', toolName,
  argumentsJson: '{"command":"SECRET_ARGUMENT"}', resultJson: JSON.stringify(result), createdAt: 20, ...extra,
});
const latest = message('next', 'user', '继续修改上一个版本');
const model = call('create_forma_model', {
  source: 'forma-model', operation: 'build', modelId: 'model-A', revision: 3, code: 'SECRET_CODE',
  modelPath: 'C:/private/鼠标.glb', previewPath: 'C:/private/view.png', files: [{ path: 'C:/private/鼠标.glb', format: 'glb' }],
});
const render = call('local_video', { source: 'local-render', media: [{ type: 'video', path: 'out/demo.mp4' }] });
const scene = call('mcp__blender__get_scene_info', { objectCount: 4, file: 'C:\\private\\demo.blend', raw: 'SECRET_SCENE' });
const write = call('write', { path: 'src/app.ts', after: 'SECRET_SOURCE' });
const failed = call('run_command', { stderr: 'SECRET_ERROR' }, { status: 'error' });

it('carries the latest public progress, checklist and uncertain jobs through a pause without replay or exposing private fields', () => {
  const source = message('reply', 'assistant', '', { status: 'streaming', dshTurnId: 'run', reasoning: 'SECRET_REASONING',
    toolCalls: [
      write, call('todo_write', { todos: [{ content: '完成骨架', status: 'completed' }, { content: '调整间距', status: 'in_progress' }] }),
      call('run_command', { stdout: 'SECRET_OUTPUT' }, { status: 'running' }),
      call('generate_image_variants', {}, { status: 'running' }),
    ],
  });
  const latest = upsertChatThinkingStep(source, 'progress-stage-2', {
    type: 'progress', title: '进度', status: 'completed', detail: '页面骨架搭好了。\nC:/private/source.js\nsecret: SECRET_CODE',
  });
  const paused = finalizeOrphanedStreamingChatMessage(latest, 150);
  expect(paused.content).toContain('清单已完成 1/2 项');
  expect(paused.content).toContain('页面骨架搭好了。');
  expect(paused.content).toContain('调整间距');
  expect(paused.content).not.toMatch(/SECRET_|private|中断|失败/);
  const text = workArchiveText([paused], 'thread', 800);
  expect(text).toContain('"turn":"paused"');
  expect(text).toContain('"unconfirmedTools":["run_command","generate_image_variants"]');
  expect(text).toContain('"status":"unknown"');
  expect(text).toContain('"assistantProgress":"页面骨架搭好了。"');
  expect(text).toContain('调整间距');
  expect(text).toContain('src/app.ts');
  expect(text).not.toMatch(/SECRET_|private|rendererExit/);
  expect(workArchiveText([paused], 'wrong', 800)).toBe('');
});

function present(id: string, names: string[], delivered: string[]) {
  const file = (name: string) => 'C:/private/' + name;
  const blocked = names.filter(name => !delivered.includes(name));
  return call('present', {
    source: 'dsh-native', nativeTool: 'present',
    ...(delivered.length ? { files: delivered.map(name => ({ name, path: '/private/outputs/' + id + '/' + name, sourcePath: file(name) })) }
      : { error: 'INTERNAL_TRANSPORT', stderr: 'Command dropped.' }),
    ...(delivered.length && blocked.length ? { partial: true, unavailableInputs: blocked.map(file) } : {}),
  }, { id, status: delivered.length ? 'completed' : 'error', argumentsJson: JSON.stringify({ files: names.map(name => ({ path: file(name) })) }) });
}

describe('bounded work history', () => {
  it('keeps the prior interrupted work across failed sends without promoting older unrelated turns', async () => {
    const interrupted = message('reply', 'assistant', 'RAW_TRANSPORT', { status: 'error', toolCalls: [write, failed] });
    const retry = message('retry', 'user', 'x'.repeat(14_000));
    const errors = ['MODEL_CONTEXT_NETWORK', '提交后台任务失败', ''].map((content, index) =>
      message('network-' + index, 'assistant', content, { status: 'error' }));
    const question = { ...latest, content: '下一步呢？' };
    const taskState = chatRuntimeTaskState({ goal: '', userText: question.content, calls: [] });
    const summary = { conversationId: 'thread', throughMessageId: interrupted.id, summary: '原任务', updatedAt: 120 };
    for (const compacted of [undefined, summary]) {
      let manifest!: PreparedChatRuntimeContext['manifest'];
      const messages = await buildChatContext({
        messages: [interrupted, message('first', 'user', '嗯'), errors[0], message('again', 'user', 'OK'), errors[1], retry, errors[2],
          message('foreign', 'assistant', 'other', { conversationId: 'other' }), question],
        latestUserMessage: question, summary: compacted, budget: { recentMessagesBudget: 4_000, maxContextTokens: 24_000 },
        runtimeContext: { taskState, reservedTokens: 12_096, taskSource: { id: 'task', revision: '1', kind: 'task-journal', trust: 'data' } },
        onContextManifest: value => { manifest = value; },
      });
      const turn = await composeChatRuntimeTurn({ messages, tools: [], taskState, conversationId: 'thread', runId: 'run',
        maxTokens: 24_000, prepared: { messages, manifest } });
      for (const snapshot of [manifest, turn.manifest]) {
        expect(snapshot.sources.find(source => source.source.id === 'prior-work-receipts'))
          .toMatchObject({ included: true, layer: 'task', source: { trust: 'data' } });
      }
      expect(turn.messages.some(row => row.role === 'tool' || row.tool_calls)).toBe(false);
      expect(JSON.stringify(turn.messages)).toContain('src/app.ts');
      expect(JSON.stringify(turn.messages)).not.toMatch(/SECRET_|RAW_|MODEL_CONTEXT_NETWORK|提交后台任务失败/);
    }
    let manifest!: PreparedChatRuntimeContext['manifest'];
    await buildChatContext({ messages: [interrupted, message('done', 'assistant', '已完成'), ...errors, question],
      latestUserMessage: question, onContextManifest: value => { manifest = value; },
      runtimeContext: { taskState, taskSource: { id: 'task', revision: '1', kind: 'task-journal', trust: 'data' } } });
    expect(manifest.sources.find(source => source.source.id === 'prior-work-receipts')?.layer).toBe('conversation');
  });

  it('preserves the latest plan and output before long command tails using only sanitized receipt data', () => {
    const reply = message('reply', 'assistant', 'RAW_FAILURE', { status: 'error', toolCalls: [
      call('todo_write', { todos: [{ content: '已过期的方案', status: 'pending' }] }, { id: 'old-plan' }),
      call('write', { path: 'C:\\private\\模型草稿.blend', content: 'RAW_FILE' }),
      call('todo_write', { todos: [
        { content: '制作模型草稿', status: 'completed' },
        { content: '检查装配间隙', status: 'in_progress' },
        { content: '制作交付预览', status: 'pending' },
        { content: 'C:\\private\\file.exe', status: 'pending' },
        { content: 'token SECRET_TOKEN', status: 'pending' },
        { content: '执行 `sh -c RAW_SCRIPT`', status: 'pending' },
        { content: 'git status', status: 'pending' },
      ] }),
      ...Array.from({ length: 40 }, (_, i) => call('rhino_native_get_context', { objectCount: 4 }, { id: 'check-' + i })),
      ...Array.from({ length: 170 }, (_, i) => call('run_command', { exitCode: 0, stdout: 'RAW_LOG' }, { id: 'cmd-' + i })),
    ] });
    const archive = workArchiveText([reply], 'thread', 960);
    for (const content of ['模型草稿.blend', '制作模型草稿', '检查装配间隙', '制作交付预览', '"pending":5']) expect(archive).toContain(content);
    expect(archive).not.toMatch(/已过期的方案|private|SECRET_|RAW_|file\.exe|git status/);
    expect(estimateChatTokens(archive)).toBeLessThanOrEqual(960);
  });

  it('quotes a matching historical finish only as filtered assistant prose and prefers a retained answer', async () => {
    const content = '未交付：all.pdf。已完成结果保留；没有自动重新发起付费任务。';
    const finish = call('finish_task', { summary: content, incomplete: true }, {
      argumentsJson: JSON.stringify({ summary: '先前已核对样本。\nstdout: RAW_TEXT\n[详情](https://example.org)' }),
    });
    const reply = message('reply', 'assistant', content, { status: 'error', toolCalls: [present('one', ['p.pdf'], ['p.pdf']), finish] });
    const history = await buildChatContext({ messages: [reply, latest], latestUserMessage: latest });
    const body = history.map(row => row.content).join('\n');
    expect(body).toContain('"assistantExplanation":"先前已核对样本。"');
    expect(body).toContain('未经核验');
    expect(body).toContain('"deliveredCount":1');
    expect(body).not.toMatch(/finish_task|RAW_TEXT|example\.org|all\.pdf/);
    const updated = upsertChatThinkingStep(reply, 'delivery-answer', {
      type: 'context', status: 'completed', title: '已保留答复', detail: '更新后的答复。',
    });
    const archive = workArchiveText([updated], 'thread', 420);
    expect(archive).toContain('更新后的答复');
    expect(archive).not.toContain('先前已核对样本');
    expect(workArchiveText([{ ...reply, content: '其他终态' }], 'thread', 420)).not.toContain('先前已核对样本');
  });

  it('reconciles a long interrupted delivery across summary and both DSH budgets without replaying the work', async () => {
    const parts = Array.from({ length: 7 }, (_, i) => 'part-' + (i + 1) + '.zip');
    const calls = [
      call('mcp__studio__write', { outcomeUnknown: true }, { status: 'error' }),
      present('original', ['bundle.zip'], []),
      present('batch', parts, parts.slice(0, 6)),
      present('retry', [parts[6]], [parts[6]]),
      present('duplicate', [parts[0]], [parts[0]]),
      ...Array.from({ length: 331 }, (_, i) => call('run_command', { exitCode: 0, stdout: 'RAW_STDOUT' }, { id: 'cmd-' + i })),
    ];
    let reply = message('reply', 'assistant', 'RAW_TRANSPORT', { status: 'error', toolCalls: calls });
    reply = upsertChatThinkingStep(reply, 'progress-stage-1', {
      type: 'progress', status: 'completed', title: '任务进展', detail: '检查完环境后已运行计算。\nC:/private/test.exe\nstdout: RAW_OUTPUT',
    });
    reply = upsertChatThinkingStep(reply, 'delivery-answer', {
      type: 'context', status: 'completed', title: '说明', detail: '模型的最终说明。\napi_key=HIDDEN\nhttps://example.invalid/data\n~~~\nrun raw code\n~~~',
    });
    const question = { ...latest, content: '上次做了哪些工作？' };
    const taskState = chatRuntimeTaskState({ goal: '', userText: question.content, calls: [] });
    const payloads = [buildSummaryRequestMessages(null, [reply])[1].content];
    const saved = { conversationId: 'thread', throughMessageId: reply.id, summary: '摘要未记录工具', updatedAt: 120 };
    for (const summary of [undefined, saved]) {
      let manifest!: PreparedChatRuntimeContext['manifest'];
      const messages = await buildChatContext({ messages: [message('old', 'user', '字'.repeat(50_000)), reply, question],
        latestUserMessage: question, summary, onContextManifest: value => { manifest = value; },
        runtimeContext: { taskState, reservedTokens: 12_096, taskSource: { id: 'task', revision: '1', kind: 'task-journal', trust: 'data' } } });
      const turn = await composeChatRuntimeTurn({ messages, tools: [], taskState, conversationId: 'thread', runId: 'run',
        maxTokens: 24_000, prepared: { messages, manifest } });
      for (const budgeted of [manifest, turn.manifest]) {
        expect(budgeted.budget.estimatedTokens).toBeLessThanOrEqual(budgeted.budget.usableTokens);
        expect(budgeted.sources.find(source => source.source.id === 'prior-work-receipts'))
          .toMatchObject({ included: true, layer: 'task', source: { trust: 'data' } });
      }
      expect(turn.messages.some(row => row.role === 'tool' || row.tool_calls)).toBe(false);
      expect(turn.messages[turn.messages.length - 1].content).toBe(question.content);
      payloads.push(turn.messages.map(row => row.content).join('\n'));
    }
    for (const body of payloads) {
      expect(body).toContain('"outcomeUnknown":true');
      expect(body).toContain('"deliveredCount":7');
      expect(body).toContain('"unconfirmedAttempts":["bundle.zip"]');
      for (const name of parts) expect(body.split(name)).toHaveLength(2);
      expect(body).toContain('模型的最终说明');
      expect(body).toContain('检查完环境后已运行计算');
      expect(body).toContain('未经核验');
      expect(body).not.toMatch(/private|RAW_|SECRET_|INTERNAL_|HIDDEN|run raw code|example\.invalid/);
    }
  });

  it('uses only recent completed public updates when an older failed turn has no retained final answer', () => {
    let reply = message('reply', 'assistant', 'RAW_TRANSPORT', { status: 'error', reasoning: 'PRIVATE_REASONING', toolCalls: [
      present('blocked', ['token-HIDDEN.zip'], []), present('complete', ['notes.txt'], ['notes.txt']),
      { ...present('wrong-owner', ['other.txt'], ['other.txt']), messageId: 'other' },
    ] });
    for (const [index, detail] of ['过期记录', '第一项进度', '第二项进度', '第三项进度', '第三项进度', '密码 HIDDEN', '待确认'].entries()) {
      reply = upsertChatThinkingStep(reply, 'progress-job-' + index, {
        type: 'progress', status: index === 6 ? 'running' : 'completed', title: '任务进展', detail,
      });
    }
    const body = workArchiveText([reply], 'thread', 420);
    expect(estimateChatTokens(body)).toBeLessThanOrEqual(420);
    expect(body.match(/assistantProgress/g)).toHaveLength(3);
    expect(body).toContain('第三项进度');
    expect(body).toContain('notes.txt');
    expect(body).not.toMatch(/other\.txt|RAW_|过期记录|待确认|HIDDEN|PRIVATE_/);
  });

  it.each(['mcp__keyshot__keyshot_status', 'mcp__blender__get_scene_info', 'mcp__studio__submit'])(
    'keeps unknown %s receipts and the visible follow-up question as data without replay or credentials', async name => {
      const uncertain = call(name, { code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true,
        error: 'MCP_TIMEOUT: REQUEST_TIMEOUT SECRET_ERROR', files: [{ path: 'private.pdf' }] }, { status: 'error' });
      const reply = upsertChatThinkingStep(message('reply', 'assistant', [
        '未收到应用回执。', 'Authorization: Bearer SECRET_CREDENTIAL', 'api_key=SECRET_KEY',
        'https://internal/report?sig=SECRET_PARAM', 'C:\\private\\file.bip', '密码为 SECRET_PWD',
        '请附上应用连接状态截图。',
      ].join('\n'), { status: 'error', toolCalls: [uncertain] }), 'interruption',
      { type: 'context', title: '分析', status: 'completed', detail: 'SECRET_DETAIL' });
      expect(isChatSummaryTurn(reply)).toBe(true);
      const summary = { conversationId: 'thread', throughMessageId: reply.id, summary: '查询场景', updatedAt: 120 };
      const question = { ...latest, content: '就是这张' };
      const taskState = chatRuntimeTaskState({ goal: '', userText: question.content, userMessageId: question.id, calls: [] });
      const payloads = [buildSummaryRequestMessages(null, [reply])[1].content];
      for (const compacted of [undefined, summary]) {
        let manifest!: PreparedChatRuntimeContext['manifest'];
        const messages = await buildChatContext({ messages: [message('first', 'user', 'a'.repeat(55_000)), reply, question],
          latestUserMessage: question, summary: compacted, onContextManifest: value => { manifest = value; },
          runtimeContext: { taskState, taskSource: { id: 'task', revision: '1', kind: 'task-journal', trust: 'data' } } });
        const turn = await composeChatRuntimeTurn({ messages, tools: [], taskState, conversationId: 'thread', runId: 'run',
          maxTokens: 24_000, prepared: { messages, manifest } });
        const receipt = turn.manifest.sources.find(source => source.source.id === 'prior-work-receipts');
        expect(receipt?.source.trust).toBe('data');
        expect(receipt?.included).toBe(true);
        expect(turn.messages.some(row => row.role === 'tool' || row.tool_calls)).toBe(false);
        expect(turn.messages[turn.messages.length - 1]).toEqual({ role: 'user', content: question.content });
        payloads.push(turn.messages.map(row => row.content).join('\n'));
      }
      for (const body of payloads) {
        expect(body).toContain('"tool":"' + name + '","status":"unknown","outcomeUnknown":true,"timedOut":true');
        expect(body).toContain('先只读核对');
        expect(body).toContain('请附上应用连接状态截图');
        expect(body).not.toMatch(/SECRET_|private|internal/);
      }
    });

  it('keeps confirmed tool-free explanations and omits raw failure text or unrelated receipts', () => {
    const explanation = upsertChatThinkingStep(message('reply', 'assistant', '还未连接文档。请提供提示截图。', {
      status: 'error', toolCalls: [],
    }), 'interruption', { type: 'context', title: '分析', status: 'completed' });
    expect(isChatSummaryTurn(explanation)).toBe(true);
    expect(workArchiveText([explanation], 'thread', 500)).toContain('请提供提示截图');
    const unknown = call('mcp__studio__submit', { code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN' }, { status: 'error' });
    const failed = upsertChatThinkingStep({ ...explanation, content: 'SECRET_TRANSPORT', toolCalls: [unknown,
      call('mcp__other__render', { file: 'SECRET_PRIVATE.mp4' }), { ...unknown, toolName: 'mcp__invalid name' },
      { ...unknown, toolName: 'mcp__other__test', messageId: 'unrelated' }] },
    'interruption', { type: 'context', title: '分析', status: 'error' });
    const body = workArchiveText([failed], 'thread', 500);
    expect(body).toContain('"outcomeUnknown":true');
    expect(body).not.toMatch(/SECRET_|mcp__other|invalid name|timedOut/);
  });

  it('prioritizes the unknown write over a large explanation and later cancelled calls', () => {
    const cancelled = Array.from({ length: 18 }, (_, i) => call('rhino_step_' + i, {}, { status: 'cancelled' }));
    const reply = upsertChatThinkingStep(message('reply', 'assistant', '回执待确认。'.repeat(200), {
      status: 'error', toolCalls: [call('mcp__studio__write', { outcomeUnknown: true }, { status: 'error' }), ...cancelled],
    }), 'interruption', { type: 'context', title: '分析', status: 'completed' });
    const text = workArchiveText([reply], 'thread', 110);
    expect(estimateChatTokens(text)).toBeLessThanOrEqual(110);
    expect(text).toContain('"tool":"mcp__studio__write","status":"unknown"');
    expect(text).not.toContain('assistantExplanation');
  });

  it('keeps all eight presented file names in the next turn without disclosing private paths', () => {
    const files = Array.from({ length: 8 }, (_, i) => ({ path: 'C:/private/report-' + (i + 1) + '.pdf' }));
    const reply = message('reply', 'assistant', '', { toolCalls: [call('present', { files })] });
    const archive = workArchiveText([reply], 'thread', 2_000);
    expect(archive).toContain('report-8.pdf');
    expect(archive).not.toContain('private');
  });
  it.each(['error', 'cancelled'] as const)('preserves work facts from a %s turn as data, including through summary', async status => {
    const reply = message('reply', 'assistant', status === 'cancelled' ? '已停止。' : 'SECRET_FAILURE', {
      status, toolCalls: [model, scene, write, render, failed, call('todo_write', {
        todos: [{ content: 'SECRET_TODO', status: 'pending' }],
      })],
    });
    expect(isChatSummaryTurn(reply)).toBe(true);
    const summary = { conversationId: 'thread', throughMessageId: reply.id, summary: '上次已建模', updatedAt: 500 };
    const summaryText = buildSummaryRequestMessages(null, [reply])[1].content;
    for (const compacted of [undefined, summary]) {
      const messages = await buildChatContext({ messages: [reply, latest], latestUserMessage: latest, summary: compacted });
      expect(messages.filter(row => row.role === 'tool' || row.tool_calls)).toHaveLength(0);
      expect(messages[messages.length - 1]).toEqual({ role: 'user', content: latest.content });
      for (const payload of [messages.map(row => row.content).join('\n'), summaryText]) {
        expect(payload).toContain('"turn":"' + status + '"');
        expect(payload).toContain('"modelId":"model-A","revision":3');
        expect(payload).toContain('"objectCount":4');
        expect(payload).toContain('"tool":"run_command","status":"error"');
        expect(payload).toContain('"pending":1');
        for (const file of ['鼠标.glb', 'demo.blend', 'src/app.ts', 'out/demo.mp4']) expect(payload).toContain(file);
        expect(payload).not.toMatch(/private|SECRET_|view\.png/);
      }
    }
  });

  it('retains a file locator through both DSH budget passes without replaying oversized arguments', async () => {
    const huge = { ...scene, argumentsJson: JSON.stringify({ code: 'SECRET_ARGUMENT'.repeat(4_000) }) };
    const reply = message('reply', 'assistant', '已完成建模。', { toolCalls: [huge] });
    const taskState = chatRuntimeTaskState({ goal: '', userText: latest.content, userMessageId: latest.id, calls: [] });
    let manifest!: PreparedChatRuntimeContext['manifest'];
    const messages = await buildChatContext({ messages: [reply, latest], latestUserMessage: latest,
      budget: { maxContextTokens: 128_000 }, onContextManifest: value => { manifest = value; },
      runtimeContext: { taskState, taskSource: { id: 'task', revision: '1', kind: 'task-journal', trust: 'data' } } });
    const turn = await composeChatRuntimeTurn({ messages, tools: [], taskState, conversationId: 'thread', runId: 'run',
      maxTokens: 128_000, prepared: { messages, manifest } });
    expect(turn.manifest.sources.some(source => source.source.id === 'prior-work-receipts'
      && source.included && source.source.trust === 'data')).toBe(true);
    expect(JSON.stringify(turn.messages)).toContain('demo.blend');
    expect(JSON.stringify(turn.messages)).not.toMatch(/SECRET_|private/);
    expect(turn.messages[turn.messages.length - 1]).toEqual({ role: 'user', content: latest.content });
  });

  it('expands visible dialogue without reviving even small tool arguments outside the original replay window', async () => {
    const older = message('reply', 'assistant', 'original-criteria ' + 'a'.repeat(12_000), { toolCalls: [scene] });
    const question = message('question', 'user', 'b'.repeat(44_000));
    const recent = message('recent', 'assistant', '最新版本已核对', { toolCalls: [
      call('write', { path: 'src/current.ts' }, { id: 'current', messageId: 'recent', argumentsJson: '{}' }),
    ] });
    const taskState = chatRuntimeTaskState({ goal: '', userText: latest.content, userMessageId: latest.id, calls: [] });
    for (const maxContextTokens of [24_000, 128_000, 1_000_000]) {
      const messages = await buildChatContext({ messages: [older, question, recent, latest], latestUserMessage: latest,
        budget: { maxContextTokens }, runtimeContext: { taskState, taskSource: { id: 'task', revision: '1', kind: 'task-journal', trust: 'data' } } });
      const body = JSON.stringify(messages);
      expect(body).toContain('original-criteria');
      expect(messages.filter(row => row.role === 'tool').map(row => row.tool_call_id)).toEqual(['current']);
      expect(body).toContain('demo.blend');
      expect(body).not.toMatch(/SECRET_|private/);
    }
  });

  it('excludes other conversations, later turns, unresolved output claims, confidential URLs and mismatched calls', async () => {
    const reply = message('reply', 'assistant', '', { status: 'error', toolCalls: [
      write, { ...model, messageId: 'other' }, call('present', { outcomeUnknown: true, files: [{ path: 'private.pdf' }] }),
      call('local_video', { media: [{ type: 'video', path: 'https://host/private.mp4?key=token' }] }),
      call('edit', { path: '../secrets.txt' }), call('read_image', { path: 'hidden.png' }),
      call('write', { path: 'unconfirmed.ts' }, { status: 'running' }),
    ] });
    const other = { ...reply, conversationId: 'another', toolCalls: [scene] };
    const later = message('later', 'assistant', 'future', { toolCalls: [render] });
    const context = await buildChatContext({ messages: [other, reply, latest, later], latestUserMessage: latest,
      summary: { conversationId: 'thread', throughMessageId: 'later', summary: 'future', updatedAt: 500 } });
    const payload = context.map(row => row.content).join('\n');
    expect(payload).toContain('src/app.ts');
    expect(payload).toContain('"status":"unknown"');
    expect(payload).not.toMatch(/\.blend|model-A|private|mp4|secrets|hidden|unconfirmed|future/);
  });

  it('never trades recent tool receipts for previously skipped arguments to fit more dialogue', async () => {
    const older = message('older', 'user', 'x'.repeat(94_000));
    const skipped = message('reply', 'assistant', '早期进度', { toolCalls: [
      { ...scene, argumentsJson: JSON.stringify({ script: 'SECRET_ARGUMENT'.repeat(350) }) },
    ] });
    const recent = message('recent', 'assistant', '最新进度', { toolCalls: [
      call('write', { path: 'src/latest.ts' }, { id: 'current', messageId: 'recent', argumentsJson: JSON.stringify({ content: 'a'.repeat(48_000) }) }),
    ] });
    const taskState = chatRuntimeTaskState({ goal: '', userText: latest.content, calls: [] });
    for (const maxContextTokens of [24_000, 128_000]) {
      const messages = await buildChatContext({ messages: [older, skipped, recent, latest], latestUserMessage: latest,
        budget: { maxContextTokens }, runtimeContext: { taskState, taskSource: { id: 'task', revision: '1', kind: 'task-journal', trust: 'data' } } });
      expect(messages.filter(row => row.role === 'tool').map(row => row.tool_call_id)).toEqual(['current']);
      expect(JSON.stringify(messages)).not.toMatch(/SECRET_|private/);
    }
  });

  it('keeps only whole entries within budget, prefers newer outputs and avoids duplicating replayed tools', async () => {
    const many = Array.from({ length: 100 }, (_, i) => call('write', { path: 'src/file-' + i + '.ts' }, { id: 'call-' + i }));
    const reply = message('reply', 'assistant', '', { toolCalls: many });
    const archive = workArchiveText([reply], 'thread', 160);
    expect(estimateChatTokens(archive)).toBeLessThanOrEqual(160);
    const rows = JSON.parse(archive.split('\n')[1]);
    expect(rows[0].files).toEqual(['src/file-99.ts']);
    expect(archive).not.toContain('src/file-0.ts');
    expect(workArchiveText([reply], 'thread', 0)).toBe('');
    const context = await buildChatContext({ messages: [{ ...reply, toolCalls: [write] }, latest], latestUserMessage: latest });
    expect(context.filter(row => row.role === 'tool')).toHaveLength(1);
    expect(JSON.stringify(context)).not.toContain('同一会话此前的工具记录');
  });
});
