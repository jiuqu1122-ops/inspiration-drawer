import { isSuccessfulFileResult, parseChatToolResult, type ChatMessage } from '../model/chatTypes';
import { localPath, type ReplyFile } from './chatModelFileLinks';
import { ReplyFileLink } from './ModelFileLink';

type Locations = { files: ReplyFile[]; cwd?: string };

// Like DSH's producedForClosing, collect settled mutation targets once in
// first-seen order, independently of whether the answer names the files.
export function recordedWorkspaceLocations(message: ChatMessage): Locations | undefined {
  if (message.role !== 'assistant' || message.status !== 'completed' || !message.conversationId) return;
  const writes = new Map<string, ReplyFile>();
  const directories = new Map<string, string>();
  for (const call of message.toolCalls) {
    if (call.messageId !== message.id || call.status !== 'completed' || !['write', 'edit', 'run_command'].includes(call.toolName)) continue;
    const result = parseChatToolResult(call.resultJson);
    if (!isSuccessfulFileResult(result) || result.source !== 'dsh-native' || result.nativeTool !== call.toolName) continue;
    const command = call.toolName === 'run_command';
    const sandbox = result.sandbox as { runnerFailed?: boolean; denied?: boolean } | undefined;
    if (command && (result.kind !== 'foreground' || result.exitCode !== 0 || result.signal || sandbox?.denied || sandbox?.runnerFailed)) continue;
    const path = command ? result.cwd : result.path;
    if (typeof path !== 'string' || !/^[a-z]:[\\/]/i.test(path) || localPath(path) !== path) continue;
    const key = path.replace(/\\/g, '/').toLowerCase();
    if (command) directories.set(key, path);
    else if (!writes.has(key)) writes.set(key, { path, name: path.split(/[\\/]/).pop()! });
  }

  // A command may save elsewhere. Only offer its own directory as a hint
  // when a reply describes an output. Never read paths from prose or stdout.
  let cwd: string | undefined;
  if (directories.size === 1) {
    const prose = message.content.replace(/```[\s\S]*?(?:```|$)|^[ \t]*>[^\n]*|\[[^\]\n]*\]\(<?https?:\/\/[^\n)]*\)/gim, '');
    const offer = /文件下载|(?:点击|可以?|直接)下载|下载(?:全部|完整|文件|压缩包)|已(?:保存|导出|打包|生成文件)|本地文件|download|exported|saved to|sandbox:\/|\[下载[^\]]*\]\(/i;
    if (prose.split(/[。！？\n]/u).some(line => offer.test(line)
      && !/https?:\/\/|未能|尚未|无法|不能|没有|失败|取消|\b(?:failed|cannot|not)\b/i.test(line))) {
      cwd = directories.values().next().value;
    }
  }
  if (writes.size || cwd) return { files: [...writes.values()], cwd };
}

export function ChatWorkspaceLocation({ message, locations: { files, cwd } }: { message: ChatMessage; locations: Locations }) {
  const names = new Map<string, number>();
  for (const { name } of files) names.set(name.toLowerCase(), (names.get(name.toLowerCase()) ?? 0) + 1);
  const link = (path: string, label: string) => <ReplyFileLink key={path} model={false} href="#workspace-location"
    path={path} conversationId={message.conversationId} requestId={message.dshTurnId}>{label}</ReplyFileLink>;
  const links = files.map(({ path, name }) => link(path, '定位 ' + (names.get(name.toLowerCase()) === 1 ? name : path)));
  return <div className="chat-markdown chat-workspace-location">
    {links.length > 3 ? <details><summary>本轮写入的工作区文件 · {links.length}</summary>
      <div className="chat-workspace-location">{links}</div></details>
      : links.length > 0 && <>本轮写入的工作区文件{links}</>}
    {cwd && link(cwd, '定位工作目录')}
  </div>;
}
