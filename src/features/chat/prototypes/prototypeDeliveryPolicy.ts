import type { ChatMessage } from '../model/chatTypes';

export const PROTOTYPE_DELIVERY_RECOVERY = 'Prototype delivery continuation issued.';

const htmlDelivery = { toolName: 'present', format: 'html' } as const;
const sketchDelivery = { toolName: 'create_ui_prototype', format: 'sketch' } as const;

// This is a conservative *delivery/recovery* decision for the current request,
// not a tool visibility filter. Ambiguous edits still use conversation context.
const creation = /(?:制作|生成|创建|导出|交付|输出|给我|帮我|做(?:个|一|套|份|版|出)|设计(?:个|一|套)|我(?:想)?要|需要(?:一|个)|\b(?:create|make|build|design|generate|export|deliver|give me|i (?:need|want))\b)/i;
const discussionOnly = /(?:不要|不需要|先别|暂不).{0,8}(?:生成|制作|导出|创建)|(?:只|仅)(?:想|需要|要|用|是|看|做|输出|给我|提供)*\s*(?:讲解|讨论|分析|说明|提示词|代码)|(?:如何|怎么|能不能|是否可以).{0,35}(?:figma|sketch|原型|导出)|\b(?:how (?:can|do|to|would)|what is|explain|(?:prompt|code|discussion)[ -]only|(?:just|only) (?:discuss|explain|(?:the )?(?:prompt|code)))\b/i;
const interactiveBrief = /交互(?:式)?(?:的)?\s*(?:UI\s*)?(?:原型|流程|演示|HTML|页面|文档)|互动(?:式)?原型|可(?:点击|操作|交互|运行|演示)(?:的)?[^，。；\n]{0,16}(?:原型|设计稿|流程)|\b(?:interactive|clickable|working|runnable)\b[^,;.\n]{0,45}\b(?:prototype|flow|demo|mockup|wireframe|html)\b/i;
const htmlOutput = /\bhtml\b\s*(?:版|原型|交互|演示|页面|网页|(?:UI|UX)\s*原型|(?:interactive |clickable |ui |ux )?(?:demo|prototype)\b)|(?:交互式?|做成|格式|用|输出|交付|导出|保存|生成)\s*(?:为|成)?\s*\.?html\b|\b(?:interactive|as|in|using)\s+html\b/i;
const editor = /figma|\.fig\b|fig(?=\s*文件)|\.sketch\b|\bsketch\b/i;
const editableDesign = /可编辑(?:的)?\s*(?:UI\s*)?(?:设计(?:稿|源?文件)|分层设计稿)|\beditable (?:ui )?design (?:file|layers?)\b/i;
const rejectsSketch = /(?:不要|不用|无需|不需要|不接受|不能用|不允许)\s*(?:导出|生成|使用)?\s*\.?sketch|\b(?:no|not|without)\s+(?:an?\s+)?\.?sketch\b/i;
const nativeFigOnly = /(?:只(?:能|要|接受|允许)|仅(?:限|接受|要)?|必须)\s*(?:交付|生成|导出|用|是|原生|native|\s)*\.?fig\b|\b(?:only|must)\s+(?:(?:export|deliver|be|a|native)\s+)*\.fig\b|\.fig\s+only\b/i;

function withoutFormatReferences(text: string) {
  // A source/reference, a design style or an excluded format isn't a request
  // to export that file. Strip the mention, not a later positive output clause.
  return text
    .replace(/(?:把|将|不要用|不要做成|不接受|别用)\s*(?:现有的?|已有的?|单文件)?\s*\.?html\b/gi, ' ')
    .replace(/(?:参考|参照|基于|仿照|模仿|不要|不需要|不用|无需|不是|而非)\s*(?:现有的?|已有的?|导出|提供|使用|生成|制作)?\s*\.?(?:figma|sketch|fig\b|html\b)(?:\s*[/、或和]\s*\.?(?:figma|sketch|html\b))?/gi, ' ')
    .replace(/(?:figma|sketch|html)\s*(?:风格|样式|为参考|作为参考|[- ](?:style|like|inspired)\b)|\b(?:like|inspired by|based on|from|without|not|no)\s+(?:(?:an?|the|this|my)\s+)?\.?(?:figma|sketch|fig|html)\b/gi, ' ');
}

