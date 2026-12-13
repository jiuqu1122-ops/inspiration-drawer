import { expect, it } from 'vitest';
import type { ChatMessage, ChatToolCall } from '../model/chatTypes';
import { workspaceAttachmentNotice } from './workspaceAttachmentNotice';

function call(toolName: string, args: unknown, output: unknown, status: ChatToolCall['status'] = 'completed'): ChatToolCall {
  return { id: toolName, toolName, messageId: 'turn', createdAt: 1, argumentsJson: JSON.stringify(args), resultJson: JSON.stringify(output), status };
}
const rejected = (path: string) => call('present', { files: [{ path }] },
  { source: 'dsh-native', nativeTool: 'present', error: 'Cannot publish file' }, 'error');
const run = (stdout: string, result = {}) => call('local_project', { operation: 'run', command: 'build app.exe' },
  { exitCode: 0, stdout, ...result });
const build = run('C:\\work\\release\\app.exe');
const failed = rejected('release/app.exe');
const summary = '本机编译成功，双击 [app.exe](/C:/work/release/app.exe) 运行。';

it('retains verified project paths but strips unrelated link destinations', () => {
  const body = summary + ' [项目目录](/C:/work) [另一个目录](/C:/other)';
  const visible = workspaceAttachmentNotice([build, failed], '做一个便签程序', [], body);
  expect(visible).toContain(summary + ' [项目目录](/C:/work) 另一个目录');
  expect(visible).not.toContain('C:/other');
});

it('accepts matching ordinary writes or a foreground build receipt, including a continued project', () => {
  const source = call('local_project', { operation: 'replace' }, { path: 'src/app.py', version: 'v2' });
  expect(workspaceAttachmentNotice([source, rejected('./src/app.py')], '更新这个项目', [], '已保存 src/app.py')).toContain('已保存 src/app.py');
  const native = call('run_command', {}, { source: 'dsh-native', nativeTool: 'run_command', kind: 'foreground', exitCode: 0,
    stdout: { text: 'C:/work/release/app.exe' } });
  expect(workspaceAttachmentNotice([native, failed], '继续', [{ role: 'user', content: '帮我做一个便签程序' } as ChatMessage], summary)).toContain(summary);
});

it.each([
  ['an unverified build claim', [failed]],
  ['the command arguments alone', [run('built'), failed]],
  ['an unrelated directory', [run('C:/other/release/app.exe'), failed]],
  ['a partial filename', [run('C:/work/release/app.exe.bak'), failed]],
  ['a failed process', [run('C:/work/release/app.exe', { exitCode: 1 }), failed]],
  ['a timeout', [run('C:/work/release/app.exe', { timedOut: true }), failed]],
  ['an unknown write', [build, call('local_project', { operation: 'replace' }, { outcomeUnknown: true }, 'error'), failed]],
  ['mixed product receipts', [build, call('create_forma_model', {}, {}), failed]],
  ['a specialized target', [run('report.pdf'), rejected('report.pdf')]],
  ['a specialized write', [build, call('local_project', { operation: 'write' }, { path: 'report.pdf', version: 'ok' }), failed]],
  ['a second unsupported target', [build, failed, rejected('missing.txt')]],
] as const)('does not replace strict delivery diagnostics for %s', (_, calls) => {
  expect(workspaceAttachmentNotice([...calls], '创建项目', [], summary)).toBeUndefined();
});

it.each(['给我可下载版本', '请发到附件', '请交付 report.txt', '制作 PPT', 'Attach the app'])('keeps an explicit request binding for %s', request => {
  expect(workspaceAttachmentNotice([build, failed], request, [], summary)).toBeUndefined();
  expect(workspaceAttachmentNotice([build, failed], '继续', [{ role: 'user', content: request } as ChatMessage], summary)).toBeUndefined();
});

it.each(['已附上文件。', '点击下载。', '请查看附件。', 'Everything is attached.', '[app](sandbox:/app.exe)'])('rejects unsupported delivery claims in %s', claim => {
  expect(workspaceAttachmentNotice([build, failed], '创建项目', [], summary + claim)).toBeUndefined();
});
