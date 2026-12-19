import { enabledSkill, loadSelectableChatSkills, selectChatSkill, type ChatSkill } from '../skills/chatSkills';
import { selectDshSkill } from '../skills/dshSelectedSkill';
import { selectDshProjectSkill, type discoverDshProjectSkill } from '../tools/dshWorkspaceTools';

export type MentionCatalog = Awaited<ReturnType<typeof discoverDshProjectSkill>>;
type Summary = Pick<ChatSkill, 'name' | 'description' | 'guide'>;
export type SkillMention = Summary & (
  | { kind: 'local'; id: string; label: string }
  | { kind: 'dsh'; provider: string; projectRevision: string; label: string }
);

// The user-facing DSH catalog is narrower than the list of model-callable tools.
export function skillMentions(skills: ChatSkill[], canvas: boolean, native: MentionCatalog): SkillMention[] {
  return [
    ...skills.filter(skill => enabledSkill(skill) && (canvas || skill.sourceFile !== 'project:SKILL.md'))
      .map(({ id, name, description, source, guide }) => ({
        kind: 'local' as const, id, name, description, guide: source === 'builtin' ? guide : undefined,
        label: source === 'builtin' ? '内置' : source === 'github' ? 'GitHub' : '智能体',
      })),
    ...(native ? native.userSkills.map(({ name, description, provider }) => ({
      kind: 'dsh' as const, name, description, provider, label: 'DSH', projectRevision: native.projectRevision,
    })) : []),
  ];
}

export async function chooseSkillMention(id: string, item: SkillMention, current: () => boolean) {
  if (!id || !current()) return false;
  if (item.kind === 'dsh') {
    const { projectRevision, name, provider, description } = item;
    await selectDshProjectSkill(id, projectRevision, name, provider);
    if (!current()) return false;
    selectChatSkill(id, null);
    selectDshSkill(id, { projectRevision, name, provider, description });
  } else {
    if (!loadSelectableChatSkills().some(skill => skill.id === item.id && enabledSkill(skill))) throw new Error('这个智能体已停用或移除。');
    selectDshSkill(id);
    selectChatSkill(id, item.id);
  }
  return true;
}

// Only consume the token immediately before the caret. Preserve drafts, paths and email addresses.
export function readComposerTrigger(value: string, caret = value.length) {
  const fragment = value.slice(0, caret);
  const match = /(?:^|[\s，。：、(（！？\p{Script=Han}])([@＠/／])([^\s@＠/／\\]{0,100})$/u.exec(fragment);
  if (!match) return;
  const [, symbol, query] = match;
  const kind = /[@＠]/.test(symbol) ? 'mention' : 'command';
  if (kind === 'command' && !/^[\p{L}-]*$/u.test(query)) return;
  return { kind, query, start: caret - query.length - 1, end: caret } as const;
}

export function removeComposerTrigger(value: string, trigger: { start: number; end: number }) {
  return value.slice(0, trigger.start) + value.slice(trigger.end);
}
