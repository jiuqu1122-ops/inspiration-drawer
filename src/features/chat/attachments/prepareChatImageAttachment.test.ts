import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { prepareChatImageAttachment } from './prepareChatImageAttachment';
import { getChatAttachmentDisplayName } from './chatWorkflowAttachments';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const native = vi.mocked(invoke);
const attachment = (path: string) => ({ id: 'image', type: 'image', path });
const fileVersion = { totalBytes: 12345 };

describe('chat image attachment preparation', () => {
  beforeEach(() => native.mockReset().mockResolvedValue({ fileVersion }));
  it('records original local bytes and preserves canvas metadata and the thumbnail', async () => {
    const image = { ...attachment('D:/photo.png'), thumbnailPath: 'D:/thumb.png', metadataJson: '{"nodeId":"a"}' };
    const prepared = await prepareChatImageAttachment(image);
    expect(native).toHaveBeenCalledWith('chat_file_attachment_metadata', { path: image.path, imageSource: true });
    expect(JSON.parse(prepared.metadataJson!)).toEqual({ nodeId: 'a', fileVersion });
    expect(prepared.thumbnailPath).toBe(image.thumbnailPath);
  });
  it('measures a recovered canvas source when the original file is gone', async () => {
    native.mockRejectedValueOnce(new Error('missing'));
    const image = { ...attachment('D:/gone.png'), metadataJson: '{"canvasImageSource":"D:/alternate.png"}' };
    expect((await prepareChatImageAttachment(image)).path).toBe('D:/alternate.png');
    expect(native).toHaveBeenLastCalledWith('chat_file_attachment_metadata', { path: 'D:/alternate.png', imageSource: true });
  });
  it('does not silently count a new image with missing source metadata as zero bytes', async () => {
    native.mockResolvedValueOnce({});
    await expect(prepareChatImageAttachment(attachment('D:/broken.png'))).rejects.toThrow('原图大小');
  });
  it.each(['http://asset.localhost', 'https://asset.localhost', 'asset://localhost'])(
    'reads a local screenshot at %s through the native file reader', async origin => {
      const image = attachment(origin + '/%5C%5C%3F%5CE%3A%5Cdata%5C%E8%8D%89%E5%9B%BE%201.png');
      native.mockResolvedValueOnce('data:image/png;base64,AA==').mockResolvedValueOnce('E:/saved.png');
      expect(getChatAttachmentDisplayName(image)).toBe('草图 1.png');
      expect(await prepareChatImageAttachment(image)).toMatchObject({ path: 'E:/saved.png', thumbnailPath: 'E:/saved.png' });
      expect(native.mock.calls.map(([command]) => command)).toEqual(['read_local_image_data_url', 'save_dropped_file', 'chat_file_attachment_metadata']);
      expect(native).toHaveBeenLastCalledWith('chat_file_attachment_metadata', { path: 'E:/saved.png', imageSource: true });
      expect(native.mock.calls[0][1]).toEqual({ path: image.path });
    },
  );
  it.each(['https://asset.localhost.example.com/image.png', 'https://example.com/asset.localhost/image.png'])(
    'keeps remote URL %s on the web cache path', async path => {
      native.mockResolvedValueOnce('download.png');
      await prepareChatImageAttachment(attachment(path));
      expect(native.mock.calls.map(([command]) => command)).toEqual(['cache_web_image', 'chat_file_attachment_metadata']);
      expect(native).toHaveBeenLastCalledWith('chat_file_attachment_metadata', { path: 'download.png', imageSource: true });
    },
  );
});
