import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../model/chatTypes';
import { routeChatToolCall } from '../tools/chatToolRouter';
import { createInspirationChatToolExecutor } from '../tools/inspirationChatToolExecutor';
import {
  clearChatSkillSelections, createChatSkill, getCanvasInstalledChatSkill, getCanvasInstalledChatSkills,
  getSelectedChatSkill, removeChatSkill, saveChatSkill, selectChatSkill, setCanvasInstalledChatSkill, setGithubChatSkills,
} from './chatSkills';
import { resolveChatTurnSkills } from './dshTurnSkills';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const selectionKey = 'drawer_chat_skill_selection_v1';
const values = new Map<string, string>();
const version = 'c'.repeat(40);

beforeEach(() => {
  values.clear();
  invoke.mockReset();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  });
});

afterEach(() => {
  setGithubChatSkills([]);
  vi.unstubAllGlobals();
});

function localSkill(name: string, instructions: string) {
  const skill = createChatSkill(name, '', instructions, []);
  saveChatSkill(skill);
  return skill;
}

it('migrates the former single canvas attachment, appends uniquely, and leaves conversation selection independent', () => {
  const original = localSkill('原技能', 'Original instructions.');
  const second = localSkill('第二个技能', 'Second instructions.');
  values.set(selectionKey, JSON.stringify({ 'canvas-skill:canvas-a': original.id, 'chat-a': second.id }));
  expect(getCanvasInstalledChatSkills('canvas-a')).toEqual([original]);
  setCanvasInstalledChatSkill('canvas-a', second.id);
  setCanvasInstalledChatSkill('canvas-a', original.id);
  expect(getCanvasInstalledChatSkills('canvas-a')).toEqual([original, second]);
  expect(getCanvasInstalledChatSkill('canvas-a')).toEqual(second);
  expect(getSelectedChatSkill('chat-a')).toEqual(second);
  expect(getCanvasInstalledChatSkills('canvas-b')).toEqual([]);
  removeChatSkill(original.id);
  expect(getCanvasInstalledChatSkills('canvas-a')).toEqual([second]);
  clearChatSkillSelections(second.id);
  expect(getCanvasInstalledChatSkills('canvas-a')).toEqual([]);
  expect(getSelectedChatSkill('chat-a')).toBeUndefined();
});

it('resolves all canvas Skills, pinning the installed GitHub version before bridging its instructions', async () => {
  const created = localSkill('设计检查', 'Review the constraints.');
  const project = { ...localSkill('已批准项目 Skill', 'Read the fixture.'), sourceFile: 'project:SKILL.md' };
  saveChatSkill(project);
  const github = {
    ...createChatSkill('Project reference', 'Versioned fixture', 'Unused draft.', []),
    source: 'github' as const, instructions: '',
    github: { version, repository: 'fixture/repo', directory: 'skills/fixture', enabled: true },
  };
  setGithubChatSkills([github]);
  [created, project, github].forEach(skill => setCanvasInstalledChatSkill('canvas-a', skill.id));
  invoke.mockImplementation(async (command, payload) => {
    if (command === 'github_skills_request') {
      expect(payload.request).toMatchObject({ operation: 'read', skill_id: github.id, version, path: 'SKILL.md' });
      return { content: 'Pinned GitHub instructions.', nextOffset: null };
    }
    expect(payload).toMatchObject({ conversationId: 'canvas-chat', request: { operation: 'skill_bridge_select' } });
    return { skills: payload.request.skills.map((item: { name: string; content: string }) => ({
      name: item.name, content: item.content, provider: 'drawer-product',
    })) };
  });
  const options = { conversationId: 'canvas-chat', canvasId: 'canvas-a', allowGithub: true, useDshBridge: true };
  const result = await resolveChatTurnSkills(options);
  expect(result).toEqual([created, project, { ...github, instructions: 'Pinned GitHub instructions.' }]);
  expect(invoke.mock.calls.map(([, payload]) => payload.request.operation).sort()).toEqual(['read', 'skill_bridge_select', 'skill_bridge_select']);

  invoke.mockClear();
  selectChatSkill(options.conversationId, created.id);
  expect(await resolveChatTurnSkills(options)).toEqual([created]);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(await resolveChatTurnSkills({ ...options, conversationId: 'standalone', canvasId: undefined })).toEqual([]);
});

it('preserves selected local instructions with an older host and observes cancellation', async () => {
  const created = localSkill('技能', 'Use this method.');
  selectChatSkill('standalone', created.id);
  invoke.mockRejectedValue(new Error('Operation unavailable'));
  const options = { conversationId: 'standalone', allowGithub: true, useDshBridge: true };
  expect(await resolveChatTurnSkills(options)).toEqual([created]);
  const signal = AbortSignal.abort(new Error('Cancelled'));
  await expect(resolveChatTurnSkills({ ...options, signal })).rejects.toThrow('Cancelled');
});

