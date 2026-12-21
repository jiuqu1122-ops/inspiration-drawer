import type { ChatMessage } from '../chat/model/chatTypes';
import { rhinoDiagnosticText } from './rhinoErrorDiagnostic';

export function isRhinoDocumentFollowUp(reply?: ChatMessage) {
  return !!reply && reply.role === 'assistant' && reply.thinkingSteps?.some(step =>
    step.id === reply.id + ':thinking:rhino-document') === true;
}

function explanationOnly(reply: ChatMessage) {
  if (!reply.toolCalls.length) return isRhinoDocumentFollowUp(reply);
  // Older clients could attempt desktop input for this question. A blocked
  // attempt is not a model edit. Never skip an intervening successful input.
  return reply.toolCalls.some(c => c.toolName === 'desktop_control')
    && reply.toolCalls.every(c => {
      if (c.toolName === 'tool_search') return true;
      if (c.toolName !== 'desktop_control') return false;
      if (c.status === 'error' && c.resultJson?.includes('FOREGROUND_REQUIRED')) return true;
      try {
        return ['get_capabilities', 'list_apps', 'list_windows', 'observe', 'list_actions', 'screenshot', 'focus']
          .includes(JSON.parse(c.argumentsJson).operation);
      } catch { return false; }
    });
}

// Walk only adjacent question/answer pairs. Do not resurrect a modeling task
// from assistant prose, an unrelated turn, another conversation or a new file.
export function pendingRhinoWrite(history: readonly ChatMessage[], conversationId: string, end = history.length) {
  for (let i = end - 1; i >= 0; i -= 2) {
    const reply = history[i];
    if (reply.conversationId !== conversationId || reply.role !== 'assistant') return;
    for (const call of reply.toolCalls) {
      if (call.messageId !== reply.id || call.status !== 'error' || !call.toolName.startsWith('rhino_native_')) continue;
      const detail = rhinoDiagnosticText(call.resultJson);
      if (detail.startsWith('RHINO_NATIVE_OUTCOME_UNCONFIRMED:')) return detail;
    }
    const question = history[i - 1];
    if (!question || question.role !== 'user' || question.conversationId !== conversationId
      || question.attachments.length || !explanationOnly(reply)) return;
  }
}

// Only repeat the bounded, host-generated diagnostics. A Python exception can
// contain arbitrary code, paths or user content.
export function checkpointExplanation(detail: string) {
  if (!detail.startsWith('RHINO_NATIVE_OUTCOME_UNCONFIRMED:')) return;
  const reason = detail.slice('RHINO_NATIVE_OUTCOME_UNCONFIRMED:'.length).trim();
  // Mirror only the bounded messages produced by checkpoint_failure_reason.
  const object = /^Rhino 草稿重读时，第 ([1-9][0-9]{0,3}) 个对象（(?:Brep|SubD|Mesh|NurbsSurface|Extrusion|NurbsCurve|Point|Surface|Curve|PolyCurve|PolylineCurve)）的几何与原文档不一致。$/.exec(reason);
  if ((object && Number(object[1]) <= 5000)
    || /^Rhino 草稿重读时，(?:几何|几何类型|模型单位|对象名称|对象图层|对象材质)与原文档不一致。$/.test(reason)
    || /^Rhino 无法(?:写入|重新读取)独立的 3DM 草稿。$/.test(reason)) {
    return '保存 3DM 草稿时未通过校验。' + reason;
  }
  const size = /^Rhino 草稿(?:文件为 \d+ 字节，(?:请检查磁盘剩余空间|超过 \d+ MiB 上限)|回执中的文件大小缺失或无效，磁盘文件为 \d+ 字节|大小不一致，回执为 \d+ 字节，磁盘文件为 \d+ 字节)。$/.test(reason);
  return size ? '保存 3DM 草稿时未通过校验。' + reason
    : reason === 'Rhino 保存文件大小无效' ? '保存 3DM 草稿时文件大小校验未通过。可能是文件为空、超过 128 MiB，或保存回执和实际文件大小不一致。'
    : undefined;
}

export type RhinoReview = NonNullable<Awaited<ReturnType<typeof import('./rhinoOfficialClient').reviewOfficialRhinoState>>>;

export function describeRhinoReview(state: RhinoReview) {
  const facts: string[] = [];
  if (state.live !== undefined) facts.push('已回查原会话绑定的 Rhino 文档，当前有 ' + state.live + ' 个对象。');
  else facts.push('目前无法实时连接原会话绑定的 Rhino 文档，无法判断当前对象数量。');
  if (state.before !== undefined && state.after !== undefined) {
    facts.push('上次脚本执行前有 ' + state.before + ' 个对象，执行后有 ' + state.after + ' 个对象。');
    if (state.readback !== undefined) facts.push('当时从 3DM 副本读回了 ' + state.readback + ' 个对象。');
  }
  if (state.checkpoint) {
    switch (state.file) {
      case 'matches': facts.push('刚刚复核了本地 3DM 草稿，文件大小和内容校验值都与当时的回执一致。此前的保存异常仍有记录，尚未确认副本已交付。'); break;
      case 'empty': facts.push('当前 3DM 草稿为 0 字节，不能用作备份。'); break;
      case 'oversize': facts.push('当前 3DM 草稿超过 128 MiB，软件无法完成保存校验。'); break;
      case 'size_mismatch': facts.push(state.reported !== undefined && state.actual !== undefined
        ? '3DM 回执记录 ' + state.reported + ' 字节，当前文件为 ' + state.actual + ' 字节，大小不符。'
        : '当前 3DM 草稿大小与保存回执不符。'); break;
      case 'invalid_size': facts.push('3DM 保存回执缺少有效的文件大小，无法核实副本。'); break;
      case 'hash_mismatch': facts.push('当前 3DM 草稿的内容校验值与保存回执不符。'); break;
      case 'unavailable': facts.push('现在无法读取原 3DM 草稿，无法确认保存结果。'); break;
      default: facts.push('该次 3DM 草稿的最终保存校验未通过。');
    }
  }
  else if (state.pending) facts.push('前一次操作的结果尚未确认。');
  return facts.join('');
}

export function explainRhinoWrite(detail: string, state?: RhinoReview) {
  const specific = state?.checkpoint && state.file && state.file !== 'unavailable' ? undefined : checkpointExplanation(detail);
  const status = specific ?? (state ? '' : '上次 Rhino 操作的写入结果还没核实，部分对象可能已经创建。');
  const facts = state ? describeRhinoReview(specific && !state.file ? { ...state, checkpoint: false, pending: false } : state) : '';
  return [facts, status, '为避免创建重复对象，本次没有重跑脚本。请保留原文档和草稿。后台建模不需要把 Rhino 窗口切到前台。'].filter(Boolean).join('\n\n');
}
