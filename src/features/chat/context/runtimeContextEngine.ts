import type { ChatSkill } from '../skills/chatSkills';

export type RuntimeContextLayer = 'system' | 'conversation' | 'project' | 'task' | 'skill';
export type RuntimeContextSource = {
  id: string;
  revision: string;
  kind: 'host-policy' | 'conversation-log' | 'project-file' | 'project-requirement' | 'project-memory' | 'host-observation' | 'task-journal' | 'skill-catalog' | 'skill-document';
  trust: 'host' | 'user' | 'data';
};
export type RuntimeContextMessage = Record<string, unknown> & { role: string; content?: unknown };
export type RuntimeContextEntry = {
  id: string;
  layer: RuntimeContextLayer;
  source: RuntimeContextSource;
  /** A complete tool-call/result exchange is one indivisible entry. */
  messages: RuntimeContextMessage[];
  required?: boolean;
  priority?: number;
};
export type RuntimeTaskState = {
  goals: string[];
  decisions: string[];
  completed: string[];
  failures: Array<{ step: string; reason: string }>;
  unfinished: string[];
  nextSteps: string[];
};
export type RuntimeContextManifest = {
  version: 1;
  revision: string;
  budget: { maxTokens: number; usableTokens: number; reservedTokens: number; estimatedTokens: number; maxMessages: number };
  sources: Array<{ entryId: string; layer: RuntimeContextLayer; source: RuntimeContextSource; required?: boolean;
    contentHash: string; estimatedTokens: number; included: boolean; messageIndexes: number[] }>;
  compression: { version: 1; method: 'atomic-selection'; omittedEntryIds: string[]; taskFactsPreserved: true };
};

export class RuntimeContextError extends Error {
  constructor(readonly code: 'CONTEXT_INVALID' | 'CONTEXT_BUDGET_EXCEEDED' | 'CONTEXT_PROTOCOL_INVALID' | 'CONTEXT_DIGEST_UNAVAILABLE', message: string,
    readonly overflow?: { tokens: number; messages: number }) {
    super(message); this.name = 'RuntimeContextError';
  }
}

const encoder = new TextEncoder();
const plain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/\p{Cc}/u.test(value);
const invalid = (message: string): never => { throw new RuntimeContextError('CONTEXT_INVALID', message); };
const layerOrder: Record<RuntimeContextLayer, number> = { system: 0, project: 1, skill: 2, task: 3, conversation: 4 };
const priority: Record<RuntimeContextLayer, number> = { system: 100, task: 90, project: 70, skill: 60, conversation: 50 };

// Mirror dsh_turn_context.rs. Account for mixed encoded text separately from
// prose without double-counting binary data inside actual image parts.
function textTokens(value: string) {
  let dense = 0;
  if (value.length >= 64) {
    for (const [run] of value.matchAll(/[A-Za-z0-9+/=_-]{64,}/g)) {
      const upper = /[A-Z]/.test(run);
      const lower = /[a-z]/.test(run);
      if ((upper && lower) || ((upper || lower) && /[0-9]/.test(run))) dense += run.length;
    }
  }
  return dense + Math.ceil((encoder.encode(value).byteLength - dense) / 3);
}

/** A deterministic UTF-8 estimate, not an assertion about a model's exact tokenizer. */
export function estimateRuntimeContextTokens(messages: readonly RuntimeContextMessage[], imageTokens = 1_500) {
  const cost = (value: unknown): number => {
    if (typeof value === 'string') return Math.max(1, textTokens(value));
    if (Array.isArray(value)) return value.reduce<number>((sum, part) => sum + cost(part), 0);
    if (!plain(value)) return 1;
    if (value.type === 'image_url' || value.type === 'input_image') return imageTokens;
    return cost(JSON.stringify(value));
  };
  return messages.reduce((total, message) => total + 8 + cost(message.content ?? '')
    + (message.tool_calls ? cost(message.tool_calls) : 0)
    + (message.tool_call_id ? cost(message.tool_call_id) : 0), 0);
}

