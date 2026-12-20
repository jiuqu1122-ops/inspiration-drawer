import { describe, expect, it, vi } from 'vitest';
import { collectChatDocumentAttachments } from '../attachments/chatAttachmentPages';
import type { ChatMessage, ChatToolCall } from '../model/chatTypes';
import { documentTask, documentToolArguments, documentWork, earlierDocumentIndex } from './chatDocumentFollowup';
import { fileWorkWithoutShell, pendingImportRead } from './localTaskRepair';

const row = (id: string, text: string, source?: string): ChatMessage => ({
  id, conversationId: 'chat', content: text, createdAt: Number(id), role: 'user', status: 'completed', toolCalls: [],
  attachments: source ? [{ id: source, type: 'file', path: 'C:/original/' + source, messageId: id, createdAt: Number(id) }] : [],
});
const first = row('1', '检查附件', 'source.html');
const followup = row('5', '这个问题帮我修复一下');

describe('document continuations', () => {
  it('resumes the last user request with its own constraints after a failed preflight', () => {
    const interrupted = { ...row('2', '可以继续优化，请用命令行'), role: 'assistant', status: 'error' } as const;
    const latest = row('5', '继续');
    for (const [text, action] of [
      ['帮我优化一下', 'edit'], ['请先给我方案，确认后再修改', 'edit'],
      ['只能用 PowerShell 修改文件', 'edit'], ['只检查，不要优化', 'read'],
    ]) {
      const request = row('1', text, 'source.html');
      expect(documentTask([request, interrupted, row('3', '再试试'), latest], latest)).toEqual({ action, text });
    }
  });

  it('does not carry an earlier edit across cancellation, a new topic, or another upload', () => {
    const request = row('1', '帮我优化一下', 'source.html');
    const latest = row('5', '继续');
    expect(documentTask([request, { ...row('2', ''), role: 'assistant', status: 'cancelled' }], latest)).toBeUndefined();
    expect(documentTask([request, row('3', '换个话题')], latest)).toBeUndefined();
    expect(documentTask([request, row('3', '只检查这个文件，不要修改')], latest)?.action).toBe('read');
    expect(documentTask([request], row('5', '继续', 'another.html'))).toEqual({ action: 'read', text: '继续' });
  });

  it('distinguishes an edit, a read-only request, and a topic change', () => {
    expect(documentWork([first], followup)).toBe('edit');
    expect(documentWork([first], row('5', '这个只检查，不要修改'))).toBe('read');
    expect(documentWork([first], row('5', '换个话题，这个问题帮我修改'))).toBeUndefined();
    expect(documentWork([first, row('4', '今天天气如何')], followup)).toBeUndefined();
    expect(documentWork([first], row('5', '你好'))).toBeUndefined();
  });

  it('infers an omitted ID only for one owned document, never from a filename, path, stale owner or other chat', () => {
    const infer = (messages: ChatMessage[], args = {}) => documentToolArguments('import_attachment', args, 'chat', [...messages, followup]);
    const other = { ...first, conversationId: 'other' };
    const stale = { ...first, id: '3' };
    expect(infer([first])).toEqual({ attachmentId: 'source.html' });
    expect(() => documentToolArguments('import_attachment', {}, 'chat', [first, followup], true)).toThrow('attachmentId');
    expect(infer([first], { attachment_id: 'source.html' })).toEqual({ attachmentId: 'source.html' });
    expect(() => infer([other])).toThrow('attachmentId');
    expect(() => infer([stale])).toThrow('attachmentId');
    expect(() => infer([first, row('2', 'another', 'second.txt')])).toThrow('多个附件');
    for (const args of [{ path: 'source.html' }, { attachmentId: 'C:/original/source.html' },
      { attachmentId: 'source.html', id: 'other' }, { conversationId: 'other' }, { attachmentId: 1 }]) {
      expect(() => infer([first], args)).toThrow('attachmentId');
    }
  });

  it('retrieves only matching metadata on older pages and keeps named files visible within a bounded index', async () => {
    const read = vi.fn().mockResolvedValueOnce({
      messages: [{ ...first, conversationId: 'other' }, row('12', 'future', 'source.html')],
      hasMore: true, nextBeforeCreatedAt: 3, nextBeforeId: '3',
    }).mockResolvedValueOnce({ messages: [first], hasMore: false });
    const index = await earlierDocumentIndex([], row('5', '请修改 source.html'), { beforeCreatedAt: 4 }, read);
    expect(index).toEqual([{ ...first, content: '' }]);
    const files = collectChatDocumentAttachments([...index, ...Array.from({ length: 20 }, (_, i) =>
      row(String(i + 2), 'new', 'sample-' + i + '.txt'))], '请修改 source.html');
    expect(files).toHaveLength(16);
    expect(files[0].attachmentId).toBe('source.html');
    await earlierDocumentIndex([], row('5', '你好'), { beforeCreatedAt: 4 }, read);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not substitute a file edit for read-only instructions or an explicit execution request', () => {
    expect(fileWorkWithoutShell('优化一下附件', 'edit', [])).toBe(true);
    expect(fileWorkWithoutShell('检查附件，不要修改', 'read', [])).toBe(false);
    expect(fileWorkWithoutShell('修改代码并执行测试', 'edit', [])).toBe(false);
  });
  it('requests a corrective read only for an exact, verified copy before any mutation', () => {
    const data = { attachmentId: 'source', imported: true, copyVerified: true, nativeTool: 'import_attachment',
      source: 'dsh-native', workspaceRelativePath: 'imports/original.html', path: 'C:/chat/imports/original.html' };
    const call: ChatToolCall = { id: 'c', messageId: 'm', status: 'completed', toolName: 'import_attachment',
      createdAt: 1, argumentsJson: '{"attachmentId":"source"}', resultJson: JSON.stringify(data) };
    const answer = '无法在当前目录找到副本，请重新把 HTML 文件作为本轮附件上传一次。';
    expect(pendingImportRead([call], answer)).toMatchObject({ workspaceRelativePath: data.workspaceRelativePath });
    expect(pendingImportRead([call], '已修改完毕')).toBeUndefined();
    expect(pendingImportRead([call], '已保留附件，无需重新上传。')).toBeUndefined();
    const blocked = { ...call, id: 'shell', toolName: 'run_command', status: 'error' as const,
      resultJson: JSON.stringify({ workspaceFileFallback: true, dispatched: false, environmentBlocked: true }) };
    expect(pendingImportRead([call, blocked], '请切换到完全权限。')).toMatchObject({ fileToolsOnly: true });
    expect(pendingImportRead([call, { ...blocked, resultJson: '{"outcomeUnknown":true}' }], answer)).toBeUndefined();
    for (const patch of [{ copyVerified: false }, { source: 'external' }, { attachmentId: 'other' }, { workspaceRelativePath: '../file' }]) {
      expect(pendingImportRead([{ ...call, resultJson: JSON.stringify({ ...data, ...patch }) }], answer)).toBeUndefined();
    }
    for (const name of ['write','read','run_command']) {
      expect(pendingImportRead([call, { ...call, id: 'd', toolName: name, resultJson: '{}',
        argumentsJson: JSON.stringify({ file_path: data.workspaceRelativePath }) }], answer)).toBeUndefined();
    }
  });
});
