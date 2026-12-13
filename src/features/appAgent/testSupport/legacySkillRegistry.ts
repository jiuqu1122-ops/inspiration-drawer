// Fixtures for pre-DSH workflow compatibility tests only.
import type { AppAgentSkill, SkillMatchInput } from '../skills/types';
import { appNavigationSkill } from '../skills/appNavigationSkill';
import { drawerControlSkill } from '../skills/drawerControlSkill';
import { canvasControlSkill } from '../skills/canvasControlSkill';
import { creativeProductDesignSkill } from '../skills/creativeProductDesignSkill';
import { ecommerceDetailPageSkill } from '../skills/ecommerceDetailPageSkill';
import { mediaToolSkill } from '../skills/mediaToolSkill';
import { workflowBuilderSkill } from '../skills/workflowBuilderSkill';
import { calendarControlSkill } from '../skills/calendarControlSkill';
import { serverRuntimeSkill } from '../skills/serverRuntimeSkill';

export const APP_AGENT_SKILLS: AppAgentSkill[] = [
  appNavigationSkill,
  drawerControlSkill,
  canvasControlSkill,
  ecommerceDetailPageSkill,
  creativeProductDesignSkill,
  mediaToolSkill,
  workflowBuilderSkill,
  calendarControlSkill,
  serverRuntimeSkill,
];

export function selectAppAgentSkills(input: SkillMatchInput) {
  return APP_AGENT_SKILLS
    .map(skill => ({
      skill,
      match: skill.match(input),
    }))
    .filter(entry => entry.match.matched)
    .sort((a, b) => b.match.score - a.match.score);
}
