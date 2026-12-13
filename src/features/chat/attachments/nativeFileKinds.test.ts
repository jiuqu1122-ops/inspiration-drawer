import { describe, expect, it } from 'vitest';
import { nativeFileKind, nativeFileReadHint } from './nativeFileKinds';
import { createPendingChatAttachments, getChatAttachmentMimeType, assertChatLocalFileSize } from './chatLocalFileAttachments';
import { resolveChatFileContent } from './chatFileContent';

describe('native CAD and media attachment routing', () => {
  it('preserves real identities and distinguishes audio/video without claiming to have read them', async () => {
    const files = createPendingChatAttachments(['E:/inputs/part.STP', 'E:/inputs/movie.mp4', 'E:/inputs/voice.wav']);
    expect(files.map(file => file.type)).toEqual(['file', 'video', 'audio']);
    expect(nativeFileKind(files[0].path)).toBe('cad');
    expect(getChatAttachmentMimeType(files[1].path)).toBe('video/mp4');
    expect(getChatAttachmentMimeType(files[2].path)).toBe('audio/wav');
    for (const attachment of files) {
      const content = await resolveChatFileContent({ ...attachment, messageId:'m', createdAt:1 });
      expect(content.notes).toContain('尚未读取');
      expect(content.text).toContain(attachment.type === 'file' ? 'inspect_cad' : 'read_media');
      expect(content.images).toBeUndefined();
    }
  });
  it('uses bounded media sizes and keeps normal document limits', () => {
    expect(() => assertChatLocalFileSize(129 * 1024 ** 2, 'movie.mp4')).not.toThrow();
    expect(() => assertChatLocalFileSize(513 * 1024 ** 2, 'voice.wav')).toThrow(/512 MB/);
    expect(() => assertChatLocalFileSize(31 * 1024 ** 2, 'report.docx')).toThrow(/30 MB/);
    expect(nativeFileKind('movie.mp4.exe')).toBeUndefined();
    expect(nativeFileKind('E:/inputs/step')).toBeUndefined();
    expect(nativeFileKind('E:/inputs/.wav')).toBeUndefined();
    expect(nativeFileReadHint('report.pdf')).toBeUndefined();
  });
});
