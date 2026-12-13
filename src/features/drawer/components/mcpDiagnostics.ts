export type McpProbeResult = { ok: boolean; stage?: string; code?: string; message?: string; toolNames?: string[];
  truncated?: boolean; attempts?: number; closeConfirmed?: boolean; cleanupError?: string };
export type McpServerState = { name: string; configured?: boolean; diagnostic?: McpProbeResult;
  status: { state: string; toolCount?: number; lastError?: string; reason?: string; result?: { cleanupError?: string } } };
const stages: Record<string, string> = { preflight: '启动检查', connect: '连接握手', list: '读取工具', cleanup: '关闭连接' };

export function mcpProbeSummary(probe: McpProbeResult) {
  const cleanup = probe.cleanupError || (probe.closeConfirmed === false ? '测试连接尚未确认关闭，请查看服务器状态。' : '');
  const retry = probe.attempts === 2 ? '（配置重载后重新测试）' : '';
  if (probe.ok) return `测试通过${probe.toolNames ? `，发现 ${probe.toolNames.length}${probe.truncated ? '+' : ''} 个工具` : ''}${retry}${cleanup ? `；${cleanup}` : ''}`;
  return `测试失败 · ${stages[probe.stage ?? ''] ?? probe.stage ?? '连接'}${probe.code ? ` · ${probe.code}` : ''}：${probe.message || '服务器未返回诊断，请刷新状态。'}${retry}${cleanup ? `；${cleanup}` : ''}`;
}

export function mcpStateDiagnostic(row?: McpServerState) {
  if (!row) return '';
  if (row.diagnostic) return mcpProbeSummary(row.diagnostic).replace(/^测试失败 · /u, '');
  const status = row.status;
  const reason = status.lastError || status.result?.cleanupError;
  if (['waiting-authorization', 'authorization-required'].includes(status.state)) return '服务器需要 OAuth 授权；当前设置页尚未接入授权流程。';
  if (status.state === 'waiting-credentials') return '服务器需要的凭据未就绪，请检查凭据配置。';
  return reason ? `${status.reason ? `${stages[status.reason] ?? status.reason}：` : ''}${reason}` : '';
}
