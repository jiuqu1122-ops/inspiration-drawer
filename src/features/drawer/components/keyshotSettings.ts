import type { McpProbeResult } from './mcpDiagnostics';

export type KeyshotProbe = McpProbeResult & { application?: boolean; scene?: boolean; localFiles?: boolean };
export type KeyshotPackage = { available: boolean; preset: boolean; localScript?: boolean };
export type KeyshotInstall = { copied: number; startScript?: string; localScript?: boolean; retainedFiles?: 'original' | 'custom'; retainedStart?: boolean };

export const keyshotLocalGuide = '新版灵感在 KeyShot 脚本控制台只需运行 MCP Files。若旧连接仍在运行，请等任务结束后用 MCP stop 停止。无需同时启动 MCP start。';

export function keyshotProbeSummary(probe: KeyshotProbe, localScript = false) {
  const service = probe.ok === true;
  const application = service && probe.application === true;
  const scene = application && probe.scene === true;
  const localFiles = application && probe.localFiles === true;
  const result = ['上次测试', service ? 'MCP 服务可用' : 'MCP 服务未核实',
    application ? 'KeyShot 应用已响应' : 'KeyShot 应用未核实',
    ...(localFiles ? ['已确认 MCP Files 文件连接'] : []), scene ? '场景可读' : '场景未核实'].join(' · ');
  const guide = localScript && service && !scene && !localFiles ? keyshotLocalGuide : '';
  return result + '。' + (probe.message ?? '') + guide;
}

export function keyshotInstallSummary({ copied, startScript, localScript, retainedFiles, retainedStart }: KeyshotInstall) {
  if (localScript) {
    if (retainedFiles === 'original') {
      return '已保留原版 MCP Files.py。新版 MCP Files - Drawer 支持更大的截图。请在当前任务结束后运行 MCP stop，再单独运行 MCP Files - Drawer。';
    }
    if (retainedFiles === 'custom') return '已保留现有的 MCP Files.py，未覆盖。请确认脚本版本及来源后再使用。';
    const message = copied ? '已安装连接脚本。' : '连接脚本已就绪。';
    return message + (retainedStart ? '已有 MCP start.py 已保留。' : '') + keyshotLocalGuide;
  }
  if (startScript === 'MCP start - Drawer') {
    return (copied ? '已另存新版连接脚本。' : '新版连接脚本已就绪。')
      + '原版 MCP start.py 已保留。请先在 KeyShot 脚本控制台运行 MCP stop，再运行 MCP start - Drawer。';
  }
  return (copied ? '已安装连接脚本。' : '连接脚本已是预置版本。') + '请在 KeyShot 的脚本控制台运行 MCP start。';
}
