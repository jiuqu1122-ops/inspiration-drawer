import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatMessage as Message, ChatToolCall } from '../model/chatTypes';
import { assessFileDelivery, deliveredFiles } from '../runtime/chatDeliveryLedger';
import { ChatMessage } from './ChatMessage';
import { ChatThinkingDetails } from './ChatThinkingPanel';
import { finalizeOrphanedStreamingChatMessage } from '../runtime/chatVisibleToolCompletion';

const deck = 'C:/workspace/out/deck.pptx';
const converted = 'C:/artifact/a/deck.pdf';
const pages = Array.from({ length: 14 }, (_, i) => {
  const name = 'deck.pptx-' + (i + 1) + '.png';
  return { id: 'render-file-' + (i + 1), name, path: 'C:/artifact/pages/' + name, mediaType: 'image/png', bytes: 2048 };
});

function receipt(toolName: string, createdAt: number, args: object, result: object): ChatToolCall {
  return {
    id: toolName + '-' + createdAt, messageId: 'reply', toolName, status: 'completed', createdAt, completedAt: createdAt + 1,
    argumentsJson: JSON.stringify(args), resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: toolName, ...result }),
  };
}
const render = receipt('document_render', 2, { input: deck }, {
  operation: 'render', sourceInput: deck, imageCount: pages.length, files: pages,
  media: pages.map(({ id, name, path }) => ({ id, name, path, type: 'image' })),
});
const convert = receipt('document_convert', 4, { input: deck, format: 'pdf' }, {
  path: deck, file: converted, bytes: 32768,
  files: [{ id: 'convert-file-1', name: 'deck.pdf', path: converted, bytes: 32768 }],
});
const present = (files: { name: string; path: string; sourcePath: string; bytes: number }[]) =>
  receipt('present', 6, { files: files.map(file => ({ path: file.sourcePath })) },
    { files: files.map((file, i) => ({ ...file, id: 'present-file-' + (i + 1) })) });
const answer = (...toolCalls: ChatToolCall[]): Message => ({
  id: 'reply', conversationId: 'review', role: 'assistant', content: '文件已交付。', status: 'completed',
  createdAt: 1, attachments: [], toolCalls,
});
const cards = (html: string) => Array.from(html.matchAll(/aria-label="生成文件：([^"]+)"/g), match => match[1]).sort();

it('shows a resumable DSH summary and file card, keeping the exit reason and uncertain action in the trace', () => {
  const stored = answer(
    present([{ name: 'deck.pptx', path: 'C:/artifact/deck.pptx', sourcePath: deck, bytes: 3400 }]),
    { ...receipt('run_command', 7, {}, {}), status: 'running' },
  );
  const paused = finalizeOrphanedStreamingChatMessage({ ...stored, status: 'streaming', dshTurnId: 'request',
    thinkingSteps: [{ id: 'reply:thinking:progress-run-1', type: 'progress', title: '进展', status: 'completed', detail: '已完成排版，正在核对页码。' }],
  }, 30, null, '', undefined, 'out_of_memory');
  const html = renderToStaticMarkup(<ChatMessage message={paused} onRetry={() => {}} />);
  expect(html).toContain('上次任务已暂停');
  expect(html).toContain('已完成排版，正在核对页码。');
  expect(html).toContain('待核对');
  expect(html).toContain('暂停前的执行记录');
  expect(cards(html)).toEqual(['deck.pptx']);
  expect(html).not.toMatch(/内存不足|已停止|中断|失败|重新生成|导出错误|报错/);
  const trace = renderToStaticMarkup(<ChatThinkingDetails message={paused} />);
  expect(trace).toContain('内存不足');
  expect(trace).toContain('待核对');
});

