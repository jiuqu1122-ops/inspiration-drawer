import { expect, it } from 'vitest';
import type { ChatMessage } from '../chat/model/chatTypes';
import { rhinoModelingSegment } from './rhinoRequestIntent';
import { checkpointExplanation, explainRhinoWrite, pendingRhinoWrite } from './rhinoWriteFollowUp';

const user: ChatMessage = {
  role: 'user', id: 'build', conversationId: 'one', content: '调用犀牛帮我建模一个带结构的翻盖盒子',
  status: 'completed', createdAt: 1, attachments: [], toolCalls: [],
};
const failure = 'RHINO_NATIVE_OUTCOME_UNCONFIRMED: Rhino 保存文件大小无效';
const reply: ChatMessage = {
  ...user, role: 'assistant', id: 'model', status: 'error', createdAt: 2, content: '',
  toolCalls: [{ id: 'write', messageId: 'model', toolName: 'rhino_native_run_python', status: 'error', createdAt: 2,
    argumentsJson: '{}', resultJson: JSON.stringify({ error: 'Error: ' + failure }) }],
};
const why: ChatMessage = { ...user, id: 'question', createdAt: 3, content: '啊？' };
const blocked: ChatMessage = {
  ...reply, id: 'old', createdAt: 4,
  toolCalls: [{ id: 'input', messageId: 'old', toolName: 'desktop_control', status: 'error', createdAt: 4,
    argumentsJson: '{"operation":"type"}', resultJson: '{"error":"FOREGROUND_REQUIRED"}' }],
};

it('does not confuse a clarification with a request to retry or change tasks', () => {
  expect(pendingRhinoWrite([user, reply], 'two')).toBeUndefined();
  expect(pendingRhinoWrite([user, { ...reply, content: failure, toolCalls: [] }], 'one')).toBeUndefined();
  expect(pendingRhinoWrite([user, { ...reply, id: 'other' }], 'one')).toBeUndefined();
  expect(pendingRhinoWrite([user, reply, why, { ...blocked, toolCalls: [] }], 'one')).toBeUndefined();
});

it('recognizes older blocked desktop attempts, without treating successful input as an explanation', () => {
  const history = [user, reply, why, blocked];
  expect(pendingRhinoWrite(history, 'one')).toBe(failure);
  expect(rhinoModelingSegment(history, 'one', true, '继续').requests).toEqual([user]);
  const typed = { ...blocked, toolCalls: [{ ...blocked.toolCalls[0], status: 'completed' as const }, ...blocked.toolCalls] };
  expect(rhinoModelingSegment([user, reply, why, typed], 'one', true, '继续').requests).toEqual([]);
});

it('shows host size evidence but does not echo untrusted errors or claim the disk is full', () => {
  const issue = 'Rhino 草稿大小不一致，回执为 48 字节，磁盘文件为 77 字节。';
  expect(explainRhinoWrite('RHINO_NATIVE_OUTCOME_UNCONFIRMED: ' + issue)).toContain(issue);
  expect(explainRhinoWrite(failure)).toContain('3DM');
  expect(explainRhinoWrite(failure)).not.toContain('已满');
  expect(explainRhinoWrite(failure + '\nsecret')).not.toContain('secret');
});

it('preserves a native readback mismatch after an unavailable file review without replay', () => {
  const prefix = 'RHINO_NATIVE_OUTCOME_UNCONFIRMED: ';
  const issue = 'Rhino 草稿重读时，第 2 个对象（Brep）的几何与原文档不一致。';
  for (const reason of [issue, 'Rhino 草稿重读时，几何与原文档不一致。', 'Rhino 草稿重读时，对象材质与原文档不一致。',
    'Rhino 无法重新读取独立的 3DM 草稿。', issue.replace('2', '5000').replace('Brep', 'SubD')]) {
    expect(checkpointExplanation(prefix + reason)).toContain(reason);
  }
  const explanation = explainRhinoWrite(prefix + issue, {
    pending: true, checkpoint: true, file: 'unavailable', live: 4, before: 2, after: 4,
    actual: undefined, reported: undefined, readback: undefined,
  });
  expect(explanation).toContain(issue);
  expect(explanation).toContain('当前有 4 个对象');
  expect(explanation).toContain('无法读取原 3DM 草稿');
  expect(explanation).toContain('没有重跑脚本');
  for (const reason of [issue + '\nprivate', issue.replace('Brep', 'private'), issue.replace('2', '02'),
    issue.replace('2', '5001'), issue.replace('2', '0'), 'Native checkpoint geometry differs from the bound document.']) {
    expect(checkpointExplanation(prefix + reason)).toBeUndefined();
  }
  expect(checkpointExplanation(issue)).toBeUndefined();
});
