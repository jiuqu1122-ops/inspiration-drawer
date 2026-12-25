import { describe, expect, it } from 'vitest';

import { formatAppUpdateErrorMessage } from './useAppUpdate';

describe('formatAppUpdateErrorMessage', () => {
  it.each([
    new Error('下载更新源 COS 失败：error sending request for url https://example.invalid/private'),
    'unexpected updater failure',
  ])('returns the same public message for %s', (error) => {
    expect(formatAppUpdateErrorMessage(error)).toBe('网络错误');
  });
  it('distinguishes a damaged package from network and storage failures without exposing URLs', () => {
    for (const error of ['signature field was not set', 'SHA256 mismatch', '文件大小不匹配']) {
      expect(formatAppUpdateErrorMessage(error)).toBe('更新包校验失败，请重新下载。');
    }
    expect(formatAppUpdateErrorMessage('保存更新包失败')).toContain('磁盘空间');
  });
});
