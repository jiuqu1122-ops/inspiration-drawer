import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { processChatMediaAttachment } from './processChatMediaAttachment';
import type { ChatMessage } from '../model/chatTypes';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => 'asset:' + path }));
const image = { id: 'uploaded', type: 'image', path: 'E:/附件/六视图.png', createdAt: 1, messageId: 'old' };
const message = { id: 'old', role: 'user', conversationId: 'test', attachments: [image] } as ChatMessage;
const context = { conversationId: 'test', messageId: 'reply', toolCallId: 'call', userText: '把刚才的图高清化', recentMessages: [message] };
beforeEach(() => vi.resetAllMocks());
it('enhances the original attachment and returns a visible output', async () => {
  vi.mocked(invoke).mockResolvedValue({ outputPath: 'E:/高清图.png' });
  const result = await processChatMediaAttachment('image-enhancement', { scale: 4 }, context);
  expect(invoke).toHaveBeenCalledWith('run_realesrgan_image_enhancement', expect.objectContaining({ inputPath: image.path, scale: 4 }));
  expect(result?.media[0]).toMatchObject({ name: '高清图.png', path: 'E:/高清图.png', type: 'image' });
});
it('rejects an unrelated ID or ambiguous input before running', async () => {
  await expect(processChatMediaAttachment('image-enhancement', { attachmentId: image.id }, { ...context, conversationId: 'other' })).rejects.toThrow();
  await expect(processChatMediaAttachment('image-enhancement', {}, { ...context, currentUserAttachments: [image, { ...image, id: 'second' }] })).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
});
