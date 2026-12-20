import { describe, expect, it } from 'vitest';
import type { ChatToolCall } from '../model/chatTypes';
import { deliveredWorkspaceEdit, preparePresent, rejectedFileInput, replacedFileInput } from './nativeFileArguments';
import { summarizeCompletedVisibleToolCalls } from './chatVisibleToolCompletion';

function step(toolName: string, args: unknown, result: unknown): ChatToolCall {
  return { id: toolName, messageId: 'turn', toolName, createdAt: 1, status: 'completed',
    argumentsJson: JSON.stringify(args), resultJson: JSON.stringify(result) };
}
function rejected(files: unknown[]) {
  const request = { files };
  const call = step('present', request, {});
  call.status = 'error';
  call.resultJson = JSON.stringify(preparePresent(call, request));
  return call;
}
function receipt(paths: string[], flags = {}) {
  return step('present', { files: paths.map(path => ({ path })) }, { source: 'dsh-native', nativeTool: 'present',
    files: paths.map(path => ({ path: 'C:/out/' + path, name: path, bytes: 14 })), ...flags });
}

describe('workspace input errors', () => {
  it('only accepts a matching native file delivery after a skipped shell step', () => {
    const write = step('edit', { file_path: 'draft.txt' }, { path:'D:/work/draft.txt', source:'dsh-native', nativeTool:'edit' });
    const delivered = (sourcePath: string) => receipt(['draft.txt'], {files:[{ path:'D:/out/draft.txt', sourcePath }]});
    expect(deliveredWorkspaceEdit([write, delivered('D:\\work\\draft.txt')], 1)).toBe(true);
    expect(deliveredWorkspaceEdit([write, delivered('D:/other/draft.txt')], 1)).toBe(false);
    expect(deliveredWorkspaceEdit([write, receipt(['draft.txt'], { partial:true })], 1)).toBe(false);
    expect(deliveredWorkspaceEdit([{ ...write, status:'error' }, receipt(['draft.txt'])], 1)).toBe(false);
  });
  it('retains raw arguments for host binding while the ledger sees canonical paths', () => {
    const raw = { files: [{ filePath: 'slides/示例.pptx' }, 'notes.txt'] };
    const call = step('present', raw, {});
    expect(preparePresent(call, raw)).toBeUndefined();
    expect(JSON.parse(call.argumentsJson)).toEqual({ files: [{ path: 'slides/示例.pptx' }, { path: 'notes.txt' }] });
    expect(raw.files[0]).toEqual({ filePath: 'slides/示例.pptx' });
  });
  it('does not forgive an incomplete batch based on a different file or an unconfirmed receipt', () => {
    const missing = rejected([{ path: 'A.txt' }, { description: 'B.txt' }]);
    expect(replacedFileInput(missing, [receipt(['B.txt'])])).toBe(false);
    expect(replacedFileInput(missing, [receipt(['C.txt', 'D.txt'])])).toBe(false);
    expect(replacedFileInput(missing, [receipt(['A.txt', 'B.txt'], { outcomeUnknown: true })])).toBe(false);
    expect(replacedFileInput(missing, [receipt(['A.txt', 'B.txt'])])).toBe(true);
  });
  it('does not classify a launched, ambiguous or untrusted command as an input error', () => {
    const r = { source: 'dsh-native', nativeTool: 'run_command', code: 'INVALID_COMMAND_WORKDIR',
      kind: 'argument_rejection', dispatched: false, outcome: 'needs_adjustment' };
    expect(rejectedFileInput('run_command', r)).toBe(true);
    for (const change of [{ outcomeUnknown: true }, { exitCode: 1 }, { source: 'plugin' }, { dispatched: true }, { pending: true }]) {
      expect(rejectedFileInput('run_command', { ...r, ...change })).toBe(false);
    }
  });
  it('reports a verified write separately when delivery never succeeded', () => {
    const saved = step('write', { file_path: 'helper.html' }, { source: 'dsh-native', nativeTool: 'write', path: 'C:/work/helper.html' });
    const report = summarizeCompletedVisibleToolCalls([saved, rejected([{ description: '网页' }])], '请修订附件', true);
    expect(report).toMatchObject({ fileCount: 0, incomplete: true });
    expect(report?.content).toContain('已在工作区写入「helper.html」');
    expect(report?.content).toContain('文件清单');
    expect(report?.content).not.toContain('C:/work');
  });
});
