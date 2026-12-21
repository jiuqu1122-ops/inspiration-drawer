import { defersVisualGeneration } from '../chat/context/chatVisualIntent';
import { isRhinoDocumentFollowUp, pendingRhinoWrite } from './rhinoWriteFollowUp';
import type { ChatMessage } from '../chat/model/chatTypes';

/** Use only the user's request, never appended scene data, to pick a workflow. */
export function rhinoUserRequest(text: string) {
  return text.split(/\n\n\[Rhino \u53ea\u8bfb\u4e0a\u4e0b\u6587[^\]]*\]/)[0].trim();
}

const subdWriteIntent = /(?:\b(?:build|create|make|model|edit|sculpt|modify|move|crease)\b|用|创建|生成|建|做|修改|编辑|调整|移动|挪动|设为|改成|改为).{0,30}(?:\bsub[ -]?d\b|细分曲面|控制笼)|(?:\bsub[ -]?d\b|细分曲面|控制笼).{0,24}(?:内缩|外扩|往里收|往外推|加折痕|去掉折痕)/i;

const shortContinuation = /^(?:请\s*)?(?:继续|接着做|继续做|继续建模|按刚才的方案继续|再试试(?:看)?|再试一次|重试(?:一下)?|重新试(?:一下)?|重新建模|continue|go ahead|try again|retry)[！!。.]?$/i;
const questionOrExplanation = /(?:如何|怎么|为什么|能否|能不能|可不可以|可以吗|能做到吗|什么是|告诉我|只(?:想|是)?问|只(?:需|要)?回答|只解释|\b(?:how|why|what|can you|could you|please explain|just tell me)\b)/i;
const explanationOnly = /^(?:(?:请|我)\s*)?(?:只(?:想|是)?问|只(?:需|要)?回答|只(?:需|要)?解释|(?:please\s+)?(?:just|only) (?:tell me|explain|answer)\b)/i;
const leaveRhino = /(?:不要|不用|无需|不需要|先别|别再|别用|先不|停止|暂停|取消|do not|don't|stop|cancel)\s*(?:再|用|使用|调用|操作|继续|接着|本轮|当前|the|using|continue|with|in|\s)*(?:rhino\b|犀牛|grasshopper|建模|这个任务|modeling)|^(?:请\s*)?(?:停止|暂停|取消|stop|cancel)(?:[！!。.,，\s]|$)/i;
const switchesSoftware = /(?:换用|换成|换到|改用|切换到|转用|改在|用|调用|在|switch (?:to|over to)|use|in)\s*(?:(?:blender|maya|houdini|solid\s*works|fusion\s*360|sketchup|cinema\s*4d|c4d|3ds\s*max|freecad|onshape|zbrush)\b|别的软件|其他软件)|^(?:请\s*)?(?:换个话题|另一个话题|新话题|new topic\b)/i;
const cadAction = /修正|修复|改进|完善|调整|修改|编辑|删除|删掉|移除|清空|导出|另存|复评|复核|重做|\b(?:finish|fix|refine|adjust|modify|edit|delete|remove|clear|export|save|review|reassess|redo)\b/i;
const previousWork = /刚才|之前|上次|上一轮|上一步|先前|未完成|原来|现有|已有|当前|这(?:个|份|件|套)|\b(?:previous|earlier|existing|current|unfinished|last turn|last step|this|the same)\b/i;
const cadWork = /建模|模型|工作件|几何|零件|部件|对象|实体|后台草稿|布尔|曲面|曲线|圆角|倒角|壁厚|\.3dm\b|\b(?:model|part|geometry|brep|subd|solid|surface|mesh)\b/i;
const nonCadModel = /(?:训练|统计|财务|数据|预测|语言|数学|业务|机器学习|风险|需求|概念|AI)\s*(?:建模|模型)|\b(?:data|statistical|language|financial|machine learning)\s+model\b/i;

// Remove the declined engine only. A switch such as “不要调用 Blender 改用 Rhino9”
// can name the desired target in the same clause, without any punctuation.
const declinedModelEngine = /(?:不要|不用|无需|不需要|先不|暂不|停止|取消|禁止|勿|(?<!分)别|\b(?:do not|don't|never|without|avoid|stop|no)\b)\s*(?:再\s*)?(?:使用|用|调用|打开|启动|切换到|连接|操作|通过|在|use|using|invoke|start|open|in|with)?\s*(?:(?:本地|本机|当前)的?\s*)?(犀牛(?:\s*[89])?|\brhino(?:ceros)?(?:\s*[89])?\b|\brhin\s*[89]\b|\bgrasshopper\b|\bblender\b|\bforma\b)/gi;
const declinedFormat = /(?:不要|不用|无需|不需要|先不|暂不|勿|(?<!分)别|\b(?:do not|don't|never|without|avoid|no)\b)\s*(?:导出为?|保存为?|另存为?|交付|export(?: as)?|save(?: as)?)?\s*\.(?:blend|3dm)\b/gi;

export function modelingTargets(text: string) {
  const declined = new Set<'blender' | 'rhino' | 'forma'>();
  const declinedMajors = new Set<string>();
  const positive = rhinoUserRequest(text).replace(declinedFormat, ' ').replace(declinedModelEngine, (_, name: string) => {
    if (/[89]$/.test(name)) declinedMajors.add(name.slice(-1));
    else declined.add(/blender/i.test(name) ? 'blender' : /forma/i.test(name) ? 'forma' : 'rhino');
    return ' ';
  });
  if (declinedMajors.size) {
    // “别用 Rhino 8，换用 Rhino 9” restricts a version, not both installations.
    const choice = /(?:用|在|切换到|换成|\b(?:use|in|switch to))\s*(?:rhino?(?:ceros)?|犀牛)\s*([89])\b/i.exec(positive.replace(negatedRhinoClause, ' '));
    if (!choice || declinedMajors.has(choice[1])) declined.add('rhino');
  }
  return { positive, declined };
}

function blocksRhinoModeling(request: string) {
  // A request to wait can be stripped along with a declined clause below.
  if (/脚本(?:错误|报错)/.test(request)
    && /(?:不要|不用|别|不|禁止|勿)\s*(?:再|继续)?\s*(?:执行|运行|写入|动手|建模)\s*(?:$|[，。；,;！!\n])/.test(request)) return true;
  const { positive, declined } = modelingTargets(request);
  return declined.has('rhino') || leaveRhino.test(positive) || switchesSoftware.test(positive.replace(negatedRhinoClause, ' ')) || explanationOnly.test(request);
}

// An edit shorthand can refine an existing user task, never start one. A
// rejection of read-only handling is also a signal that an attached error
// screenshot describes the failed attempt, not a replacement product design.
function editFollowUp(request: string) {
  if (request.length > 80) return;
  const match = /^(?:请\s*)?(?:继续|接着)[\s，,、]*(?:(不要|不用|别)再?只读[\s，,、]*)?(?:帮我|给我)?\s*(?:修改|改|调整|修正)(?:一下|下)?\s*(?:这[个把件款]|刚才的)?([\p{L}\d-]{2,24}?)?吧?[！!。.]?$/u.exec(request);
  if (!match) return;
  const subject = match[2]?.toLowerCase();
  if (subject && (!skillBuildText(subject) || namesRhinoTarget(subject)
    || /^(?:用|为|成|到)|邮件|截图|图片|文档|文件|附件|\b(?:step|stp)\b|只读|不要|不用|先别|别改|吗$/.test(subject))) return;
  // Preserve the existing CAD intent rules for “继续修改刚才的模型”.
  if (!match[1] && previousWork.test(request) && cadWork.test(request) && cadAction.test(request)) return;
  return { subject: subject && !/^(?:模型|草稿|工作件)$/.test(subject) ? subject : undefined, diagnostic: !!match[1] };
}

export const isRhinoDiagnosticFollowUp = (text: string) => editFollowUp(rhinoUserRequest(text))?.diagnostic === true;

/** A different user topic ends the segment. Assistant text cannot establish a Rhino target. */
export function rhinoModelingSegment(history: readonly ChatMessage[], conversationId: string, desktop: boolean, currentText = '') {
  const continuations: ChatMessage[] = [];
  const subjects = new Set<string>();
  const currentSubject = editFollowUp(rhinoUserRequest(currentText))?.subject;
  if (currentSubject) subjects.add(currentSubject);
  let nativeRoute = false;
  let boundDocument = false;
  let builtInReply = false;
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index];
    if (message.conversationId !== conversationId) continue;
    if (message.role === 'assistant') {
      boundDocument ||= message.thinkingSteps?.some(step => step.id === message.id + ':thinking:rhino-connection' && step.status === 'completed') === true
        || message.toolCalls.some(call => call.toolName.startsWith('rhino_native_') && call.status === 'completed');
      builtInReply ||= message.toolCalls.some(call => call.toolName === 'rhino_native_headless_build' && call.status === 'completed');
      nativeRoute ||= message.thinkingSteps?.some(step => step.id === `${message.id}:thinking:rhino-connection`) === true
        || message.toolCalls.some(call => call.toolName.startsWith('rhino_') && call.status === 'completed');
    }
    if (message.role !== 'user' || message.id.startsWith('chat-user-steering-')) continue;
    // Local review/playback does not replace the original modeling request.
    if (desktop && !message.attachments.length && isRhinoDocumentFollowUp(history[index + 1])
      && history[index + 1].conversationId === conversationId) continue;
    // A clarification about a failed save does not replace the user's build brief.
    if (desktop && !message.attachments.length
      && history[index + 1]?.role === 'assistant'
      && history[index + 1].toolCalls.some(call => call.toolName === 'desktop_control')
      && pendingRhinoWrite(history, conversationId, index + 2)) continue;
    const request = rhinoUserRequest(message.content);
    // A complete, bound draft brief may itself say “continue modeling”. It
    // still identifies the subject and images after earlier history expires.
    const boundBrief = boundDocument && namesRhinoTarget(request) && requestsIndependentRhinoDraft(request)
      && message.attachments.some(a => a.type === 'image') && isSelectedRhinoBuildRequest(request);
    if (!boundBrief && (isRhinoModelingContinuation(request) || requestsRhinoRefinement(request))) {
      const subject = editFollowUp(request)?.subject;
      if (subject) subjects.add(subject);
      continuations.push(message);
      builtInReply = false;
      boundDocument = false;
      nativeRoute = false;
      continue;
    }
    if (subjects.size) {
      const target = positiveTarget(request).toLowerCase();
      if ([...subjects].some(subject => !target.includes(subject))) return { reachedBoundary: true, requests: [] };
    }
    // Older home chats could bind Rhino after a terse image-based build request.
    const legacyBuild = builtInReply && !blocksRhinoModeling(request) && !questionOrExplanation.test(request)
      && message.attachments.some(a => a.type === 'image') && /(?:按图|照图|根据.{0,8}图)(?:帮我)?建(?!议)/.test(request);
    const modeled = legacyBuild || requestsRhinoReferenceInspection(request)
      || (boundDocument && isSelectedRhinoBuildRequest(request))
      || (isCanvasRhinoModelingRequest(request) && (!desktop || namesRhinoTarget(request) || nativeRoute));
    return { reachedBoundary: true, requests: modeled ? [...continuations, message] : [] };
  }
  return { reachedBoundary: false, requests: [] };
}

export const resumesRhinoTask = (text: string) => /^(?:请\s*)?(?:继续(?:做|吧)?|接着做|continue|go ahead)[！!。.]?$/i.test(rhinoUserRequest(text));

// A named live target can start a modeling segment. A short edit can only
// inherit one. Check restrictions before removing negative clauses.
function refinementIntent(request: string): 'live' | 'follow-up' | false | undefined {
  if (editFollowUp(request)) return 'follow-up';
  const live = request.includes('优化') && namesRhinoTarget(request) && selectsOpenRhinoDocument(request);
  if (!live && !/^(?:请\s*)?(?:帮我\s*)?(?:继续完善|(?:继续|接着|再|进一步)\s*优化)(?:一下|下)?(?:吧)?\s*(?:$|[，。；！？,;!?.\n])/.test(request)) return;
  const action = skillBuildText(request);
  if (!action || keepsRhinoGeometryUnchanged(request) || /\b(?:step|stp)\b/i.test(action)
    || /(?:只|仅)(?:需|要)?\s*(?:复评|复核|核对|检查|查看|列出|回答|给.{0,5}(?:建议|方案))/.test(request)
    || /(?:别|不|不要|不用|禁止)\s*(?:再|继续)?\s*(?:改动?|修改|编辑|写入|优化|完善|动手?|执行)(?:模型|几何|文档)?(?:$|[，。；！,;!.\s])/.test(request)) return false;
  if (!live) return 'follow-up';
  const positive = positiveTarget(action);
  if (/附件|上传|优化(?:空间|潜力|方向|方案|效果|可能性)/.test(positive)
    || /(?:别|不|禁止|能|可以|支持)\s*优化/.test(request)
    || !/优化[^，。；,;\n]{0,32}(?:模型|工作件|几何|零件|部件|对象|实体|曲面|网格|选中)|(?:模型|工作件|几何|零件|部件|对象|实体|曲面|网格)\s*(?:再|继续|进一步)?\s*优化/.test(positive)) return false;
  return 'live';
}

export const requestsRhinoRefinement = (text: string) => refinementIntent(rhinoUserRequest(text)) === 'follow-up';

export const requestsSavedRhinoFile = (text: string) =>
  /^(?:请\s*)?(?:把\s*)?(?:(?:给我|发我|发给我|导出|另存(?:为)?)\s*(?:(?:这(?:个|份)|当前|现在的|刚才的|最终的)\s*)?(?:Rhino\s*)?(?:模型文件|3[ＤD]模型文件|\.3dm(?:\s*文件)?)|(?:模型文件|\.3dm(?:\s*文件)?)\s*(?:给我|发给我|另存一份))(?:啊|吧|一下)?[！!。.]?$/i.test(rhinoUserRequest(text));

export const forbidsRhinoExport = (text: string) => {
  const request = rhinoUserRequest(text);
  return /(?:不|不必|别)再?(?:导出|另存|交付|保存)/.test(request) || request.match(negatedRhinoClause)
    ?.some(clause => /导出|另存|交付|保存|\b(?:export|save|deliver)\b/i.test(clause)) === true;
};

/** The user may approve a useful current model before the automatic refinement limit. */
export function acceptsCurrentRhinoResult(text: string) {
  const request = rhinoUserRequest(text);
  if (/[?\uFF1F]|\u5982\u679c|\u5047\u5982|\u7528\u6237\u8bf4|\u600E\u4E48|\u5982\u4F55|\u8FD8\u4E0D\u884C|\u4E0D\u53EF\u4EE5|\u4E0D\u6EE1\u610F|\b(?:if|how|not good|not enough)\b/i.test(request)) return false;
  const acceptance = /(?:\u5C31\u8FD9\u6837|\u5148\u8FD9\u6837|\u5DEE\u4E0D\u591A)(?:\u5C31)?(?:\u884C|\u53EF\u4EE5|\u591F)?|(?:\u5F53\u524D|\u73B0\u5728|\u8FD9\u4E2A\u7A0B\u5EA6|\u8FD9\u4E2A\u6548\u679C|\u8FD9\u6837|\u7C7B\u4F3C\u8FD9\u6837|\u50CF\u8FD9\u6837).{0,12}(?:\u53EF\u4EE5\u4E86|\u5C31\u53EF\u4EE5|\u5C31\u884C|\u591F\u4E86|\u6EE1\u610F)|(?:\u4E0D\u7528|\u4E0D\u8981|\u4E0D\u518D|\u65E0\u9700)\u518D?(?:\u4F18\u5316|\u5B8C\u5584).{0,12}(?:\u63D0\u4EA4|\u4EA4\u4ED8|\u5BFC\u51FA|\u7ED9\u6211)|\u76F4\u63A5.{0,5}(?:\u63D0\u4EA4|\u4EA4\u4ED8|\u7ED9\u6211).{0,8}(?:\u5F53\u524D|\u73B0\u5728\u7684|\u73B0\u6709).{0,8}(?:\u7ED3\u679C|\u6A21\u578B)|\b(?:good enough|looks good|this is fine|accept (?:the )?current)\b/i.test(request);
  if (!acceptance) return false;
  const positive = request.replace(negatedRhinoClause, ' ').replace(/(?:\u4E0D\u7528|\u4E0D\u8981|\u4E0D\u518D|\u65E0\u9700)\s*(?:\u7EE7\u7EED|\u518D)?\s*(?:\u4F18\u5316|\u5B8C\u5584|\u6539\u52A8|\u4FEE\u6539|\u8C03\u6574)/g, ' ');
  return !/\u4FEE\u6B63|\u4FEE\u590D|\u8C03\u6574|\u4FEE\u6539|\u66FF\u6362|\u6DFB\u52A0|\u65B0\u589E|\u8865\u4E0A|\u5F00\u5B54|(?:\u518D|\u8FD8\u8981|\u7EE7\u7EED).{0,8}(?:\u6539|\u8C03|\u4F18\u5316|\u5B8C\u5584)|\u6539\u6210|\u6539\u4E3A|\b(?:fix|adjust|modify|replace|add|change)\b/i.test(positive);
}

export function isRhinoModelingContinuation(text: string) {
  const request = rhinoUserRequest(text);
  const refinement = refinementIntent(request);
  if (refinement !== undefined) return refinement === 'follow-up';
  const openingClause = request.split(/[，。；！？,;!?\n]/, 1)[0];
  if (blocksRhinoModeling(request) || questionOrExplanation.test(openingClause)) return false;
  if (acceptsCurrentRhinoResult(request) || shortContinuation.test(request) || resumesRhinoTask(request) || requestsSavedRhinoFile(request)) return true;
  const positive = request.replace(negatedRhinoClause, ' ').trim();
  if (nonCadModel.test(positive)) return false;
  const referencesWork = previousWork.test(positive) && cadWork.test(positive);
  return (referencesWork && (/^(?:请\s*)?(?:继续|接着|continue\b|resume\b)/i.test(positive) || cadAction.test(positive)))
    || (selectsOpenRhinoDocument(positive) && namesRhinoTarget(positive) && cadAction.test(positive))
    || /^(?:请\s*)?(?:只|仅)?\s*(?:复评|复核|导出|另存为|review|reassess|export|save as).{0,32}\.3dm\b/i.test(positive);
}

const documentExclusion = /(?:不要|不用|无需|不需要|先别|先不|(?<!分)别|勿|禁止|不能|不允许|\b(?:don't|do not|never)\b)[^，。；;,.！!\n]*/gi;
const positiveTarget = (text: string) => rhinoUserRequest(text).replace(documentExclusion, ' ');

export function requestsIndependentRhinoDraft(text: string) {
  const request = rhinoUserRequest(text);
  const separate = /(?:独立|单独|隔离)(?:的)?\s*(?:(?:Rhino|犀牛|3DM)\s*)?草稿|无界面|后台|\b(?:headless|in (?:the )?background|(?:independent|separate|isolated|background)\s+(?:Rhino\s+)?draft)\b/i;
  return separate.test(positiveTarget(request)) || (request.match(documentExclusion) ?? []).some(clause =>
    /(?:修改|写入|动|使用|操作|在|改).{0,12}(?:当前|已打开|现有).{0,12}(?:文档|文件)|\b(?:modify|edit|write to|use|touch)\s+(?:the\s+)?(?:current|active|open)\s+(?:Rhino\s+)?(?:document|file)\b/i.test(clause));
}

export function selectsOpenRhinoDocument(text: string) {
  const request = positiveTarget(text);
  if (namedDocumentSelection.test(request)) return Boolean(selectedRhinoDocumentName(text));
  return /(?:在|写入|修改|优化|使用|用|选|对).{0,10}(?:当前|已打开).{0,10}(?:Rhino|犀牛)?.{0,4}(?:文档|文件)|(?:Rhino|犀牛).{0,6}(?:当前|已打开).{0,4}(?:文档|文件)|\b(?:current|open|active) Rhino(?:\s*[89])? (?:document|file)\b/i.test(
    request,
  );
}

const namedDocumentSelection = /(?:在|使用|用|修改|编辑|切换到|选择)\s*(?:已打开的?\s*)?(?:名为|名称为)\s*["“「]([^"”」\r\n]{1,120})["”」]\s*(?:的\s*)?(?:Rhino|犀牛)?\s*(?:文档|文件)|\b(?:in|use|edit|select)\s+(?:the\s+)?(?:open\s+)?Rhino(?:\s*[89])?\s+(?:document|file)\s+(?:named|called)\s+"([^"\r\n]{1,120})"/i;
/** A quoted document name selects an already open document; it never authorizes opening a path. */
export function selectedRhinoDocumentName(text: string): string | undefined {
  const request = positiveTarget(text);
  const match = namedDocumentSelection.exec(request);
  const name = (match?.[1] || match?.[2])?.trim();
  return name && !/[\\/]/.test(name) && [...name].every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127) ? name : undefined;
}

// A review can finish without a geometry change when the user asks to
// deliver the existing state. "Editable" describes the file, not an edit.
export function requestsRhinoAsIsDelivery(text: string) {
  const request = rhinoUserRequest(text);
  if (forbidsRhinoExport(request) || /[?？]|如果|假如|如何|怎么|能否|是否要|不(?:按|以|照)|\b(?:if|how|whether)\b/i.test(request)) return false;
  if (!/(?:按|以|照)\s*(?:现状|原样|(?:当前|现在|现有)(?:的|实际)?(?:状态|版本|样子|结果|模型|草稿))\s*(?:直接)?\s*(?:交付|导出|另存|保存)|(?:交付|导出|另存|保存)\s*(?:当前|现有)(?:的|实际)?(?:状态|版本|结果|草稿|工作稿)|\b(?:export|save|deliver)\b[^.!?\n]{0,48}\b(?:as[- ]is|current (?:state|version))\b/i.test(request)) return false;
  const actions = request.replace(/可编辑|\beditable\b/gi, '')
    .replace(/(?:不要|无需|不必|不用|不再|不|勿|别|\b(?:do not|don't|without)\s+)\s*(?:再|继续)?(?:修改|改动|优化|调整|完善|补齐|重建|添加|新增|加|写入|editing|changing|modify|edit|change)/gi, '');
  return !requiresRhinoContinuationWrite(actions)
    && !/改为|改成|补齐|优化|完善|重画|开孔|扩孔|移动|挪动|写入|(?:然后|再|接着|顺便|同时|并)\s*(?:改|加|补|做)|\b(?:build|create|change|edit|move|refine)\b/i.test(actions);
}

export const requestsRhino3dmExport = (text: string) =>
  /(?:导出|另存|\bexport\b|\bsave as\b).{0,28}\b3dm\b/i.test(rhinoUserRequest(text).replace(negatedRhinoClause, ' '));

export const declinesRhinoReference = (text: string) =>
  /(?:不需要|不用|无需|别|不要|取消)\s*(?:再)?\s*(?:用|看|按|参考|使用|对照)?\s*(?:原图|旧图|参考图|图片|图纸|附图)|\b(?:without|ignore|do not (?:use|review))\s+(?:the\s+)?(?:(?:original|old)\s+)?(?:references?|images?|photos?)\b/i.test(rhinoUserRequest(text));

export type RhinoContinuation = { requestedMajor?: 8 | 9; useExistingWorkspace: boolean; restartFrom?: string; targetMode?: 'draft' | 'live'; inspectOnly?: boolean };

const negatedRhinoClause = /(?:不要|不用|无需|不需要|先别|先不|(?<!分)别(?=再?(?:删|移除|清))|勿|禁止|不能|不允许|\b(?:don't|do not|never)\b)[^，。；;,.！!\n]*/gi;
const removal = /清空|清除|删(?:除|掉)?|移除|\b(?:clear|delete|remove|empty)\b/i;

export const forbidsRhinoRemoval = (text: string) =>
  rhinoUserRequest(text).match(negatedRhinoClause)?.some(clause => removal.test(clause)) === true;

export const requestsRhinoRemoval = (text: string) =>
  removal.test(rhinoUserRequest(text).replace(negatedRhinoClause, ' '));

export const keepsRhinoGeometryUnchanged = (text: string) =>
  requestsRhinoReferenceInspection(text) ||
  /(?:不要|不许|不用|无需|不需要|先别|先不|停止|勿|禁止|不能|不允许|(?:^|[，。；;]\s*)别)\s*(?:再|继续)?\s*(?:改动|修改|变更|改变|编辑|重建)\s*(?:现有|当前|原有|任何)?\s*(?:模型|几何|文档|工作件|草稿|对象|零件)|^(?:请\s*)?(?:只|仅)\s*(?:复评|复核|核对|导出|另存)|\b(?:do not|don't|never)\s+(?:change|modify|edit|rebuild)\s+(?:the\s+)?(?:model|geometry|document)|\b(?:review|export) only\b/i.test(rhinoUserRequest(text));

export function requiresRhinoContinuationWrite(text: string) {
  const request = rhinoUserRequest(text);
  const refinement = refinementIntent(request);
  if (refinement !== undefined) return !!refinement;
  return !acceptsCurrentRhinoResult(request) && !keepsRhinoGeometryUnchanged(request) && (requestsRhinoRemoval(request)
    || isSelectedRhinoBuildRequest(request)
    || (isCanvasRhinoModelingRequest(request) && /建模|新建|创建|制作|(?:做|建).{0,12}模型|\b(?:build|create|make|model this)\b/i.test(request.replace(negatedRhinoClause, ' ')))
    || /修正|修复|调整|修改|编辑|重做|重建|替换|添加|新增|补上|\b(?:fix|adjust|modify|edit|redo|rebuild|replace|add)\b/i
      .test(request.replace(negatedRhinoClause, ' ')));
}

/** Empty is a valid outcome only for an affirmative removal-only request. A
 * clear-then-rebuild may pass through empty but still owes a model at delivery. */
export function headlessDeliveryIntent(text: string) {
  const request = rhinoUserRequest(text);
  const forbidden = forbidsRhinoRemoval(request);
  const positive = request.replace(negatedRhinoClause, ' ');
  const mentionsRemoval = removal.test(positive);
  const removes = mentionsRemoval && isRhinoDocumentWriteRequest('Rhino ' + positive);
  const retain = /保留|留下|留着|保持|\b(?:keep|retain|preserve|leave)\b/i.test(positive);
  const clearAll = removes && /清空|(?:删(?:除|掉)?|移除|清除)\s*(?:全部|所有)|(?:全部|全都|统统)\s*(?:删|移除)|\b(?:clear|empty)\s+(?:the\s+)?(?:draft|model|workspace|document|scene)\b|\b(?:delete|remove)\s+(?:all|every|everything)\b/i.test(positive);
  const construct = /建模(?!草稿|工作区|文档)|重建|新建|创建|生成|建造|制作|替换|换成|换上|改成|做成|添加|新增|加上|补上|导出|交付|\b(?:build|rebuild|create|make|replace|reconstruct|add|export|deliver)\b/i.test(positive);
  // A second, different instruction must not inherit authorization to finish empty.
  const clauses = positive.split(/[，。；;,！!\n]|(?:然后|之后|接着)|\b(?:then|and then)\b/i).map(s => s.trim()).filter(Boolean);
  const removalOnly = removes && !construct && !retain && !forbidden && clauses.every(clause => removal.test(clause));
  return {
    protectRemove: forbidden || retain || (!clearAll && (mentionsRemoval || construct || isCanvasRhinoModelingRequest(positive))),
    allowEmptyResult: removalOnly,
    allowSoleRemoval: removalOnly && !clearAll,
  };
}

export function requestedRhinoMajor(text: string): 8 | 9 | undefined {
  const { positive, declined } = modelingTargets(text);
  if (declined.has('rhino')) return undefined;
  const request = positive.replace(negatedRhinoClause, ' ');
  const versions = new Set(Array.from(request.matchAll(/(?:\brhino?(?:ceros)?\s*|犀牛\s*)([89])(?!\d)/gi), match => match[1]));
  if (versions.size !== 1) return undefined;
  return versions.has('9') ? 9 : 8;
}

export function namesRhinoTarget(text: string) {
  const { positive, declined } = modelingTargets(text);
  if (declined.has('rhino')) return false;
  const request = positive.replace(negatedRhinoClause, ' ');
  return /\brhino(?:ceros)?(?:\s*[89])?\b|\brhin\s*[89]\b|犀牛|\bgrasshopper\b/i.test(request);
}

/** An explicit comparison of reference views with a Rhino workpiece is a native read. */
export function requestsRhinoReferenceInspection(text: string) {
  const request = rhinoUserRequest(text);
  return namesRhinoTarget(request) && !blocksRhinoModeling(request) && !questionOrExplanation.test(request)
    && /参考图|附图|照片|张图|视图|reference (?:views?|images?|photos?)/i.test(request)
    && /复查|复评|复核|核对|对照|对比|比对|检查|\b(?:compare|inspect|review)\b/i.test(request)
    && /模型|外形|轮廓|外观|几何|工作件|\b(?:model|geometry|silhouette)\b/i.test(request)
    && !/(?:建模|创建|重建|改动|修改|调整|修正|修复|导出|另存|\b(?:build|create|modify|fix|export|save)\b)/i.test(request.replace(negatedRhinoClause, ' '));
}

const directRhinoBuild = /(?:用|在|调用)\s*(?:本地|本机)?\s*(?:rhino(?:ceros)?|犀牛)\s*[89]?\s*(?:后台|里|中)?\s*(?:帮我)?建(?:一)?(?:个|件|块|套|根|座)/i;

// A selected modeling skill supplies the target, never the action. Keep shorthand
// imperatives separate from the ordinary Canvas/desktop classifier.
function directObjectBuild(request: string) {
  if (/^(?:please\s+)?(?:build|create|model|make)\s+(?:me\s+)?(?:an?|the|this)\s+\S/i.test(request)) return true;
  const prefix = /^(?:请你?|麻烦你?|帮我|给我|为我|直接|现在|先|再){1,3}/;
  return request.split(/[，。；,;！!\n]/).some(clause => {
    const action = clause.replace(/\s+/g, '').replace(prefix, '')
      .replace(/^(?:(?:按|照|根据|参考).{0,12}图|在.{0,12}(?:草稿|文档)(?:里|中)?)/, '').replace(prefix, '');
    return /^(?:建|做|创建|制作|搭建|生成)一?(?:个|款|件|把|盏|只|套|台|座|根|块|辆)./.test(action);
  });
}

function skillBuildText(text: string) {
  const raw = rhinoUserRequest(text);
  if (blocksRhinoModeling(raw) || questionOrExplanation.test(raw)
    || /[?？]|吗[。！\s]*$|是否|如果|假设|要多久|只读|只看|只要(?:思路|方案)|先不动|先别动|不(?:用|要|必)动手/.test(raw)) return '';
  const positive = modelingTargets(raw).positive.replace(negatedRhinoClause, ' ').trim();
  // A standalone correction of the last failed script describes a build retry.
  // Keep all other script mentions, including requests to deliver code, excluded.
  const request = namesRhinoTarget(positive) && /(?:继续|接着|重新)\s*建模/.test(positive)
    ? positive.replace(/(^|[，。；,;\n])\s*(?:请)?(?:修正|修复)(?:上次|上一轮|刚才)的?脚本(?:错误|报错)\s*(?=$|[，。；,;\n])/g, '$1')
    : positive;
  if (nonCadModel.test(request)
    || /\b(?:blender|forma|maya|houdini|solid\s*works|fusion\s*360|sketchup|cinema\s*4d|c4d|3ds\s*max|freecad|onshape|zbrush|keyshot|figma|cadquery|openscad|autocad)\b|\.blend\b|其他软件|别的软件/i.test(request)
    || /教程|提示词|工作流|脚本|代码|步骤|计划|介绍|说明|分析|建议|思路|方法|讲解|解释|咨询|翻译|改写|润色|\b(?:tutorial|prompt|workflow|script|code|plan|explain)\b/i.test(request)
    || /文案|文章|文档模板|表格|图表|报告|网站|网页|界面|应用|程序|插件|项目|文件夹|仓库|数据库|智能体|技能|海报|视频|动画|概念图|示意图|效果图|插画|草图方案|\b(?:website|app|image|video|poster|presentation|pptx?|docx?|xlsx?|pdf)\b/i.test(request)
    || /(?:生成|画|制作|创建|做|建).{0,18}(?:图片|渲染图|草图|图标|图案|示例|清单|表单|方案)/.test(request)) return '';
  return request;
}

export function isSelectedRhinoBuildRequest(text: string) {
  const request = skillBuildText(text);
  return !!request && (directObjectBuild(request) || isCanvasRhinoModelingRequest(request)) && isRhinoDocumentWriteRequest(text);
}

export function isCanvasRhinoModelingRequest(text: string, followsModeling = false) {
  const raw = rhinoUserRequest(text);
  const refinement = refinementIntent(raw);
  if (refinement !== undefined) return refinement === 'live' || refinement === 'follow-up' && followsModeling;
  if (blocksRhinoModeling(raw)) return false;
  const request = (namesRhinoTarget(raw) ? modelingTargets(raw).positive : raw).replace(
    /(?:不要|不用|无需|不需要|先别|先不|\bdon't\b|\bdo not\b)\s*[^，。；;\n]*/gi,
    '',
  ).trim();
  if (!request || /(?:教程|提示词|工作流|写.{0,12}脚本|\b(?:tutorial|prompt|workflow)\b)/i.test(request)) return false;
  if (/\bmodel\b.{0,40}\b(?:in|using|with)\s+(?:rhino|rhinoceros)\b/i.test(request)
    && !/(?:\b(?:how|why)\b|如何|怎么|为什么)/i.test(request)) return true;
  if (/(?:生成|制作|画|设计).{0,20}(?:效果图|示意图|概念图|三视图|海报|图片|渲染图)/.test(request)
    && !/(?:先.{0,16}建模|建模.{0,12}(?:后|再|然后)|\brhino\b)/i.test(request)) return false;
  if (followsModeling && isRhinoModelingContinuation(request)) return true;
  if (nonCadModel.test(request)) return false;
  if (!questionOrExplanation.test(request) && directRhinoBuild.test(request)) return true;
  if (!isRhinoDocumentWriteRequest(request)) {
    if (/(?:如何|怎么|为什么|说明|教程|检查|查看|\b(?:how|why|check)\b)/i.test(request)) return false;
    return /先.{0,12}建模.{0,12}(?:再|然后|之后)|(?:建|造)(?:个|一根|一段|一条)\s*(?:圆柱|球体|立方体|长方体|曲线|曲面)/i.test(request)
      || /(?:在|用|通过)\s*(?:rhino|犀牛|grasshopper).{0,36}(?:建个|建出来|做进|做出来|嵌入|并入)/i.test(request)
      || (followsModeling && /(?:截面|壁厚|边缘|外壳|孔|槽|零件|按钮).{0,18}(?:一点|一些|\d+\s*(?:mm|cm|毫米|厘米)|加宽|缩小|放大|内缩|嵌入)/i.test(request));
  }
  if (subdWriteIntent.test(request)) return true;
  if (/(?:在|用|通过|打开)\s*(?:rhino|犀牛|grasshopper)|\b(?:rhino|grasshopper|cad)\b.{0,24}\b(?:build|create|edit|model|geometry|part)\b|(?:建模|3[ -]?d\s*(?:模型|model)|三维模型|几何模型)|(?:做|建|重建|修改|编辑|调整|转成|转为).{0,12}(?:模型|三维|实体|曲面|曲线|圆柱|球体|立方体|长方体)|\b(?:build|create|rebuild|reconstruct|make|modify|edit)\b.{0,50}\b(?:3[ -]?d|geometry|solid|cylinder|sphere|brep)\b/i.test(request)) return true;
  if (/外壳|壳体|面板/.test(request) && /(?:开|切|挖|钻)(?:出|个|一个)?(?:贯穿|通)?(?:孔|槽)|凹座|并入|合并|做成一体/.test(request)) return true;
  return followsModeling && /截面|壳体|外壳|倒角|圆角|装配|壁厚|零件|零部件|凹座|布尔|开孔|(?:按钮|按键).{0,8}(?:嵌入|移到|内缩)|\b(?:fillet|chamfer|boolean|shell|section|assembly)\b/i.test(request);
}

// A three-view drawing may be input to modeling or a requested set of outputs.
// Do not let a preceding modeling instruction turn an output into a missing attachment.
export const hasRhinoThreeViewSource = (text: string) =>
  /(?:根据|按照?|照着|对照|参考|看着|依据|基于)(?:(?!建模|生成|展示|给我|输出|导出|提供(?!的))[^，。；,;\n]){0,16}三视图|(?:提供的|上传的|给的|附的|画布上的|附件中的|原始|这张|这套)三视图|三视图\s*(?:为准|为参考|作为参考|(?:帮我)?(?:重新)?建模|建一个|还原|生成.{0,8}模型)/u.test(text);

/** An explicit reference dependency can exist even when the user forgot to attach the image. */
export const requestsRhinoModelingReference = (text: string) => {
  const request = rhinoUserRequest(text).replace(/(?:不需要|不用|无需|别|不要)\s*(?:用|按|看|参考)?\s*(?:三视图|多视图|参考图|原图|图片|图纸|附图)|\b(?:without|ignore)\s+(?:(?:the|any)\s+)?(?:three[- ]views?|reference (?:images?|photos?))/gi, '');
  return hasRhinoThreeViewSource(request) || /多视图|(?:根据|按照|照着|对照|按|参考|用|看着).{0,16}(?:参考图|原图|图片|图纸|附图|画布.{0,6}图)|按图|\b(?:three[- ]views?|orthographic views?|reference images?|reference photos?|attached (?:images?|photos?|drawings?))\b/i.test(request);
};

/** Explicit geometry creation/editing must not become image editing merely
 * because a reference image is attached or the request contains "image". */
export function hasRhinoVisualDeliverable(text: string) {
  const request = rhinoUserRequest(text);
  return !defersVisualGeneration(request) && /(?:渲染|效果图|生图|出图|生成.{0,12}(?:图片|图像)|\b(?:render(?:ing)?|visuali[sz]ation)\b|\b(?:generate|edit)\b.{0,12}\b(?:image|picture)\b)/i.test(request);
}

export function isRhinoGeometryOnlyRequest(text: string) {
  const request = rhinoUserRequest(text);
  const positive = request.replace(/(?:\u4e0d\u8981|\u4e0d\u7528|\u65e0\u9700|\u4e0d\u9700\u8981|\u5148\u522b|\u5148\u4e0d|don'?t|do not)\s*(?:\u5e2e\u6211|\u8fdb\u884c)?\s*(?:\u5efa\u6a21|model(?:ing)?)/gi, ' ');
  const geometry = /(?:\u5efa\u6a21|\u5efa.{0,16}\u6a21\u578b|\u5efa\u6210.{0,12}(?:\u6a21\u578b|\u4e09\u7ef4|3d)|(?:\u521b\u5efa|\u751f\u6210|\u642d\u5efa|\u91cd\u5efa|\u505a|\u8f6c\u6210|\u8f6c\u4e3a).{0,24}(?:\u4e09\u7ef4|3d|\u6a21\u578b|\u51e0\u4f55)|\b(?:build|create|rebuild|reconstruct|make|convert|model|modify|edit)\b.{0,60}\b(?:3[ -]?d|geometry|cad|rhino|model)\b|\b(?:grasshopper|gh)\b|\u8349\u8722)/i.test(positive);
  // A combined modeling-and-rendering request still needs the visual path.
  return (geometry || subdWriteIntent.test(positive)) && !hasRhinoVisualDeliverable(request);
}

/** Preserve the active viewport mode unless the user specifically requests a Rendered-mode capture. */
export const isRhinoExplicitRenderedCaptureRequest=(text:string)=>/(?:\u5207\u6362|\u6539\u6210|\u6539\u4e3a|\u8bbe\u4e3a|\u8bbe\u7f6e\u4e3a|\u4f7f\u7528|\u7528|\u6309)\s*(?:\u5230\s*)?(?:\u6e32\u67d3|\brendered\b)\s*(?:\u6a21\u5f0f|\u89c6\u56fe|\u663e\u793a\u6a21\u5f0f)|\b(?:switch|set|use)\b.{0,32}\b(?:to\s+)?rendered\s+(?:mode|viewport|display\s+mode)\b|\bcapture\b.{0,48}\b(?:in\s+)?rendered\s+(?:viewport\s+)?mode\b/i.test(rhinoUserRequest(text));

// An inspection *after* an explicit build is a verification step. Do not infer
// permission to build from an inspection of an existing model or a tutorial.
function buildsBeforeInspection(raw: string, request: string) {
  const inspection = /检查|查看|\b(?:inspect|check)\b/i.exec(request);
  if (!inspection || !skillBuildText(raw)) return false;
  const before = request.slice(0, inspection.index).trim().replace(/^(?:(?:请你?|麻烦你?|帮我|给我|为我|先|现在|直接)\s*){1,4}/, '');
  if (!/^(?:使用|调用|用|在|通过)\s*(?:本地|本机)?\s*(?:rhino(?:ceros)?|犀牛)\s*[89]?/i.test(before)
    || /读取|列出|查询|只(?:需|要)?看|仅(?:需|要)?看|建模(?:了|的|结果|质量|过程|效果|文件|进度)/.test(before)) return false;
  const build = before.split(/[。；;\n]/, 1)[0].indexOf('建模');
  return directRhinoBuild.test(before) || (build >= 0 && /[，。；,;\n后再并]/.test(before.slice(build + 2)));
}

/** Requests that need Rhino document/GH write tools, not read-only context. */
export function isRhinoDocumentWriteRequest(text: string) {
  const raw = rhinoUserRequest(text);
  const refinement = refinementIntent(raw);
  if (refinement !== undefined) return !!refinement;
  const request = raw.replace(negatedRhinoClause, ' ');
  // Preflight stays conservative; questions/analysis are not document mutations.
  if (/(?:如何|怎么|为什么|解释|说明|教程|步骤|分析|查询|查看|读取|列出|检查|\b(?:how|why|explain|describe|list|inspect|analy[sz]e|check)\b)/i.test(request)
    && !/(?:直接|立即|现在|马上).{0,8}(?:执行|创建|建模|修改|删除)|\b(?:execute|apply)\b/i.test(request)
    && !buildsBeforeInspection(raw, request)) return false;
  if (!request) return false;
  if (directObjectBuild(request) && skillBuildText(request)) return true;
  if (!questionOrExplanation.test(request) && !nonCadModel.test(request) && directRhinoBuild.test(request)) return true;
  if (isRhinoGeometryOnlyRequest(request)) return true;

  const visualOnly = /(?:\b(?:render|rendering|visuali[sz]ation|generate|create|edit)\b.{0,32}\b(?:image|picture|render)\b|(?:\u6e32\u67d3|\u6548\u679c\u56fe|\u751f\u56fe|\u51fa\u56fe|\u751f\u6210.{0,12}(?:\u56fe\u7247|\u56fe\u50cf)))/i.test(request);
  const explicitModeling = /(?:\b(?:model|modeling|build|rebuild|reconstruct|create|make|convert)\b.{0,48}\b(?:3d|geometry|cad|rhino|model|object|part)\b|(?:\u5efa\u6a21|\u5efa.{0,12}(?:\u6a21\u578b|\u7269\u4f53|\u5bf9\u8c61|\u96f6\u4ef6)|\u65b0\u5efa.{0,12}(?:\u6a21\u578b|\u7269\u4f53|\u5bf9\u8c61|\u96f6\u4ef6)|\u521b\u5efa.{0,12}(?:\u6a21\u578b|\u7269\u4f53|\u5bf9\u8c61|\u96f6\u4ef6)|\u751f\u6210.{0,12}(?:\u6a21\u578b|\u7269\u4f53|\u5bf9\u8c61|\u96f6\u4ef6)))/i.test(request);
  if (visualOnly && !explicitModeling) return false;
  const shellInterfaceEdit = /外壳|壳体|面板/.test(request)
    && /(?:开|切|挖|钻)(?:出|个|一个)?(?:贯穿|通)?(?:孔|槽)|并入|合并|(?:做|连|合|融)(?:成|为)一体/.test(request);
  if (shellInterfaceEdit) return true;

  const mutation = /(?:\u5220\u9664|\u79fb\u9664|\u6e05\u7a7a|\u79fb\u52a8|\u65cb\u8f6c|\u7f29\u653e|\u53d8\u6362|\u4fee\u6539|\u7f16\u8f91|\u66f4\u6539|\u66ff\u6362|\u5408\u5e76|\u62c6\u5206|\u5012\u89d2|\u5012\u5706|\u5e03\u5c14|\u653e\u6837|\u626b\u63a0|\u62c9\u4f38|\u9690\u85cf|\u663e\u793a|\u4fdd\u5b58|\u53e6\u5b58|\u5bfc\u51fa|\u5bfc\u5165|\u8bbe\u7f6e|\u8d4b\u4e88|\u4e0a\u8272|\u7740\u8272|\u6539\u6210|\u5efa\u4e00\u4e2a|\u505a\u4e00\u4e2a|\u6dfb\u52a0|\u63d2\u5165|\u521b\u5efa|\u65b0\u5efa|\u751f\u6210|\u8c03\u6574|\u91cd\u547d\u540d|\u70b8\u5f00|\u5206\u89e3|\u590d\u5236|\u955c\u50cf|\u9635\u5217|\u4fee\u526a|\u5ef6\u4f38|\u5706\u89d2|\u504f\u79fb|\u6295\u5f71|\b(?:change|modify|edit|create|make|build|add|insert|delete|remove|clear|move|rotate|scale|transform|join|split|fillet|boolean|loft|sweep|extrude|hide|show|save|export|import|set|assign|color|rename|duplicate|mirror|array|trim|extend|offset)\b)/i.test(request);
  const target = /(?:rhino|grasshopper|\bgh\b|\b3d\b|\bcad\b|\u6a21\u578b|\u5efa\u6a21|\u7269\u4f53|\u5bf9\u8c61|\u5b9e\u4f53|\u51e0\u4f55|\u66f2\u7ebf|\u66f2\u9762|\u7f51\u683c|\u56fe\u5c42|\u6750\u8d28|\u573a\u666f|\u6587\u6863|\u89c6\u7a97|\u89c6\u53e3|\u9009\u4e2d|\u6240\u9009|\u5f53\u524d\u5bf9\u8c61|\u96f6\u4ef6|\u7ec4\u4ef6|\u5b83|\u8fd9\u4e2a)/i.test(request);
  return mutation && (target || /\u5efa.{0,8}\u4e00\u4e2a|\u505a.{0,8}\u4e00\u4e2a|\u521b\u5efa|\u65b0\u5efa|\u6dfb\u52a0|\u751f\u6210|\b(?:create|build|make|add)\b/i.test(request));
}

/** Concise explanation for the Rhino panel when native document writes are unavailable. */
export function rhinoWriteCapabilityNotice(hostVersion: string, nativeConnected: boolean) {
  const match = hostVersion.match(/^(\d+)\.(\d+)/);
  const major = match ? Number(match[1]) : 0;
  const minor = match ? Number(match[2]) : 0;
  if (major === 8 && minor < 19) {
    return `\u68c0\u6d4b\u5230 Rhino ${hostVersion}\u3002\u5f53\u524d\u7248\u672c\u4f4e\u4e8e RhinoAI/Rhino-MCP-Platform \u652f\u6301\u7684 Rhino 8 \u57fa\u7ebf 8.19\uff0c\u672c\u6b21\u8bf7\u6c42\u65e0\u6cd5\u5728 Rhino \u4e2d\u81ea\u52a8\u5efa\u6a21\u3002\u8bf7\u5347\u7ea7 Rhino 8 \u81f3 8.19 \u6216\u66f4\u65b0\u7248\u672c\uff0c\u7136\u540e\u5b89\u88c5/\u66f4\u65b0 Rhino-MCP-Platform\u3002`;
  }
  const connection = nativeConnected
    ? '\u5f53\u524d\u539f\u751f MCP \u53ea\u58f0\u660e\u4e86\u8bfb\u53d6\u5de5\u5177\uff0c\u672a\u63d0\u4f9b\u6a21\u578b\u5199\u5165\u80fd\u529b\u3002\u8bf7\u66f4\u65b0/\u5b89\u88c5 Rhino-MCP-Platform\uff0c\u786e\u8ba4\u63d2\u4ef6\u5df2\u52a0\u8f7d\uff0c\u91cd\u542f Rhino \u540e\u8fd0\u884c MCPStart\u3002'
    : '\u672a\u8fde\u63a5\u5230 RhinoAI/Rhino-MCP-Platform \u7684\u6a21\u578b\u5199\u5165\u670d\u52a1\u3002\u8bf7\u68c0\u67e5\u63d2\u4ef6\u5df2\u5b89\u88c5\u5e76\u52a0\u8f7d\uff0c\u91cd\u542f Rhino \u540e\u8fd0\u884c MCPStart\u3002';
  return `\u5f53\u524d Rhino ${hostVersion || '\u7248\u672c\u672a\u77e5'} \u6ca1\u6709\u53ef\u7528\u7684\u5efa\u6a21/\u6587\u6863\u5199\u5165\u5de5\u5177\u3002${connection}\u672c\u6b21\u5df2\u963b\u6b62\u53d1\u9001\uff1b\u4e0d\u4f1a\u53ea\u8fd4\u56de\u624b\u52a8\u811a\u672c\uff0c\u4e5f\u4e0d\u4f1a\u8c0e\u79f0\u6a21\u578b\u5df2\u5efa\u597d\u3002`;
}

export const isRhinoBlankViewportError = (error: unknown) => /Rhino (?:(?:Rendered|Shaded|current) )?viewport capture is blank/i.test(String(error));

/** A surface is valid geometry too; require a closed Brep only when explicit. */
export const isRhinoClosedSolidRequest=(text:string)=>/(?:\u5b9e\u4f53|\u95ed\u5408.{0,4}(?:\u66f2\u9762|brep|\u6a21\u578b)|\u5c01\u95ed.{0,6}(?:\u5b9e\u4f53|brep|\u6a21\u578b)|\bclosed\s+(?:solid|brep)\b|\bsolid(?:\s+brep)?\b)/i.test(rhinoUserRequest(text));



/** Keep an explicitly requested GH workflow editable instead of silently replacing it with hidden code. */
export const isExplicitGhComponentsRequest=(text:string)=>{
  const request=rhinoUserRequest(text);
  const gh=/(?:\bgrasshopper\b|\bgh\b|\u8349\u56fe\u7f16\u8f91\u5668)/i.test(request);
  if(!gh)return false;
  const asksForInformation=/(?:\u600e\u4e48|\u5982\u4f55|\u4e3a\u4ec0\u4e48|\u80fd\u4e0d\u80fd|\u662f\u4ec0\u4e48|\u67e5\u770b|\u68c0\u67e5|\u641c\u7d22|\u8bf4\u660e|\u89e3\u91ca|\u5206\u6790|\u5217\u51fa|\bhow\b|\bwhy\b|\bwhat\b|\bexplain\b|\binspect\b|\bcheck\b|\bsearch\b|\blist\b)/i.test(request);
  if(asksForInformation)return false;
  const negatesGh=/(?:\u4e0d\u8981|\u522b|\u4e0d\u7528|\u65e0\u9700|\u4e0d\u9700\u8981|\bdon['?]?t\b|\bdo not\b)[^\n]{0,24}(?:\bgrasshopper\b|\bgh\b|\u8349\u56fe|\u7ec4\u4ef6|\bcomponents?\b)/i.test(request);
  if(negatesGh)return false;
  const componentWork=/(?:\u7ec4\u4ef6|\u8282\u70b9|\u753b\u5e03|\u5b9a\u4e49|\bcomponents?\b|\bnodes?\b|\bdefinition\b)/i.test(request);
  const action=/(?:\u6539|\u505a|\u7528|\u5efa(?:\u6a21|[^\n]{0,8}\u6a21\u578b)|\u521b\u5efa|\u65b0\u5efa|\u751f\u6210|\u505a|\u642d\u5efa|\u6784\u5efa|\u8fde\u63a5|\u7f16\u8f91|\u5b9e\u73b0|\u4fee\u6539|\u4fee\u590d|\u7ee7\u7eed|\u4f7f\u7528|\buse\b|\bbuild\b|\bmake\b|\bcreate\b|\bdesign\b|\bmodel\b|\bedit\b|\bmodify\b|\bimplement\b|\bwire\b|\bconnect\b)/i.test(request);
  const explicitNoCode=/(?:\u522b\u7528\u4ee3\u7801|\u4e0d\u8981\u7528\u4ee3\u7801|\u4e0d\u4f7f\u7528\u4ee3\u7801|\u522b\u7528\s*python|\bwithout\s+code\b|\bdon['?]?t\s+use\s+code\b)/i.test(request);
  return action&&(componentWork||explicitNoCode||gh);
};
