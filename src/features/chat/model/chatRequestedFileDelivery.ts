export const MAX_DELIVERY_PLAN_NAMES = 32;
export const isPlainFilename = (n: unknown): n is string => typeof n === 'string' && !!n.trim() && n === n.trim()
  && n.length <= 160 && !/[\\/]/.test(n) && !/\p{Cc}/u.test(n);

// CAD and archive formats can start with a digit (3dm, 3mf, 7z). A
// decimal measurement like 12.50 is not a filename.
const extension = /\.(?=\d*[a-z])[a-z0-9]{1,12}$/i;
export const isDeliveryFilename = (name: string) =>
  isPlainFilename(name) && /^[\p{L}\p{N}_()（） .-]+$/u.test(name) && name.search(extension) > 0;

// A model-authored plan is not always available. Use only direct output
// instructions as lower bounds: a brief may also describe inputs, quote
// examples or explain what a different person/system previously generated.
function outputClauses(text: string) {
  const clauses = text.replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/`([^`\n]*)`|“([^”]*)”|"([^"\n]*)"|「([^」]*)」/g, (span, ...parts: unknown[]) => {
      const quoted = parts.slice(0, 4).find(v => typeof v === 'string');
      return isPlainFilename(quoted) && !/[。；;!?！？\n，,]/.test(quoted) && extension.test(quoted) ? span : '…';
    }).split(/[。；;!?！？\n，,]/);
  return clauses.flatMap(clause => {
    const match = clause.trim().match(/^(?:(?:请|麻烦|帮我|给我|你需要|我需要你|最后|然后|分别|并且|并|再|仅|只)\s*)*(?:交付|生成|制作|提供|输出|导出|保存|给我)\s*(.*)$/i)
      || clause.trim().match(/^(?:(?:please|then|finally|also|and|only)\s+)*(?:deliver|generate|export|provide|create|make|give me)\s+(.+)$/i);
    if (!match || /(?:作为|用作|当作)\s*(?:中间|输入|缓存)|\bas\s+(?:intermediate|input|temporary)\b/i.test(match[1])) return [];
    return [match[1]];
  });
}
function statedMinimum(tails: string[]) {
  const words: Record<string, number> = { 两:2, 二:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9, 十:10, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10 };
  return tails.reduce((largest, tail) => {
    const match = tail.match(/^(?:为|成|以下|这|共|总共|总计|至少|一共|我|\s)*([1-9]\d?|两|二|三|四|五|六|七|八|九|十)\s*[个份]\s*(?:(?:可(?:以)?|独立|分别|下载|单独|不同|的)\s*)*(?:文件(?!\s*(?:夹|目录))|文档|附件|成品)/i)
      || tail.match(/^(?:at least\s+)?(two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\s+(?:(?:separate|distinct|downloadable|individual)\s+)*(?:files|documents|deliverables)\b/i);
    return match ? Math.max(largest, Number(match[1]) || words[match[1].toLowerCase()] || 0) : largest;
  }, 0);
}
// Only accept a whole, unambiguous enumeration of file names. Do not scan a
// free-form paragraph for extensions: they may be URLs, sources, or examples.
function listedOutputs(tail: string): string[] {
  let rest = tail.replace(/^(?:以下(?:文件)?\s*[:：]|the following files\s*:|as\s+|为\s*)/i, '').trim().replace(/[.]$/, '');
  const entries: string[] = [];
  while (rest && entries.length < MAX_DELIVERY_PLAN_NAMES) {
    const match = rest.match(/^(?:`([^`\n]+)`|"([^"\n]+)"|“([^”\n]+)”|「([^」\n]+)」|([\p{L}\p{N}_()（）-]+(?:\.[\p{L}\p{N}_-]+)*?\.[a-z0-9]{1,12}))(?=\s*(?:$|、|和|与|及|&|\band\b))/iu);
    const name = match && match.slice(1).find(Boolean);
    if (!match || !isPlainFilename(name) || !extension.test(name)) return [];
    entries.push(name);
    rest = rest.slice(match[0].length).trimStart();
    if (!rest) return entries.length > 1 ? entries : [];
    rest = rest.replace(/^(?:、|和|与|及|&|and\b)\s*/i, '');
  }
  return [];
}
export function explicitFileDelivery(text: string) {
  const tails = outputClauses(text);
  return { names: tails.flatMap(listedOutputs), minimum: statedMinimum(tails) };
}
