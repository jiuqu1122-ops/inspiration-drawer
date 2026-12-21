import { expect, it } from 'vitest';
import type { ChatMessage, ChatThinkingStep } from '../model/chatTypes';
import { failedRhinoLaunch, recentRhinoStartup, rhinoStartupCode, rhinoStartupReason } from './rhinoStartupFailure';

const timeout = '请求未完成：RHINO_OUTCOME_UNKNOWN: Rhino 启动超时或提前退出，官方路由未能连接到建模服务。本轮未派发建模。';

it.each([
  ['RHINO_STARTUP_EXITED', 'Rhino 进程在建模服务连接前退出'],
  ['RHINO_STARTUP_WINDOW_PENDING', 'Rhino 进程已在运行，但启动界面尚未就绪'],
  ['RHINO_STARTUP_LISTENER_PENDING', 'Rhino 已创建窗口，但建模服务未监听'],
  ['RHINO_STARTUP_BUSY', '另一次 Rhino 启动尚未就绪'],
] as const)('prefers %s over a general timeout, exposing only fixed diagnostic text', (code, reason) => {
  const message = timeout + reason + '。D:/private/secret.3dm';
  expect(rhinoStartupCode(code)).toBe(code);
  expect(rhinoStartupCode({ code })).toBe(code);
  expect(rhinoStartupCode(new Error(message))).toBe(code);
  expect(rhinoStartupCode({ code: 'RHINO_STARTUP_TIMEOUT', message })).toBe(code);
  expect(rhinoStartupCode({ code: 'RHINO_OUTCOME_UNKNOWN', message: reason })).toBe(code);
  expect(rhinoStartupReason(code)).toBe(reason);
});

it('reads 10.1.22 startup diagnostics without reclassifying unknown writes or free text', () => {
  const identity = 'RHINO_OUTCOME_UNKNOWN: Rhino 已返回启动回执，但未能确认新实例和空白文档的身份。';
  expect(rhinoStartupCode(timeout)).toBe('RHINO_STARTUP_TIMEOUT');
  expect(rhinoStartupCode(identity)).toBe('RHINO_STARTUP_IDENTITY');
  expect(rhinoStartupCode(identity + '新文档已含有对象，已保留原内容。')).toBe('RHINO_STARTUP_OCCUPIED');
  expect(rhinoStartupCode('RHINO_OUTCOME_UNKNOWN: Rhino 已启动，但 Python 初始化时无法连接 NuGet。')).toBe('RHINO_STARTUP_NUGET');
  expect(rhinoStartupCode('RHINO_OUTCOME_UNKNOWN: 未能确认 Rhino 独立草稿是否已启动。')).toBe('RHINO_STARTUP_UNCONFIRMED');
  for (const value of [
    'RHINO_OUTCOME_UNKNOWN: 原操作或保存结果尚未确认。',
    'RHINO_NATIVE_OUTCOME_UNCONFIRMED: Rhino 保存文件大小无效',
    'Rhino 启动超时或提前退出', 'RHINO_STARTUP_TIMEOUT_UNSUPPORTED', null, { code: 'other' },
  ]) expect(rhinoStartupCode(value)).toBeUndefined();
});

function step(key: string, detail?: string, status: ChatThinkingStep['status'] = 'error'): ChatThinkingStep {
  return { id: 'reply:thinking:rhino-' + key, title: '', type: 'context', status, detail };
}
const question: ChatMessage = {
  id: 'question', conversationId: 'c', role: 'user', status: 'completed', content: '',
  createdAt: 0, toolCalls: [], attachments: [],
};
const failed: ChatMessage = {
  ...question, id: 'reply', role: 'assistant', status: 'error', content: timeout,
  thinkingSteps: [step('connection')],
};

it('requires a host connection error before dispatch, even if message content looks like an error', () => {
  expect(failedRhinoLaunch(failed)).toBe('RHINO_STARTUP_TIMEOUT');
  expect(failedRhinoLaunch({ ...failed, thinkingSteps: [step('connection', 'RHINO_STARTUP_EXITED')] }))
    .toBe('RHINO_STARTUP_EXITED');
  const overrides: Partial<ChatMessage>[] = [
    { role: 'user' }, { status: 'completed' }, { thinkingSteps: [] }, { id: 'different' },
    { thinkingSteps: [step('connection', undefined, 'completed')] }, { dshTurnId: 'dispatched' },
    { toolCalls: [{ id: 'call', messageId: 'reply', toolName: 'rhino_native_run_python',
      argumentsJson: '{}', status: 'error', createdAt: 1 }] },
  ];
  for (const override of overrides) expect(failedRhinoLaunch({ ...failed, ...override })).toBeUndefined();
});

it('follows only a contiguous same-chat status history and stops at new activity', () => {
  const review: ChatMessage = { ...failed, status: 'completed', content: '', thinkingSteps: [step('document', '', 'completed')] };
  const history = [question, failed, question, review];
  expect(recentRhinoStartup(history, 'c')).toBe('RHINO_STARTUP_TIMEOUT');
  expect(recentRhinoStartup([question, { ...failed, thinkingSteps: [step('startup', 'RHINO_STARTUP_BUSY')] }], 'c'))
    .toBe('RHINO_STARTUP_BUSY');
  expect(recentRhinoStartup(history, 'other')).toBeUndefined();
  expect(recentRhinoStartup([failed], 'c')).toBeUndefined();
  for (const override of [
    { thinkingSteps: [] }, { dshTurnId: 'dispatched' }, { conversationId: 'other' },
    { thinkingSteps: [step('connection', '', 'completed'), step('document')] },
  ]) expect(recentRhinoStartup([...history, question, { ...review, ...override }], 'c')).toBeUndefined();
});
