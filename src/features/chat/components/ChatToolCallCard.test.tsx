import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatToolCall } from '../model/chatTypes';
import { ChatToolCallCard, getToolActivityLabel, isToolActivityFailure } from './ChatToolCallCard';

// Node SSR has no click target. Seed only the disclosures under test, in render
// order; opening a row must NOT implicitly open its search diagnostics.
const disclosure = vi.hoisted(() => ({ initial: [] as boolean[] }));
vi.mock('react', async original => {
  const react = await original<typeof import('react')>();
  return { ...react, useState: (initial: unknown) => react.useState(typeof initial === 'boolean' ? disclosure.initial.shift() ?? initial : initial) };
});

const buttonText = (html: string) => html.match(/<button\b[^>]*>([\s\S]*?)<\/button>/)?.[1].replace(/<[^>]+>/g, '') || '';

// Synthetic fixtures, NOT a captured remotePC search payload or a live search.
const mozaResults = [
  { title: 'MOZA Racing 官方网站', url: 'https://mozaracing.com/', content: 'SYNTHETIC_LONG_CONTENT'.repeat(1_000) },
  { title: 'MOZA 官方支持', url: 'https://mozaracing.com/synthetic-support', content: 'SYNTHETIC_SUPPORT_CONTENT' },
];
const searchCall = (result: unknown = { provider: 'SyntheticSearch', results: mozaResults }, patch: Partial<ChatToolCall> = {}): ChatToolCall => ({
  id: 'search-synthetic',
  messageId: 'assistant-synthetic',
  toolName: 'web_search',
  argumentsJson: JSON.stringify({ query: 'MOZA 官方网站', debug: 'SYNTHETIC_RAW_ARGUMENTS' }),
  status: 'completed',
  resultJson: JSON.stringify(result),
  createdAt: 1_000,
  ...patch,
});
const renderCard = (call = searchCall(), expanded = false, rawOpen = false) => {
  disclosure.initial = expanded ? [true, rawOpen] : [];
  return renderToStaticMarkup(<ChatToolCallCard call={call} />);
};
beforeEach(() => { disclosure.initial = []; });

it('shows knowledge file citations as readable sources', () => {
  const call = searchCall({ matches: [{ fileName: '维护手册.pdf', lineStart: 46, lineEnd: 51 }], unavailableFiles: [] }, {
    toolName: 'search_agent_knowledge',
  });
  const markup = renderCard(call, true);
  expect(buttonText(markup)).toContain('找到 1 段资料');
  expect(markup).toContain('维护手册.pdf');
  expect(markup).toContain('46–51 行');
});

