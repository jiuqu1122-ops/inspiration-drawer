import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatMessage as Message, ChatToolCall } from '../model/chatTypes';
import { assessFileDelivery, deliveredFiles } from '../runtime/chatDeliveryLedger';
import { ChatMessage } from './ChatMessage';
import { ChatThinkingDetails } from './ChatThinkingPanel';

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
