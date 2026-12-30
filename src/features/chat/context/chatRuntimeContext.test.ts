import { expect, it } from 'vitest';
import { chatRuntimeTaskState, composeChatRuntimeTurn, resolveChatRuntimeContextTokens, validateChatRuntimeContextBudget } from './chatRuntimeContext';
import type { ChatToolCall } from '../model/chatTypes';

const call = (toolName: string, status: ChatToolCall['status'], result: unknown): ChatToolCall => ({
  id: toolName, messageId: 'message', toolName, argumentsJson: '{}', resultJson: JSON.stringify(result), status, createdAt: 1,
});
it('uses selected canonical metadata or an explicit engineering fallback without guessing names', async () => {
  expect(await resolveChatRuntimeContextTokens(id => ({ 'canonical-A': 128_000, 'canonical-B': 32_000 })[id], 'canonical-B')).toBe(32_000);
  expect(await resolveChatRuntimeContextTokens(async id => id === 'canonical-A' ? 128_000 : undefined, 'canonical-A')).toBe(128_000);
  expect(await resolveChatRuntimeContextTokens(undefined, 'name-with-1m')).toBe(128_000);
  await expect(resolveChatRuntimeContextTokens(Number.NaN, 'canonical-A')).rejects.toThrow('容量无效');
  const budget = { accountId: 'a'.repeat(64), model: 'selected', canonicalModelId: 'canonical-A', maxContextTokens: 32_000,
    effectiveOutputReserveTokens: 2_000, capacitySource: 'canonical-route-min', capacityRevision: 'r1' };
  expect(validateChatRuntimeContextBudget(budget, 'selected')).toEqual(budget);
  expect(validateChatRuntimeContextBudget({ ...budget, canonicalModelId: null, capacitySource: 'fallback-policy' }, 'selected').canonicalModelId).toBeNull();
  expect(() => validateChatRuntimeContextBudget({ ...budget, model: 'other' }, 'selected')).toThrow('不匹配');
});
it('uses the native output reserve and effective window across follow-up turns', async () => {
  const message = { role: 'user', content: '保留原始请求' };
  const source = { id: 'u', revision: '1', kind: 'conversation-log' as const, trust: 'user' as const };
  const input = { messages: [message], humanMessages: [{ message, source }], tools: [],
    taskState: chatRuntimeTaskState({ goal: '', userText: message.content, calls: [] }), conversationId: 'c', runId: 'run' };
  const initial = await composeChatRuntimeTurn(input);
  const budgetAdmission = { accountId: 'a'.repeat(64), model: 'current', canonicalModelId: 'model', maxContextTokens: 200_000,
    effectiveOutputReserveTokens: 32_768, capacitySource: 'route-config', capacityRevision: 'r1' };
  const continuation = await composeChatRuntimeTurn({ ...input, prepared: { ...initial, budgetAdmission } });
  expect(continuation.manifest.budget.maxTokens).toBe(200_000);
  expect(continuation.manifest.budget.reservedTokens).toBe(initial.manifest.budget.reservedTokens - 4_096 + 32_768);
});
it('builds continuation facts from actual tool statuses and Todo receipts, not completion prose', () => {
  const state = chatRuntimeTaskState({ goal: '真实长期目标', userText: '本轮保存报告', planning: false, permission: 'workspace', calls: [
    call('todo_write', 'completed', { todos: [{ content: '模型声称完成', status: 'completed' }, { content: '核验文件', status: 'pending' }] }),
    call('create_file', 'error', { error: '解析失败' }), call('web_search', 'completed', { results: [] }), call('pending-tool', 'running', {}),
  ] });
  expect(state.goals[0]).toBe('真实长期目标'); expect(state.goals[1]).toContain('current-user-request');
  expect(state.goals).not.toContain('本轮保存报告');
  expect(state.completed).toEqual(['已收到工具回执：web_search [web_search]']);
  expect(state.failures[0].reason).toContain('解析失败');
  expect(state.unfinished).toContain('核验文件'); expect(state.nextSteps).toEqual(['核验文件']);
  expect(state.decisions.join()).toContain('不是验收证据');
  expect(state.completed.join()).not.toContain('模型声称完成');
});
it('retains an interrupted wait as one running job until a matching terminal receipt', () => {
  const launched = call('run_command', 'completed', { source: 'dsh-native', nativeTool: 'run_command', jobId: 'pwsh-x', kind: 'promoted', pending: true });
  const poll = (status: string) => ({ ...call('job_output', 'completed', { source: 'dsh-native', nativeTool: 'job_output',
    job: { id: 'pwsh-x', status } }), argumentsJson: '{"job_id":"pwsh-x"}' });
  const state = (...calls: ChatToolCall[]) => chatRuntimeTaskState({ goal: '', userText: '进度', calls: [launched, poll('running'), ...calls] });
  expect(state().unfinished).toEqual(['jobId=pwsh-x · running']);
  expect(state().completed).toEqual([]);
  expect(state(poll('completed')).unfinished).toEqual([]);
  expect(state(poll('failed')).failures[0].reason).toContain('failed');
  expect(state({ ...poll('completed'), argumentsJson: '{"job_id":"other"}' }).unfinished).toHaveLength(1);
});
it('budgets the final host policies and actual tool schema together and versions the real journal', async () => {
  const taskState = chatRuntimeTaskState({ goal: '保留目标', userText: '保存', calls: [] });
  const input = { messages: [{ role: 'system', content: '宿主权限' }, { role: 'user', content: '按需项目资料' }, { role: 'user', content: '保存' }],
    tools: [{ type: 'function', function: { name: 'read', parameters: {} } }], taskState, conversationId: 'c', runId: 'run', projectRevision: 'project-r9', maxTokens: 4_000, reservedOutputTokens: 1_000, reservedNativeTokens: 0 };
  const humanMessages = [{ message: input.messages[2], source: { id: 'human-message-1', revision: 'r1', kind: 'conversation-log' as const, trust: 'user' as const } }];
  const first = await composeChatRuntimeTurn({ ...input, humanMessages });
  expect(first.manifest.budget.reservedTokens).toBeGreaterThan(1_000);
  expect(first.manifest.sources.some(s => s.source.revision === 'project-r9')).toBe(true);
  const revision = first.manifest.sources.find(s => s.layer === 'task')!.source.revision;
  input.taskState.failures.push({ step: 'write', reason: '真实写入失败' });
  expect((await composeChatRuntimeTurn({ ...input, humanMessages })).manifest.sources.find(s => s.layer === 'task')!.source.revision).not.toBe(revision);
  await expect(composeChatRuntimeTurn({ ...input, humanMessages, maxTokens: 1_005 })).rejects.toMatchObject({ code: 'CONTEXT_INVALID' });
});