// Verify the rendered card, not message/runtime status or real provider behavior.
describe('ChatToolCallCard web search receipts', () => {
  it('shows unverified links separately from opened sources and excludes off-topic results', () => {
    const results = [
      { title: 'Opened source', url: 'https://research.example/body', readStatus: 'read', content: 'Body' },
      { title: 'Link only', url: 'https://research.example/download.pdf', readStatus: 'discovery_only' },
      { title: 'Irrelevant index result', url: 'https://noise.example/', readStatus: 'discovery_only', readNote: 'no_query_overlap' },
    ];
    const mixed = renderCard(searchCall({ results }), true);
    expect(mixed).toContain('已读 1 条正文');
    expect(mixed).toContain('1 条正文 · 1 条待核实线索');
    expect(mixed).not.toContain('Irrelevant index result');
    const leads = renderCard(searchCall({ results: results.slice(1) }), true);
    expect(leads).toContain('找到 1 条线索，尚未读到正文');
    expect(leads).toContain('data-state="notice"');
  });

  it('reports nonempty MOZA results as search success even beside a later model-stage error', () => {
    const call = searchCall();
    const html = renderToStaticMarkup(<>
      <ChatToolCallCard call={call} />
      <div role="alert">模型续写未返回内容</div>
    </>);
    expect(html).toContain('已找到 2 条结果');
    expect(html).toContain('lucide-check');
    expect(html).toContain('模型续写未返回内容');
    expect(html).not.toContain('搜索出错');
    expect(html).not.toContain('data-state="error"');
    expect(html).not.toContain('已完成');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('搜索来源');
    expect(html).not.toContain('<pre>');
  });

  it('expands to provider, result/site counts and named links without raw JSON or large content', () => {
    const html = renderCard(searchCall(), true);
    for (const text of ['MOZA 官方网站', 'SyntheticSearch', '2 条结果 · 1 个来源网站',
      'MOZA Racing 官方网站', 'MOZA 官方支持', 'mozaracing.com', '模型回答状态单独显示']) {
      expect(html).toContain(text);
    }
    expect(html).toContain('href="https://mozaracing.com/"');
    expect(html).toContain('target="_blank" rel="noopener noreferrer"');
    expect(html).toContain('aria-expanded="true"');
    for (const text of ['<pre>', 'SYNTHETIC_LONG_CONTENT', 'SYNTHETIC_SUPPORT_CONTENT', 'SYNTHETIC_RAW_ARGUMENTS']) {
      expect(html).not.toContain(text);
    }
    expect(html.length).toBeLessThan(6_000);
  });

  it('renders empty results as no results with a neutral warning instead of blue completion', () => {
    const html = renderCard(searchCall({ results: [] }), true);
    expect(html).toContain('未找到结果');
    expect(html).toContain('0 条结果 · 0 个来源网站');
    expect(html.replace(/<[^>]+>/g, '')).toContain('搜索服务未提供');
    expect(html).toContain('data-state="notice"');
    expect(html).not.toContain('lucide-check');
    expect(html).not.toContain('已完成');
    expect(html).not.toContain('data-state="error"');
  });

  it.each([
    [{ error: 'synthetic provider timeout', results: [] }, 'completed', 'synthetic provider timeout'],
    [{ error: { message: 'synthetic provider refused' }, results: mozaResults }, 'completed', 'synthetic provider refused'],
    [{}, 'error', '搜索工具未能完成请求。'],
  ] as const)('shows tool-level errors, including completed envelopes with result.error', (result, status, message) => {
    const html = renderCard(searchCall(result, { status }), true);
    expect(html).toContain('搜索出错');
    expect(html).toContain(message);
    expect(html).toContain('data-state="error"');
    expect(html).toContain('lucide-circle-x');
    expect(html).not.toContain('lucide-check');
    expect(html).not.toContain('已找到');
    expect(html).not.toContain('已完成');
  });

  it.each([undefined, null, '', '{broken', 'null', '[]', '42', '{}', '{"results":{}}']) (
    'does not claim success or no results when the completed receipt is missing or malformed: %s', resultJson => {
      const html = renderCard(searchCall(undefined, { resultJson }), true);
      expect(html).toContain('搜索结果不可用');
      expect(html).toContain('data-state="notice"');
      expect(html).not.toContain('lucide-check');
      expect(html).not.toContain('已完成');
      expect(html).not.toContain('未找到结果');
      expect(html).not.toContain('data-state="error"');
    },
  );

  it('links only absolute HTTP(S) sources, escapes names, and falls back to the hostname', () => {
    const results = [
      { title: '<img src=x onerror=alert(1)>', url: 'https://safe.example/first' },
      { title: '', url: 'http://another.example/second' },
      ...['javascript:alert(1)', 'data:text/html,unsafe', 'file:///private/file', '//relative.example',
        'not a URL', 'https://user:secret@credential.example/'].map(url => ({ title: 'UNSAFE_SOURCE', url })),
      null, { url: 123 },
    ];
    const html = renderCard(searchCall({ results }), true);
    expect(html).toContain('已找到 10 条结果');
    expect(html).toContain('2 个来源网站');
    expect(html.match(/<a /g)).toHaveLength(2);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('href="http://another.example/second"');
    expect(html).toContain('>another.example</a>');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('UNSAFE_SOURCE');
    expect(html).not.toContain('secret');
    expect(html).not.toContain('data-state="error"');
  });

  it('does not relabel nonempty results as search failure when no usable URLs were returned', () => {
    const html = renderCard(searchCall({ results: [{ title: 'MOZA synthetic result', content: 'CONTENT_ONLY' }] }), true);
    expect(html).toContain('已找到 1 条结果');
    expect(html).toContain('1 条结果 · 0 个来源网站');
    expect(html).toContain('未提供有效的 HTTP(S) 来源链接。');
    expect(html).not.toContain('搜索出错');
    expect(html).not.toContain('CONTENT_ONLY');
  });

  it('bounds the expanded source list and text without losing the receipt counts', () => {
    const html = renderCard(searchCall({
      provider: 'P'.repeat(1_000),
      query: 'Q'.repeat(1_000),
      results: Array.from({ length: 10 }, (_, i) => ({ title: 'T'.repeat(1_000), url: `https://source${i}.example/` })),
    }), true);
    expect(html).toContain('已找到 10 条结果');
    expect(html).toContain('10 条结果 · 10 个来源网站');
    expect(html.match(/<a /g)).toHaveLength(8);
    expect(html).toContain('仅展示前 8 条 HTTP(S) 来源链接。');
    expect(html).not.toContain('P'.repeat(81));
    expect(html).not.toContain('Q'.repeat(241));
    expect(html).not.toContain('T'.repeat(161));
  });

  it.each([
    ['pending', '准备中'], ['running', '执行中'], ['awaiting-approval', '等待确认'],
    ['cancelled', '已停止'], ['declined', '已拒绝'],
  ] as const)('preserves the %s lifecycle label rather than treating it as a search receipt', (status, label) => {
    const html = renderCard(searchCall({ results: [], error: 'STALE_ERROR' }, { status }));
    expect(html).toContain(label);
    expect(html).not.toContain('搜索出错');
    expect(html).not.toContain('未找到结果');
    expect(html).not.toContain('已找到');
    expect(html).toContain(`data-state="${status}"`);
    if (status === 'running') expect(html).toContain('lucide-loader-circle');
    if (status === 'pending') expect(html).toContain('lucide-clock');
    if (status === 'awaiting-approval') {
      expect(html).not.toMatch(/>(?:允许(?:一次)?|拒绝)</);
    }
  });
});

