import { presentPathRejected } from '../model/chatFailureReason';

// Only fold known terminal diagnostics. Other failure text can contain the
// user's next step, billing information, or a description of a missing file.
const modelInterruptions = new Set([
  '等待模型服务响应超时。',
  'TASK_TIMEOUT：后台任务执行超时',
  '模型回复传输中断，未收到完整内容。',
  '模型回复未通过格式校验，无法继续执行。',
  '模型服务未返回可用回复，服务端没有提供更具体的原因。',
  '模型没有给出最终回复。',
  '模型提前结束，没有提交完整的工具调用或最终答复。',
  '模型结束了本轮生成，没有提交可显示的答复或工具调用。',
  '服务未返回具体原因。',
]);

const batchRejections = new Set([
  '模型达到了单轮输出长度上限，回复不完整',
  '模型服务过滤了这次回复',
  '模型返回的工具调用标识格式无效',
  '模型重复使用工具调用标识',
  '工具参数超过单次传输上限',
  '模型提交的工具参数不是完整的 JSON 对象',
]);

export function readChatInterruption(content: string) {
  const footer = /(?:^|\r?\n)([^\r\n]+)(?:\r?\n(最后完成的步骤是“[^”\r\n]+”。|停在“[^”\r\n]+”。[^\r\n]*))?$/u.exec(content.trimEnd());
  if (!footer) return;
  const reason = footer[1].replace(/^请求未完成[：:]\s*/u, '');
  if (/^present[：:]/iu.test(reason) && presentPathRejected(reason.replace(/^present[：:]/iu, ''))) {
    return {
      body: [content.slice(0, footer.index).trimEnd(), '客户端未能核实文件的保存位置，暂时无法提供交付链接。', footer[2]].filter(Boolean).join('\n\n'),
      summary: '文件交付诊断',
      detail: footer[1],
      rejectedBatch: false,
    };
  }
  if (/^提交后台任务失败[：:].*peer closed connection.*；按原请求号查询时，后台尚无任务记录[。.]?$/iu.test(reason)) {
    return {
      body: [content.slice(0, footer.index).trimEnd(), '提交时连接中断，查询时后台尚无任务记录。', footer[2]].filter(Boolean).join('\n\n'),
      summary: '连接诊断',
      detail: footer[1],
      rejectedBatch: false,
    };
  }
  const batch = /^(.+)，本批工具没有执行。$/u.exec(reason);
  const rejectedBatch = !!batch && (batchRejections.has(batch[1])
    || /^(?:模型请求了)?本轮未提供的工具(?:（[\w.:-]+）)?$/u.test(batch[1]));
  if (!rejectedBatch && !modelInterruptions.has(reason)
    && !/^模型服务返回 HTTP 5\d\d，本次请求没有取得可用回复。$/u.test(reason)) return;
  // A stopped step can explain how to unblock the task. Keep that line visible.
  const stopped = footer[2]?.startsWith('停在') ? footer[2] : '';
  return {
    body: [content.slice(0, footer.index).trimEnd(), stopped].filter(Boolean).join('\n\n'),
    detail: stopped ? footer[1] : footer[0].trim(),
    summary: rejectedBatch ? '本批工具未执行' : '未收到完整回复',
    rejectedBatch,
  };
}
