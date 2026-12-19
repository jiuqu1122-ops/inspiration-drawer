/** Public model commentary before tools, never a delivery receipt or private reasoning. */
export function publicStageProgress(value: string): string {
  if (value.length > 12_000) return ''; // A file body is not an execution-stage caption.
  // Some providers prepend a generic client warning to a successful tool
  // round. Strip it only from progress with an actual caption following it.
  const prose = value
    .replace(/^The selected model cannot continue this conversation\.\s*Please select a different model, or start a new conversation, or rewind the current conversation to an earlier point and try a different approach\.\s*(?=\S)/u, '')
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, '')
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