describe('ChatToolCallCard other tool history', () => {
  it('keeps an awaiting PSD proposal read-only even in expanded history', () => {
    const call = searchCall({ proposal: { sourceName: '源图.png', prompt: '分开主体', offer: { creditsPerRequest: '18' } } }, {
      toolName: 'create_layered_psd', argumentsJson: '{}', status: 'awaiting-approval',
    });
    const html = renderCard(call, true);
    expect(html).toContain('等待确认');
    expect(html).not.toMatch(/>(?:使用图层拆分|不用|允许(?:一次)?|拒绝)</);
  });

  it('keeps generic completion and raw details even for a result with search-like fields', () => {
    const html = renderCard(searchCall({ results: [], error: 'synthetic metadata' }, {
      toolName: 'get_canvas_selection', argumentsJson: '{"selected":true}',
    }), true);
    expect(html).toContain('读取画布选中项');
    expect(html).toMatch(/aria-label="[^"]*已完成"/);
    expect(buttonText(html)).not.toContain('已完成');
    expect(html).toContain('lucide-check');
    expect(html).toContain('<pre>{&quot;selected&quot;:true}</pre>');
    expect(html).toContain('synthetic metadata');
    expect(html).not.toContain('搜索出错');
    expect(html).not.toContain('data-state="error"');
  });

  it('keeps generic tool failure, created-agent labels, and batch progress', () => {
    expect(renderCard(searchCall({}, { toolName: 'get_canvas_selection', status: 'error' }))).toContain('data-state="error"');
    expect(renderCard(searchCall({ name: '测试智能体' }, { toolName: 'create_agent' }))).toContain('智能体：测试智能体');
    const batch = renderCard(searchCall({ phase: 'generating', total: 3, completed: 1, active: 2 }, {
      toolName: 'batch_image_operation', status: 'running',
    }));
    expect(batch).toContain('1/3');
    expect(buttonText(batch)).toContain('2 张进行中');
    expect(batch).not.toContain('<progress');
  });
});

const toolCall = (toolName: string, args: unknown = {}, result: unknown = {}, status: ChatToolCall['status'] = 'completed'): ChatToolCall => ({
  id: 'step', messageId: 'assistant', toolName, argumentsJson: JSON.stringify(args), resultJson: JSON.stringify(result), status, createdAt: 1,
});