export function resolvePrototypeDelivery(text: string) {
  const output = withoutFormatReferences(text).replace(/(?:figma|sketch)\s*(?:的\s*)?(?:(?:桌面版?|远程|本地|desktop|remote)\s*)?mcp\b/gi, 'MCP');
  if (discussionOnly.test(output) || nativeFigOnly.test(text)) return null;
  // In “帮我接一下 Figma 的 MCP” Figma identifies the server. Do not
  // demand a Sketch receipt or start a file-generation recovery turn.
  if (/mcp/i.test(output) && /figma|sketch/i.test(output)
    && !/设计稿|设计文件|原型|源文件|导出|\.sketch\b|\.fig\b|\b(?:prototype|export|design file|mockup)\b/i.test(output)
    && !editableDesign.test(output) && !htmlOutput.test(output)) return null;
  const concise = output.trim().replace(/[。.!！]$/, '');
  if (!creation.test(output) && !/^(?:(?:交互式?|互动|UI|HTML)\s*原型|(?:interactive|clickable|ui|html) prototype)$/i.test(concise)) return null;
  const namesEditor = editor.test(output) && !/\b(?:pencil sketch|sketch (?:me |an? |of ))/i.test(output);
  const otherArtwork = /\b(?:svg|vector|psd|photoshop)\b|矢量/i.test(text);
  if (namesEditor || (!otherArtwork && editableDesign.test(output))) return rejectsSketch.test(text) ? null : sketchDelivery;
  // Interaction describes behavior. Only an explicit HTML request binds the file format.
  if (!otherArtwork && htmlOutput.test(output) && (interactiveBrief.test(output) || /原型|\b(?:prototype|demo)\b/i.test(output))) return htmlDelivery;
  return null;
}

// The existing runtime uses this predicate specifically to force a .sketch
// retry. Never return true here for ordinary interactive HTML.
export const requestsPrototypeArtifact = (text: string) => resolvePrototypeDelivery(text)?.format === 'sketch';
export const requestsInteractivePrototype = (text: string) => interactiveBrief.test(text) && !/(?:不要|不需要|无需|没有)\s*交互|\b(?:static only|no interactions?)\b/i.test(text);

export function requestsPrototypeImplementation(text: string) {
  return creation.test(text) && requestsInteractivePrototype(text) && !discussionOnly.test(text)
    && !/(?:先别|暂不|不要|不用|无需|只讲|仅分析|只讨论|不写).{0,12}(?:做|实现|编写|代码|文件|原型)|\b(?:don't|do not|no code|discussion only)\b/i.test(text)
    && !editor.test(withoutFormatReferences(text));
}

// The user must explicitly continue an interrupted build. Reuse the original
// conversation's workspace and brief, never reconstruct or replay tool arguments.
export function interruptedPrototypeBrief(history: readonly ChatMessage[], last?: ChatMessage) {
  if (last?.role !== 'assistant' || last.status !== 'error'
    || !/^请求未完成[：:]\s*模型(?:达到了单轮输出长度上限|结束了本轮生成，没有提交可显示的答复或工具调用)/u.test(last.content)) return;
  const end = history.findIndex(row => row.id === last.id);
  for (let i = end - 1; i >= 0; i--) {
    const row = history[i];
    if (row.conversationId !== last.conversationId) return;
    if (row.role === 'user' && row.content.trim() !== '继续') {
      return requestsPrototypeImplementation(row.content) ? row.content : undefined;
    }
    if (row.role === 'assistant' && row.status !== 'error') return;
  }
}

export const prototypeCapabilityInstruction = (toolNames: string[]) => {
  const rules: string[] = [];
  if (toolNames.includes('create_ui_prototype')) rules.push(
    'create_ui_prototype is an actual callable tool for an explicitly requested editable design file (Figma/Sketch) or an edit to such an artifact. Its availability does not turn a generic interactive prototype or a Figma style reference into a Sketch export.',
    'A user asking for a Figma file or .fig usually wants an editable design deliverable. Native .fig export is unavailable, but .sketch export for import into Figma is available. Disclose the substitution; never claim native .fig, access to Figma or lossless interactions. Respect requests that disallow Sketch alternatives.',
    'General SVG/vector artwork belongs to create_svg, not create_ui_prototype. An editable vector illustration is not a Figma/UI prototype merely because it has editable layers.',
  );
  if (rules.length) rules.push('Questions, plans and prompt-only requests remain text. Only report delivery after a successful tool receipt.');
  return rules.join('\n');
};
