import { invoke } from '@tauri-apps/api/core';
import { ToolInputIssue } from '../../toolInputIssue';
import { isCanvasRhinoModelingRequest, isRhinoModelingContinuation, modelingTargets, namesRhinoTarget } from '../../rhino/rhinoRequestIntent';
import { parseChatToolResult, type ChatMessage, type ChatToolCall } from '../model/chatTypes';
import type { DshProductToolDefinition } from './dshProductRegistry';

export const FORMA_MODEL = 'create_forma_model';
export function requestedModelEngine(text: string, previous?: ChatMessage) {
  const { positive, declined } = modelingTargets(text);
  if (!declined.has('blender') && (/\bblender\b|\.blend\b/i.test(positive))) return 'blender';
  if (!declined.has('rhino') && (namesRhinoTarget(positive) || /\.3dm\b/i.test(positive))) return 'rhino';
  if (!previous || /\bforma\b/i.test(positive) || !modelRevision(text)) return;
  for (const call of [...previous.toolCalls].reverse()) {
    if (call.status !== 'completed') continue;
    if (call.toolName === FORMA_MODEL) return;
    if (/^(?:mcp__blender__|blender_)/.test(call.toolName)) return declined.has('blender') ? undefined : 'blender';
    if (call.toolName.startsWith('rhino_')) return declined.has('rhino') ? undefined : 'rhino';
  }
}

function modelRevision(text: string) {
  return isRhinoModelingContinuation(text)
    || /(?:孔径|壁厚|底座|外壳|倒角|模型|零件|直径|半径).{0,16}(?:改|加|调|扩大|缩小)|\b(?:thicken|widen|enlarge) (?:the |this )?(?:base|hole|shell|part|model)\b/i.test(text);
}

export function isFormaBuildRequest(text: string, editing = false) {
  if (requestedModelEngine(text) || /教程|如何|怎么|解释|只读|只看|先别建模|先不建模|\b(?:how to|explain|tutorial)\b/i.test(text)) return false;
  const { declined } = modelingTargets(text);
  if (declined.has('forma')) return false;
  // A negated engine clause is not itself a build request. Keep only the separate positive instruction.
  const request = declined.size ? text.split(/[，。；;,\n]|(?=改用|换用|切换到)/)
    .filter(part => !modelingTargets(part).declined.size).join(' ').trim() : text;
  return isCanvasRhinoModelingRequest(request, editing) || (editing && modelRevision(request));
}