describe('flat execution steps', () => {
  it('provides a separate native disclosure and real controlled element for every instance, without rendering raw payloads', () => {
    const call = toolCall('local_project', { operation: 'read', path: 'README.md' }, { content: 'RAW_FILE_BODY' });
    const html = renderToStaticMarkup(<ol>{[1, 2].map(i => <li key={i} className="chat-trace__item"><ChatToolCallCard call={call} /></li>)}</ol>);
    const ids = Array.from(html.matchAll(/aria-controls="([^"]+)"/g), match => match[1]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(html.split(`id="${id}"`)[1].split('>')[0]).toContain('hidden');
    expect(html.match(/<button type="button"/g)).toHaveLength(2);
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(2);
    expect(html).not.toMatch(/<pre\b|RAW_FILE_BODY|class="chat-tool(?:"| )|chat-tool__icon/);
    expect(buttonText(html)).toBe('读取文件 README.md');
    const opened = renderCard(call, true);
    expect(opened).toContain('aria-expanded="true"');
    expect(opened).toContain('RAW_FILE_BODY');
  });

  it.each([
    [{ operation: 'list_apps' }, '列出运行中的应用'],
    [{ operation: 'list_windows', appId: 'MSEdge' }, '列出 Edge 窗口'],
    [{ operation: 'focus', appId: 'MSEdge', windowId: '133718' }, '切到指定窗口'],
    [{ operation: 'observe', windowId: '133718' }, '查看窗口内容'],
    [{ operation: 'click', x: 3, y: 7 }, '点击窗口'],
    [{ operation: 'type', text: 'PRIVATE_TYPED_TEXT' }, '输入文字'],
    [{ operation: 'press_key', modifiers: ['ctrl'], key: 'u' }, '发送 Ctrl+U'],
  ] as const)('names the actual desktop action %o, not the raw arguments', (args, label) => {
    const call = toolCall('desktop_control', args);
    const html = renderCard(call);
    expect(getToolActivityLabel(call)).toContain(label);
    expect(buttonText(html)).toContain(getToolActivityLabel(call));
    expect(html).not.toContain('电脑操作');
    expect(html).not.toContain('PRIVATE_TYPED_TEXT');
    expect(html).not.toContain('&quot;operation&quot;');
  });

  it('shows the actual command as the visible text, without a repeated completion badge; the full command is preserved on open', () => {
    const cmd = '$p=Get-Location\nGet-Item ' + 'long-path/'.repeat(32) + 'last.txt';
    const call = toolCall('local_project', { operation: 'run', command: cmd }, { exitCode: 0, stdout: 'STDOUT_END' });
    const html = renderCard(call);
    expect(buttonText(html).replace(/\s+/g, ' ')).toBe(cmd.replace(/\s+/g, ' '));
    expect(html).toContain('lucide-square-terminal');
    expect(html).toMatch(/aria-label="运行命令[^"]*已完成"/);
    expect(getToolActivityLabel(call)).toContain('$p=Get-Location');
    expect(html).not.toContain('STDOUT_END');
    const opened = renderCard(call, true);
    expect(opened).toContain(`<pre>${cmd}</pre>`);
    expect(opened).toContain('原始参数');
    expect(opened).toContain('STDOUT_END');
    expect(opened).toContain('退出码 0');
  });

  it.each([['completed', 1], ['error', -7]] as const)(
    'shows just the exit code on a %s command row, but announces failure and discloses stderr (%i)', (status, code) => {
      const stderr = 'first line\n  STDERR_TAIL';
      const call = toolCall('local_project', { operation: 'run', command: 'Get-Location' }, { exitCode: code, stderr }, status);
      expect(isToolActivityFailure(call)).toBe(true);
      for (const expanded of [false, true]) {
        const html = renderCard(call, expanded);
        expect(buttonText(html)).toBe('Get-Location退出码 ' + code);
        expect(html).toMatch(new RegExp('aria-label="[^"]*Get-Location[^"]*失败[^"]*退出码 ' + code + '"'));
        expect(html).toContain('data-state="error"');
        expect(html).toContain('lucide-circle-x');
        expect(html.includes('STDERR_TAIL')).toBe(expanded);
        if (expanded) expect(html).toContain('<pre>' + stderr + '</pre>');
      }
    },
  );

  it.each([
    [toolCall('get_canvas_selection', {}, {}, 'error'), true],
    [toolCall('web_search', {}, { error: { message: 'provider timeout' } }), true],
    [toolCall('local_project', { operation: 'run' }, { exitCode: -1 }), true],
    [toolCall('local_project', { operation: 'run' }, { timedOut: true }), true],
    [toolCall('local_project', { operation: 'run' }, { exitCode: 0 }), false],
    [toolCall('local_project', { operation: 'read' }, { exitCode: 1 }), false],
    [toolCall('web_search', {}, { error: 'stale' }, 'declined'), false],
    [toolCall('local_project', { operation: 'run' }, { exitCode: 1 }, 'cancelled'), false],
    [toolCall('web_search', {}, { error: 'stale' }, 'running'), false],
    [toolCall('get_canvas_selection', {}, { error: 'metadata', exitCode: 1 }), false],
    [toolCall('batch_image_operation', {}, { revisionRequested: true }, 'declined'), false],
  ] as const)('agrees with the parent failure predicate: %o → %s', (call, failed) => {
    expect(isToolActivityFailure(call)).toBe(failed);
    expect(renderCard(call).includes('data-state="error"')).toBe(failed);
  });

  it('does not let partial/malformed historical arguments make the row disappear', () => {
    const call = { ...toolCall('local_project'), argumentsJson: '{unfinished', resultJson: 'not JSON' };
    expect(getToolActivityLabel(call)).toBe('本地项目');
    expect(isToolActivityFailure(call)).toBe(false);
    expect(renderCard(call)).not.toContain('unfinished');
    const opened = renderCard(call, true);
    expect(opened).toContain('{unfinished');
    expect(opened).toContain('not JSON');
  });

  it.each([
    ['AMBIGUOUS_WINDOW', '未能确定目标窗口'], ['FOREGROUND_REQUIRED', '目标窗口不在前台'],
    ['FOREGROUND_DENIED', 'Windows 未允许切换前台窗口'],
  ])('gives %s a short reason and keeps full original parameters and error behind disclosure', (code, hint) => {
    const args = { operation: 'focus', appId: 'MSEdge', windowId: '133718', extra: 'ARG_TAIL' };
    const error = `${code}: native error\n${'frame '.repeat(500)}ERROR_TAIL`;
    const call = toolCall('desktop_control', args, { error }, 'error');
    const compact = renderCard(call);
    expect(buttonText(compact)).toContain(hint);
    expect(compact).not.toMatch(/ARG_TAIL|ERROR_TAIL|native error|<pre\b/);
    const opened = renderCard(call, true);
    expect(opened).toContain(error);
    expect(opened).toContain('ARG_TAIL');
  });

  it.each(['observe', 'list_actions'])('labels a historical foreground refusal for %s as a read failure', operation => {
    const call = toolCall('desktop_control', { operation }, { error: 'FOREGROUND_REQUIRED: old helper' }, 'error');
    expect(buttonText(renderCard(call))).toContain('未能读取目标窗口内容');
  });

  it('keeps search diagnostics independent: even the first expansion excludes raw parameters and result bodies', () => {
    const call = searchCall({ error: { message: '超时', diagnostic: 'FULL_ERROR_TAIL' }, results: mozaResults }, {
      argumentsJson: JSON.stringify({ query: 'MOZA', raw: 'A'.repeat(1500) + 'ARG_TAIL' }),
    });
    const receipt = renderCard(call, true);
    expect(receipt).toContain('超时');
    expect(receipt).toContain('原始参数与错误');
    expect(receipt).toContain('aria-expanded="false"');
    expect(receipt).not.toMatch(/ARG_TAIL|FULL_ERROR_TAIL|SYNTHETIC_LONG_CONTENT|<pre\b/);
    const raw = renderCard(call, true, true);
    expect(raw.match(/aria-expanded="true"/g)).toHaveLength(2);
    expect(raw).toContain('A'.repeat(1500) + 'ARG_TAIL');
    expect(raw).toContain('FULL_ERROR_TAIL');
    expect(raw).not.toContain('SYNTHETIC_LONG_CONTENT');
  });

  it('shows live PSD progress, actual charges, a real zero, and never invents a charge for a missing receipt', () => {
    const psd = (result: unknown, status: ChatToolCall['status'] = 'completed') => toolCall('create_layered_psd', {}, result, status);
    expect(buttonText(renderCard(psd({ message: '图层已返回，正在保存 PSD', chargedCredits: '12' }, 'running')))).toContain('正在保存 PSD');
    expect(buttonText(renderCard(psd({ layerCount: 4, chargedCredits: '12' })))).toContain('4 层（含底图） · 实扣 12 积分');
    expect(buttonText(renderCard(psd({ layerCount: 1, chargedCredits: 0 })))).toContain('实扣 0 积分');
    expect(renderCard(psd({ layerCount: 4 }))).not.toMatch(/NaN|实扣/);
    const quote = renderCard(psd({ proposal: { sourceName: '源图.png', prompt: '主体分层', offer: { creditsPerOutputImage: '3', creditsPerRequest: '51' } } }, 'awaiting-approval'), true);
    for (const copy of ['等待确认', '源图.png', '主体分层', '3 积分/层', '预留 51 积分']) expect(quote).toContain(copy);
    expect(quote.match(/<button /g)).toHaveLength(1); // Disclosure, not another approval.
    expect(quote).not.toContain('实扣');
  });

  it('keeps batch counts inline, with the current phase, numerical progress and per-item outcomes in details', () => {
    const call = toolCall('batch_image_operation', {}, { phase: 'generating', total: 5, completed: 3, succeeded: 2, failed: 1, active: 2, started: 5 }, 'running');
    const html = renderCard(call);
    expect(buttonText(html)).toContain('3/5 · 2 张进行中 · 1 张失败');
    expect(html).toContain('aria-live="polite"');
    expect(html).not.toMatch(/<progress|<dl|<pre/);
    const opened = renderCard(call, true);
    for (const copy of ['并行处理图片', '3 / 5 完成', '已开始 5 张', '成功 2 张', '1 张失败']) expect(opened).toContain(copy);
    expect(opened).toMatch(/<progress\b[^>]*value="3"[^>]*max="5"/);
    expect(isToolActivityFailure(call)).toBe(false);
    const revise = toolCall('batch_image_operation', {}, { revisionRequested: true }, 'declined');
    expect(buttonText(renderCard(revise))).toContain('等待修改');
    expect(renderCard(revise, true)).toContain('修改方案后重新发送');
  });
});

