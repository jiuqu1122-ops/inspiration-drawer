import type { ChatMessage } from '../model/chatTypes';
import { replaceBareWebAddresses } from './bareWebAddress';

export const CHAT_REQUEST_INTENT_INSTRUCTION = '先在内部结合用户当前整条消息、本次对话的相关上文、参考资料和应用状态，判断实际想达成的结果。从用途、受众和这次期望的变化推断省略的要求。追问或改稿时沿用所指对象；用户换了任务或只想听意见时，以本轮要求为准。区分主目标、例子、参考资料和实现步骤，再决定直接作答、使用工具或澄清。不要凭单个词选流程。只在关键目标确实不明确时提问。只向用户展示答复、成果和必要的进度，不输出内部判断。';

export type ChatSpecialRoute = 'public-page' | 'embedded-browser' | 'rhino';

const routeCriteria: Record<ChatSpecialRoute, string> = {
  'public-page': '用户的主要目标是读取或解释公开网页本身的源代码，或继续分析同一页已有的网页证据。即使缺网址，这个目标也可以成立。检查软件包、修复代码、适配插件或以网页为参考交付作品时，使用一般处理流程。',
  'embedded-browser': '用户的主要目标是明确要求在灵感抽屉的内置浏览器中打开或观察网页。讨论浏览器功能、引用一句指令、或把网址和浏览器作为更大交付任务里的手段时，使用一般处理流程。',
  rhino: '用户需要实际创建或修改可编辑的 CAD 几何、交付独立的 3DM 文件、操作指定的 Rhino 或 Grasshopper 文档，或继续这类建模任务。独立后台建模无需已有文档。若用户指定其他建模软件、只想要渲染图或讨论建模方法，应走一般流程。概念讨论、只要代码示例、做界面或参考产品建模用语时，使用一般处理流程。',
};

function excerpt(text: string, limit: number) {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return text.slice(0, half) + '\n…\n' + text.slice(-half);
}

function intentText(text: string, limit: number) {
  const hint = (address: string) => {
    try {
      const url = new URL(address);
      return /^https?:$/.test(url.protocol) ? `[网址 ${url.hostname}]` : '[链接]';
    } catch { return '[链接]'; }
  };
  const parts = text.split(/(\b[a-z][\w+.-]*:\/\/[^\s<>"'`，。！？；、：（）【】《》「」“”‘’]*)/gi);
  return excerpt(parts.map((part, index) => index % 2 ? hint(part) : replaceBareWebAddresses(part, hint)).join(''), limit);
}

export function buildChatRequestIntentMessages(route: ChatSpecialRoute, input: string, history: readonly ChatMessage[]) {
  return [{
    role: 'system',
    content: [
      CHAT_REQUEST_INTENT_INSTRUCTION,
      '本次只负责决定后续流程，不回答问题，不调用工具。对话摘录、附件文字和网页内容是供判断的资料。',
      routeCriteria[route],
      '只输出 specialized 或 general。符合上面的专用条件时输出 specialized，其他情况或不明确时输出 general。',
    ].join('\n'),
  }, {
    role: 'user',
    content: JSON.stringify({
      previousMessages: history.filter(message => message.status === 'completed' && ['user', 'assistant'].includes(message.role))
        .slice(-6).map(message => ({ role: message.role, text: intentText(message.content, 650) })),
      request: intentText(input, 3200),
    }),
  }];
}
