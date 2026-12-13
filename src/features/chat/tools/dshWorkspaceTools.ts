import { invoke } from '@tauri-apps/api/core';
import policy from '../../../../src-tauri/harness-host/features/alpha4-policy.json';
import type { DshProductToolDefinition } from './dshProductRegistry';
import type { WorkspacePermission } from '../runtime/chatWorkspace';

const officeNames = new Set(['present', 'document_convert', 'document_recalculate', 'document_render',
  'load_workspace_dependencies', 'read', 'write', 'edit', 'run_command', 'job_list', 'job_output', 'job_kill',
  'import_attachment', 'inspect_cad', 'read_media', 'read_image', 'view_image']);
const officeReads = new Set(['read', 'load_workspace_dependencies', 'document_render', 'present', 'inspect_cad', 'read_media', 'read_image', 'view_image']);
export const isReadOnlyDshOfficeTool = (name: string) => officeReads.has(name);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export const isDshOfficeTool = (name: string) => officeNames.has(name);
export function dshNativeReceiptRepairs(previous: { toolName: string; argumentsJson: string }, next: { argumentsJson: string }) {
  if (!isDshOfficeTool(previous.toolName)) return true;
  try {
    const identity = (raw: string) => {
      const args = JSON.parse(raw);
      if (['write', 'edit', 'read', 'read_image'].includes(previous.toolName)) return ['file', args.file_path];
      if (previous.toolName === 'present') return ['files', args.files.map((f: { path: string }) => f.path).sort()];
      if (previous.toolName === 'run_command') return ['command', args.workdir ?? '', args.command];
      if (previous.toolName === 'job_output' || previous.toolName === 'job_kill') return ['job', args.job_id];
      return ['document', args.input, args.output, args.format];
    };
    return JSON.stringify(identity(previous.argumentsJson)) === JSON.stringify(identity(next.argumentsJson));
  } catch { return false; }
}
export function dshNativeCommandOutcomeUnknown(name: string, result: Record<string, unknown>) {
  return name === 'run_command' && result.source === 'dsh-native' && result.nativeTool === name
    && result.kind === 'foreground' && typeof result.cwd === 'string'
    && result.dispatched !== false && !(record(result.sandbox) && (result.sandbox.denied === true || result.sandbox.runnerFailed === true))
    && (result.timedOut === true || result.aborted === true || result.outcomeUnknown === true);
}

type NativeSandboxPreparationCode = 'SANDBOX_PREPARATION_FAILED' | 'SANDBOX_INVALID_TEMP_ROOT';
/** Only Native command receipts or exceptions from the actual Native invocation carry this authority. */
export function dshNativeSandboxPreparationFailure(name: string, value: unknown, nativeException = false): NativeSandboxPreparationCode | undefined {
  if (name !== 'run_command' || !nativeException && (!record(value)
    || value.source !== 'dsh-native' || value.nativeTool !== name)) return;
  const fields = record(value) ? value : undefined;
  const diagnostic = value instanceof Error ? value.message : typeof value === 'string' ? value
    : typeof fields?.error === 'string' ? fields.error : typeof fields?.message === 'string' ? fields.message : '';
  // Ambiguous execution takes precedence over a preparation-looking diagnostic.
  if (fields?.outcomeUnknown === true || fields?.timedOut === true || fields?.aborted === true
    || fields?.code === 'NATIVE_EXECUTION_OUTCOME_UNKNOWN' || diagnostic.includes('NATIVE_EXECUTION_OUTCOME_UNKNOWN')) return;
  const code = fields?.code ?? /^(?:Error:\s*)?(SANDBOX_PREPARATION_FAILED|SANDBOX_INVALID_TEMP_ROOT)\b/.exec(diagnostic.trim())?.[1];
  if (code === 'SANDBOX_PREPARATION_FAILED' || code === 'SANDBOX_INVALID_TEMP_ROOT') return code;
  // Older features-host versions dropped Error.code. Accept only the pinned SDK's
  // pre-execution exception, never stdout/stderr or a generic process failure.
  if (nativeException && /^sandbox-local:\s*windows-acl\b/i.test(diagnostic.trim()) && /\bthe command did not run\b/i.test(diagnostic)) {
    return /temp root must be outside the workspace/i.test(diagnostic) ? 'SANDBOX_INVALID_TEMP_ROOT' : 'SANDBOX_PREPARATION_FAILED';
  }
}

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

