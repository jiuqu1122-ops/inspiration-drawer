import { normalizeVisibleChatText } from './chatVisibleText';
import type { ChatProviderResult } from './chatStream';
import { MAX_WEB_SEARCH_QUERIES_PER_BATCH, MAX_WEB_SEARCH_QUERIES_PER_TURN, readWebSearchBatch, webSearchQueryKey } from '../tools/chatWebSearch';

export { MAX_WEB_SEARCH_QUERIES_PER_TURN } from '../tools/chatWebSearch';
// Native modeling can legitimately require many discovery/build/solve stages.
// Cancellation and concrete failures bound execution; Rhino has no round quota.
export const MAX_EMPTY_RESPONSE_RECOVERIES = 1;

// Native forwards the settlement before validating the response.
export function incompleteRoundDetail(receipt: ChatProviderResult) {
  if (['length', 'max_tokens', 'max_output_tokens'].includes(receipt.finishReason ?? '')) return '本轮输出达到长度上限';
  if (receipt.finishReason === 'content_filter') return '模型服务过滤了本轮回复';
  if (receipt.finishReason === 'refusal') return '模型服务拒绝了本轮请求';
  if (!receipt.toolCalls.length && !normalizeVisibleChatText(receipt.content)) return '未收到正文或工具调用';
}

export const preserveRhinoVisibleProgressForContinuation = (content: unknown) => {
  const visible = normalizeVisibleChatText(content);
  return visible ? `${visible}\n\n` : '';
};

export const appendRhinoVisibleProgress = (previous: unknown, next: unknown) => {
  const current = normalizeVisibleChatText(previous);
  const addition = normalizeVisibleChatText(next);
  if (!current) return addition;
  if (!addition || current === addition || current.endsWith(`\n\n${addition}`)) return current;
  if (addition.startsWith(`${current}\n\n`)) return addition;
  return `${current}\n\n${addition}`;
};

export const EMPTY_CHAT_RESULT_ERROR = '模型未返回有效结果，请重试。';

export const EMPTY_RESPONSE_RECOVERY_INSTRUCTION = [
  '上一轮模型没有返回用户可见的最终结果。',
  '请不要继续隐藏推理，也不要重复已经完成的工具调用；请直接返回最终用户可见答复。',
  '如果任务本应产生图片、视频或文件，但尚未产生真实产物，则明确调用对应工具。',
].join('\n');

export type ChatProviderOutcome = 'complete' | 'execute-tools' | 'recover-empty' | 'error-empty';

export const classifyChatProviderOutcome = (input: {
  content: string;
  reasoning?: string;
  toolCallCount: number;
  emptyRecoveryCount: number;
}): ChatProviderOutcome => {
  if (normalizeVisibleChatText(input.content)) return 'complete';
  if (input.toolCallCount > 0) return 'execute-tools';
  return input.emptyRecoveryCount < MAX_EMPTY_RESPONSE_RECOVERIES
    ? 'recover-empty'
    : 'error-empty';
};

export const buildRhinoTurnInstruction = () => [
  'Rhino/Grasshopper is a multi-step tool workflow. A successful native tool call is a completed STEP, not necessarily the completed user task.',
  'g1_start/g2_start only open Grasshopper. Searches and component descriptions are preparation. For a modeling request, continue with the available native tools to build the requested geometry/graph, wire inputs, solve, and verify the actual result before reporting completion.',
  'For an explicit Grasshopper request, create a real Grasshopper graph using the supplied g1_/g2_ schemas. Prefer apply_graph/connect_many to batch known components and wires. Never use run_python to enumerate Grasshopper assemblies with Assembly.GetTypes(); that reflection path can fail on the Rhino host System.Collections.Immutable dependency set. Use g1_/g2_ search, describe, get_canvas_graph and diagnostics instead. For a perforated planar outline, validate every outer/inner curve as individually closed and planar before region/extrusion operations. After a solve reports an invalid/open loop, make at most one targeted correction using the exact component error; do not issue a long series of speculative graph edits. Inspect the solved graph; do not substitute standalone Rhino geometry or stop after startup.',
  'For ordinary Rhino 9 geometry code, prefer the discovered Python tool over C#: its C# script host can fail to load System.Collections.Immutable 9 before execution. If that exact load failure occurs and a read-only snapshot proves no geometry changed, translate the intended operation to Python once; never replay the C# write.',
  'Use only registered tools and real component IDs returned by discovery. Do not invent tools, component names, or output IDs.',
  'Do not clear an existing graph unless the user explicitly requested clearing it. Do not repeat successful writes merely to obtain a closing sentence. Continue from existing tool receipts and use read-only inspection to verify results.',
  'If any required step fails or the result cannot be verified, report what completed and what remains incomplete. Never claim that opening Grasshopper created the requested graph.',
].join('\n');

export const normalizeWebSearchQuery = (argumentsJson: string): string | null => {
  try {
    const [query] = readWebSearchBatch(JSON.parse(argumentsJson || '{}'));
    return webSearchQueryKey(query);
  } catch (_) {
    return null;
  }
};

