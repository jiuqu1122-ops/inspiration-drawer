import type { ChatMessage, ChatToolCall } from '../model/chatTypes';

export type WindowsScriptTurn = 'deliver' | 'run' | null;
type Message = Pick<ChatMessage, 'role' | 'content' | 'toolCalls'>;

export const WINDOWS_SCRIPT_MANUAL_RUN = '聊天没有运行脚本，也不能接管或代输终端。请在文件卡上另存 ZIP，全部解压到新的空文件夹，先看 README.txt 和源码，再自行双击 run.cmd。可选：在工作区选择已解压的文件夹，非计划模式且有完全权限时点「终端」，亲自输入 .\\run.cmd。没有项目/权限时不走内嵌终端。不自动安装依赖或调用收费服务。';
export const WINDOWS_SCRIPT_NO_RECEIPT = '没有可下载的 Windows 工具包回执，不能声称已交付或已运行。';

const subject = /脚本|(?:python|node(?:\.js)?|windows|命令行)\s*(?:小?工具|程序|工具包)|\b(?:script|scripts|cli utility|windows toolkit)\b|\.cmd\b/i;
const make = /(?:帮我|给我|请|我要|我想要|我需要)?(?:编写|写|制作|做|开发|生成|创建|给我|交付|封装|改成|打包|导出|提供)|\b(?:write|create|make|build|deliver|package|give me|send me)\b/i;
const run = /(?:运行|启动|执行|跑一下|跑起来|帮我跑)|\b(?:run|launch|execute|start)\b/i;
const textOnly = /(?:(?:只|仅)(?:要|需|想|用|给我|发我|展示|显示|看|贴|输出|提供|讲解|讨论){1,3}\s*(?:这段)?(?:代码|源码|思路|讲解|原理|示例)|(?:不要|不用|无需|别|不需要|先不)\s*(?:给我|发我|生成|创建|下载|提供|打包|写|做)?\s*(?:ZIP|工具包|脚本|文件|附件)|\b(?:code only|only (?:show|paste|explain)(?: the)? code|no (?:zip|files?|attachments?)|do not (?:create|package))\b)/i;
const discussion = /(?:如何|怎么|怎样)\s*(?:去|自己|用\s*\w+\s*)?(?:写|编写|创建|制作|开发)|(?:解释|讲解|审查|检查|分析|解读)(?:一下)?(?:这个|这段|已有的?)?\s*(?:python\s*)?脚本|\b(?:explain|review|debug|how (?:do I|to) (?:write|create))\b/i;
const narrative = /(?:视频|口播|直播|广告|拍摄|剧情|分镜|电影|短剧|播客|舞台)\s*(?:的)?\s*脚本|\b(?:screenplay|video script|shooting script|podcast script)\b/i;
const continueTurn = /^(?:(?:请|那就|麻烦|直接|那|好[的吧]?[，, ]*)?(?:继续(?:做|写|生成)?|开始(?:做|生成)?|按(?:刚才|上述|这个)(?:的)?(?:要求|方案)(?:做|生成)?|打包(?:给我)?|给我(?:可下载的?|下载版|工具包|zip)|做成(?:可以?)?双击(?:运行)?的?(?:版本)?|continue|go ahead|package it|make it downloadable))[啊吧呀哦了呢！。.!\s]*$/i;
// A run follow-up is scoped to the preceding task, not a new request about some other program.
const runFollowup = /^(?:(?:你|不能|能不能|能|可以|可不可以|请|帮我|替我|直接|那|在终端|在本机|先|怎么|怎样|如何|我|来|把它)\s*)*(?:运行|执行|启动|跑)(?:一[下次]|起来)?(?:它|这个|一下|上面那个|给我看|吗|么|呢|啊|吧|了|可以吗|[？?!！。\s])*$/i;
const runFollowupEn = /^(?:please |can you |could you |how (?:do|can) I )*(?:run|launch|start|execute)(?: (?:the|this|it|script|for me|locally|now))*[.!?\s]*$/i;
const clean = (text: string) => text.replace(/```[\s\S]*?(?:```|$)/g, ' ').trim();
const directlyRequestsKit = (text: string) => !narrative.test(text) && !discussion.test(text) && !textOnly.test(text)
  && text.split(/[。；;!?！？\n，,]/u).some(clause => subject.test(clause) && make.test(clause)
    && !/(?:写过|写了(?:个|一个)|做过|做了(?:个|一个)|已经(?:写|做)|之前(?:写|做)|i (?:wrote|made)|already (?:wrote|made))/i.test(clause));

export function hasWindowsScriptReceipt(call: Pick<ChatToolCall, 'toolName' | 'status' | 'resultJson'>): boolean {
  if (call.toolName !== 'create_file' || call.status !== 'completed') return false;
  try {
    const result = JSON.parse(call.resultJson || 'null');
    return !result?.error && Array.isArray(result?.files) && result.files.some((f: Record<string, unknown> | null) =>
      typeof f?.id === 'string' && /^script-kit-/.test(f.id) && f.format === 'zip' && f.mimeType === 'application/zip' && typeof f.path === 'string' && !!f.path.trim());
  } catch { return false; }
}

export function resolveWindowsScriptTurn(userText: string, recentMessages: readonly Message[] = []): WindowsScriptTurn {
  const text = clean(userText);
  if (!text || textOnly.test(text) || narrative.test(text)) return null;
  if (directlyRequestsKit(text)) return 'deliver';
  const wantsRun = subject.test(text) && run.test(text) && !discussion.test(text);
  const followupRun = runFollowup.test(text) || runFollowupEn.test(text);
  if (!wantsRun && !followupRun && !continueTurn.test(text)) return null;
  let history = recentMessages.filter(m => (m.role === 'user' || m.role === 'assistant') && (m.content.trim() || m.toolCalls.length));
  // Some callers already appended this user message; don't skip an earlier turn just because its text matches.
  const lastUser = history.map(m => m.role).lastIndexOf('user');
  if (lastUser >= 0 && history[lastUser].content.trim() === userText.trim()) history = history.slice(0, lastUser);
  let delivered = false;
  for (const m of history.slice(-12).reverse()) {
    if (m.role === 'assistant') { delivered ||= m.toolCalls.some(hasWindowsScriptReceipt); continue; }
    const previous = clean(m.content);
    if (directlyRequestsKit(previous)) {
      if (delivered) return (wantsRun || followupRun) ? 'run' : null;
      // The user previously asked for a script but got prose/a question. Deliver the missing ZIP, never execute it.
      return 'deliver';
    }
    if (!continueTurn.test(previous) && !runFollowup.test(previous) && !runFollowupEn.test(previous)) break;
  }
  return wantsRun ? 'run' : null;
}

/** Fail closed for a script-only delivery. No shell/desktop typing, MCP, package install or billable fallback. */
export function allowsWindowsScriptTool(name: string, args?: Record<string, unknown>): boolean {
  if (name === 'ask_user_question') return true;
  return name === 'create_file' && (!args || (args.format === 'zip' && !!args.scriptPackage));
}
