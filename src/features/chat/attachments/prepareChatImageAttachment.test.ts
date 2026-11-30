import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { prepareChatImageAttachment } from './prepareChatImageAttachment';
import { getChatAttachmentDisplayName } from './chatWorkflowAttachments';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const native = vi.mocked(invoke);
const attachment = (path: string) => ({ id: 'image', type: 'image', path });

describe('chat image attachment preparation', () => {
  beforeEach(() => native.mockReset());
  it.each(['http://asset.localhost', 'https://asset.localhost', 'asset://localhost'])(
    'reads a local screenshot at %s through the native file reader', async origin => {
      const image = attachment(origin + '/%5C%5C%3F%5CE%3A%5Cdata%5C%E8%8D%89%E5%9B%BE%201.png');
      native.mockResolvedValueOnce('data:image/png;base64,AA==').mockResolvedValueOnce('E:/saved.png');
      expect(getChatAttachmentDisplayName(image)).toBe('草图 1.png');
      expect(await prepareChatImageAttachment(image)).toMatchObject({ path: 'E:/saved.png', thumbnailPath: 'E:/saved.png' });
      expect(native.mock.calls.map(([command]) => command)).toEqual(['read_local_image_data_url', 'save_dropped_file']);
      expect(native.mock.calls[0][1]).toEqual({ path: image.path });
    },
  );
  it.each(['https://asset.localhost.example.com/image.png', 'https://example.com/asset.localhost/image.png'])(
    'keeps remote URL %s on the web cache path', async path => {
      native.mockResolvedValueOnce('download.png');
      await prepareChatImageAttachment(attachment(path));
      expect(native.mock.calls.map(([command]) => command)).toEqual(['cache_web_image']);
    },
  );
});
