import { invoke } from '@tauri-apps/api/core';
import { autoMatchChatSkill, getCanvasInstalledChatSkills, getSelectedChatSkill, isChatAutoMatchEnabled, loadChatSkills, type ChatSkill } from './chatSkills';
import { hydrateGithubSkill } from './githubSkillClient';
import { hydrateProductDesignSopSkill } from './productDesignSop';
import { resolveSelectedDshSkill } from './dshSelectedSkill';

type TurnSkillOptions = {
  conversationId: string;
  canvasId?: string;
  allowGithub: boolean;
  useDshBridge?: boolean;
  automaticMessage?: string;
  signal?: AbortSignal;
};

type BridgeReceipt = { name: string; provider: string; content: string };

async function bridgeSkill(conversationId: string, skill: ChatSkill, number: number, signal?: AbortSignal) {
  const name = `drawer-selected-${number}`;
  const description = (skill.description.trim() || skill.name).replace(/\s+/gu, ' ').slice(0, 120);
  const result = await invoke<{ skills: BridgeReceipt[] }>('desktop_harness_capability', {
    conversationId, request: { operation: 'skill_bridge_select', skills: [{ name, description, content: skill.instructions }] },
  }).catch(() => undefined);
  signal?.throwIfAborted();
  // Older local hosts can still use the same already approved Skill body.
  const loaded = result?.skills?.[0];
  return loaded?.name === name && loaded.provider === 'drawer-product' && loaded.content === skill.instructions
    ? { ...skill, instructions: loaded.content }
    : skill;
}

export async function resolveChatTurnSkills({ conversationId, canvasId, allowGithub, useDshBridge, automaticMessage, signal }: TurnSkillOptions) {
  signal?.throwIfAborted();
  const selected = getSelectedChatSkill(conversationId);
  const native = !selected && useDshBridge ? await resolveSelectedDshSkill(conversationId) : undefined;
  signal?.throwIfAborted();
  if (native) return [native];
  const skills = selected ? [selected] : canvasId ? getCanvasInstalledChatSkills(canvasId) : [];
  if (!skills.length && automaticMessage && isChatAutoMatchEnabled()) {
    const automatic = autoMatchChatSkill(automaticMessage, loadChatSkills());
    if (automatic) skills.push(automatic);
  }
  const available = skills.filter(skill => allowGithub || skill.source !== 'github');
  return Promise.all(available.map(async (skill, index) => {
    const loaded = skill.source === 'builtin' ? await hydrateProductDesignSopSkill(skill) : await hydrateGithubSkill(skill, signal);
    signal?.throwIfAborted();
    if (!useDshBridge || loaded.source === 'builtin' || loaded.sourceFile === 'project:SKILL.md') return loaded;
    return bridgeSkill(conversationId, loaded, index + 1, signal);
  }));
}
