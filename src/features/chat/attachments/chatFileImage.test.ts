import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildChatContext } from '../context/chatContextBuilder';
import type { ChatAttachment, ChatMessage } from '../model/chatTypes';
import { readEarlierImageMessages, recoverReferencedFileImages, selectChatImageAttachments } from '../runtime/chatHistoricalAttachments';
import { createPendingChatAttachments } from './chatLocalFileAttachments';
import { prepareFileAttachment, recoverChatFileImage } from './chatFileImage';
import { createChatVisionAttachmentResolver } from './chatVisionAttachmentResolver';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const fileVersion = { totalBytes: 1906953, modifiedAt: [120, 900] };
const name = '1796401719965';
const path = 'C:\\cache\\files\\' + name;
const dshFile = { name, bytes: fileVersion.totalBytes, attachmentId: 'sha256:' + 'd'.repeat(64) };
const fileImage = { mimeType: 'image/jpeg', fileVersion, attachmentId: dshFile.attachmentId };
const original: ChatAttachment = { type: 'file', mimeType: 'application/octet-stream', path, id: 'a',
  messageId: 'm', createdAt: 1, metadataJson: JSON.stringify({ fileVersion, dshFile }) };

describe('extensionless local chat image import and retry', () => {
  beforeEach(() => invoke.mockReset());

  it.each(['import', 'retry'])('includes a verified JPEG in the model input on %s', async stage => {
    let attachment: ChatAttachment;
    if (stage === 'import') {
      const [local] = createPendingChatAttachments(['D:\\drop\\' + name]);
      expect(local).toMatchObject({ type: 'file', mimeType: 'application/octet-stream' });
      invoke.mockResolvedValueOnce({ path, reference: dshFile }).mockResolvedValueOnce({ fileVersion, fileImage });
      attachment = { ...await prepareFileAttachment(local), messageId: 'm', createdAt: 1 };
      expect(invoke).toHaveBeenNthCalledWith(2, 'chat_file_attachment_metadata', { path, detectImage: true });
    } else {
      invoke.mockResolvedValueOnce({ fileVersion, fileImage });
      attachment = await recoverChatFileImage(original);
      expect(invoke).toHaveBeenCalledExactlyOnceWith('chat_file_attachment_metadata', {
        path, detectImage: true, expectedVersion: fileVersion,
      });
      expect(attachment.id).toBe(original.id);
      expect(original.type).toBe('file');
    }
    expect(attachment).toMatchObject({ type: 'image', mimeType: 'image/jpeg', path });
    expect(JSON.parse(attachment.metadataJson!)).toMatchObject({ fileVersion, fileImage, dshFile });
    const request: ChatMessage = { id: 'm', createdAt: 1, conversationId: 'c', status: 'completed',
      role: 'user', content: '帮我建模这个鼠标', attachments: [attachment], toolCalls: [] };
    const { visionAttachments } = selectChatImageAttachments([request], request.content);
    expect(visionAttachments).toEqual([attachment]);
    const key = 'reference-images/fake.jpg';
    const invokeCommand = vi.fn().mockResolvedValueOnce({ path: 'C:/cache/vision.jpg' }).mockResolvedValueOnce([key]);
    const resolver = createChatVisionAttachmentResolver({ invokeCommand });
    const context = await buildChatContext({ messages: [request], latestUserMessage: request, visionAttachments,
      resolveAttachmentUrl: resolver.resolve });
    expect(invokeCommand).toHaveBeenNthCalledWith(1, 'prepare_chat_vision_image', { source: path, fileImage });
    expect(invokeCommand).toHaveBeenNthCalledWith(2, 'upload_wallet_reference_images', { sources: ['C:/cache/vision.jpg'] });
    expect(context[context.length - 1].content).toContainEqual(expect.objectContaining({ type: 'image_url', image_url: expect.objectContaining({ url: key }) }));
    expect(JSON.stringify(context)).not.toContain('C:');
  });

  it('keeps ordinary files, digest mismatches and changed versions out of image requests', async () => {
    for (const metadata of [
      { fileVersion }, { fileImage: { ...fileImage, attachmentId: 'sha256:' + 'a'.repeat(64) } },
      { fileImage: { ...fileImage, fileVersion: { ...fileVersion, modifiedAt: [199, 900] } } },
    ]) {
      invoke.mockResolvedValueOnce(metadata);
      expect(await recoverChatFileImage(original)).toBe(original);
    }
    invoke.mockRejectedValueOnce(new Error('changed'));
    expect(await recoverChatFileImage(original)).toBe(original);
    expect(invoke.mock.calls.map(call => call[0])).toEqual(Array(4).fill('chat_file_attachment_metadata'));
  });

  it('does not probe remote sources, documents, unversioned records or unrelated images', async () => {
    for (const patch of [{ path: 'https://example.invalid/download' }, { path: '\\\\server\\share\\doc' },
      { path: 'C:/private/notes.bin' }, { path: 'chat-drop://a' }, { metadataJson: '{}' }, { type: 'image' }]) {
      const file = { ...original, ...patch };
      expect(await recoverChatFileImage(file)).toBe(file);
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it('never uploads or falls back to a different source if the native recheck fails', async () => {
    const invokeCommand = vi.fn().mockRejectedValue(new Error('changed'));
    const resolver = createChatVisionAttachmentResolver({ invokeCommand });
    const result = await resolver.resolve({ ...original, type: 'image', mimeType: 'image/jpeg',
      metadataJson: JSON.stringify({ fileVersion, dshFile, fileImage, canvasImageSource: 'https://example.invalid/fallback' }) });
    expect(result.url).toBeUndefined();
    expect(invokeCommand).toHaveBeenCalledExactlyOnceWith('prepare_chat_vision_image', { source: path, fileImage });
  });

  const source: ChatMessage = { id: 'm', createdAt: 1, conversationId: 'c', status: 'completed',
    role: 'user', content: '按这张照片建模', attachments: [original], toolCalls: [] };
  const current: ChatMessage = { ...source, id: 'next', createdAt: 3, content: '按之前的图片修正轮廓', attachments: [] };
  const middle: ChatMessage = { ...current, id: 'more', content: '详细说说', createdAt: 2 };

  it('recovers the explicitly referenced image across history pages, without reading files on page load', async () => {
    const earlier = await readEarlierImageMessages([middle], { beforeCreatedAt: 2 }, async () => ({
      messages: [source], hasMore: false,
    }));
    expect(earlier).toEqual([source]);
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockResolvedValueOnce({ fileVersion, fileImage });
    const restored = await recoverReferencedFileImages([...earlier, middle], current);
    expect(restored?.attachments[0]).toMatchObject({ id: original.id, type: 'image', mimeType: 'image/jpeg' });
    expect(selectChatImageAttachments([restored!, middle, current], current.content).visionAttachments).toHaveLength(1);
    expect(source.attachments[0].type).toBe('file');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('does not reopen unrelated, superseded or future attachments', async () => {
    const scenarios: Array<[ChatMessage[], ChatMessage]> = [
      [[source, { ...middle, content: '换个话题' }], current],
      [[source], { ...current, content: '两加二等于几' }],
      [[source], { ...current, attachments: [original] }],
      [[source, middle], { ...current, content: '继续' }],
      [[{ ...source, conversationId: 'other' }], current],
      [[{ ...source, createdAt: 5 }], current],
    ];
    for (const [history, request] of scenarios) expect(await recoverReferencedFileImages(history, request)).toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockResolvedValueOnce({ fileVersion, fileImage });
    expect(await recoverReferencedFileImages([source], { ...current, content: '继续' })).toBeDefined();
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
