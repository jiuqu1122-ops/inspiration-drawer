const beforeDispatch = {
  RHINO_MCP_NUGET_UNAVAILABLE: 'Rhino Python 无法连接 NuGet。请检查系统代理和 NuGet 网络连接，恢复后在原会话重试。',
  RHINO_MCP_BASELINE_INSPECTION_FAILED: '无法核实 Rhino 实例、文档身份或建模前的几何状态。请检查原文档和 RhinoAI 插件，保持原文档打开后重试。',
  RHINO_MCP_ENDPOINT_CHANGED: '原 Rhino 实例的连接已变化。请检查原窗口的 RhinoAI 服务，确认连接恢复后再试。',
  RHINO_MCP_DOCUMENT_CHANGED: 'Rhino 实例或文档已切换。请返回原文档重试，或新建会话操作其他文档。',
};
export const RHINO_INSPECTION_FAILURE = 'rhino_mcp_inspection_failure';

/** Only a native envelope can prove the requested tool was never sent.
 * Post-check failures remain uncertain for any operation that can write. */
export class RhinoInspectionFailure extends Error {
  private constructor(readonly code: string, readonly dispatched: boolean, message: string) {
    super(message);
    this.name = 'RhinoInspectionFailure';
  }

  static fromReply(reply: Record<string, unknown>, code: unknown, readOnly: boolean) {
    if (typeof code !== 'string' || reply.writeBlocked === true) return;
    if (reply.outcome === 'rejected' && reply.toolsNotDispatched === true && reply.toolOutcome == null
      && Object.prototype.hasOwnProperty.call(beforeDispatch, code)) {
      const action = readOnly ? '本次查询未派发。' : '本次建模操作未派发。';
      return new RhinoInspectionFailure(code, false, action + beforeDispatch[code as keyof typeof beforeDispatch]);
    }
    if (readOnly && reply.outcome === 'completed' && reply.inspectionFailed === true && code === 'RHINO_MCP_INSPECTION_FAILED') {
      return new RhinoInspectionFailure(code, true, 'Rhino 只读查询已返回，但未能复核原文档身份。已停止后续操作，请确认原文档和 RhinoAI 服务正常后重试。');
    }
  }

  receipt() {
    return { kind: RHINO_INSPECTION_FAILURE, code: this.code, dispatched: this.dispatched,
      toolsNotDispatched: !this.dispatched, error: this.message };
  }
}
