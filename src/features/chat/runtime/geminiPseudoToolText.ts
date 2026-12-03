import remarkParse from 'remark-parse';
import { unified } from 'unified';

const header = 'call:default_api:web_search';
const markdown = unified().use(remarkParse);

type InspectionOptions = {
  phase: 'stream' | 'final';
  userText?: string;
};

export type GeminiPseudoToolTextInspection = {
  visibleText: string;
  detected: boolean;
  pending: boolean;
};

function asksAboutSyntax(userText: string) {
  const subject = /\b(?:api|default_api|web_search)\b|工具调用|伪工具|调用语法/iu;
  const question = /示例|样例|例子|格式|语法|写法|参数|解释|演示|原样|什么意思|是什么|什么是|为什么|怎么用|用法|(?:如何|怎么|怎样)(?:使用|调用)|\b(?:syntax|format|examples?|samples?|explain|verbatim|parameters?|why|how (?:do|does|to)|what (?:is|does))\b/iu;
  if (!subject.test(userText)) return false;
  const clauses = userText.split(/[，,。！？!?；;\n]/u);
  return clauses.some((clause, index) => {
    if (!question.test(clause)) return false;
    if (subject.test(clause)) return true;
    // “对于这个 API，给个例子” refers back to the preceding clause.
    return subject.test(clauses[index - 1] || '') && !/(?:输出|回复|回答|排版)格式|output format/iu.test(clause);
  });
}

const exampleLeadIn = /(?:示例|样例|举例|例如|比如|语法|调用格式|原始输出|字面量)(?:可以)?(?:是|为|如下|这样(?:写)?|说明)?[：:,，]$|^(?:示例|样例|例如|比如|调用格式|语法)(?:如下)?$|\b(?:examples?|samples?|syntax|literal|raw output)(?:\s+(?:is|below|follows))?:$|^(?:for )?example[,.]?$/iu;
const searchLeadIn = /^(?:(?:我(?:先|会|来|将|准备)|让我|正在|先)(?:[^。！？\n]{0,40})(?:搜索|检索|查询|查找|查一下|搜一下|核对)[^。！？\n]{0,40}|(?:I(?:['’]ll| will)|let me) (?:first )?(?:search|look up|check)\b[^.!?\n]{0,80})[。.!！:：]$/iu;

// A physical newline ends this provider's quoted query. Outside quotes, allow
// pretty-printed object/array members but recover at a fresh line of prose if
// the provider abandoned an unfinished payload.
function payloadBoundary(text: string, opening: number, streaming: boolean) {
  let depth = 0;
  let quote = '';
  for (let i = opening; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') {
      const next = i + (text.startsWith('\r\n', i) ? 2 : 1);
      const rest = text.slice(next);
      const member = /^[ \t]*(?:[\r\n{},[\]:'"]|$|[\w$-]+[ \t]*:)/.test(rest);
      if (quote || !(member || (streaming && /^[ \t]*[\w$-]+[ \t]*$/.test(rest)))) {
        return { end: i, closed: false };
      }
      i = next - 1;
    } else if (quote) {
      if (ch === '\\' && i + 1 < text.length && !/[\r\n]/.test(text[i + 1])) i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}' && --depth === 0) {
      return { end: i + 1, closed: true };
    }
  }
  return { end: text.length, closed: false };
}

/**
 * Inspect one assistant message's cumulative raw text. Replace its display
 * with visibleText on each update and inspect the final provider text again.
 * detected includes a truncated payload once its header and opening brace are
 * present. pending is only set for an undecided or unfinished streaming tail.
 * The returned object contains no dispatchable tool name or arguments.
 */
export function inspectGeminiPseudoToolText(
  text: string,
  { phase, userText = '' }: InspectionOptions,
): GeminiPseudoToolTextInspection {
  const result = { visibleText: text, detected: false, pending: false };
  if (!text.includes('c') || asksAboutSyntax(userText)) return result;

  // Recognize bare records and records joined to an explicit search preamble.
  // Inline references to the API in ordinary prose stay visible.
  const candidates = /^[\u200B-\u200D\u2060\uFEFF]* {0,3}c|(?<=[。.!！:：])[ \t]*c/gm;
  const streaming = phase === 'stream';
  let tree: ReturnType<typeof markdown.parse> | undefined;
  let copied = 0;
  const pieces: string[] = [];
  for (let match; (match = candidates.exec(text));) {
    const start = candidates.lastIndex - 1;
    const tail = text.slice(start);
    const partialHeader = tail.length < header.length && header.startsWith(tail);
    if (!(streaming && partialHeader) && !tail.startsWith(header)) continue;

    const inline = match.index > 0 && !/[\r\n]/.test(text[match.index - 1]);
    const before = text.slice(0, match.index).trimEnd();
    const previousLine = before.slice(Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r')) + 1);
    if (exampleLeadIn.test(previousLine.replace(/[*_]/g, '').trim())) continue;
    if (inline && !searchLeadIn.test(previousLine)) continue;
    const removeFrom = inline ? start : match.index;
    // Only ask the Markdown parser about candidate lines following markup.
    // Check the source offset, so delimiters inside a query are just data.
    if (/[`~<*>_#[\]|+\\-]|^\s*\d+[.)]\s/m.test(before)) {
      tree ??= markdown.parse(text);
      const block = tree.children.find(node =>
        node.position!.start.offset! <= start && start < node.position!.end.offset!);
      if (block?.type !== 'paragraph') continue;
      const plain = block.children.find(node =>
        node.position!.start.offset! <= start && start < node.position!.end.offset!);
      if (plain?.type !== 'text') continue;
      // A still-open multiline code span is plain text until its closing
      // delimiter arrives. Keep its contents visible during streaming too.
      if (text.slice(plain.position!.start.offset!, start).includes('`')) continue;
    }

    let opening = start + header.length;
    while (text[opening] === ' ' || text[opening] === '\t') opening++;
    if (partialHeader || (opening === text.length && streaming)) {
      result.pending = true;
      pieces.push(text.slice(copied, removeFrom));
      copied = text.length;
      break;
    }
    if (text[opening] !== '{') continue;
    const { end, closed } = payloadBoundary(text, opening, streaming);
    let after = end;
    while (text[after] === ' ' || text[after] === '\t') after++;
    if (!inline && after < text.length && text[after] !== '\r' && text[after] !== '\n') continue;
    if (text[after] === '\r') after++;
    if (text[after] === '\n') after++;
    result.detected = true;
    result.pending = streaming && !closed && end === text.length;
    pieces.push(text.slice(copied, removeFrom));
    copied = inline ? end : after;
    candidates.lastIndex = after;
  }
  if (pieces.length) result.visibleText = pieces.join('') + text.slice(copied);
  return result;
}