it('links a saved Chat agent to the selected canvas chat only after confirmation', async () => {
  const canvasId = 'design-board';
  const executeExistingTool = vi.fn();
  const executor = createInspirationChatToolExecutor({
    executeExistingTool, createFile: vi.fn(), generateMedia: vi.fn(), searchWeb: vi.fn(),
    getActiveCanvasId: () => canvasId, listWorkflowDescriptors: () => [],
  });
  const context = { executionSource: 'desktop' as const, productProfile: 'chat' as const,
    conversationId: 'main-chat', messageId: 'save-agent', canvasId, recentMessages: [],
    userText: '创建一个设计校对智能体，并关联到画布聊天。' };
  const args = { name: '设计校对', description: '检查设计约束', triggers: ['校对'], instructions: 'Output a list of unmet constraints.' };
  const base = { context, executor, workspacePermission: 'full' as const };
  const { result } = await routeChatToolCall({ ...base, name: 'create_agent', args });
  const { installationId } = result as { installationId: string };
  const link = { ...base, name: 'canvas_install_skill', args: { skillId: installationId } };
  await expect(routeChatToolCall(link)).resolves.toMatchObject({ requiresApproval: true });
  expect(getCanvasInstalledChatSkills(canvasId)).toEqual([]);
  await expect(routeChatToolCall({ ...link, approved: true })).resolves.toMatchObject({ result: { installed: true, canvasId, skillId: installationId } });

  const nextChat = { conversationId: 'canvas-chat', canvasId, allowGithub: false };
  expect(await resolveChatTurnSkills(nextChat)).toMatchObject([{ id: installationId, instructions: expect.stringContaining(args.instructions) }]);
  expect(await resolveChatTurnSkills({ ...nextChat, canvasId: 'other-canvas' })).toEqual([]);
  expect(executeExistingTool).not.toHaveBeenCalled();
});

it('carries two approved native Skill receipts into a new chat on the bound canvas', async () => {
  let activeCanvas = 'attached-canvas';
  const execute = createInspirationChatToolExecutor({
    executeExistingTool: vi.fn(), createFile: vi.fn(), generateMedia: vi.fn(), searchWeb: vi.fn(),
    getActiveCanvasId: () => activeCanvas, listWorkflowDescriptors: () => [],
  });
  const conversationId = 'main-chat';
  const receipts = [
    { id: 'first', name: 'source-review', content: 'Review sources.' },
    { id: 'second', name: 'design-review', content: 'Review the design.' },
  ];
  const message: ChatMessage = {
    id: 'skill-message', conversationId, role: 'assistant', content: '', status: 'completed', createdAt: 0, attachments: [],
    toolCalls: receipts.map(({ id, name, content }) => ({
      id, messageId: 'skill-message', toolName: 'skill', status: 'completed', createdAt: 0,
      argumentsJson: JSON.stringify({ name }), resultJson: JSON.stringify({
        name, content, provider: 'filesystem', source: 'project-skill', installationId: `project:${id}`,
      }),
    })),
  };
  const context = {
    userText: 'Attach the two Skills to my canvas.', canvasId: activeCanvas, conversationId,
    messageId: 'install-message', executionSource: 'desktop' as const, recentMessages: [message],
  };
  for (const { id } of receipts) {
    const request = { name: 'canvas_install_skill', args: { skillId: `project:${id}` }, context,
      executor: execute, workspacePermission: 'full' as const, approvalMode: 'auto' as const };
    await expect(routeChatToolCall(request)).resolves.toMatchObject({ requiresApproval: true });
    expect(getCanvasInstalledChatSkills(activeCanvas).some(skill => skill.id === `project:${id}`)).toBe(false);
    await expect(routeChatToolCall({ ...request, approved: true })).resolves.toMatchObject({ result: { installed: true } });
  }
  const options = { conversationId: 'fresh-canvas-chat', canvasId: activeCanvas, allowGithub: false, useDshBridge: true };
  expect((await resolveChatTurnSkills(options)).map(skill => [skill.name, skill.instructions])).toEqual(receipts.map(item => [item.name, item.content]));
  activeCanvas = 'unrelated-canvas';
  expect(await resolveChatTurnSkills({ ...options, canvasId: activeCanvas })).toEqual([]);
  expect(await resolveChatTurnSkills({ ...options, canvasId: undefined })).toEqual([]);
  expect(invoke).not.toHaveBeenCalled();
});
