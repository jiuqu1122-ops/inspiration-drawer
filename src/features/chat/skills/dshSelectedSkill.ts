import { CHAT_SKILLS_CHANGED_EVENT } from './chatSkills';
import type { ChatSkill } from './chatSkills';
import { selectDshProjectSkill } from '../tools/dshWorkspaceTools';

type SelectedDshSkill = { name: string; provider: string; description: string; projectRevision: string };
const key = (conversationId: string) => `drawer_selected_dsh_skill_v1:${conversationId}`;

export function getSelectedDshSkill(conversationId: string): SelectedDshSkill | undefined {
  if (!conversationId) return;
  try {
    const value = JSON.parse(localStorage.getItem(key(conversationId)) || 'null') as SelectedDshSkill | null;
    if (value && [value.name, value.provider, value.description, value.projectRevision].every(item => typeof item === 'string')) return value;
  } catch { /* Invalid local preferences fall back to the ordinary Skill catalog. */ }
}

export function selectDshSkill(conversationId: string, skill?: SelectedDshSkill) {
  if (!conversationId) return;
  if (skill) localStorage.setItem(key(conversationId), JSON.stringify(skill));
  else localStorage.removeItem(key(conversationId));
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHAT_SKILLS_CHANGED_EVENT));
}

export async function resolveSelectedDshSkill(conversationId: string): Promise<ChatSkill | undefined> {
  const selected = getSelectedDshSkill(conversationId);
  if (!selected) return;
  const loaded = await selectDshProjectSkill(conversationId, selected.projectRevision, selected.name, selected.provider);
  return {
    id: `dsh-skill:${loaded.provider}:${loaded.name}`, name: loaded.name, description: selected.description,
    instructions: loaded.content, source: 'imported', sourceFile: 'project:SKILL.md', triggers: [], updatedAt: 0, conversionNotes: [],
  };
}
