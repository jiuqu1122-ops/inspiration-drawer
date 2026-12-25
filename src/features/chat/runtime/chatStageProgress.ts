import { parseChatToolResult, type ChatToolCall } from '../model/chatTypes';

const imageLink = /!\[[^\]\r\n]*\]\(\s*(?:<([^<>\r\n]+)>|([^()\r\n]+))\s*\)/g;
const pathKey = (path: string) => path.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();

// Only the call ID crosses into public progress metadata. The image still
// comes from the original observation or the digest-checked native reader.
export function stageImageReceipt(call: ChatToolCall, messageId: string) {
  if (call.messageId !== messageId || call.status !== 'completed'
    || (call.toolName !== 'read_image' && call.toolName !== 'view_image')) return;
  const data = parseChatToolResult(call.resultJson) as Record<string, unknown> | undefined;
  const args = parseChatToolResult(call.argumentsJson) as Record<string, unknown> | undefined;
  if (!data || data.source !== 'dsh-native' || data.nativeTool !== call.toolName || data.operation !== 'image_view'
    || data.error || data.outcomeUnknown || data.imageCount !== 1 || typeof data.sourcePath !== 'string'
    || typeof data.sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(data.sourceSha256)
    || typeof data.sourceInput !== 'string' || data.sourceInput !== args?.[call.toolName === 'read_image' ? 'file_path' : 'input']) return;
  return { path: data.sourcePath, input: data.sourceInput, sha256: data.sourceSha256 };
}

export function stageImageCallIds(text: string, messageId: string, calls: Iterable<ChatToolCall>) {
  if (text.length > 12_000 || !text.includes('![')) return [];
  const prose = text.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`/g, '');
  const links = new Set<string>();
  for (const match of prose.matchAll(imageLink)) {
    const path = pathKey((match[1] || match[2]).trim());
    if (!/^(?:[a-z][a-z0-9+.-]+:|\/\/)|(?:^|\/)\.\.(?:\/|$)/i.test(path) && /\.(?:png|jpe?g|webp)$/i.test(path)) links.add(path);
    if (links.size === 4) break;
  }
  if (!links.size) return [];
  const resolved = new Map<string, string>();
  for (const call of calls) {
    const receipt = stageImageReceipt(call, messageId);
    if (!receipt) continue;
    for (const name of [receipt.input, receipt.path]) {
      const key = pathKey(name);
      if (links.has(key)) resolved.set(key, call.id);
    }
  }
  return [...new Set([...links].flatMap(key => resolved.get(key) ?? []))];
}

/** Public model commentary before tools, never a delivery receipt or private reasoning. */
export function publicStageProgress(value: string): string {
  if (value.length > 12_000) return ''; // A file body is not an execution-stage caption.
  // Some providers prepend a generic client warning to a successful tool
  // round. Strip it only from progress with an actual caption following it.
  const prose = value
    .replace(/^The selected model cannot continue this conversation\.\s*Please select a different model, or start a new conversation, or rewind the current conversation to an earlier point and try a different approach\.\s*(?=\S)/u, '')
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, '')
    .replace(imageLink, '')
    .replace(/!\[[^\]]*\]\([^\n)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^\n)]*\)/g, '$1')
    .replace(/(?:https?:\/\/|file:\/\/|sandbox:|data:)[^\s<>，。；！？)\]]*/gi, '')
    .replace(/\b[a-z][a-z0-9+.-]{1,31}:\/\/[^\s<>，。；！？)\]]*/gi, '')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\n，。；！？<>"`]+|\/(?:mnt|tmp|home|Users|workspace)\/[^\s，。；！？<>"`]+/g, '')
    .replace(/(?:^|(?<=[\s(（]))\/(?:[^/\s<>，。；！？"')]+\/)*[^/\s<>，。；！？"')]+/g, '')
    .replace(/`([^`\n]*)`/g, '$1');
  const deliveryClaim = /已(?:经)?(?:生成|制作|创建|保存|写入|导出|交付|上传)|已经.{0,12}(?:生成|制作|创建|保存|写入|导出|交付|上传)|(?:文件|文档|报告|表格|幻灯片|成品|视频|音频|图片|模型|PPT|PDF|HTML|\.(?:docx?|xlsx?|pptx?|pdf|html?|zip|stp|step))[^。！？\n]{0,24}(?:已(?:经)?完成|完成了|做好了|制作完成|准备好了|就绪|可(?:以)?下载)|(?:全部|任务|工作).{0,8}(?:完成|结束)|(?:已完成|完成了|全部完成|done|completed)[。！!.]?\s*$|(?:generated|created|saved|exported|delivered).{0,40}(?:file|document|report|spreadsheet|presentation|video|audio|image)|(?:file|document|report|spreadsheet|presentation).{0,24}(?:ready|completed|saved|generated)|ready (?:for download|to download)|下载链接/iu;
  return prose.split(/(?<=[。！？!?；;])|(?<=\.)\s+|\n+/u)
    .map(part => part.trim())
    .filter(part => /[\p{L}\p{N}]/u.test(part) && !deliveryClaim.test(part)
      && !/<\/?[A-Za-z!][^>]*>|^\s*[[{]|^\s*(?:const|let|function|def|import|from)\s/mu.test(part))
    .join('\n')
    .trim();
}
