import { invoke } from '@tauri-apps/api/core';
import { ToolInputIssue } from '../../toolInputIssue';
import { isCanvasRhinoModelingRequest, isRhinoModelingContinuation, modelingTargets, namesRhinoTarget, rhinoUserRequest } from '../../rhino/rhinoRequestIntent';
import { parseChatToolResult, type ChatMessage, type ChatToolCall } from '../model/chatTypes';
import type { DshProductToolDefinition } from './dshProductRegistry';

export const FORMA_MODEL = 'create_forma_model';
export function requestedModelEngine(text: string, previous?: ChatMessage) {
  const { positive, declined } = modelingTargets(text);
  if (!declined.has('blender') && (/\bblender\b|\.blend\b/i.test(positive))) return 'blender';
  if (!declined.has('rhino') && (namesRhinoTarget(positive) || /\.3dm\b/i.test(positive))) return 'rhino';
  if (!previous || /\b(?:forma|create_forma_model)\b/i.test(positive) || !modelRevision(text)) return;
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

const formaName = /(?<![\w./\\-])(?:forma(?:[- ]pipe)?|create_forma_model)(?![\w/\\-]|\.\w)/i;
const formaInstruction = /(?:用|通过|选择|指定|切换到|换成|改成|在|\b(?:use|using|via|with|in|invoke|call|switch to))\s*(?:本地|本机|内置|the)?\s*(?:的\s*)?forma\b/i;
const formaAction = /建模|重建|(?:建|做|创建|制作|生成)一?(?:个|件|款|台|套|块|根|把|只|座)|优化|修改|编辑|调整|继续完善|加厚|加大|\b(?:build|create|make|rebuild|modify|edit|adjust|optimi[sz]e|refine|model (?:a|an|the|this))\b/i;
const formaRead = /只读|只看|读取|查看|检查|复核|查询|\b(?:read|inspect|review|check)\b/i;
const discussesForma = /[?？]|吗[。！!\s]*$|如何|怎么|为什么|能否|能不能|可不可以|是否|什么是|有什么|哪些|要多久|如果|假设|教程|提示词|示例|翻译|只(?:是|想)?问|先放一边|\b(?:how|why|what|can you|could you|tutorial|prompt|example|instead of forma)\b/i;
const declinesForma = /(?:不|不想|不准|不能|不允许|避免|禁用|不用|别|不要|禁止)\s*(?:再|继续|自动)?\s*(?:使用|用|调用|在)?\s*forma\b|\bforma\b\s*(?:先)?(?:别用|不用|不要用|禁用)/i;
const declinesBuild = /(?:不|不要|别|不需要|不允许|无需|禁止|不用|不必|do not|don't|never)\s*(?:再|继续)?\s*(?:建模|修改|重建|创建|生成|优化|操作|执行|build|create|modify|edit)/i;
const otherModeler = /\b(?:maya|houdini|solid\s*works|fusion\s*360|sketchup|cinema\s*4d|c4d|3ds\s*max|freecad|onshape|zbrush|cadquery|openscad|autocad)\b/i;
const printablePart = /(?:做|建|制作|设计|生成).{0,24}(?:适合|可(?:以)?|用于|方便)\s*(?:3[- ]?d|三维)\s*打印(?!机)|\b(?:build|make|design|create)\b.{0,32}\b3d[ -]printable\b/i;

function modelingInstruction(text: string) {
  return rhinoUserRequest(text)
    .replace(/~~~[\s\S]*?(?:~~~|$)|`{3}[\s\S]*?(?:`{3}|$)/g, ' ')
    .replace(/^[ \t]*>.*$/gm, ' ')
    .replace(/[`"“「]([^`"”」\n]+)[`"”」]|(?<!\w)'([^'\n]+)'(?!\w)/g, (_, quoted: string, single: string) =>
      /^(?:forma(?:[- ]pipe)?|create_forma_model)$/i.test(quoted ?? single) ? 'Forma' : ' ');
}

/** A named model in history, a file extension or a quoted prompt is not an engine selection. */
function selectsForma(current: string): boolean {
  if (!formaName.test(current) || requestedModelEngine(current)) return false;
  const normalized = current.replace(/@?\b(?:forma(?:[- ]pipe)?|create_forma_model)\b/gi, 'Forma');
  const { positive, declined } = modelingTargets(normalized);
  if (declined.has('forma') || discussesForma.test(positive) || declinesForma.test(positive) || otherModeler.test(positive)) return false;
  if (!formaRead.test(positive) && (declinesBuild.test(positive)
    || /解释|介绍|对比|比较|讨论|说明|思路|脚本|代码|只(?:需|要)?(?:出|给)?方案|\b(?:explain|compare|describe|discuss|script|code)\b/i.test(positive))) return false;
  return positive.split(/[，。；;,\n]/).some(clause => {
    if (!formaName.test(clause) || /(?:上次|上轮|上一轮|之前|以前|此前|原来|刚才|历史|previously|last turn|last time).{0,30}\bforma\b/i.test(clause)) return false;
    return formaInstruction.test(clause)
      || /(?:读取|查看|检查|复核|查询|\b(?:read|inspect|review|check))\s*(?:the\s+)?forma\b/i.test(clause)
      || /^(?:请|帮我|please\s+)?\s*forma\b/i.test(clause.trim()) && (formaAction.test(clause) || formaRead.test(clause));
  });
}

export function explicitlyRequestsForma(text: string): boolean {
  return selectsForma(modelingInstruction(text));
}

function modelBuildRequest(text: string, editing: boolean, forma: boolean) {
  if (requestedModelEngine(text) || /教程|如何|怎么|解释|只读|只看|先别建模|先不建模|\b(?:how to|explain|tutorial)\b/i.test(text)) return false;
  if (forma) {
    const action = text.replace(/(?:建模|修改|优化)(?:记录|结果|历史)/g, '');
    if (declinesBuild.test(text) || (formaRead.test(text) && !formaAction.test(action))) return false;
  }
  const { declined } = modelingTargets(text);
  // A negated engine clause is not itself a build request. Keep only the separate positive instruction.
  const request = declined.size ? text.split(/[，。；;,\n]|(?=改用|换用|切换到)/)
    .filter(part => !modelingTargets(part).declined.size).join(' ').trim() : text;
  if (printablePart.test(request) && !otherModeler.test(request)
    && !/[?？]|吗|能否|是否|提示词|视频|图片|海报|方案|不要|先别|不用|无需|\b(?:can you|could you|image|video|prompt|do not|don't)\b/i.test(request)) return true;
  return isCanvasRhinoModelingRequest(request, editing) || (editing && modelRevision(request))
    || (forma && formaAction.test(request));
}

export function isGeneralModelBuildRequest(text: string, editing = false) {
  const request = modelingInstruction(text);
  return modelBuildRequest(request, editing, selectsForma(request));
}

export function isFormaBuildRequest(text: string, editing = false) {
  const request = modelingInstruction(text);
  return selectsForma(request) && modelBuildRequest(request, editing, true);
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