/** Readbacks and explanations can describe a previous revision without promising a new file. */
export function claimsFormaBuild(answer: string) {
  return answer.split(/[。！？；;\n]|(?<=\.)\s+/u).some(sentence => {
    const current = sentence.replace(/(?:上次|此前|之前|上一轮|历史版本|previously|last turn)[^，,]*/gi, '');
    return !/[?？]\s*$/.test(sentence) && !/尚未|未能|还没|无法|不能|没有|已完成(?:读取|查询|检查|说明|分析)|\b(?:not|never|couldn't|cannot)\b/i.test(current)
      && /已(?:经)?(?:为[你您]|成功|重新)?(?:生成|完成|建模|建好|创建|修改|更新|导出|交付|保存)|(?:模型|建模|glb).{0,10}(?:做好了|建好了|完成了|改好了|可下载)|(?:请|可以)下载|\b(?:created|built|updated|exported|ready for download|model is ready)\b/i.test(current);
  });
}
export function formaModelTool(readOnly: boolean): DshProductToolDefinition {
  return { type: 'function', function: {
    name: FORMA_MODEL,
    description: readOnly ? '读取本对话的本地三维模型和原始 Forma-Pipe 脚本，返回当前 revision。'
      : '本地三维建模（首次使用需下载引擎），根据描述或参考图生成 GLB 和 PNG。Use declarative Forma-Pipe. Start with units("mm"), then assign named parts, e.g. part = box(12,8,4). cyl(r,h) takes radius then height. Chain booleans and transforms with | cut(...) | move(x,y,z) | rot(rx,ry,rz). For repeated holes use | cut(cyl(1,8), at=[(-3,0,0),(3,0,0)]). For material use | mat("blue",color=(0.2,0.4,0.8),metallic=0.2,roughness=0.5). Read the original script before editing, then reuse its modelId and current expectedRevision. Verify the returned build and preview.',
    parameters: { type: 'object', additionalProperties: false, required: readOnly ? ['operation', 'modelId'] : ['operation'], properties: {
      operation: { type: 'string', enum: readOnly ? ['read'] : ['build', 'read'] },
      modelId: { type: 'string', description: 'ID from a model receipt in this conversation. Omit for a new model.' },
      expectedRevision: { type: 'integer', minimum: 1, description: 'For read, omit for latest or select a revision. For edits, supply the current revision.' },
      ...(!readOnly && {
        title: { type: 'string' }, code: { type: 'string', description: 'Complete Forma-Pipe script, required for build.' },
      }),
    } },
  } };
}

const present = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const revisionNumber = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export async function executeFormaModel(conversationId: string, args: Record<string, unknown>) {
  const { operation, modelId, expectedRevision, title, code } = args;
  const fields = operation === 'read' ? ['operation', 'modelId', 'expectedRevision'] : ['operation', 'modelId', 'expectedRevision', 'title', 'code'];
  if (Object.keys(args).some(key => !fields.includes(key))
    || (operation !== 'build' && operation !== 'read') || (operation === 'read' && (!present(modelId)
      || (expectedRevision !== undefined && !revisionNumber(expectedRevision))))
    || (operation === 'build' && (!present(code) || (title !== undefined && !present(title))
      || (modelId === undefined ? expectedRevision !== undefined : !present(modelId) || !revisionNumber(expectedRevision))))) {
    throw new ToolInputIssue('新建请提交完整 code，读取请提供 modelId，更新需提供原模型 ID、当前版本和完整脚本。');
  }
  const receipt = await invoke<Record<string, unknown>>('chat_forma_model', { ...args, conversationId });
  if (!receipt || !present(receipt.modelId) || (modelId !== undefined && receipt.modelId !== modelId)
    || !revisionNumber(receipt.revision) || !present(receipt.title) || !present(receipt.sourcePath)
    || !present(receipt.modelPath) || !/\.glb$/i.test(receipt.modelPath)
    || !present(receipt.previewPath) || !/\.png$/i.test(receipt.previewPath)
    || (operation === 'read' ? !present(receipt.code) || (expectedRevision !== undefined && expectedRevision !== receipt.revision)
      : receipt.revision !== (Number(expectedRevision ?? 0) + 1))) {
    throw new Error('未收到有效的模型文件与版本回执。请核对本地记录后再操作。');
  }
  const meta = { source: 'forma-model', operation, modelId: receipt.modelId, revision: receipt.revision, title: receipt.title,
    modelPath: receipt.modelPath, previewPath: receipt.previewPath, sourcePath: receipt.sourcePath };
  return operation === 'read' ? { ...meta, code: receipt.code } : { ...meta, files: [{
    id: meta.modelId + '-r' + meta.revision, name: /\.glb$/i.test(meta.title) ? meta.title : meta.title + '.glb',
    format: 'glb', path: meta.modelPath, previewPath: meta.previewPath, sourcePath: meta.sourcePath, modelId: meta.modelId, revision: meta.revision,
  }] };
}

export function formaBuildReceipt(call: ChatToolCall) {
  if (call.toolName !== FORMA_MODEL || call.status !== 'completed') return;
  const receipt = parseChatToolResult(call.resultJson) as Record<string, unknown> | undefined;
  if (receipt?.source === 'forma-model' && receipt.operation === 'build' && present(receipt.modelId)
    && revisionNumber(receipt.revision) && Array.isArray(receipt.files) && receipt.files.some(file => file?.format === 'glb' && present(file.path))) {
    return { modelId: receipt.modelId, revision: receipt.revision, title: receipt.title, imageCount: receipt.imageCount };
  }
}

export function conversationFormaModels(history: readonly ChatMessage[], conversationId: string) {
  const models = new Map<string, { modelId: string; revision: number; title: unknown }>();
  for (const message of history) {
    if (message.conversationId !== conversationId || message.role !== 'assistant') continue;
    for (const call of message.toolCalls) {
      const receipt = formaBuildReceipt(call);
      if (receipt && receipt.revision > (models.get(receipt.modelId)?.revision ?? 0)) {
        const { modelId, revision, title } = receipt;
        models.set(modelId, { modelId, revision, title });
      }
    }
  }
  return [...models.values()];
}
