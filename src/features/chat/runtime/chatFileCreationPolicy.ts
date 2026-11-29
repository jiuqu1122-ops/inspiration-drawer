import { assessFileDelivery, callWriteKey, fileHasReceipt, isLocalFileWriter, MAX_FILE_ATTEMPTS_PER_TARGET, MAX_LOCAL_FILE_OUTPUTS, type DeliveryCall } from './chatDeliveryLedger';
export type ChatFileCreationTurn = { attempts: number; completed: boolean; canAttempt: boolean; remaining?: string[]; shortfall?: number };
export const MAX_FILE_CREATION_ATTEMPTS = MAX_FILE_ATTEMPTS_PER_TARGET;

/** Only count calls following the latest real user message, never prior turns.
 * Failed validation is not a file: permit one correction, not an infinite loop
 * and not the old false "file already created" instruction after any attempt. */
export const getChatFileCreationTurn = (messages: Array<Record<string, unknown>>, userText = ''): ChatFileCreationTurn => {
  let boundary = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') { boundary = i; break; }
  const calls = new Map<string, DeliveryCall>();
  for (const m of messages.slice(boundary + 1)) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) for (const value of m.tool_calls) {
      const f = value?.function;
      if (f && isLocalFileWriter(f.name) && typeof value.id === 'string' && !calls.has(value.id)) calls.set(value.id,
        { id:value.id, toolName:f.name, status:'pending', argumentsJson:typeof f.arguments === 'string' ? f.arguments : '{}' });
    }
    if (m.role === 'tool') {
      const call = calls.get(String(m.tool_call_id || ''));
      if (call) { call.resultJson = typeof m.content === 'string' ? m.content : JSON.stringify(m.content); call.status='completed'; if (!fileHasReceipt(call)) call.status='error'; }
    }
  }
  const items = [...calls.values()]; const attempts=items.length;
  const delivery = assessFileDelivery(items, userText || String(messages[boundary]?.content || ''));
  const hasOutput = items.some(fileHasReceipt);
  const completed = hasOutput && !delivery.missing.length && !delivery.shortfall && !delivery.conflicts;
  // After a partial receipt an already-required follow-up may finish NEW items;
  // the per-target admission check prevents re-execution. No new round is started here.
  const attemptsByTarget = new Map<string, number>();
  for (const item of items) {
    const k = callWriteKey(item);
    attemptsByTarget.set(k, (attemptsByTarget.get(k) ?? 0) + 1);
  }
  const correctable = !attempts || [...attemptsByTarget.values()].some(n => n < MAX_FILE_CREATION_ATTEMPTS);
  const withinBudget = attempts < MAX_LOCAL_FILE_OUTPUTS * MAX_FILE_CREATION_ATTEMPTS;
  const canAttempt = !completed && withinBudget && (hasOutput || correctable);
  return {attempts, completed, canAttempt, ...(hasOutput && !completed ? { remaining:delivery.missing, shortfall:delivery.shortfall } : {})};
};
export const chatFileCreationTurnInstruction = (turn: ChatFileCreationTurn) => turn.completed
  ? '请求的文件已经成功生成。不要再调用任何工具；提示用户通过文件卡片打开或另存为。'
  : turn.remaining ? `已有成功文件必须保留，不要重写或重放付费动作。未交付：${turn.remaining.join('、') || `剩余 ${turn.shortfall || 0} 份`}；不能把部分交付称为完成。`
    : !turn.canAttempt
    ? '文件生成重试仍未成功，本轮不得继续调用工具。准确说明尚未生成可下载文件及失败原因，不得伪造链接或声称已完成。'
    : turn.attempts > 0
      ? '上一轮文件生成失败，尚未产生可下载文件。根据工具错误修正对应 create_file / create_ui_prototype 参数后最多再试一次；PPTX 必须提供有效 presentation.slides，只用真实附件 ID。若错误提示 comparison 文字过长，请把每个比较项压缩成短标题+最多 2～4 行要点，必要时拆成两页 comparison；若错误提示 designStyle 无效，只能使用 editorial、technical、minimal、cinematic、brutalist、soft 或 custom；theme 只能使用 light、dark、warm、mono、vivid 或 pastel；若错误提示检索原文未提炼，请把每页改成一个结论、2～4 条短证据和必要来源；若错误提示 element 几何无效，删除该装饰图元或改为有限的 0～100 百分比。不能声称已经生成。'
      : '';
