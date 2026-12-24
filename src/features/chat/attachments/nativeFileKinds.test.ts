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
  it('keeps decoder limits separate from attachment admission', () => {
    for (const name of ['movie.mp4', 'voice.wav', 'report.docx', 'part.step', 'asset.bin']) {
      expect(() => assertChatLocalFileSize(513 * 1024 ** 2, name)).not.toThrow();
    }
    expect(nativeFileKind('movie.mp4.exe')).toBeUndefined();
    expect(nativeFileKind('E:/inputs/step')).toBeUndefined();
    expect(nativeFileKind('E:/inputs/.wav')).toBeUndefined();
    expect(nativeFileReadHint('report.pdf')).toBeUndefined();
  });
});
