import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatMessage, ChatToolCall } from '../model/chatTypes';
import { ChatToolCallList } from './ChatToolCallList';
import { ChatThinkingDetails, ChatThinkingPanel } from './ChatThinkingPanel';
import { ChatMessage as MessageView } from './ChatMessage';

const base: ChatMessage = { id: 'assistant-test', conversationId: 'timeline', role: 'assistant', content: '我会先查看文件。', status: 'completed', createdAt: 1_000, attachments: [], toolCalls: [] };
const call = (n: number, status: ChatToolCall['status'] = 'completed'): ChatToolCall => ({
  id: `call-${n}`, messageId: base.id, toolName: 'local_project', argumentsJson: JSON.stringify({ operation: 'run', command: `Get-Item file${n}.txt` }),
  resultJson: status === 'error' ? '{"error":"fixture error"}' : null, status, createdAt: 1_000 + n,
});

const trace = (calls: ChatToolCall[], status: ChatMessage['status'] = 'completed') => renderToStaticMarkup(<ChatThinkingPanel message={{ ...base, toolCalls: calls, status }} />);
const groupSummaries = (html: string) => (html.match(/<li class="chat-trace__group"><details>.*?<\/summary>/g) ?? [])
  .map(summary => summary.replace(/<[^>]*>/g, ''));
const poll = (n: number, status = 'running', id = 'transfer') => ({
  ...call(n), toolName: 'job_output', argumentsJson: JSON.stringify({ job_id: id }),
  resultJson: JSON.stringify({ pending: status === 'running', job: { id, status } }),
});