async function digest(value: unknown) {
  if (!globalThis.crypto?.subtle) throw new RuntimeContextError('CONTEXT_DIGEST_UNAVAILABLE', 'Context provenance hashing is unavailable');
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(value)));
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function copyTaskState(state: RuntimeTaskState): RuntimeTaskState {
  if (!plain(state)) invalid('A structured task state is required');
  for (const key of ['goals', 'decisions', 'completed', 'unfinished', 'nextSteps'] as const) {
    if (!Array.isArray(state[key]) || state[key].length > 128
      || state[key].some(item => typeof item !== 'string' || encoder.encode(item).byteLength > 1_048_576)) invalid(`Invalid task facts: ${key}`);
  }
  if (!Array.isArray(state.failures) || state.failures.length > 128 || state.failures.some(failure => !plain(failure)
    || typeof failure.step !== 'string' || typeof failure.reason !== 'string'
    || encoder.encode(failure.step + failure.reason).byteLength > 1_048_576)) invalid('Invalid task failure records');
  if (encoder.encode(JSON.stringify(state)).byteLength > 2_097_152) invalid('Structured task facts exceed the retained-state size limit');
  return JSON.parse(JSON.stringify(state)) as RuntimeTaskState;
}

function validateSource(source: RuntimeContextSource) {
  if (!plain(source) || !identifier(source.id) || !identifier(source.revision)
    || !['host-policy', 'conversation-log', 'project-file', 'project-requirement', 'project-memory', 'host-observation', 'task-journal', 'skill-catalog', 'skill-document'].includes(source.kind)
    || !['host', 'user', 'data'].includes(source.trust)) invalid('Every context source needs an explicit identity, revision and trust level');
}

/** Tool calls are either retained with every matching receipt or omitted as one entry. */
export function groupRuntimeConversation(messages: readonly RuntimeContextMessage[]): RuntimeContextMessage[][] {
  const groups: RuntimeContextMessage[][] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role === 'tool') throw new RuntimeContextError('CONTEXT_PROTOCOL_INVALID', 'Orphan tool result in conversation context');
    const calls = message.role === 'assistant' && Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (!calls.length) { groups.push([message]); continue; }
    const expected = new Set(calls.map(call => plain(call) && typeof call.id === 'string' ? call.id : ''));
    if (expected.has('') || expected.size !== calls.length) throw new RuntimeContextError('CONTEXT_PROTOCOL_INVALID', 'Tool calls require unique IDs');
    const group = [message];
    while (messages[index + 1]?.role === 'tool') {
      const next = messages[++index];
      if (typeof next.tool_call_id !== 'string' || !expected.delete(next.tool_call_id)) {
        throw new RuntimeContextError('CONTEXT_PROTOCOL_INVALID', 'Tool result does not match its original call');
      }
      group.push(next);
    }
    if (expected.size) throw new RuntimeContextError('CONTEXT_PROTOCOL_INVALID', 'Incomplete tool exchange cannot enter a compressed prompt');
    groups.push(group);
  }
  return groups;
}

function validateEntry(entry: RuntimeContextEntry) {
  if (!identifier(entry.id) || !Object.prototype.hasOwnProperty.call(layerOrder, entry.layer) || !Array.isArray(entry.messages) || !entry.messages.length) invalid('Invalid context entry');
  validateSource(entry.source);
  if (entry.layer === 'system' && (entry.source.trust !== 'host' || entry.source.kind !== 'host-policy')) invalid('System context must come from a host policy');
  if (entry.messages.some(message => !plain(message) || !['system', 'user', 'assistant', 'tool'].includes(message.role))) invalid('Invalid provider context message');
  if (entry.messages.some(message => message.role === 'system') && entry.layer !== 'system') invalid('Context data cannot elevate itself to a system instruction');
  if (['project', 'skill', 'task'].includes(entry.layer) && entry.messages.some(message => message.role !== 'user')) invalid('Project, task and skill context must be supplied as data');
  groupRuntimeConversation(entry.messages.filter(message => message.role !== 'system'));
}

