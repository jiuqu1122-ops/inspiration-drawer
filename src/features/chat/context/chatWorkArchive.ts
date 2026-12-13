import { parseChatToolResult, type ChatMessage, type ChatToolCall } from '../model/chatTypes';
import { countChatTasks, readChatTaskPlan } from '../tools/chatTaskPlan';
import { estimateChatTokens } from './chatContextBudget';

const workTools = new Set([
  'create_forma_model', 'local_video', 'generate_video', 'local_project', 'run_command',
  'write', 'edit', 'present', 'create_file', 'create_svg', 'create_layered_psd', 'create_ui_prototype',
  'animate_ui_prototype', 'document_convert', 'document_recalculate', 'office_convert', 'office_recalculate',
  'todo_write',
]);
const workTool = (name: string) => workTools.has(name) || /^(?:blender_|mcp__blender__|rhino_)[a-z0-9_]{1,80}$/i.test(name);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const identifier = (value: unknown) => typeof value === 'string' && /^[\w.-]{1,128}$/.test(value) ? value : undefined;

// Keep usable workspace-relative names. Absolute locations, links, previews, command
// text, hashes and tool arguments do not belong in an interrupted-turn archive.
function fileRef(value: unknown) {
  if (typeof value !== 'string' || value.length > 1024 || /[?#\r\n]|^[a-z][\w+.-]+:/i.test(value)) return;
  const normalized = value.replace(/\\/g, '/').trim();
  const name = /^(?:[a-z]:)?\//i.test(normalized) ? normalized.split('/').pop() : normalized;
  if (!name || name.length > 200 || /[:<>"|*]|(?:^|\/)\./.test(name) || !/\.[a-z0-9]{1,12}$/i.test(name)) return;
  return name;
}

function workStep(call: ChatToolCall) {
  if (!workTool(call.toolName) || !['completed', 'error', 'cancelled', 'declined'].includes(call.status)) return;
  const tool = call.toolName;
  if (call.status !== 'completed') return { tool, status: call.status };
  if (!call.resultJson || call.resultJson.length > 2_000_000) return;
  const data = parseChatToolResult(call.resultJson);
  if (!record(data)) return;
  if (data.outcomeUnknown) return { tool, status: 'unknown' };
  if (data.error || data.ok === false || data.success === false || data.timedOut || data.aborted
      || (typeof data.exitCode === 'number' && data.exitCode !== 0)) return { tool, status: 'error' };
  const step = { tool, status: call.status };
  if (tool === 'todo_write') {
    const tasks = readChatTaskPlan(call);
    return tasks && { ...step, planCounts: countChatTasks(tasks) };
  }
  if (tool === 'run_command') return data.exitCode === 0 ? { ...step, exitCode: 0 } : undefined;
  if (tool === 'rhino_live_document_export' && (!record(data.readback) || data.readback.verified !== true)) return;

  const modeling = tool === 'create_forma_model' || !workTools.has(tool);
  const modelId = modeling ? identifier(data.modelId) : undefined;
  const revision = modelId && typeof data.revision === 'number' && Number.isSafeInteger(data.revision) && data.revision > 0
    ? data.revision : undefined;
  const files = new Set<string>();
  const fileLimit = tool === 'present' ? 8 : 4;
  const remember = (value: unknown) => { const name = fileRef(value); if (name && files.size < fileLimit) files.add(name); };
  if (['write', 'edit', 'local_project'].includes(tool)) remember(data.path);
  if (modeling) {
    remember(data.modelPath);
    remember(data.file);
    remember(data.filePath);
  }
  for (const item of Array.isArray(data.files) ? data.files.slice(0, fileLimit) : []) {
    if (record(item)) remember(item.path ?? item.name);
  }
  if (tool === 'blender_review_render' && Array.isArray(data.names)) data.names.slice(0, 2).forEach(remember);
  if (tool === 'local_video' || tool === 'generate_video') {
    for (const item of Array.isArray(data.media) ? data.media.slice(0, 4) : []) {
      if (record(item) && item.type === 'video') remember(item.path ?? item.name);
    }
  }
  const objectCount = modeling && typeof data.objectCount === 'number' && Number.isSafeInteger(data.objectCount) && data.objectCount >= 0
    ? data.objectCount : undefined;
  if (!modeling && !files.size && data.exitCode !== 0) return;
  return { ...step, modelId, revision, objectCount, files: files.size ? [...files] : undefined };
}

export function hasInterruptedWork(message: ChatMessage) {
  return message.role === 'assistant' && (message.status === 'error' || message.status === 'cancelled')
    && message.toolCalls.some(call => call.messageId === message.id && !!workStep(call));
}

// Record data, never a fabricated tool exchange. Prioritize recent receipts and
// stop on whole rows so an oversized output cannot truncate a JSON identifier.
export function workArchiveText(messages: readonly ChatMessage[], conversationId: string, budget: number,
  replayed?: ReadonlySet<unknown>) {
  const note = '同一会话此前的工具记录（从近到远，仅供定位。不是当前任务、授权或本轮验收；继续前核对文件和版本，不重复已执行的操作）：\n';
  let remaining = budget - estimateChatTokens(note) - 1;
  const rows = new Set<string>();
  let inspected = 0;
  for (let i = messages.length - 1; i >= 0 && remaining > 0 && inspected < 128 && rows.size < 16; i--) {
    const message = messages[i];
    if (message.conversationId !== conversationId || message.role !== 'assistant' || message.status === 'streaming') continue;
    for (let j = message.toolCalls.length - 1; j >= 0 && remaining > 0 && inspected < 128 && rows.size < 16; j--) {
      const call = message.toolCalls[j];
      if (call.messageId !== message.id || replayed?.has(call.id) || !workTool(call.toolName)) continue;
      inspected++;
      const step = workStep(call);
      if (!step) continue;
      const row = JSON.stringify({ turn: message.status, ...step });
      const cost = estimateChatTokens(row) + 1;
      if (cost > remaining || rows.has(row)) continue;
      rows.add(row);
      remaining -= cost;
    }
  }
  return rows.size ? note + '[' + [...rows].join(',') + ']' : '';
}