describe('共享的对话执行记录', () => {
  it('distinguishes handing off a command for a supplement from finishing it', () => {
    const live = trace([{ ...call(1), toolName: 'run_command', resultJson: JSON.stringify({
      source: 'dsh-native', nativeTool: 'run_command', kind: 'promoted', jobId: 'pwsh-abc', pending: true, releasedForInput: true,
    }) }], 'streaming');
    expect(live).toContain('收到补充，任务转入后台');
  });

  it('shows only explicitly linked, previously reviewed images in the collapsed live update', () => {
    const read = { ...call(1), toolName: 'read_image', completedAt: 1002, argumentsJson: '{"file_path":"step.png"}',
      resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: 'read_image', imageCount: 1, operation: 'image_view',
        sourceInput: 'step.png', sourcePath: 'D:/workspace/step.png', sourceSha256: 'b'.repeat(64) }) };
    const message: ChatMessage = { ...base, status: 'streaming', content: '', toolCalls: [read, call(8, 'running')], thinkingSteps: [
      { id: 'stage', type: 'progress', title: '进展', detail: '先看构图。', status: 'completed', startedAt: 1003, previewCallIds: [read.id] },
      { id: 'stage2', type: 'progress', title: '进展', detail: '正在调整灯光。', status: 'completed', startedAt: 1007 },
    ] };
    const render = (m: ChatMessage) => renderToStaticMarkup(<ChatThinkingPanel message={m} />);
    const html = render(message);
    expect(html).toContain('aria-label="阶段预览"');
    expect(html).toContain('正在调整灯光。');
    expect(html).toContain('step.png');
    expect(html).not.toMatch(/D:\/workspace|先看构图|file8\.txt/);
    expect(render({ ...message, status: 'completed' })).not.toMatch(/阶段预览|正在调整灯光/);
    expect(render({ ...message, toolCalls: [{ ...read, messageId: 'other' }] })).not.toContain('阶段预览');
    expect(render({ ...message, toolCalls: [{ ...read, completedAt: 1005 }] })).not.toContain('阶段预览');
    expect(render({ ...message, toolCalls: [read, call(9, 'awaiting-approval')] })).toContain('等待确认');
  });

  it('默认折叠连续成功步骤，混合工具按类别计数并完整保留逐条详情和顺序', () => {
    const command = (i: number) => ({ ...call(i), toolName: 'run_command', resultJson: '{"exitCode":0}' });
    const attachment = (i: number) => ({ ...call(i), toolName: 'read_chat_attachment',
      resultJson: JSON.stringify({ fileName: `附件${i}.pdf` }) });
    const message = { ...base, toolCalls: [command(1), command(2), command(3), attachment(4), attachment(5)].reverse() };
    const html = renderToStaticMarkup(<ChatThinkingDetails message={message} />);
    expect(groupSummaries(html)).toEqual([expect.stringMatching(/运行文件制作命令 3 次.*读取附件 2 次.*5 步/)]);
    expect(groupSummaries(trace([attachment(1), attachment(2)], 'streaming'))).toEqual([expect.stringMatching(/读取附件.*2 次/)]);
    expect(html.indexOf('附件4.pdf')).toBeLessThan(html.indexOf('附件5.pdf'));
    expect(html.match(/class="chat-tool-receipt__label"/g)).toHaveLength(5);
    expect(trace(message.toolCalls)).toContain('执行记录 · 5 步');
    expect(trace([...message.toolCalls, call(6, 'running')], 'streaming')).toContain('file6.txt');
  });

  it('流式过程中按进度说明分段折叠读文件、依赖、命令和轮询，末尾单步仍然可见', () => {
    const read = (n: number) => ({ ...call(n), toolName: 'read' });
    const deps = (n: number) => ({ ...call(n), toolName: 'load_workspace_dependencies' });
    const run = (n: number) => ({ ...call(n), toolName: 'run_command', resultJson: '{"exitCode":0}' });
    const launch = { ...run(3), resultJson: '{"kind":"background","pending":true,"jobId":"transfer"}' };
    const message: ChatMessage = { ...base, status: 'streaming', toolCalls: [
      read(1), deps(2), launch, read(4), read(5), poll(6), poll(7), poll(8), run(9),
      poll(10), poll(11), run(12),
      poll(13), poll(14), run(15), deps(16), run(17),
      poll(18),
    ], thinkingSteps: [1, 10, 13, 18].map(n => ({
      id: 'phase-' + n, type: 'progress', title: '进度', detail: `核对进度 ${n}。`, status: 'completed', startedAt: 1_000 + n,
    })) };
    const html = renderToStaticMarkup(<ChatThinkingPanel message={message} />);
    const groups = groupSummaries(html);
    expect(groups).toHaveLength(3);
    expect(groups[0]).toMatch(/读取工作区文件 3 次.*读取原生文件依赖.*运行文件制作命令 2 次.*查看后台任务输出 3 次.*9 步/);
    expect(groups[1]).toMatch(/查看后台任务输出 2 次.*运行文件制作命令.*3 步/);
    expect(groups[2]).toMatch(/查看后台任务输出 2 次.*运行文件制作命令 2 次.*读取原生文件依赖.*5 步/);
    const phases = html.split('aria-label="模型进展说明"');
    expect(phases).toHaveLength(5);
    expect(phases.slice(1).map(phase => groupSummaries(phase).length)).toEqual([1, 1, 1, 0]);
    expect(phases[4]).toContain('查看后台任务输出');
    expect(html.match(/class="chat-tool-receipt__label"/g)).toHaveLength(18);
  });

  it('合并已完成的轮询并区分仍在运行和已完成的后台任务', () => {
    const polling = [poll(1), poll(2), poll(3)];
    expect(groupSummaries(trace(polling, 'streaming'))).toEqual([expect.stringMatching(/查看后台任务输出.*3 次.*仍在运行/)]);
    const done = groupSummaries(trace([...polling, poll(4, 'completed')], 'streaming'));
    expect(done).toHaveLength(1);
    expect(done[0]).toContain('4 次');
    expect(done[0]).not.toContain('仍在运行');
    expect(groupSummaries(trace([...polling, poll(4, 'completed', 'other')], 'streaming'))[0]).toContain('仍在运行');
  });

  it('提问、审批、失败、运行中、模型进展和图片均隔开前后两次命令', () => {
    const command = (i: number) => ({ ...call(i), toolName: 'run_command', resultJson: '{"exitCode":0}' });
    const image = { ...call(2), toolName: 'read_image',
      resultJson: '{"source":"dsh-native","nativeTool":"read_image","operation":"image_view","imageCount":1}' };
    for (const boundary of [call(2, 'awaiting-approval'), call(2, 'error'), call(2, 'running'), call(2, 'cancelled'), call(2, 'pending'),
      poll(2, 'failed'), poll(2, 'killed'), { ...poll(2), status: 'running' as const },
      { ...poll(2), resultJson: '{"job":{}}' },
      { ...poll(2), resultJson: '{"job":{"status":"completed","exitCode":1}}' },
      { ...call(2), toolName: 'ask_user_question' }, { ...command(2), resultJson: '{"exitCode":1}' },
      { ...command(2), resultJson: '{"pending":true}' }, { ...command(2), resultJson: '{"outcomeUnknown":true}' }, image]) {
      const html = trace([command(1), boundary, command(3)], 'streaming');
      expect(html).not.toContain('chat-trace__group');
      expect(html.match(/class="chat-trace__item"/g)).toHaveLength(3);
    }
    const message: ChatMessage = { ...base, toolCalls: [command(1), command(3)], thinkingSteps: [
      { id: 'phase', type: 'progress', title: '进度', detail: '页面生成完成，接下来验证。', status: 'completed', startedAt: 1_002 },
    ] };
    const html = renderToStaticMarkup(<ChatThinkingDetails message={message} />);
    expect(html).not.toContain('chat-trace__group');
    expect(html).toContain('页面生成完成');
  });

  it('完整展示文档的二十张页图，超限或完成时不展示', () => {
    const render = (imageCount: number) => ({ ...call(1), toolName: 'document_render', resultJson: JSON.stringify({
      source: 'dsh-native', nativeTool: 'document_render', operation: 'render', imageCount,
      files: Array.from({ length: imageCount }, (_, i) => ({ name: 'slide-' + (i + 1) + '.png' })),
    }) });
    const html = trace([render(20)], 'streaming');
    expect(html).toContain('已查看 20 张图片');
    expect(html).toContain('slide-20.png');
    expect(trace([render(21)], 'streaming')).not.toContain('已查看 21 张图片');
    expect(trace([render(20)])).not.toContain('slide-20.png');
  });
  it('文档渲染和 CAD 检查共用预览，未核验的结果不当成图片展示', () => {
    const observations = ['document_render', 'inspect_cad', 'read_image'].map((toolName, n) => ({
      ...call(n), toolName, resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: toolName,
        sourceInput: n === 1 ? 'shape.step' : 'path/private.pdf', imageCount: n ? 1 : 2,
        files: n ? [] : [{ name: 'first.png' }, { name: 'second.png' }], outcomeUnknown: n === 2 }),
    }));
    const html = trace(observations, 'streaming');
    expect(html).toContain('已查看 3 张图片');
    expect(html).toContain('first.png');
    expect(html).toContain('shape.step');
    expect(html).not.toContain('path/private.pdf');
  });
  it('连续读图合并为带文件名的预览，不跨过修改步骤，任务完成后默认收起', () => {
    const image = (n: number, file: string, toolName = 'read_image') => ({ ...call(n), toolName,
      resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: toolName, operation: 'image_view',
        sourceInput: 'private/' + file, imageCount: 1, width: 640, height: 360 }) });
    const calls = [image(1, 'p10.png'), image(2, 'p2.png', 'view_image'), call(3), image(4, 'p1.png')];
    const live = trace(calls, 'streaming');
    expect(live).toContain('已查看 2 张图片');
    expect(live).toContain('已查看 1 张图片');
    expect(live).toContain('640 × 360');
    expect(live).toContain('p2.png');
    expect(live.indexOf('p2.png')).toBeLessThan(live.indexOf('p10.png'));
    expect(live).not.toMatch(/原始结果|private\//);
    expect(trace(calls)).not.toContain('p1.png');
  });
  it('终态只显示一行摘要，不渲染工具卡或原始参数', () => {
    const html = trace([call(0), call(1, 'error'), call(2, 'error'), call(3, 'error')]);
    expect(html).toContain('4 步'); expect(html).not.toContain('项失败'); expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('chat-trace__steps'); expect(html).not.toContain('Get-Item');
  });
  it('执行中以当前命令为标题并显示步骤，等待确认时不重复授予权限', () => {
    const html = trace([call(0), call(1, 'running')], 'streaming');
    expect(html).toContain('正在运行'); expect(html).toContain('Get-Item file1.txt'); expect(html).toContain('aria-expanded="true"');
    expect(html.match(/class="chat-trace__item"/g)).toHaveLength(2);
    const awaiting = trace([call(0, 'awaiting-approval')], 'streaming');
    expect(awaiting).toContain('等待确认'); expect(awaiting).not.toMatch(/>(?:允许(?:一次)?|拒绝)</);
  });
  it('执行记录保留检查与搜索各自的失败原因', () => {
    const theme = { ...call(1, 'error'), toolName: 'apply_drawer_theme',
      resultJson: JSON.stringify({ error: 'Error: 浅色配色的文字或强调色对比度不足，请提高前景和底色之间的对比度。' }) };
    const validation = { ...call(2, 'error'), toolName: 'schedule_create',
      resultJson: JSON.stringify({ outcome: 'needs_adjustment', error: '请填写运行日期。' }) };
    const network = { ...call(3, 'error'), toolName: 'web_search', resultJson: '{"error":"网络连接超时"}' };
    const summary = trace([theme, validation, network]);
    expect(summary).toContain('3 步');
    expect(summary).not.toContain('项失败');
    const steps = renderToStaticMarkup(<ChatToolCallList message={{ ...base, toolCalls: [theme, validation, network] }} />);
    expect(steps.match(/data-state="attempted"/g)).toHaveLength(3);
    for (const detail of ['对比度不足', '请填写运行日期', '网络连接超时']) expect(steps).toContain(detail);
  });
  it('同一回执只显示一次；按实际发生顺序排列，而非重复运行时的工具状态', () => {
    const message = { ...base, toolCalls: [call(2), call(1)], thinkingSteps: [
      { id: 'tool-1', title: '重复的状态描述', type: 'tool' as const, status: 'completed' as const, startedAt: 1_001 },
    ] };
    const html = renderToStaticMarkup(<ChatToolCallList message={message} />);
    expect(html.indexOf('file1.txt')).toBeLessThan(html.indexOf('file2.txt')); expect(html).not.toContain('重复的状态描述');
    expect(html).not.toContain('fixture error');
  });
  it('执行记录只放在助理正文之后，不在正文前后各放一份', () => {
    const html = renderToStaticMarkup(<MessageView message={{ ...base, toolCalls: [call(0)] }} />);
    expect(html.match(/class="chat-trace"/g)).toHaveLength(1); expect(html.indexOf(base.content)).toBeLessThan(html.indexOf('class="chat-trace"'));
    expect(html).not.toContain('chat-tool-call-group');
  });
  it('公开阶段说明按轮次穿插在对应工具之前，不混入公开推理摘要', () => {
    const message: ChatMessage = { ...base, reasoning: '仅放在折叠区域的公开推理摘要', toolCalls: [call(2), call(1)], thinkingSteps: [
      { id: `${base.id}:thinking:progress-root-2`, type: 'progress', status: 'completed', title: '任务进展', detail: '找到原因，接下来修复。', startedAt: 1_002 },
      { id: `${base.id}:thinking:progress-1`, type: 'progress', status: 'completed', title: '任务进展', detail: '先读取真实文件。', startedAt: 1_001 },
    ] };
    const html = renderToStaticMarkup(<ChatToolCallList message={message} />);
    expect(html.indexOf('先读取真实文件。')).toBeLessThan(html.indexOf('file1.txt'));
    expect(html.indexOf('file1.txt')).toBeLessThan(html.indexOf('找到原因，接下来修复。'));
    expect(html.indexOf('找到原因，接下来修复。')).toBeLessThan(html.indexOf('file2.txt'));
    expect(html).not.toContain(message.reasoning);
    expect(html.match(/chat-trace__phase/g)).toHaveLength(2);
  });
  it('阶段说明只在执行记录出现一次，正文不再重复灰字', () => {
    const message: ChatMessage = { ...base, content: '最终回答。', status: 'streaming', toolCalls: [call(1, 'running')], thinkingSteps: [
      { id: 'old-progress', type: 'progress', status: 'completed', title: '进展', detail: '找到原因，接下来修复。' },
    ] };
    const html = renderToStaticMarkup(<MessageView message={message} />);
    expect(html.match(/找到原因，接下来修复。/g)).toHaveLength(1);
    expect(html).not.toContain('chat-message__progress');
    expect(html.indexOf('最终回答。')).toBeLessThan(html.indexOf('找到原因，接下来修复。'));
  });
  it('旧历史中的阶段说明也不暴露未核验交付链接或代码', () => {
    const message: ChatMessage = { ...base, toolCalls: [call(1)], thinkingSteps: [
      { id: 'legacy-progress', type: 'progress', status: 'completed', title: '进展',
        detail: '找到原因，接下来修复。\n已生成[报告](sandbox:/mnt/data/report.docx)。\n```html\n<h1>UNVERIFIED</h1>\n```' },
    ] };
    const html = renderToStaticMarkup(<ChatToolCallList message={message} />);
    expect(html).toContain('找到原因，接下来修复。'); expect(html).not.toMatch(/sandbox:|report\.docx|UNVERIFIED|已生成/);
  });
  it('公开推理摘要仍单独折叠，阶段说明不冒充内部思考', () => {
    const message: ChatMessage = { ...base, reasoning: '上游实际返回的公开摘要。', toolCalls: [call(1)], thinkingSteps: [
      { id: 'stage', type: 'progress', status: 'completed', title: '进展', detail: '找到原因，接下来修复。' },
    ] };
    const html = renderToStaticMarkup(<ChatThinkingDetails message={message} />);
    const [trace, folded] = html.split('<details class="chat-trace__summary-text">');
    expect(trace).toContain('找到原因，接下来修复。'); expect(trace).not.toContain(message.reasoning);
    expect(folded).toContain('上游公开推理摘要'); expect(folded).toContain(message.reasoning);
    expect(folded).not.toContain('找到原因');
  });
});

