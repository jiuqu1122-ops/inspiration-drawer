import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../model/chatTypes';
import { earlierImageDirectory, imageDirectoryEntries } from './chatImageDirectory';
import { imageAttachments, selectChatImageAttachments } from './chatHistoricalAttachments';
import { resolveChatReferenceArguments } from './chatReferenceArguments';

const message = (id: string, createdAt: number, content = ''): ChatMessage => ({
  id, conversationId: 'chat', role: 'user', status: 'completed', content, createdAt, attachments: [], toolCalls: [],
});
const render = (id: string, createdAt: number, count = 1): ChatMessage => ({
  ...message(id, createdAt), role: 'assistant', toolCalls: [{
    id: 'call-' + id, messageId: id, toolName: 'edit_image', status: 'completed', createdAt, argumentsJson: '{}',
    resultJson: JSON.stringify({ media: Array.from({ length: count }, (_, i) => ({
      path: 'C:/private/' + id + '-' + i + '.png', thumbnail: 'preview.png',
    })) }),
  }],
});

describe('model-directed chat image references', () => {
  it('reconstructs a stable ID from a completed receipt without a media ID after reopening', () => {
    const result = render('revision', 2, 2);
    const [first, second] = imageAttachments(result);
    const restored = JSON.parse(JSON.stringify(result)) as ChatMessage;
    const request = message('ask', 4, '修改上一张图');
    // Identical text, different model decisions. The host must not reinterpret them.
    const select = (ids: string[]) => selectChatImageAttachments([restored, request], request.content, ids);
    expect(select([]).visionAttachments).toEqual([]);
    expect(select([first.id]).visionAttachments).toEqual([first]);
    expect(select([second.id]).visionAttachments).toEqual([second]);
    const catalog = select([]).historyCatalog!;
    expect(imageDirectoryEntries(catalog)).toMatchObject([
      { group: 1, attachmentId: first.id, edited: true }, { group: 1, attachmentId: second.id, edited: true },
    ]);
    expect(resolveChatReferenceArguments({ toolName: 'edit_image', currentImageAttachments: [],
      args: { sourceImageId: first.id }, historyCatalog: catalog,
    }).referenceImages).toEqual([first.path]);
  });

  it('paginates metadata only, excluding unrelated chats and sources before a reset', async () => {
    const group = render('set', 6, 23);
    const read = vi.fn(async () => ({ messages: [render('old', 1), message('reset', 4, '换个话题'),
      { ...render('unrelated', 5), conversationId: 'other' }, group], hasMore: true, nextBeforeCreatedAt: 1 }));
    const archive = earlierImageDirectory(message('ask', 7), [], read);
    const first = await archive.next();
    expect(first.items).toHaveLength(20);
    expect(first.hasMore).toBe(true);
    expect(JSON.stringify(first.items)).not.toMatch(/private|preview/);
    const second = await archive.next();
    expect(second.items).toHaveLength(3);
    expect(second.hasMore).toBe(false);
    expect([...second.items, ...first.items].map(row => row.attachmentId)).toEqual(imageAttachments(group).map(row => row.id));
    for (const toolName of ['generate_image', 'generate_image_variants']) {
      const request = { toolName, currentImageAttachments: [], availableImageAttachments: [], historyCatalog: archive.listed };
      const args = { attachmentIds: [second.items[0].attachmentId] };
      expect(resolveChatReferenceArguments({ ...request, args }).referenceImages).toEqual([imageAttachments(group)[0].path]);
      expect(() => resolveChatReferenceArguments({ ...request, args: {
        attachmentIds: [imageAttachments(render('old', 1))[0].id],
      } })).toThrow('attachmentId');
    }
    expect(read).toHaveBeenCalledTimes(1);
  });
});
