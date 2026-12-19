import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { createChatSkill, getSelectedChatSkill, loadSelectableChatSkills, saveChatSkill, selectChatSkill } from '../skills/chatSkills';
import { getSelectedDshSkill } from '../skills/dshSelectedSkill';
import { chooseSkillMention, readComposerTrigger, removeComposerTrigger, skillMentions, type MentionCatalog } from './chatComposerMenu';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const native = { name: '材质分析', provider: 'filesystem', description: '分辨材质' };
const catalog: MentionCatalog = { tool: undefined, complete: true, skills: [{ ...native, name: '模型专用' }], userSkills: [native], projectRevision: 'project' };
beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value), removeItem: (key: string) => data.delete(key) });
  vi.mocked(invoke).mockReset();
});
afterEach(() => vi.unstubAllGlobals());

it('consumes only the active token before the caret, preserving other references, paths, emails and line breaks', () => {
  const value = '已有 @引用\n前 @材质 后';
  const trigger = readComposerTrigger(value, value.indexOf(' 后'))!;
  expect(trigger).toMatchObject({ kind: 'mention', query: '材质' });
  expect(removeComposerTrigger(value, trigger)).toBe('已有 @引用\n前  后');
  for (const draft of ['a@test', 'D:/compact', 'https://site/model', '3/4']) expect(readComposerTrigger(draft)).toBeUndefined();
  expect(readComposerTrigger('内容 ／模型')).toMatchObject({ kind: 'command', query: '模型' });
});

it('includes only enabled user-invocable skills and keeps project copies scoped to Canvas', () => {
  const skill = createChatSkill('用户智能体', '', '直接回复', []);
  const rows = [skill, { ...skill, id: 'disabled', disabled: true }, { ...skill, id: 'disabled-package',
    github: { enabled: false, version: '1', repository: 'x/y', directory: '.' } },
    { ...skill, id: 'project', sourceFile: 'project:SKILL.md', name: '画布项目' }];
  expect(skillMentions(rows, false, catalog).map(x => x.name)).toEqual(['用户智能体', '材质分析']);
  expect(skillMentions(rows, true, catalog).map(x => x.name)).toEqual(['用户智能体', '画布项目', '材质分析']);
});

it.each([false, true])('selects the built-in Rhino skill via @ without a DSH project (canvas %s)', async canvas => {
  const item = skillMentions(loadSelectableChatSkills(), canvas, undefined).find(row => row.label === '内置')!;
  expect(await chooseSkillMention('chat', item, () => true)).toBe(true);
  expect(getSelectedChatSkill('chat')).toMatchObject({ source: 'builtin', name: 'Rhino 产品建模与验收' });
  expect(getSelectedDshSkill('chat')).toBeUndefined();
  expect(invoke).not.toHaveBeenCalled();
});

it.each([false, true])('selects the built-in DROWM knowledge assistant only via @ (canvas %s)', async canvas => {
  const item = skillMentions(loadSelectableChatSkills(), canvas, undefined)
    .find(row => row.label === '内置' && row.name.startsWith('DROWM'))!;
  expect(getSelectedChatSkill('chat')).toBeUndefined();
  expect(await chooseSkillMention('chat', item, () => true)).toBe(true);
  expect(getSelectedChatSkill('chat')).toMatchObject({
    source: 'builtin', name: 'DROWM 产品设计提示词助手', instructions: expect.stringContaining('知识库使用'),
    knowledgeFiles: [{ id: '8447d5123ccc284f9e6ffba1be649474', name: '43套产品设计提示词库(1).md' }],
  });
  expect(getSelectedChatSkill('other')).toBeUndefined();
  expect(invoke).not.toHaveBeenCalled();
});

it('validates DSH selection with the original project and never replaces an agent on a stale reply', async () => {
  const local = createChatSkill('产品设计', '', '设计', []);
  saveChatSkill(local); selectChatSkill('chat', local.id);
  const [agent, dsh] = skillMentions([local], false, catalog);
  vi.mocked(invoke).mockResolvedValue({ ...native, content: 'test' });
  const active = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  expect(await chooseSkillMention('chat', dsh, active)).toBe(false);
  expect(getSelectedChatSkill('chat')).toEqual(local);
  expect(getSelectedDshSkill('chat')).toBeUndefined();
  expect(await chooseSkillMention('chat', dsh, () => true)).toBe(true);
  expect(invoke).toHaveBeenCalledWith('desktop_harness_capability', { conversationId: 'chat',
    request: { operation: 'project_skill_select', name: native.name, provider: native.provider, projectRevision: 'project' } });
  expect(getSelectedDshSkill('chat')).toEqual({ ...native, projectRevision: 'project' });
  expect(getSelectedChatSkill('chat')).toBeUndefined();
  expect(await chooseSkillMention('chat', agent, () => true)).toBe(true);
  expect(getSelectedDshSkill('chat')).toBeUndefined();
  expect(getSelectedChatSkill('chat')).toEqual(local);
});
