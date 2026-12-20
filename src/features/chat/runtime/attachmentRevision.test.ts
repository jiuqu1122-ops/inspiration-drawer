import { describe, expect, it } from 'vitest';
import type { ChatToolCall } from '../model/chatTypes';
import { editedImport, fallbackRewrite, pendingRevisionDelivery, reportedRevisionLoss } from './attachmentRevision';

const source = 'imports/文件 [1].html';
const path = 'D:/工作区/' + source;
const tool = (toolName: string, args: object, result: object): ChatToolCall => ({
  id: toolName, messageId: 'msg', status: 'completed', toolName, createdAt: 1, argumentsJson: JSON.stringify(args),
  resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: toolName, ...result }),
});
const copy = tool('import_attachment', { attachmentId: 'source' }, { imported: true, copyVerified: true,
  attachmentId: 'source', path, workspaceRelativePath: source, bytes: 97000 });
const edit = tool('edit', { file_path: source }, { path });
const read = tool('read', { file_path: source }, { path });
const command = tool('run_command', {}, { kind: 'foreground', exitCode: 0, stdout: { text: 'updated.html' },
  stderr: { text: 'Copy-Item: Cannot find path' } });
const written = { file_path: 'updated.html', content: '<html>short</html>' };
const calls = [copy, edit, command];
const present = (sourcePath: string) => tool('present', { files: [{ path: sourcePath }] }, { files: [{ sourcePath }] });

describe('attachment revision after a failed save-as', () => {
  it('recognizes a non-terminating copy error, then requires a read and delivery of that very copy', () => {
    expect(pendingRevisionDelivery(calls, '', '优化附件')).toMatchObject({ deliveryOnly: true, workspaceRelativePath: source });
    expect(editedImport([...calls, present(path)])).toBeDefined();
    expect(editedImport([...calls, read, present('unrelated.html')])).toBeDefined();
    expect(editedImport([...calls, read, present(path)])).toBeUndefined();
    expect(pendingRevisionDelivery([...calls, present('unrelated.html')], '', '优化附件')).toBeUndefined();
  });
  it('respects deliberate reductions and does not treat a prohibition as consent', () => {
    for (const goal of ['优化这个文件', '请优化，不允许简化', '优化，不要重写为演示版', 'Improve it, do not simplify']) {
      expect(fallbackRewrite(calls, goal, written)).toMatchObject({ dispatched: false, kind: 'revision_check' });
    }
    for (const goal of ['压缩成简化版', '请提取摘要', 'rewrite as a demo']) {
      expect(fallbackRewrite(calls, goal, written)).toBeUndefined();
    }
    expect(fallbackRewrite([copy, edit], '优化', written)).toBeUndefined();
    expect(fallbackRewrite(calls, '优化', { ...written, file_path: 'notes.txt' })).toBeUndefined();
    expect(fallbackRewrite(calls, '优化', { ...written, content: '文'.repeat(12000) })).toBeUndefined();
  });
  it('never selects ambiguous, cancelled or unsettled work', () => {
    for (const extra of [copy, { ...read, status: 'cancelled' as const },
      tool('run_command', {}, { code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN' }), tool('run_command', {}, { pending: true })]) {
      expect(pendingRevisionDelivery([...calls, extra], '', '优化')).toBeUndefined();
    }
  });
  it('detects admitted loss even after a file was saved', () => {
    for (const text of ['原文件的游戏流程和数据没有完整保留。', '交付的是简化演示版，原版功能没有保留。',
      '交付的是简化版，不符合要求。', '只保留了基础演示功能，未达到优化要求。', '没有保留原有功能。']) {
      expect(reportedRevisionLoss(text, '优化，不要简化'), text).toBe(true);
    }
    for (const text of ['没有简化成演示版。', '不是只有演示版。', '原先只是个演示版，现在已完整保留全部功能。', '原有功能没有丢失。']) {
      expect(reportedRevisionLoss(text, '优化'), text).toBe(false);
    }
    expect(reportedRevisionLoss('交付的是简化版。', '优化成简化版')).toBe(false);
  });
});
