import { describe, expect, it } from 'vitest';
import { publicStageProgress } from './chatStageProgress';

describe('public stage commentary', () => {
  it('removes an upstream client banner only when mixed with a real progress note', () => {
    const banner = 'The selected model cannot continue this conversation.\nPlease select a different model, or start a new conversation, or rewind the current conversation to an earlier point and try a different approach.';
    expect(publicStageProgress(banner + '继续检查依赖。')).toBe('继续检查依赖。');
    expect(publicStageProgress(banner)).toContain('The selected model cannot continue');
  });
  it.each(['我先读取视频的音轨和关键画面，再用中文概括。', '找到原因，接下来修复。',
    '音轨包含中文解说，接着检查对应画面。', 'The metadata explains the mismatch. Next, I will inspect the frames.'])('keeps ordinary public intent and findings: %s', text => {
    expect(publicStageProgress(text).replace(/\n/g, ' ')).toBe(text);
  });
  it('keeps an ordinary next step while removing unverified delivery claims, links, paths and code', () => {
    const text = '我先核对视频。\n已生成[完整报告](sandbox:/mnt/data/report.docx)。\n找到原因，接下来修复。\n'
      + '```html\n<html>UNVERIFIED_DELIVERY</html>\n```\n详情见 https://example.org/not-verified\n'
      + '文件已经保存到 C:\\private\\report.docx。';
    const progress = publicStageProgress(text);
    expect(progress).toContain('我先核对视频。'); expect(progress).toContain('找到原因，接下来修复。');
    expect(progress).not.toMatch(/完整报告|已生成|sandbox:|https:|C:|UNVERIFIED_DELIVERY|已经保存/);
  });
  it.each(['报告已完成，可下载。', '文件已做好了。', 'The report is ready for download.',
    '报告已经完成，文件已就绪。', 'Generated the file and saved it.', '<html>unverified final document</html>', '{"content":"unverified file"}', '已完成。'])('does not turn a delivery assertion or artifact into progress: %s', text => {
    expect(publicStageProgress(text)).toBe('');
  });
  it('removes absolute paths and non-HTTP file links without hiding ordinary findings', () => {
    expect(publicStageProgress('找到原因，接下来修复。\n参考 /opt/output/report.html\n预览 asset://localhost/report.html'))
      .toBe('找到原因，接下来修复。\n参考\n预览');
  });
});
