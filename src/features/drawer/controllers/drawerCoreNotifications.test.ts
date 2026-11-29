import { describe, expect, it, vi } from 'vitest';
import { notifyCanvasAiGenerationResultImpl } from './drawerCoreActions';

describe('canvas result notifications', () => {
  it('gives successful images a clear title and opens the originating canvas', () => {
    const sendSystemNotification = vi.fn().mockResolvedValue(true);
    notifyCanvasAiGenerationResultImpl({ sendSystemNotification }, {
      status: 'success',
      label: '产品草图',
      mediaType: 'image',
      canvasId: 'canvas-123',
      generatedCount: 2,
    });

    expect(sendSystemNotification).toHaveBeenCalledWith(
      '图片生成完成',
      '已生成 2 张图片 · 产品草图',
      { silent: true, canvasId: 'canvas-123' },
    );
  });

  it('leaves video and failure notifications without a canvas action', () => {
    const sendSystemNotification = vi.fn().mockResolvedValue(true);
    notifyCanvasAiGenerationResultImpl({ sendSystemNotification }, {
      status: 'success', label: '视频', mediaType: 'video', canvasId: 'canvas-123', generatedCount: 1,
    });
    notifyCanvasAiGenerationResultImpl({ sendSystemNotification }, {
      status: 'error', label: '图片', mediaType: 'image', error: '上游服务不可用',
    });

    expect(sendSystemNotification).toHaveBeenNthCalledWith(1, '视频生成完成', '已生成 1 条视频，结果已保存到抽屉。', { silent: true });
    expect(sendSystemNotification).toHaveBeenNthCalledWith(2, '图片生成失败', '上游服务不可用', { silent: true });
  });
});