describe('Rhino comparison steps in a long history', () => {
  const viewport = (index: number, toolName: string) => ({
    ...call(index), toolName, resultJson: JSON.stringify({ rhinoStepPreview: { version: 1, count: 1 } }),
  });

  it('keeps Rhino thumbnails inside the trace and restores their order when expanded', () => {
    const calls = Array.from({ length: 42 }, (_, index) => call(index));
    calls[2] = viewport(2, 'rhino_review_viewport');
    calls[28] = viewport(28, 'rhino_native_get_viewport_image');
    calls[41] = call(41, 'awaiting-approval');
    const message = { ...base, toolCalls: calls.reverse() };
    const html = trace(message.toolCalls);
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toMatch(/chat-trace__steps|Rhino 视口|Get-Item|等待确认/);

    const full = renderToStaticMarkup(<ChatToolCallList message={message} />);
    expect(full.indexOf('对照 Rhino 视口与参考图')).toBeLessThan(full.indexOf('查看 Rhino 视口'));
    expect(full.match(/class="chat-trace__item"/g)).toHaveLength(42);
    expect(full.match(/class="chat-tool-receipt__label">(?:对照 Rhino 视口与参考图|查看 Rhino 视口)</g)).toHaveLength(2);
    expect(full).toContain('等待确认');
    expect(full).not.toMatch(/>(?:允许(?:一次)?|拒绝)</);
  });

  it('leaves unmarked, failed and unrelated receipts in ordinary history', () => {
    const calls = [{ ...call(0), toolName: 'rhino_review_viewport', resultJson: '{"viewportImageCount":2}' },
      viewport(1, 'rhino_native_g1_solve_graph'),
      { ...viewport(2, 'rhino_native_get_viewport_image'), status: 'error' as const }];
    expect(trace(calls)).not.toContain('chat-trace__steps');
    expect(trace(calls, 'streaming').match(/class="chat-trace__item"/g)).toHaveLength(3);
  });
});
