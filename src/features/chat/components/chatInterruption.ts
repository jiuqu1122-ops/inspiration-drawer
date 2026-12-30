import { presentPathRejected } from '../model/chatFailureReason';
import { isTransientChatBudgetFailure } from '../runtime/chatLookup';
import type { ChatMessage } from '../model/chatTypes';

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
  '模型服务拒绝了本轮请求',
  '模型返回的工具调用标识格式无效',
  '模型重复使用工具调用标识',
  '工具参数超过单次传输上限',
  '模型提交的工具参数不是完整的 JSON 对象',
]);

export function readChatInterruption(content: string, message?: Pick<ChatMessage, 'usage' | 'toolCalls'>) {
  // A project can have saved results and a progress note AFTER the failure.
  // A rejected last batch says nothing about previous successful tool rounds.
  const project = message?.toolCalls.length && /^请求未完成[：:]\s*(?:模型达到了单轮输出长度上限，回复不完整，本批工具没有执行。|模型结束了本轮生成，没有提交可显示的答复或工具调用。|模型服务拒绝了本轮请求，本批工具没有执行。)(?=\r?\n|$)/u.exec(content);
  const footer = /(?:^|\r?\n)([^\r\n]+)(?:\r?\n(最后完成的步骤是“[^”\r\n]+”。|停在“[^”\r\n]+”。[^\r\n]*))?$/u.exec(project ? project[0] : content.trimEnd());
  if (!footer) return;
  const reason = footer[1].replace(/^请求未完成[：:]\s*/u, '');
  // Only transport failures from the context lookup are network issues.
  // The same code also covers authentication and invalid model metadata.
  if (isTransientChatBudgetFailure(reason)) {
    return {
      body: [content.slice(0, footer.index).trimEnd(), footer[2]].filter(Boolean).join('\n\n'),
      summary: '网络错误，请修复。',
      detail: footer[1],
      networkRepair: true,
      rejectedBatch: false,
    };
  }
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
  const body = [content.slice(0, footer.index).trimEnd(), stopped].filter(Boolean).join('\n\n');
  const truncated = batch?.[1] === '模型达到了单轮输出长度上限，回复不完整';
  const empty = reason === '模型结束了本轮生成，没有提交可显示的答复或工具调用。';
  const refused = batch?.[1] === '模型服务拒绝了本轮请求';
  if (message && !body && !footer[2] && (project || !message.toolCalls.length) && (empty || truncated || refused)) {
    const { raw, settledCredits } = message.usage ?? {};
    const details = raw?.completion_tokens_details ?? raw?.output_tokens_details;
    const output = raw?.completion_tokens ?? raw?.output_tokens;
    const reasoningOnly = typeof output === 'number' && output > 0 && details && typeof details === 'object'
      && 'reasoning_tokens' in details && details.reasoning_tokens === output;
    const explanation = refused ? '模型服务拒绝了本轮请求。' : empty ? '模型没有返回正文或工具调用。'
      : reasoningOnly ? `本轮 ${output.toLocaleString('zh-CN')} 个输出 Token 全部用于推理，达到上限时还没有生成答复。`
      : '模型输出达到单轮上限，回复被截断。';
    const completed = message.toolCalls.filter(call => call.status === 'completed').length;
    const execution = project ? '最后一轮没有执行新工具。' + (completed ? '此前已完成 ' + completed + ' 次工具调用。' : '') : '本地工具未执行。';
    const cost = settledCredits ? '本次已结算 ' + settledCredits + ' 积分。' : '';
    return {
      body: [explanation + execution + cost + '重新生成会发起新请求。', project && content.slice(project[0].length).trim()].filter(Boolean).join('\n\n'),
      summary: '查看模型返回详情', detail: footer[1], rejectedBatch,
      roundIssue: truncated ? '本轮输出达到长度上限' : refused ? '模型服务拒绝了本轮请求' : '未收到正文或工具调用',
    };
  }
  return {
    body,
    detail: stopped ? footer[1] : footer[0].trim(),
    summary: rejectedBatch ? '本批工具未执行' : '未收到完整回复',
    rejectedBatch,
  };
}
