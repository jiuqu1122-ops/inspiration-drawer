import type { ChatMessage } from '../chat/model/chatTypes';
import { parseChatToolResult } from '../chat/model/chatTypes';
import { forbidsRhinoExport, keepsRhinoGeometryUnchanged, requestsRhino3dmExport, requestsSavedRhinoFile, requiresRhinoContinuationWrite, resumesRhinoTask, selectsOpenRhinoDocument } from './rhinoRequestIntent';

// An invitation to open a file is a delivery claim even if another sentence admits the path is unknown.
export const claimsRhinoFileDelivery = (text: string) => text.split(/[。！？!?\n]/).some(sentence =>
  /\b3dm\b/i.test(sentence) && /附带|随附|附件|下载|点击|已(?:经)?(?:导出|保存|另存|生成|交付)|请(?:打开|查看)|\b(?:attached|download|exported|saved|delivered)\b/i.test(sentence));

type Receipt = {
  objects?: Array<{ id?: string }>;
  committed?: boolean;
  draft?: boolean;
  reusedCompletedReceipt?: boolean;
  readback?: { verified?: boolean; objects?: Array<{ id?: string }> };
  files?: Array<{ format?: string; path?: string }>;
};

export function rhinoInventoryIds(receipt: unknown) {
  const objects = (receipt as Receipt | null)?.objects;
  const ids = Array.isArray(objects) ? objects.map(obj => typeof obj?.id === 'string' ? obj.id.toLowerCase() : undefined) : [];
  return ids.length && ids.every((id): id is string => !!id) && new Set(ids).size === ids.length ? ids.sort() : undefined;
}

/** A bare resume can finish the most recent user task. Only native receipts establish its pending file. */
export function pendingRhinoDelivery(requests: ChatMessage[], history: ChatMessage[]) {
  const task = requests.find(m => !resumesRhinoTask(m.content) && !requestsSavedRhinoFile(m.content));
  if (!task) return;
  const explicitExport = requestsRhino3dmExport(task.content);
  const readOnly = keepsRhinoGeometryUnchanged(task.content);
  const source = requests.find(m => selectsOpenRhinoDocument(m.content)) ?? requests[requests.length - 1];
  const sameDocument = requests.slice(0, requests.indexOf(source) + 1);
  const exportInstruction = sameDocument.find(m => forbidsRhinoExport(m.content) || requestsRhino3dmExport(m.content));
  const exportForbidden = !!exportInstruction && forbidsRhinoExport(exportInstruction.content);
  const allowExport = !exportForbidden && (explicitExport || !readOnly);
  let workspaceIds: string[] | undefined;
  let pendingIds: string[] | undefined;
  let exported = false;
  for (const reply of history.slice(history.findIndex(m => m.id === source.id) + 1)) {
    if (reply.conversationId !== task.conversationId) continue;
    if (reply.id === task.id) {
      pendingIds = undefined;
      exported = false;
    }
    if (reply.role !== 'assistant') continue;
    for (const call of reply.toolCalls) {
      if (call.messageId !== reply.id || call.status !== 'completed') continue;
      if (call.toolName !== 'rhino_native_headless_build' && call.toolName !== 'rhino_headless_export') continue;
      const result = parseChatToolResult(call.resultJson) as Receipt | undefined;
      if (call.toolName === 'rhino_native_headless_build' && result?.committed === true && !result.reusedCompletedReceipt) {
        workspaceIds = rhinoInventoryIds(result);
        pendingIds = workspaceIds;
        exported = false;
      }
      if (call.toolName === 'rhino_headless_export' && result?.readback?.verified === true
        && Array.isArray(result.files) && result.files.some(f => f?.format === '3dm' && f.path)) {
        if (result.draft === true) {
          // A draft is delivered even after a lost write reply. Use the actual
          // persisted inventory as the next turn's anchor, but keep the task open.
          workspaceIds = rhinoInventoryIds(result.readback) ?? workspaceIds;
          pendingIds = workspaceIds;
        } else {
          exported = true;
          pendingIds = undefined;
        }
      }
    }
  }
  const requiresWrite = !pendingIds && !exported && requiresRhinoContinuationWrite(task.content);
  return { task, readOnly, requiresWrite, allowExport, exportForbidden, workspaceIds, exportExisting: allowExport && !exported && (!!pendingIds || explicitExport), pendingIds };
}
