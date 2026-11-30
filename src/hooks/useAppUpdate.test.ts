import { describe, expect, it } from 'vitest';

import { formatAppUpdateErrorMessage } from './useAppUpdate';

describe('formatAppUpdateErrorMessage', () => {
  it.each([
    new Error('下载更新源 COS 失败：error sending request for url https://example.invalid/private'),
    'signature field was not set',
    'SHA256 mismatch',
    'unexpected updater failure',
  ])('returns the same public message for %s', (error) => {
    expect(formatAppUpdateErrorMessage(error)).toBe('网络错误');
  });
});
