import type { useCanvasAgentRuntime } from '../../useCanvasAgentRuntime';
import type { LicenseStatus } from '../../../types/license';

type chatCanvasEffectContext = { canvasAgent: Pick<ReturnType<typeof useCanvasAgentRuntime>, 'refreshSettings'>; licenseStatus: LicenseStatus | null };

export const runChatCanvasEffect02 = (ctx: Pick<chatCanvasEffectContext, 'canvasAgent' | 'licenseStatus'>) => {
  const { canvasAgent, licenseStatus } = ctx;
    if (!licenseStatus) return;
    void canvasAgent.refreshSettings().catch(error => {
      console.warn('刷新授权后的 Agent 设置失败:', error);
    });

};
