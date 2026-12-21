import { expect, it } from 'vitest';
import type { ChatMessage } from '../chat/model/chatTypes';
import { rhinoModelingSegment } from './rhinoRequestIntent';
import { explainRhinoWrite, pendingRhinoWrite } from './rhinoWriteFollowUp';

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
