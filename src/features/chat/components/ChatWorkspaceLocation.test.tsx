import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ChatMessage } from './ChatMessage';
import type { ChatMessage as Message, ChatToolCall } from '../model/chatTypes';

function receipt(toolName: string, properties: object): ChatToolCall {
  return {
    id: toolName, toolName, messageId: 'reply', status: 'completed', argumentsJson: '{}', createdAt: 1,
    resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: toolName, ...properties }),
  };
}
const content = '完整文件下载\n[下载全部模型及工程资料](sandbox:/mnt/data/Kit.zip)';
const command = (extra = {}) => receipt('run_command', {
  cwd: 'D:/work', kind: 'foreground', exitCode: 0, stdout: { text: 'C:/fake/fake.zip' }, ...extra,
});
function render(toolCalls: ChatToolCall[], patch: Partial<Message> = {}) {
  const message: Message = {
    id: 'reply', conversationId: 'test', role: 'assistant', status: 'completed', createdAt: 1, content,
    attachments: [], toolCalls, ...patch,
  };
  return renderToStaticMarkup(<ChatMessage message={message} />);
}

it('offers the actual working directory without inventing a downloadable file from output or prose', () => {
  const html = render([command()]);
  expect(html).toContain('定位工作目录');
  expect(html).toContain('在文件夹中定位 · D:/work');
  expect(html).not.toMatch(/生成文件：|定位 · C:\/fake|定位 · .*mnt\/data/);
});

it('keeps recorded writes distinct from a published snapshot and resolves a short file link', () => {
  const calls = [command(), receipt('write', { path: 'D:/work/out/Kit.zip' }), receipt('edit', { path: 'D:/work/script.py' })];
  const local = render(calls);
  expect(local).toContain('在文件夹中定位 · D:/work/out/Kit.zip');
  expect(local).toContain('href="#reveal-file=D%3A%2Fwork%2Fout%2FKit.zip"');
  expect(local).toContain('本轮写入的工作区文件');
  expect(local).not.toContain('生成文件：');
  const published = render([...calls, receipt('present', { files: [{ id: 'bundle', name: 'Kit.zip', path: 'D:/results/Kit.zip' }] })]);
  expect(published).toContain('生成文件：Kit.zip');
  expect(published).toContain('复制路径 · D:/results/Kit.zip');
  expect(published).not.toContain('chat-workspace-location');
});

it('shows each confirmed write once even when the answer omits every filename', () => {
  const local = render([
    receipt('write', { path: 'D:/work/out/design.html' }),
    receipt('edit', { path: 'd:\\work\\out\\Design.html' }),
  ], { content: '完整文件下载\n下载全部模型与工程资料' });
  expect(local.match(/在文件夹中定位 · D:\/work\/out\/design.html/g)).toHaveLength(1);
  expect(local).not.toContain('生成文件：');
});

it('does not bind an ambiguous short link, but provides the two distinct recorded paths', () => {
  const html = render([receipt('write', { path: 'D:/a/Kit.zip' }), receipt('edit', { path: 'D:/b/Kit.zip' })]);
  expect(html).not.toContain('#reveal-file=');
  expect(html).toContain('定位 D:/a/Kit.zip');
  expect(html).toContain('定位 D:/b/Kit.zip');
});

it('keeps browsing, ambiguous, failed, foreign and unconfirmed calls out of file navigation', () => {
  for (const calls of [
    [command({ exitCode: 1 })], [command({ pending: true })], [command({ timedOut: true })], [command({ outcomeUnknown: true })],
    [command({ sandbox: { denied: true } })], [command({ cwd: 'D:/work/../other' })], [command({ source: 'plugin' })],
    [command(), command({ cwd: 'C:/unknown' })], [{ ...command(), messageId: 'another' }],
    [receipt('read', { path: 'D:/work/Kit.zip' })], [receipt('edit', { path: 'D:/work/../escape.zip' })],
  ]) expect(render(calls)).not.toContain('chat-workspace-location');
  for (const text of ['找到了 2 个文件。', '[下载](https://example.org/file.zip)', '无法下载文件。', '> 下载文件', '请打开设置。']) {
    expect(render([command()], { content: text })).not.toContain('chat-workspace-location');
  }
  expect(render([command()], { status: 'streaming' })).not.toContain('chat-workspace-location');
});