it('preserves a long real human request once and records trailing Native/project data as data', async () => {
  const original = { role: 'user', content: '真实要求'.repeat(6_000) };
  const observation = { role: 'user', content: 'Native observation: visible geometry and readback' };
  const source = { id: 'actual-human-id', revision: 'r7', kind: 'conversation-log' as const, trust: 'user' as const };
  const state = chatRuntimeTaskState({ goal: '用户设置的长期目标', userText: original.content, userMessageId: source.id, calls: [] });
  expect(JSON.stringify(state.goals)).not.toContain(original.content);
  const input = { messages: [{ role: 'system', content: '宿主权限' }, original, observation], humanMessages: [{ message: original, source }],
    tools: [], taskState: state, conversationId: 'c', runId: 'run', maxTokens: 128_000 };
  const composed = await composeChatRuntimeTurn(input);
  expect(composed.messages.filter(message => message.content === original.content)).toHaveLength(1);
  expect(composed.manifest.sources.find(entry => entry.entryId === 'runtime:latest-user')?.source).toEqual(source);
  expect(composed.manifest.sources.find(entry => entry.entryId === 'runtime-observation:0')?.source).toMatchObject({ kind: 'host-observation', trust: 'data' });
  expect(composed.messages[composed.messages.length - 1].content).toBe(observation.content);
  await expect(composeChatRuntimeTurn({ ...input, humanMessages: [] })).rejects.toThrow('original user message identity');
});

it('keeps grouped delivery candidates optional, scoped as data, and separate from the latest user', async () => {
  const message = { role: 'user', content: '地毯去掉' };
  const source = { id: 'user', revision: 'r1', kind: 'conversation-log' as const, trust: 'user' as const };
  const taskState = chatRuntimeTaskState({ goal: '', userText: message.content, calls: [] });
  const input = { messages: [message], humanMessages: [{ message, source }], taskState, tools: [], conversationId: 'c', runId: 'r' };
  const artifactCandidates = [{ messageId: 'last', files: [
    { name: 'scene.blend', path: 'D:/delivery/scene.blend' }, { name: 'render.png', path: 'D:/delivery/render.png' },
  ] }];
  const withHistory = await composeChatRuntimeTurn({ ...input, artifactCandidates });
  const entry = withHistory.manifest.sources.find(row => row.entryId === 'runtime:source-candidates')!;
  expect(entry).toMatchObject({ included: true, layer: 'project', source: { kind: 'host-observation', trust: 'data' } });
  expect(withHistory.messages[entry.messageIndexes[0]].content).toContain(JSON.stringify(artifactCandidates));
  expect(withHistory.messages.slice(-1)[0]).toEqual(message);
  const required = (await composeChatRuntimeTurn(input)).manifest.budget;
  // Pin the same host padding so only required rows fit. A smaller window
  // otherwise yields some of that padding to the conversation.
  const limited = await composeChatRuntimeTurn({ ...input, artifactCandidates, reservedNativeTokens: 8_000,
    maxTokens: required.estimatedTokens + required.reservedTokens });
  expect(limited.manifest.compression.omittedEntryIds).toContain('runtime:source-candidates');
  expect(limited.messages.slice(-1)[0]).toEqual(message);
});
