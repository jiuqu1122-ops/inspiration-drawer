import type { DshProductToolDefinition } from './dshProductRegistry';

const string = { type: 'string' } as const;
const integer = { type: 'integer' } as const;
const boolean = { type: 'boolean' } as const;
const strings = { type: 'array', items: string } as const;
const childName = { ...string, pattern: '^[a-z][a-z0-9-]{0,31}$' };
const childPrompt = { ...string, minLength: 1, maxLength: 32_768 };
const delegateProperties = { prompt: childPrompt, description: { ...string, minLength: 1, maxLength: 120 }, name: childName };
const definition = (name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []): DshProductToolDefinition =>
  ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } });

export const dshDelegationTools = [
  definition('subagent', 'Delegate a focused task to a fresh DSH child. Supply context and expected result. With workspace access it can inspect project text and return isolated draft files for your review. No commands or direct edits. Up to 5 wallet requests per task.',
    { ...delegateProperties, agent_preset: { type: 'string', enum: ['analysis', 'reviewer', 'planner', 'researcher', 'implementer'] } }, ['prompt', 'description']),
  definition('fork_subagent', 'Delegate with bounded conversation excerpts. With workspace access the child can inspect project text and propose drafts. It cannot run commands or change files. Up to 5 wallet requests per task.',
    delegateProperties, ['prompt', 'description']),
  definition('send_message', 'Continue an existing child from list_agents under the current workspace grant. Supply the exact child name and new task. Up to 5 wallet requests.',
    { agent: childName, message: childPrompt }, ['agent', 'message']),
  definition('delegate_team', 'Run 2–6 independent tasks concurrently, each with up to 5 wallet requests. Give each task context. With workspace access they inspect project text and return isolated drafts. A named parent may synthesize child reports. No cycles.',
    { tasks: { type: 'array', minItems: 2, maxItems: 6, items: { type: 'object', additionalProperties: false, required: ['name','prompt'],
      properties: { name: childName, prompt: { ...childPrompt, maxLength: 8000 }, parent: childName } } } }, ['tasks']),
  definition('list_agents', 'List the persisted DSH child agents in this Session, including their names and status.'),
  definition('interrupt_agent', 'Interrupt an existing DSH child.', { agent: childName }, ['agent']),
  definition('team_task_create', 'Create an unowned pending task on this turn’s DSH team board.',
    { subject: string, description: string, blocked_by: strings, write_scopes: strings }, ['subject', 'description']),
  definition('team_task_list', 'List the current DSH team board with readiness, task ownership, revision and blockers.',
    { status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] }, owner: string, unowned: boolean, ready: boolean, cursor: integer, limit: integer }),
  definition('team_task_get', 'Read the full DSH team task and its current revision.', { task_id: string }, ['task_id']),
  definition('team_task_update', 'Update a DSH team task using its current revision from team_task_get or team_task_list.',
    { task_id: string, expected_revision: integer,
      action: { type: 'string', enum: ['claim', 'release', 'edit', 'set_dependencies', 'complete', 'reopen', 'reassign', 'delete'] },
      subject: string, description: string, blocked_by: strings, write_scopes: strings, owner: string }, ['task_id', 'expected_revision', 'action']),
];

const names = new Set(dshDelegationTools.map(tool => tool.function.name));
export const isDshDelegationTool = (name: string) => names.has(name);
export const dshDelegationUsesWallet = (name: string) => ['subagent', 'fork_subagent', 'send_message', 'delegate_team'].includes(name);
export const dshLocalToolGrant = Object.freeze({ dshLocalGrant: true });
export const isDshLocalToolGrant = (output: unknown) => output !== null && typeof output === 'object'
  && Object.keys(output).length === 1 && 'dshLocalGrant' in output && output.dshLocalGrant === true;

export function validateDshDelegationArguments(name: string, args: Record<string, unknown>) {
  if (name === 'delegate_team') {
    const tasks = args.tasks;
    if (!Array.isArray(tasks) || tasks.length < 2 || tasks.length > 6 || Object.keys(args).length !== 1
      || tasks.some(task => !task || typeof task.name !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(task.name)
        || typeof task.prompt !== 'string' || !task.prompt.trim() || new TextEncoder().encode(task.prompt).length > 8000
        || Object.keys(task).some(key => !['name', 'prompt', 'parent'].includes(key)))
      || new Set(tasks.map(task => task.name)).size !== tasks.length) {
      throw new Error('团队需要 2–6 个唯一命名的任务。');
    }
    const byName = new Map(tasks.map(task => [task.name, task]));
    for (const task of tasks) {
      const visited = new Set([task.name]);
      let parent = task.parent;
      while (parent !== undefined) {
        if (!byName.has(parent) || visited.has(parent)) throw new Error('团队任务存在未知上级或循环关系。');
        visited.add(parent);
        parent = byName.get(parent).parent;
      }
    }
    return;
  }
  const tool = dshDelegationTools.find(entry => entry.function.name === name);
  if (!tool) throw new Error('本轮没有提供这个智能体工具。');
  const { properties, required } = tool.function.parameters as { properties: Record<string, { type: string; enum?: string[]; pattern?: string }>; required: string[] };
  if (required.some(key => args[key] === undefined) || Object.entries(args).some(([key, value]) => {
    const field = Object.prototype.hasOwnProperty.call(properties, key) ? properties[key] : undefined;
    if (!field) return true;
    if (field.type === 'array') return !Array.isArray(value) || value.length > 32 || value.some(item => typeof item !== 'string' || item.length > 512);
    if (field.type === 'integer') return !Number.isSafeInteger(value) || Number(value) < 0;
    if (field.type === 'string') return typeof value !== 'string' || !value.trim() || value.length > 32_768
      || Boolean(field.enum && !field.enum.includes(value)) || Boolean(field.pattern && !new RegExp(field.pattern).test(value));
    return typeof value !== field.type;
  })) throw new Error('智能体工具参数无效。');
  const task = name === 'send_message' ? args.message : args.prompt;
  if (typeof task === 'string' && new TextEncoder().encode(task).byteLength > 32_768) throw new Error('委派内容超过 32 KiB，请缩短。');
}
