import { invoke } from '@tauri-apps/api/core';
import { getGeneratedFilesFromToolCall, parseChatToolResult, type ChatMessage, type ChatToolCall } from '../chat/model/chatTypes';
import { acceptsCurrentRhinoResult, forbidsRhinoExport, isRhinoDocumentWriteRequest, isRhinoModelingContinuation, keepsRhinoGeometryUnchanged, requestsRhinoRefinement, resumesRhinoTask, requestsRhino3dmExport, requestsSavedRhinoFile, rhinoUserRequest } from './rhinoRequestIntent';

export const LIVE_DOCUMENT_EXPORT = 'rhino_live_document_export';
export type LiveDocument = { instanceId: string; documentId: number };

export function wantsLiveModelFile(text: string) {
  const request = rhinoUserRequest(text);
  return !forbidsRhinoExport(request) && (requestsRhino3dmExport(request)
    || request.split(/[，。；,;\n]/).some(clause => requestsSavedRhinoFile(clause.trim()))
    || /(?:给我|发给我|保存|交付|另存|导出).{0,20}(?:模型文件|3dm)|\b(?:give|send|save|export|deliver)\b.{0,40}\b(?:3dm|rhino (?:model|file))\b/i.test(request));
}

export function liveDeliveryIntent(text: string) {
  if (forbidsRhinoExport(text)) return;
  if (requestsSavedRhinoFile(text) || acceptsCurrentRhinoResult(text)) return 'copy';
  if (keepsRhinoGeometryUnchanged(text)) return;
  const request = rhinoUserRequest(text);
  const [opening] = request.split(/[，。；,;\n]/, 1);
  if (requestsRhinoRefinement(opening) && !requestsRhinoRefinement(request)) return;
  // A request to edit the bound model can end with a separate verification instruction.
  const editExisting = isRhinoModelingContinuation(opening) && isRhinoDocumentWriteRequest(opening);
  const refineObject = /^(?:请\s*)?(?:继续|接着)完善(?:一下)?(?:这个|这块|这件|这套|该|当前的?|现有的?|已有的?|刚才的)\S+$/u.test(opening)
    && !/[?？]|分析|报告|说明|建议|方案|教程|检查|列表|思路|文案|描述|计划|需求|提示词|图像|图片|渲染图/u.test(opening)
    && !/(?:只|仅)(?:需|要)?(?:分析|解释|说明|检查|核对|查看|回答|给.{0,4}建议)/u.test(request);
  if (requestsRhinoRefinement(request) || resumesRhinoTask(request) || editExisting || refineObject) return 'continue';
  if (isRhinoDocumentWriteRequest(text) || wantsLiveModelFile(text)) return 'model';
}

type LiveReceipt = { instanceId?: string; documentId?: number; committed?: boolean; status?: string;
  objectIds?: string[]; reusedCompletedReceipt?: boolean; geometryVerification?: {
    status?: string; documentChanged?: boolean; documentId?: number; afterObjectCount?: number
  } };

export function liveDeliveryVersion(reply: ChatMessage, prior: ChatMessage[], target: LiveDocument, intent: ReturnType<typeof liveDeliveryIntent>) {
  if (!intent || intent === 'copy' || (reply.status !== 'completed' && reply.status !== 'error')) return;
  const history = intent === 'continue' ? prior.filter(m => m.id !== reply.id && m.createdAt < reply.createdAt).reverse() : [];
  for (const message of [reply, ...history]) {
    if (message.role !== 'assistant' || message.conversationId !== reply.conversationId) continue;
    for (const call of [...message.toolCalls].reverse()) {
      if (call.messageId !== message.id || call.status !== 'completed' || !call.toolName.startsWith('rhino_native_')) continue;
      const value = parseChatToolResult(call.resultJson) as LiveReceipt | undefined;
      if (!value || value.reusedCompletedReceipt || ((message !== reply || value.instanceId) && value.instanceId !== target.instanceId)) continue;
      const proof = value.geometryVerification;
      // A confirmed clear supersedes earlier changes, including changes in the same round.
      if (proof?.documentId === target.documentId && proof.afterObjectCount === 0) return;
      const structural = proof?.documentId === target.documentId && proof.status === 'passed' && proof.documentChanged === true && Number(proof.afterObjectCount) > 0;
      const direct = value.documentId === target.documentId && (
        call.toolName === 'rhino_native_drawer_subd_build' && value.committed === true ||
        call.toolName === 'rhino_native_safe_profile_solids' && value.status === 'committed' && !!value.objectIds?.length);
      if (structural || direct) return message !== reply ? 'existing' : reply.status === 'error' ? 'draft' : 'current';
    }
  }
}

export function deliveredRhinoFiles(message: ChatMessage) {
  return message.toolCalls.filter(call => call.messageId === message.id && [LIVE_DOCUMENT_EXPORT, 'rhino_headless_export'].includes(call.toolName))
    .flatMap(getGeneratedFilesFromToolCall).filter(file => file.format === '3dm' && /\.3dm$/i.test(file.path));
}

export async function exportLiveDocument(conversationId: string, messageId: string, target: LiveDocument, draft: boolean): Promise<ChatToolCall> {
  const result = await invoke<{ documentId: number; readback: { verified: boolean }; files: { path: string; name: string; format: string }[] }>(
    'rhino_export_live_document', { conversationId, ...target });
  if (result?.documentId !== target.documentId || !result.readback?.verified || !result.files?.some(file => file.format === '3dm' && file.path)) {
    throw new Error('绑定文档的 3DM 副本未通过重读。');
  }
  const now = Date.now();
  return { id: messageId + '-live-3dm', messageId, toolName: LIVE_DOCUMENT_EXPORT, status: 'completed',
    argumentsJson: JSON.stringify({documentId:target.documentId}), createdAt: now, completedAt: now,
    resultJson: JSON.stringify({ ...result, draft, files: result.files.map(file => ({ ...file, name: draft ? 'Rhino 工作稿.3dm' : file.name })) }) };
}