it('shows a recovered legacy answer as escaped non-interactive text above the unchanged partial report', () => {
  const content = '已保留附件「deck.pptx」。\n\n未交付：full.pdf。已完成结果保留；没有自动重新发起付费任务。';
  const summary = '分析 **结果** A < B [资料](https://example.org) 。';
  const finish = { ...receipt('finish_task', 7, { summary }, {}), resultJson: JSON.stringify({ summary: content, incomplete: true }) };
  const file = present([{ name: 'deck.pptx', path: 'output/deck.pptx', sourcePath: deck, bytes: 2048 }]);
  const message: Message = { ...answer(file, finish), status: 'error', content };
  const html = renderToStaticMarkup(<ChatMessage message={message} />);
  expect(html).toContain('此前模型答复，附件以实际文件卡为准');
  expect(html).toContain('分析 **结果** A &lt; B [资料](https://example.org)');
  expect(html).not.toContain('href="https://example.org');
  expect(html).toContain('未交付：full.pdf');
  expect(html.indexOf('此前模型答复')).toBeLessThan(html.indexOf('未交付：full.pdf'));
  expect(cards(html)).toEqual(['deck.pptx']);
  expect(message.content).toBe(content);
  expect(renderToStaticMarkup(<ChatMessage message={{ ...message, status: 'completed' }} />)).not.toContain('此前模型答复');
});

describe('document deliveries in completed replies', () => {
  it('shows one presentation and one presented PDF, without the intermediate conversion or page captures', () => {
    const message = answer(render, convert, present([
      { name: 'deck.pptx', path: 'C:/artifact/b/deck.pptx', sourcePath: deck, bytes: 65536 },
      { name: 'deck.pdf', path: 'C:/artifact/c/deck.pdf', sourcePath: 'C:/workspace/out/deck.pdf', bytes: 32768 },
    ]));
    const html = renderToStaticMarkup(<ChatMessage message={message} userText="制作评审 PPT" />);
    expect.soft(cards(html)).toEqual(['deck.pdf', 'deck.pptx']);
    expect(deliveredFiles(message.toolCalls).map(f => f.id)).toEqual(['present-file-1', 'present-file-2']);
    expect(assessFileDelivery(message.toolCalls).count).toBe(2);
    expect(html.match(/class="chat-generated-media"/g) ?? []).toHaveLength(0);
  });

  it('keeps every checked page available when reopening the execution details', () => {
    const html = renderToStaticMarkup(<ChatThinkingDetails message={answer(render, convert)} />);
    expect(html).toContain('已查看 14 张图片');
    expect(html.match(/class="chat-image-check__tile"/g)).toHaveLength(14);
    for (const page of pages) expect(html).toContain(page.name);
  });

  it('keeps older file-only page receipts accessible inside the trace', () => {
    const message = answer(receipt('office_render', 2, {}, { nativeTool: 'document_render', files: [pages[0]] }));
    expect(cards(renderToStaticMarkup(<ChatMessage message={message} />))).toEqual([]);
    expect(cards(renderToStaticMarkup(<ChatThinkingDetails message={message} />))).toEqual([pages[0].name]);
  });

  it('preserves standalone conversions, failed publications and distinct same-name files', () => {
    const pdf = { name: 'deck.pdf', path: 'C:/artifact/b/deck.pdf', sourcePath: 'C:/other/deck.pdf', bytes: 32768 };
    const input = { name: 'deck.pptx', path: 'C:/artifact/d/deck.pptx', sourcePath: deck, bytes: 38619 };
    expect(deliveredFiles([convert]).map(f => f.path)).toEqual([converted]);
    expect(deliveredFiles([convert, { ...present([pdf]), status: 'error' }]).map(f => f.path)).toEqual([converted]);
    for (const different of [pdf, { ...pdf, sourcePath: 'C:/workspace/out/deck.pdf', bytes: 9000 }]) {
      const calls = [convert, present([input, different])];
      expect(deliveredFiles(calls)).toHaveLength(3);
      expect(assessFileDelivery(calls).count).toBe(3);
    }
    const copy = present([{ ...pdf, sourcePath: 'c:\\artifact\\a\\deck.pdf' }]);
    expect(deliveredFiles([convert, copy]).map(f => f.path)).toEqual([pdf.path]);
  });

  it('keeps a page explicitly presented as a PNG file', () => {
    const page = pages[0];
    const message = answer(render, present([{ ...page, sourcePath: page.path }]));
    const html = renderToStaticMarkup(<ChatMessage message={message} userText="导出第一页为 PNG" />);
    expect(cards(html)).toEqual([page.name]);
    expect(html.match(/class="chat-generated-media"/g) ?? []).toHaveLength(0);
  });
});