export function reserveWebSearchBatch(args: Record<string, unknown>, accepted: Set<string>, submittedThisRound: number) {
  // Keep useful new queries even when the model includes an earlier reference.
  const unique = new Map(readWebSearchBatch(args).map(query => [webSearchQueryKey(query), query]));
  const keys = [...unique.keys()].filter(key => !accepted.has(key));
  const remaining = MAX_WEB_SEARCH_QUERIES_PER_TURN - accepted.size;
  if (keys.length > remaining) {
    throw new Error(remaining === 0
      ? `本轮已达到搜索次数上限（${MAX_WEB_SEARCH_QUERIES_PER_TURN} 组），请基于已取得的资料回答。`
      : `本轮还可搜索 ${remaining} 组，请缩小这批查询。`);
  }
  if (submittedThisRound + keys.length > MAX_WEB_SEARCH_QUERIES_PER_BATCH) {
    throw new Error(`每次最多提交 ${MAX_WEB_SEARCH_QUERIES_PER_BATCH} 组搜索，请先查看这次的结果。`);
  }
  if (!keys.length) {
    throw new Error('发现相同关键词和来源域名，请使用已有回执，仅提交新的搜索组。');
  }
  keys.forEach(key => accepted.add(key));
  const queries = keys.map(key => unique.get(key)!);
  return { keys, args: Array.isArray(args.queries) ? { queries } : args };
}

export const canAcceptWebSearchQuery = (
  acceptedQueries: ReadonlySet<string>,
  argumentsJson: string,
) => {
  const query = normalizeWebSearchQuery(argumentsJson);
  return Boolean(
    query
    && !acceptedQueries.has(query)
    && acceptedQueries.size < MAX_WEB_SEARCH_QUERIES_PER_TURN,
  );
};

export const buildWebSearchTurnInstruction = (
  webSearchCount: number,
  currentDate: string,
  options: { semanticDecision?: boolean } = {},
) => {
  const normalizedCount = Math.max(0, Math.min(
    MAX_WEB_SEARCH_QUERIES_PER_TURN,
    Math.floor(webSearchCount),
  ));
  const remainingSearches = MAX_WEB_SEARCH_QUERIES_PER_TURN - normalizedCount;
  const searchInstruction = options.semanticDecision
    ? normalizedCount === 0
      ? 'RHINO_WEB_SEARCH_DECISION_V1: Decide from the complete user goal, current references and available Rhino capabilities whether external examples, precedents or reliable information would materially improve the requested result. Use web_search when that judgment says it is useful; do not rely on fixed trigger words. If external research is unnecessary, skip search and continue the Rhino task. Search is a means to the requested result, not the final deliverable.'
      : remainingSearches > 0
        ? `RHINO_WEB_SEARCH_DECISION_V1: ${normalizedCount} distinct web search(es) completed; ${remainingSearches} remain. Judge whether the sources already suffice for the actual Rhino task. If they do, stop searching and continue modeling; if not, issue only a genuinely new query.`
        : 'Search limit reached. Continue the Rhino task using available evidence; state uncertainty instead of inventing external facts.'
    : normalizedCount === 0
      ? `需要实时信息、核实来源或用户明确要求搜索时，按需调用 web_search。普通问答可直接回答，尊重用户要求离线的指令。每次用 queries 提交最多 ${MAX_WEB_SEARCH_QUERIES_PER_BATCH} 组，每条用户消息最多 ${MAX_WEB_SEARCH_QUERIES_PER_TURN} 组。每批返回后先判断是否已取得用户要的结果，已有足够证据就结束搜索。证据不足时只搜索仍缺的内容，换关键词或来源，优先读取原文。`
      : remainingSearches > 0
        ? `本轮已完成 ${normalizedCount} 组不同的联网搜索，还可使用 ${remainingSearches} 组。只针对证据缺口补查。`
        : '本轮联网搜索额度已用完。基于已有来源处理，标明仍缺的证据。';
  return [
    `\u5f53\u524d\u672c\u5730\u65e5\u671f\u662f ${currentDate}\u3002\u89e3\u6790\u201c\u4eca\u5929\u3001\u6628\u5929\u3001\u6700\u8fd1\u201d\u7b49\u76f8\u5bf9\u65e5\u671f\u65f6\u5fc5\u987b\u4ee5\u6b64\u4e3a\u51c6\uff0c\u5e76\u628a\u5177\u4f53\u65e5\u671f\u5199\u5165\u641c\u7d22\u8bcd\u3002`,
    searchInstruction,
    options.semanticDecision
      ? 'If web search was used, synthesize relevant findings into the Rhino task and cite the sources. If not, do not imply that external research was performed.'
      : '使用了搜索结果时，综合来源内容并用 Markdown 链接标注。用户只需答复时直接回答；若还要求文件或其他成果，沿用已有资料完成交付，按实际回执说明结果。',
  ].join('\n');
};