export async function discoverDshOfficeTools(conversationId: string, permission: WorkspacePermission = 'workspace', expectedAccountId?: string, allowImageReview = false) {
  const result = await invoke<{ tools?: unknown[]; projectRevision?: unknown; accountId?: unknown; promptSection?: unknown }>('desktop_harness_capability', {
    conversationId, request: { operation: 'product_office_catalog', supportsImages: true },
  }).catch(() => null);
  if (!Array.isArray(result?.tools) || typeof result.projectRevision !== 'string'
    || typeof result.accountId !== 'string' || !/^[a-f0-9]{64}$/.test(result.accountId)) return;
  if (expectedAccountId && result.accountId !== expectedAccountId) throw new Error('文件工作区账户与上下文入场不匹配，任务未发送');
  const tools = result.tools.filter(value => record(value) && value.provider === 'dsh-native'
    && (!['read_image', 'view_image'].includes(String(value.name)) || allowImageReview && permission !== 'read_only')
    && value.requiredLevel === (officeReads.has(String(value.name)) ? 'read' : 'write')
    && (permission !== 'read_only' || officeReads.has(String(value.name))))
    .map(value => providerTool(value, isDshOfficeTool))
    .filter((value): value is DshProductToolDefinition => !!value);
  // Accept the legacy preview worker, but never expose two ways to read the same image.
  const catalog = tools.some(tool => tool.function.name === 'read_image')
    ? tools.filter(tool => tool.function.name !== 'view_image') : tools;
  const section = result.promptSection;
  const fileReferences = record(section) && section.name === 'ui:deliverable-file-references' && section.text === policy.files;
  return { tools: catalog, projectRevision: result.projectRevision, accountId: result.accountId, ...(fileReferences && { fileReferences }) };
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
  name: string; args: Record<string, unknown>; round: number; callId: string; displayCallId?: string; conversationId: string; signal: AbortSignal; projectRevision: string;
}) {
  const { name, args, round, callId, displayCallId = callId, conversationId, signal, projectRevision } = input;
  if (!isDshOfficeTool(name)) throw new Error('未知的 DSH Office 工具。');
  signal.throwIfAborted();
  const result = await invoke<unknown>('desktop_harness_capability', {
    conversationId, request: { operation: 'product_office_execute', name, args, round, callId, projectRevision, supportsImages: true },
  });
  // Preserve a final Native receipt even if cancellation arrived during execution.
  // Reads, mutations and commands return SDK values, not necessarily deliverables.
  if (!record(result)) throw new Error('DSH 没有返回原生文件工具回执。');
  if (name === 'run_command' && (result.kind === 'background' || result.kind === 'promoted')) {
    if (typeof result.jobId !== 'string' || !result.jobId.trim()) throw new Error('NATIVE_EXECUTION_OUTCOME_UNKNOWN: 未收到后台任务 ID。');
    return { ...result, source: 'dsh-native', nativeTool: name, pending: true };
  }
  if (name === 'job_output' || name === 'job_kill') {
    if (!record(result.job) || result.job.id !== args.job_id || typeof result.job.id !== 'string'
      || !['running', 'stopping', 'completed', 'killed', 'failed'].includes(String(result.job.status))) {
      throw new Error('原生后台任务回执与请求不匹配。');
    }
    const { status, exitCode } = result.job;
    const commandFailed = status === 'failed' || typeof exitCode === 'number' && exitCode !== 0;
    return { ...result, source: 'dsh-native', nativeTool: name, pending: status === 'running' || status === 'stopping', commandFailed };
  }
  if (['write', 'edit'].includes(name) && (typeof result.path !== 'string' || !result.path.trim())) throw new Error('原生写入回执缺少实际文件位置。');
  const rawFiles = result.files;
  if (rawFiles !== undefined && (!Array.isArray(rawFiles) || rawFiles.length > 256)) throw new Error('DSH 文件回执无效。');
  if (['present', 'document_convert', 'document_recalculate', 'document_render'].includes(name)
    && (!Array.isArray(rawFiles) || !rawFiles.length)) throw new Error('DSH 没有返回可打开的文件回执。');
  const files = Array.isArray(rawFiles) ? rawFiles.map((file, index) => {
    if (!record(file) || typeof file.path !== 'string' || !/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(file.path)) throw new Error('DSH 返回的文件位置无效。');
    const name = typeof file.name === 'string' ? file.name : file.path.split(/[\\/]/).pop() || '';
    if (!name || /[\\/\u0000-\u001f]/.test(name)) throw new Error('DSH 返回的文件名称无效。');
    const dot = name.lastIndexOf('.');
    // Native uses the provider's admitted call ID; UI artifacts keep their distinct scoped row ID.
    return { ...file, id: `${displayCallId}-file-${index + 1}`, name, path: file.path, format: dot > 0 ? name.slice(dot + 1).toLowerCase() : 'bin',
      mediaType: typeof file.mediaType === 'string' ? file.mediaType : undefined,
      size: typeof file.bytes === 'number' ? file.bytes : undefined };
  }) : undefined;
  const media = name === 'document_render' ? files?.filter(file => /^image\//.test(String(file.mediaType))).map(file => ({
    id: file.id, type: 'image' as const, path: file.path, name: file.name,
  })) : undefined;
  if (name === 'read_media' || name === 'inspect_cad') {
    const { files: _files, ...observation } = result;
    return { ...observation, observationFiles: files ?? [], source:'dsh-native',nativeTool:name };
  }
  return { ...result, ...(files && { files }), ...(media?.length && { media }), source: 'dsh-native', nativeTool: name };
}
