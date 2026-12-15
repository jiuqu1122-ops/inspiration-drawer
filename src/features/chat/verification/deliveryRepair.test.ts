import { expect, it } from 'vitest';
import type { ChatToolCall } from '../model/chatTypes';
import { ChatRuntimeHostVerification } from './chatRuntimeHostVerification';
import { allowsRepairBatch, fileRepairSnapshot, markRepairedFiles, repairProgress } from './deliveryRepair';

const signal = new AbortController().signal;
const verifier = () => ChatRuntimeHostVerification.create('session', 'turn', {
  scope: async () => ({ accountId: 'account', conversationId: 'session' }),
  artifact: async t => ({ reference: t.reference, observedRevision: t.reference, exists: true,
    readable: true, format: t.format, parsed: !t.reference.includes('broken') }),
  canvas: async () => null, workflow: async () => null,
});
function receipt(id: string, toolName: string, args: unknown, file: Record<string, string>): ChatToolCall {
  return { id, toolName, messageId: 'turn', createdAt: 1, status: 'completed', argumentsJson: JSON.stringify(args),
    resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: toolName, files: [{ ...file, id: 'file-' + id }] }) };
}

it.each(['document_convert', 'document_recalculate'])('binds %s repairs to source, sheet and format', async tool => {
  const host = await verifier();
  const args = { input: 'book.xlsx', format: 'xlsx', ...(tool === 'document_convert' && { sheet: 'Sheet1' }) };
  const output = (id: string) => receipt(id, tool, args, { path: 'C:/delivery/' + id + '/book.xlsx', format: 'xlsx' });
  const failed = output('broken'), fixed = output('valid');
  const calls = [failed];
  const before = fileRepairSnapshot(await host.verifyForFinish(calls, undefined, signal), calls)!;
  expect(allowsRepairBatch(before, [fixed])).toBe(true);
  for (const patch of [{ input: 'other/book.xlsx' }, { format: 'pdf' }, { sheet: 'Sheet2' }]) {
    expect(allowsRepairBatch(before, [{ ...fixed, argumentsJson: JSON.stringify({ ...args, ...patch }) }])).toBe(false);
  }
  expect(allowsRepairBatch(before, [fixed, fixed])).toBe(false);
  expect(markRepairedFiles(before, fixed, JSON.parse(fixed.resultJson!))).toMatchObject({ files: [{ replacesFileId: 'file-broken' }] });
  await host.record([fixed], undefined, signal, before.conversions);
  calls.push(fixed);
  const after = await host.verifyForFinish(calls, undefined, signal);
  expect(after.canClaimCompleted).toBe(true);
  expect(repairProgress(before, fileRepairSnapshot(after, calls)!)).toBe('progress');
});

it('does not count a fresh attachment UUID or changed call ID as progress', async () => {
  const host = await verifier();
  const copy = (id: string) => receipt(id, 'present', { files: [{ path: 'charts/a.svg' }] },
    { path: 'C:/delivery/' + id + '/a.svg', sourcePath: 'C:/work/charts/a.svg', format: 'svg' });
  const calls = [copy('broken-1')];
  const read = async () => fileRepairSnapshot(await host.verifyForFinish(calls, undefined, signal), calls)!;
  const first = await read();
  const next = copy('broken-2');
  expect(allowsRepairBatch(first, [next])).toBe(true);
  expect(allowsRepairBatch(first, [{ ...next, argumentsJson: JSON.stringify({ files: [{ path: 'other/a.svg' }] }) }])).toBe(false);
  expect(allowsRepairBatch(first, [{ ...next, toolName: 'write', argumentsJson: '{"file_path":"charts/a.svg"}' }])).toBe(false);
  expect(markRepairedFiles(first, next, JSON.parse(next.resultJson!))).toMatchObject({ files: [{ replacesFileId: 'file-broken-1' }] });
  calls.push(next);
  const second = await read();
  expect(repairProgress(first, second)).toBe('unchanged');
  calls.push(copy('ok'));
  const fixed = await read();
  expect(repairProgress(second, fixed)).toBe('progress');
  expect(repairProgress(fixed, first)).toBe('blocked');
  expect(repairProgress(second, { ...fixed, passed: new Set() })).toBe('blocked');
});