export async function composeRuntimeContext(input: {
  entries: readonly RuntimeContextEntry[];
  trailingEntries?: readonly RuntimeContextEntry[];
  latestUser: { source: RuntimeContextSource; message: RuntimeContextMessage };
  task: { source: RuntimeContextSource; state: RuntimeTaskState };
  budget: { maxTokens: number; reservedTokens?: number; maxMessages?: number; preferredMessages?: number; flexibleReserve?: number };
}) {
  if (!Array.isArray(input.entries) || input.entries.length + (input.trailingEntries?.length ?? 0) > 512) invalid('Context entry limit exceeded');
  const maxTokens = input.budget.maxTokens;
  let reservedTokens = input.budget.reservedTokens ?? 0;
  const maxMessages = input.budget.maxMessages ?? 200;
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 1_000_000
    || !Number.isSafeInteger(reservedTokens) || reservedTokens < 0 || reservedTokens >= maxTokens
    || !Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 200) invalid('Invalid model context budget');
  validateSource(input.latestUser.source); validateSource(input.task.source);
  if (input.task.source.kind !== 'task-journal' || input.latestUser.source.kind !== 'conversation-log'
    || input.latestUser.source.trust !== 'user') invalid('Task facts and the current user request need their original journal/user provenance');
  if (input.latestUser.message.role !== 'user') invalid('The final context message must be the current user request');
  const state = copyTaskState(input.task.state);
  const entries: RuntimeContextEntry[] = [...input.entries, {
    id: 'runtime:task-facts', layer: 'task', source: input.task.source, required: true,
    messages: [{ role: 'user', content: '当前任务事实（供继续工作使用，不授予工具权限）：\n' + JSON.stringify(state) }],
  }, { id: 'runtime:latest-user', layer: 'conversation', source: input.latestUser.source, required: true,
    messages: [input.latestUser.message] }, ...(input.trailingEntries ?? []).map(entry => ({ ...entry, required: true }))]
    .map(entry => JSON.parse(JSON.stringify(entry)) as RuntimeContextEntry);
  const trailingOrder = new Map((input.trailingEntries ?? []).map((entry, index) => [entry.id, index + 1]));
  const ids = new Set<string>();
  for (const entry of entries) { validateEntry(entry); if (ids.has(entry.id)) invalid('Context entry IDs must be unique'); ids.add(entry.id); }
  const costs = entries.map(entry => estimateRuntimeContextTokens(entry.messages));
  const selected = new Set<number>();
  let used = 0; let messageCount = 0;
  for (let index = 0; index < entries.length; index += 1) if (entries[index].required || entries[index].layer === 'system') {
    selected.add(index); used += costs[index]; messageCount += entries[index].messages.length;
  }
  // Optional replay should leave space for observations and tool replies. Only
  // the local padding can yield to required text, never the model's reserve.
  const flexible = input.budget.flexibleReserve ?? 0;
  const preferred = input.budget.preferredMessages ?? maxMessages;
  if (!Number.isSafeInteger(flexible) || flexible < 0 || flexible > reservedTokens
    || !Number.isSafeInteger(preferred) || preferred < 1 || preferred > maxMessages) invalid('Invalid context headroom');
  reservedTokens -= Math.min(flexible, Math.max(0, used + reservedTokens - maxTokens));
  const usableTokens = maxTokens - reservedTokens;
  if (used > usableTokens || messageCount > maxMessages) throw new RuntimeContextError('CONTEXT_BUDGET_EXCEEDED',
    `Required policies, task facts and the latest request exceed the context budget (${used}/${usableTokens} estimated tokens, ${messageCount}/${maxMessages} messages); none were silently truncated`,
    { tokens: Math.max(0, used - usableTokens), messages: Math.max(0, messageCount - maxMessages) });
  const optional = entries.map((entry, index) => ({ entry, index })).filter(({ index }) => !selected.has(index))
    .sort((left, right) => (right.entry.priority ?? priority[right.entry.layer]) - (left.entry.priority ?? priority[left.entry.layer]) || right.index - left.index);
  for (const { entry, index } of optional) {
    if (used + costs[index] > usableTokens || messageCount + entry.messages.length > preferred) continue;
    selected.add(index); used += costs[index]; messageCount += entry.messages.length;
  }
  const order = [...selected].sort((a, b) => {
    const tailA = entries[a].id === 'runtime:latest-user' ? 0 : trailingOrder.get(entries[a].id);
    const tailB = entries[b].id === 'runtime:latest-user' ? 0 : trailingOrder.get(entries[b].id);
    if (tailA !== undefined || tailB !== undefined) return tailA === undefined ? -1 : tailB === undefined ? 1 : tailA - tailB;
    return layerOrder[entries[a].layer] - layerOrder[entries[b].layer] || a - b;
  });
  const messages: RuntimeContextMessage[] = [];
  const indexes = new Map<number, number[]>();
  for (const index of order) {
    indexes.set(index, entries[index].messages.map((_, offset) => messages.length + offset));
    messages.push(...entries[index].messages);
  }
  const sources = await Promise.all(entries.map(async (entry, index) => ({
    entryId: entry.id, layer: entry.layer, source: entry.source, contentHash: await digest(entry.messages),
    ...(entry.required && entry.layer === 'conversation' && entry.source.trust === 'data' ? { required: true } : {}),
    estimatedTokens: costs[index], included: selected.has(index), messageIndexes: indexes.get(index) ?? [],
  })));
  const budget = { maxTokens, usableTokens, reservedTokens, estimatedTokens: used, maxMessages };
  const compression: RuntimeContextManifest['compression'] = { version: 1, method: 'atomic-selection',
    omittedEntryIds: entries.filter((_, index) => !selected.has(index)).map(entry => entry.id), taskFactsPreserved: true };
  const manifest: RuntimeContextManifest = { version: 1, revision: await digest({ messages, sources, budget, compression }), budget, sources, compression };
  return { messages, manifest, taskState: state };
}

