import { invoke } from '@tauri-apps/api/core';
import type { DshProductToolDefinition } from './dshProductRegistry';

const officeNames = new Set(['present', 'office_convert', 'office_recalculate']);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export const isDshOfficeTool = (name: string) => officeNames.has(name);

// DSH reads field-level required flags. The wallet provider expects an OpenAI function schema.
function providerProperties(fields: Record<string, unknown>) {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, raw] of Object.entries(fields)) {
    if (!record(raw)) continue;
    const { required: flag, ...child } = raw;
    if (flag === true) required.push(key);
    properties[key] = providerProperty(child);
  }
  return { properties, ...(required.length ? { required } : {}) };
}

function providerProperty(value: Record<string, unknown>): Record<string, unknown> {
  const { required: _required, ...mapped } = value;
  if (record(value.properties)) Object.assign(mapped, providerProperties(value.properties));
  if (record(value.items)) mapped.items = providerProperty(value.items);
  return mapped;
}

function providerTool(value: unknown, allowed: (name: string) => boolean): DshProductToolDefinition | undefined {
  if (!record(value) || typeof value.name !== 'string' || !allowed(value.name)
    || typeof value.description !== 'string' || !record(value.parameters)) return;
  const parameters = value.parameters.type === 'object' && record(value.parameters.properties)
    ? value.parameters
    : { type: 'object', additionalProperties: false, ...providerProperties(value.parameters) };
  return { type: 'function', function: { name: value.name, description: value.description, parameters } };
}

export async function discoverDshOfficeTools(conversationId: string): Promise<{ tools: DshProductToolDefinition[]; projectRevision: string } | undefined> {
  const result = await invoke<{ tools?: unknown[]; projectRevision?: unknown }>('desktop_harness_capability', {
    conversationId, request: { operation: 'product_office_catalog', supportsImages: false },
  }).catch(() => null);
  if (!Array.isArray(result?.tools) || typeof result.projectRevision !== 'string') return;
  const tools = result.tools.map(value => providerTool(value, isDshOfficeTool))
    .filter((value): value is DshProductToolDefinition => !!value);
  return { tools, projectRevision: result.projectRevision };
}

export async function discoverDshProjectSkill(conversationId: string) {
  const result = await invoke<{ tool?: unknown; skills?: unknown[]; userSkills?: unknown[]; complete?: boolean; projectRevision?: unknown }>('desktop_harness_capability', {
    conversationId, request: { operation: 'project_skill_catalog' },
  }).catch(() => null);
  const tool = providerTool(result?.tool, name => name === 'skill');
  if (typeof result?.projectRevision !== 'string' || !Array.isArray(result.skills)) return;
  const catalog = (values: unknown[]) => values.filter(record).flatMap(item =>
    typeof item.name === 'string' && typeof item.description === 'string' && typeof item.provider === 'string'
      ? [{ name: item.name, description: item.description, provider: item.provider,
        ...(typeof item.whenToUse === 'string' && { whenToUse: item.whenToUse }) }] : []);
  const skills = catalog(result.skills);
  const userSkills = catalog(Array.isArray(result.userSkills) ? result.userSkills : []);
  return { tool, skills, userSkills, complete: result.complete !== false, projectRevision: result.projectRevision };
}

export async function loadDshProjectSkill(conversationId: string, projectRevision: string, name: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const result = await invoke<unknown>('desktop_harness_capability', {
    conversationId, request: { operation: 'project_skill_execute', name, projectRevision },
  });
  signal.throwIfAborted();
  if (!record(result) || result.name !== name ||
    !(result.provider === 'drawer-product' || result.provider === 'filesystem' || (name === 'office' && result.provider === 'dsh-office'))
    || typeof result.content !== 'string' || !result.content.trim() || result.content.length > 32768) {
    throw new Error('未收到所选项目 Skill 的完整回执。');
  }
  return { name, source: 'project-skill', provider: result.provider, content: result.content };
}

export async function selectDshProjectSkill(conversationId: string, projectRevision: string, name: string, provider: string) {
  const result = await invoke<unknown>('desktop_harness_capability', {
    conversationId, request: { operation: 'project_skill_select', name, provider, projectRevision },
  });
  if (!record(result) || result.name !== name || result.provider !== provider
    || typeof result.content !== 'string' || !result.content.trim() || result.content.length > 32768) {
    throw new Error('未收到所选 Skill 的完整指令。');
  }
  return { name, provider, content: result.content };
}

export async function executeDshOfficeTool(input: {
  name: string; args: Record<string, unknown>; round: number; callId: string; conversationId: string; signal: AbortSignal; projectRevision: string;
}) {
  const { name, args, round, callId, conversationId, signal, projectRevision } = input;
  if (!isDshOfficeTool(name)) throw new Error('未知的 DSH Office 工具。');
  signal.throwIfAborted();
  const result = await invoke<unknown>('desktop_harness_capability', {
    conversationId, request: { operation: 'product_office_execute', name, args, round, callId, projectRevision, supportsImages: false },
  });
  signal.throwIfAborted();
  if (!record(result) || !Array.isArray(result.files) || !result.files.length || result.files.length > 4) {
    throw new Error('DSH 没有返回可打开的文件回执。');
  }
  const files = result.files.map((file, index) => {
    if (!record(file) || typeof file.path !== 'string' || !/^[A-Za-z]:[\\/]/.test(file.path)) throw new Error('DSH 返回的文件位置无效。');
    const name = typeof file.name === 'string' ? file.name : file.path.split(/[\\/]/).pop() || '';
    if (!name || /[\\/\u0000-\u001f]/.test(name)) throw new Error('DSH 返回的文件名称无效。');
    return { id: `${callId}-file-${index + 1}`, name, path: file.path, format: name.split('.').pop()?.toLowerCase(),
      size: typeof file.bytes === 'number' ? file.bytes : undefined };
  });
  return { ...result, files, source: 'dsh-office' };
}