describe('Rhino viewport receipts', () => {
  it.each([
    ['rhino_review_viewport', '对照 Rhino 视口与参考图'],
    ['rhino_native_get_viewport_image', '查看 Rhino 视口'],
  ])('keeps the shared label and safe parameters/results for %s', (toolName, label) => {
    const html = renderCard(searchCall({
      documentId: 77, content: '视口已更新', viewportImageCount: 1,
      reasoning: 'PRIVATE_REASONING', transientRhinoImages: [{ data: 'STALE_PIXELS' }],
      rhinoStepPreview: { version: 1, count: 1 },
      blocks: [{ type: 'image', mimeType: 'image/jpeg', data: 'SECRET_FRAME', width: 320 }],
    }, { toolName, argumentsJson: '{"camera":"Perspective","image":"data:image/png;base64,SECRET_PAYLOAD"}' }), true);
    for (const text of [label, toolName, '参数', 'Perspective', '结果', 'documentId', '77', '视口已更新', 'viewportImageCount', '320']) {
      expect(html).toContain(text);
    }
    expect(html).not.toMatch(/PRIVATE_REASONING|STALE_PIXELS|SECRET_FRAME|SECRET_PAYLOAD|base64|rhinoStepPreview/);
  });

  it('keeps viewport approval in the existing approval panel and shows safe camera details in the trace', () => {
    const html = renderCard(searchCall({}, { toolName: 'rhino_native_get_viewport_image', status: 'awaiting-approval',
      argumentsJson: '{"viewport":"Perspective","cameraLocation":[10,20,30],"image":"data:image/jpeg;base64,PRIVATE_PIXELS"}',
    }), true);
    for (const text of ['等待确认', 'Perspective', 'cameraLocation', '30']) expect(html).toContain(text);
    expect(html).not.toMatch(/PRIVATE_PIXELS|base64|>(?:允许(?:一次)?|拒绝)</);
  });

  it('preserves specific errors, diagnostic data and legacy non-JSON failures', () => {
    for (const resultJson of [JSON.stringify({ error: { code: 'CAMERA_BIND_FAILED', message: '无法绑定活动视口 data:image/png;base64,ERROR_PAYLOAD', data: '恢复相机后重试' } }),
      'CAMERA_BIND_FAILED: 无法绑定活动视口；恢复相机后重试']) {
      const html = renderCard(searchCall({}, { toolName: 'rhino_native_get_viewport_image', status: 'error',
        argumentsJson: '{"viewport":"Front"}', resultJson }), true);
      for (const text of ['失败', '参数', 'Front', '结果', 'CAMERA_BIND_FAILED', '无法绑定活动视口', '恢复相机后重试']) expect(html).toContain(text);
      expect(html).not.toMatch(/chat-rhino-preview|ERROR_PAYLOAD|base64/);
    }
  });
});

