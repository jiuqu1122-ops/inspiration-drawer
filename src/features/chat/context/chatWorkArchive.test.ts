import { describe, expect, it } from 'vitest';
import type { ChatMessage, ChatToolCall } from '../model/chatTypes';
import { estimateChatTokens } from './chatContextBudget';
import { buildChatContext, buildSummaryRequestMessages } from './chatContextBuilder';
import { chatRuntimeTaskState, composeChatRuntimeTurn, type PreparedChatRuntimeContext } from './chatRuntimeContext';
import { isChatSummaryTurn } from './chatSearchArchive';
import { upsertChatThinkingStep } from '../runtime/chatThinkingRuntime';
import { workArchiveText } from './chatWorkArchive';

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

describe('bounded work history', () => {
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
      expect(body.includes('original-criteria')).toBe(maxContextTokens > 24_000);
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
