export const goalProgressTool = {
  type: 'function' as const,
  function: {
    name: 'goal_progress',
    description: 'Report the state of this goal round after checking real results. Use continue only with a concrete next action you can perform without user input. Use blocked when a prerequisite needs human input or a tool is unavailable. Use completed only after the goal is verifiably achieved. Report once per round.',
    parameters: { type: 'object', additionalProperties: false, required: ['state','detail'], properties: {
      state: { type: 'string', enum: ['continue','completed','blocked'] },
      detail: { type: 'string', minLength: 1, maxLength: 1000 },
    } },
  },
};
export const goalPrompt = '按会话目标自动推进';