describe('Rhino viewport receipts', () => {
  it.each([
    ['rhino_review_viewport', '对照 Rhino 视口与参考图'],
    ['rhino_native_get_viewport_image', '查看 Rhino 视口'],
  ])('keeps the shared label and safe parameters/results for %s', (toolName, label) => {
    const html = renderCard(searchCall({
      documentId: 77, content: '视口已更新', viewportImageCount: 1,
      reasoning: 'PRIVATE_REASONING', transientRhinoImages: [{ data: 'STALE_PIXELS' }],
      rhinoStepPreview: { version: 1, count: 1 },
      blocks: [{ type: 'image', mimeType: 'image/jpeg', data: 'SECRET_FRAME', width: 320 }],
    }, { toolName, argumentsJson: '{"camera":"Perspective","image":"data:image/png;base64,SECRET_PAYLOAD"}' }), true);
    for (const text of [label, toolName, '参数', 'Perspective', '结果', 'documentId', '77', '视口已更新', 'viewportImageCount', '320']) {
      expect(html).toContain(text);
    }
    expect(html).not.toMatch(/PRIVATE_REASONING|STALE_PIXELS|SECRET_FRAME|SECRET_PAYLOAD|base64|rhinoStepPreview/);
  });

  it('keeps the native approval warning and actual camera parameters before approval without opening details', () => {
    const html = renderCard(searchCall({}, { toolName: 'rhino_native_get_viewport_image', status: 'awaiting-approval',
      argumentsJson: '{"viewport":"Perspective","cameraLocation":[10,20,30],"image":"data:image/jpeg;base64,PRIVATE_PIXELS"}',
    }));
    for (const text of ['将通过 RhinoAI 原生 MCP 操作当前绑定文档', '请核对工具名称和参数后确认',
      'chat-tool__native-approval-args', 'Perspective', 'cameraLocation', '30']) expect(html).toContain(text);
    expect(html).not.toMatch(/PRIVATE_PIXELS|base64|chat-tool__details/);
  });

  it('preserves specific errors, diagnostic data and legacy non-JSON failures', () => {
    for (const resultJson of [JSON.stringify({ error: { code: 'CAMERA_BIND_FAILED', message: '无法绑定活动视口', data: '恢复相机后重试' } }),
      'CAMERA_BIND_FAILED: 无法绑定活动视口；恢复相机后重试']) {
      const html = renderCard(searchCall({}, { toolName: 'rhino_native_get_viewport_image', status: 'error',
        argumentsJson: '{"viewport":"Front"}', resultJson }), true);
      for (const text of ['失败', '参数', 'Front', '结果', 'CAMERA_BIND_FAILED', '无法绑定活动视口', '恢复相机后重试']) expect(html).toContain(text);
      expect(html).not.toContain('chat-rhino-preview');
    }
  });
});