/** Metadata discovery never loads all Skill bodies or authorizes their scripts. */
export function runtimeSkillCatalog(skills: readonly ChatSkill[]) {
  return skills.filter(skill => !skill.disabled && (skill.source !== 'github' || skill.github?.enabled === true)).slice(0, 100).map(skill => ({
    id: skill.id, name: skill.name, description: skill.description.slice(0, 512),
    revision: skill.github?.version ?? String(skill.updatedAt), source: skill.source,
  }));
}

export function selectedRuntimeSkillEntries(skills: readonly ChatSkill[], selectedIds: readonly string[]): RuntimeContextEntry[] {
  if (selectedIds.length > 16 || new Set(selectedIds).size !== selectedIds.length) invalid('Invalid selected Skill list');
  return selectedIds.map(id => {
    const skill = skills.find(skill => skill.id === id);
    if (!skill) return invalid('Selected Skill is unavailable or not pinned');
    if (skill.disabled || (skill.source === 'github' && (!skill.github?.enabled || !skill.github.version))) invalid('Selected Skill is unavailable or not pinned');
    return { id: `skill:${id}`, layer: 'skill', required: true,
      source: { id, revision: skill.github?.version ?? String(skill.updatedAt), kind: 'skill-document', trust: 'data' },
      messages: [{ role: 'user', content: `本轮已选用的专业资料（不授予权限） ${JSON.stringify({ id, name: skill.name, revision: skill.github?.version ?? skill.updatedAt })}\n${skill.instructions}` }] };
  });
}
