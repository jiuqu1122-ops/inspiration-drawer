import { acceptsCurrentRhinoResult, headlessDeliveryIntent, isCanvasRhinoModelingRequest, isExplicitGhComponentsRequest, isRhinoModelingContinuation, isSelectedRhinoBuildRequest, requestsRhinoRefinement, requestsRhinoReferenceInspection, selectedRhinoDocumentName, selectsOpenRhinoDocument } from './rhinoRequestIntent';
import { describe, expect, it } from 'vitest';
import { isRhinoBlankViewportError, isRhinoDocumentWriteRequest, isRhinoGeometryOnlyRequest, isRhinoExplicitRenderedCaptureRequest, rhinoUserRequest, rhinoWriteCapabilityNotice } from './rhinoRequestIntent';
import { isRhinoCanvasImageRequest } from './useRhinoBridge';
import type { ChatMessage } from '../chat/model/chatTypes';
import { requiresRhinoContinuationWrite, resumesRhinoTask, rhinoModelingSegment } from './rhinoRequestIntent';
import { keepsRhinoGeometryUnchanged, requestedRhinoMajor, requestsIndependentRhinoDraft, requestsRhinoModelingReference } from './rhinoRequestIntent';
import { requestedRhinoViews } from './rhinoRequestedViews';

it.each(['请按三视图建模', '按画布里的三视图重新建模', '根据我提供的三视图生成模型', '对照上传的三视图检查'])(
  'keeps a three-view reference as input only: %s', text => {
    expect(requestsRhinoModelingReference(text)).toBe(true);
    expect(requestedRhinoViews(text)).toEqual([]);
  },
);
it('separates three-view outputs from the reference needed by a modeling instruction', () => {
  const request = '请用 Rhino 建模后给我三视图';
  expect(requestsRhinoModelingReference(request)).toBe(false);
  expect(requestedRhinoViews(request)).toEqual(['front', 'top', 'side']);
  const both = '按原图建模后输出三视图';
  expect(requestsRhinoModelingReference(both)).toBe(true);
  expect(requestedRhinoViews(both)).toEqual(['front', 'top', 'side']);
  const reference = '按提供的三视图建模，再输出三视图，不要俯视图';
  expect(requestsRhinoModelingReference(reference)).toBe(true);
  expect(requestedRhinoViews(reference)).toEqual(['front', 'side']);
});

it.each(['用Rhino建模一个壳','继续修改这个模型','不要修改当前 Rhino 文档，在独立草稿里做','别修改当前 Rhino 文档','别使用名为“原模型”的 Rhino 文档',
  '根据图片建模\n\n[Rhino 只读上下文]\n在当前 Rhino 文档建模'])('keeps ordinary or negated requests independent: %s',text=>{
  expect(selectsOpenRhinoDocument(text)).toBe(false);
});
it.each([
  ['在已打开的名为“鼠标.3dm”的 Rhino 文档中建模','鼠标.3dm'],
  ['Use the open Rhino document named "Housing" to build a cover','Housing'],
])('extracts only an explicitly selected quoted document name: %s',(text,name)=>{
  expect(selectedRhinoDocumentName(text)).toBe(name);expect(selectsOpenRhinoDocument(text)).toBe(true);
});
it('does not turn an export path or a negated named target into live document selection',()=>{
  expect(selectedRhinoDocumentName('导出文件到 "D:/results/Housing.3dm"')).toBeUndefined();
  expect(selectedRhinoDocumentName('不要使用名为“旧模型”的 Rhino 文档')).toBeUndefined();
  expect(selectedRhinoDocumentName('使用名为“D:/models/Housing.3dm”的 Rhino 文档')).toBeUndefined();
  expect(selectsOpenRhinoDocument('使用已打开名为“D:/a”的Rhino文档')).toBe(false);
});

it('routes an explicit local Rhino build or reference inspection according to the requested action', () => {
  const build = '请用本机 Rhino 9 后台建一个毫米单位的工装定位座。';
  expect(isCanvasRhinoModelingRequest(build)).toBe(true);
  expect(isRhinoDocumentWriteRequest(build)).toBe(true);
  expect(isCanvasRhinoModelingRequest('如何用本机 Rhino 9 后台建一个工装定位座？')).toBe(false);
  expect(requestsRhinoReferenceInspection('用 Rhino 9 对照这三张图，检查搭扣外形。')).toBe(true);
  expect(requestsRhinoReferenceInspection('怎么用 Rhino 对照参考图检查模型？')).toBe(false);
  expect(requestsRhinoReferenceInspection('用 Rhino 对照参考图检查外形，然后修改侧面。')).toBe(false);
});

describe('Canvas Chat Rhino routing', () => {
  const resumeDraft = '请调用 Rhino 9 在本会话的独立草稿里，按这两张参考图继续建模这把剃须刀。先核对草稿，保留已有图层，修正上次脚本错误。做出黄绿色弯曲手柄、黑色面板、按键、防滑纹和刀头，按部件分层命名。建好后用透视图和侧视图对照参考图检查，交付可编辑的 3DM。只用官方 Rhino MCP，不改其他文档。';
  it('resumes a failed build without assuming a prior model already exists', () => {
    expect(isRhinoModelingContinuation(resumeDraft)).toBe(true);
    expect(requestsRhinoRefinement(resumeDraft)).toBe(false);
    expect(isCanvasRhinoModelingRequest(resumeDraft, true)).toBe(true);
    expect(headlessDeliveryIntent(resumeDraft).protectRemove).toBe(true);
  });
  it('keeps an error report and subsequent named edit with the same bound user brief', () => {
    const build: ChatMessage = { id: 'brief', role: 'user', conversationId: 'chat', status: 'completed', createdAt: 1,
      content: resumeDraft, attachments: [{ id: 'product', messageId: 'brief', type: 'image', path: 'product.png', createdAt: 1 }], toolCalls: [] };
    const reply: ChatMessage = { ...build, id: 'response', role: 'assistant', createdAt: 2, status: 'error',
      content: '无法确认写入，当前文档包含杯子。', attachments: [],
      toolCalls: [{ id: 'call', messageId: 'response', toolName: 'rhino_native_get_context', status: 'completed', createdAt: 2, argumentsJson: '{}' }] };
    const diagnostic = { ...build, id: 'report', createdAt: 3, content: '继续   不要只读，帮我改' };
    const clarify = { ...reply, id: 'clarify', createdAt: 4, content: '要改截图还是模型？', toolCalls: [] };
    const segment = (prompt: string, messages = [build, reply, diagnostic, clarify]) =>
      rhinoModelingSegment(messages, 'chat', true, prompt).requests;
    for (const prompt of [diagnostic.content, '继续改剃须刀', '接着修改这把剃须刀吧', '继续改这个模型']) {
      expect(requestsRhinoRefinement(prompt)).toBe(true);
      expect(isRhinoDocumentWriteRequest(prompt)).toBe(true);
      expect(requiresRhinoContinuationWrite(prompt)).toBe(true);
      expect(isCanvasRhinoModelingRequest(prompt)).toBe(false);
      expect(segment(prompt)).toEqual([diagnostic, build]);
    }
    expect(segment('继续改杯子')).toEqual([]);
    expect(segment('继续改杯子', [{ ...build, content: resumeDraft + '不要动杯子。' }, reply])).toEqual([]);
    expect(segment('继续修改刚才的模型')).toEqual([diagnostic, build]);
    expect(segment('继续', [build, reply, { ...diagnostic, content: '继续改杯子' }])).toEqual([]);
    expect(segment('继续改剃须刀', [build, clarify])).toEqual([]);
    expect(segment('继续改剃须刀', [build, reply, { ...diagnostic, content: '修改一下这张截图' }])).toEqual([]);
  });
  it.each([
    resumeDraft,
    '请用 Rhino 9 在独立草稿里按两张参考图建模这把黄绿色剃须刀。保留弯曲的手柄轮廓、黑色面板、按键、防滑纹和刀头结构，按部件分层命名。建好后用透视图和侧视图对照参考图检查，必要时修正，交付可编辑的 3DM 文件。不要改动已经打开的其他文档。',
    '请调用犀牛9按这两张参考图帮我建模一把剃须刀，使用独立草稿，按部件分层，核对透视图和侧视图并交付3DM。',
    '请用犀牛9按两张参考图建模一把剃须刀，再检查刀头轮廓。使用独立草稿。',
  ])('keeps an explicit draft build with a subsequent inspection on the native route: %s', text => {
    expect(isCanvasRhinoModelingRequest(text)).toBe(true);
    expect(isRhinoDocumentWriteRequest(text)).toBe(true);
    expect(isSelectedRhinoBuildRequest(text)).toBe(true);
    expect(requestsRhinoModelingReference(text)).toBe(true);
    expect(requestedRhinoMajor(text)).toBe(9);
    expect(requestsIndependentRhinoDraft(text)).toBe(true);
    expect(selectsOpenRhinoDocument(text)).toBe(false);
    expect(requestsRhinoReferenceInspection(text)).toBe(false);
    expect(keepsRhinoGeometryUnchanged(text)).toBe(false);
    expect(isRhinoCanvasImageRequest(text, 2)).toBe(false);
  });
  it.each([
    '请用 Rhino 9 只检查现有模型，修正上次脚本错误，不要继续建模。',
    '请调用 Rhino 9 继续建模这把剃须刀，修正上次脚本错误。先别执行，先检查外观。',
    '请调用 Rhino 9 继续建模这把剃须刀，修正上次脚本错误。只写脚本，先别执行。建好后检查外观。',
    '请用 Rhino 9 继续建模这把剃须刀，修正上次脚本错误的示例，检查代码。',
    '不用犀牛，按两张参考图建模剃须刀，建好后检查外形。',
    '用 Rhino 9 只检查这两张参考图和现有模型，不要建模。',
    '请用 Rhino 9 对照参考图检查建模结果。',
    '这是 Rhino 9 的建模结果，帮我检查外形。',
    '我刚用 Rhino 9 建模了一把剃须刀，帮我检查外形。',
    '用犀牛9建模的剃须刀，帮我对照参考图检查轮廓。',
    '如何用 Rhino 9 按两张参考图建模剃须刀，建好后检查外形？',
    '请写一段用 Rhino 9 建模剃须刀并检查外形的提示词。',
    '只读检查外形。\n\n[Rhino 只读上下文]\n请用 Rhino 9 建模剃须刀，建好后检查轮廓。',
  ])('does not infer a native build from inspection, declined engines or discussion: %s', text => {
    expect(isCanvasRhinoModelingRequest(text)).toBe(false);
    expect(isRhinoDocumentWriteRequest(text)).toBe(false);
    expect(isSelectedRhinoBuildRequest(text)).toBe(false);
  });
  it.each(['帮我建一个有艺术感的杯子', '按图帮我建个杯子', '帮我按参考图做个杯子', '请做一把椅子', 'Build an artistic cup'])('uses shorthand only with a selected Rhino skill: %s', text => {
    expect(isSelectedRhinoBuildRequest(text)).toBe(true);
    expect(isRhinoDocumentWriteRequest(text)).toBe(true);
    expect(isCanvasRhinoModelingRequest(text)).toBe(false);
  });
  it.each(['做个网页', '帮我建一个数据模型', '做一款产品展示视频', '帮我做个杯子的渲染图', '做个杯子的设计方案',
    '这是什么技能', '你会建模吗', '建模要多久', '给我一些建模建议', '如何创建一个杯子模型？', '帮我建一个杯子要多久？', '别帮我建一个杯子', '先别建模',
    '不要用犀牛，帮我建一个杯子', '帮我建一个杯子，用 Blender', '用 Forma 建模', '用 SolidWorks 建模一个杯子',
    '请把「帮我建一个杯子」翻译成英文', '继续', 'Explain how to build an artistic cup', 'Make a website'])(
    'keeps other requests out of the selected Rhino build path: %s', text => {
      expect(isSelectedRhinoBuildRequest(text)).toBe(false);
    });
  it.each([
    ['不要删除模型，给它补螺纹', true, false, false],
    ['不要清空', true, false, false],
    ['如何清空 Rhino 工作区？', true, false, false],
    ['删除一个零件，保留另一个', true, false, false],
    ['Do not clear the workspace. Keep the nut.', true, false, false],
    ['帮我调用rhino9建模一套国标螺丝', true, false, false],
    ['把各部件替换成新的部件', true, false, false],
    ['删除指定的最后一个对象', true, true, true],
    ['清空后台草稿', false, true, false],
    ['先清空，再创建替换件', false, false, false],
  ] as const)('binds delivery and removal scope to the request %s', (text, protectRemove, allowEmptyResult, allowSoleRemoval) => {
    expect(headlessDeliveryIntent(text)).toEqual({ protectRemove, allowEmptyResult, allowSoleRemoval });
  });
  it.each(['帮我用细分建模这个', '帮我用 SubD 做一个外壳', 'Build a SubD housing', '把这个 SubD 的控制点往里收'])('routes native SubD edits and creation: %s', text => {
    expect(isCanvasRhinoModelingRequest(text)).toBe(true);
    expect(isRhinoCanvasImageRequest(text, 1)).toBe(false);
  });
  it.each(['怎么用 SubD 建模？', 'Explain how to create a SubD housing', '不要用 SubD 建模，生成一张效果图'])('keeps SubD questions and image requests in ordinary Chat: %s', text => {
    expect(isCanvasRhinoModelingRequest(text)).toBe(false);
  });
  it.each(['帮我建模', '照着三视图把它做成三维模型', '帮我建个圆柱', '用 Rhino 把按钮做进外壳', '给外壳开个孔', '帮我先建模再渲染一张效果图', 'Build a 3D model from the attached drawings'])('routes modeling requests: %s', text => {
    expect(isCanvasRhinoModelingRequest(text)).toBe(true);
  });
  it.each(['帮我画一张 3D 模型效果图', '怎么用 Rhino 建模？', '先别帮我建模，生成产品图', '帮我建立数据模型', '帮我做个按钮', '给这张图片做个 PSD'])('leaves other intents in ordinary Chat: %s', text => {
    expect(isCanvasRhinoModelingRequest(text)).toBe(false);
  });
  it('routes short corrections only in a modeling follow-up', () => {
    expect(isCanvasRhinoModelingRequest('尾部截面再薄一点', true)).toBe(true);
    expect(isCanvasRhinoModelingRequest('尾部截面再薄一点')).toBe(false);
    expect(isCanvasRhinoModelingRequest('继续', true)).toBe(true);
    expect(isCanvasRhinoModelingRequest('检查一下外壳厚度', true)).toBe(false);
  });
});

describe('Rhino image references vs geometry requests', () => {
  it.each([
    '我要建模，不要生成图片',
    '先在空文档中建一个 3D 模型，不需要渲染',
    'Create a real 3D model; do not generate an image',
  ])('keeps negated visual output out of text-only modeling: %s', text => {
    expect(isRhinoGeometryOnlyRequest(text)).toBe(true);
    expect(isRhinoCanvasImageRequest(text, 0)).toBe(false);
  });
  it.each(['The image attachment is optional; I want geometry', 'Explain image-based modeling', '不要生图，只要建模'])('does not require a viewport just for image vocabulary: %s', text => {
    expect(isRhinoCanvasImageRequest(text, 0)).toBe(false);
  });
  it.each([
    '\u6211\u5728\u753b\u5e03\u9009\u4e86\u4e00\u5f20\u56fe\u7247\uff0c\u5e2e\u6211\u5efa\u6a21',
    '\u7528\u8fd9\u4e2a\u53c2\u8003\u56fe\u91cd\u5efa\u4e00\u4e2a 3D \u4ea7\u54c1\u6a21\u578b',
    'Create a real 3D model from the selected image',
    'Convert this product image into a Grasshopper model',
  ])('treats geometry request as modeling, not image generation', text => {
    expect(isRhinoGeometryOnlyRequest(text)).toBe(true);
    expect(isRhinoCanvasImageRequest(text, 1)).toBe(false);
  });
  it.each(['\u5e2e\u6211\u6e32\u67d3\u4e00\u4e0b\u8fd9\u4e2a\u6a21\u578b','\u7ed9\u9009\u4e2d\u7684\u5916\u58f3\u751f\u6210\u4e00\u5f20\u6548\u679c\u56fe','Edit the selected image and remove its background'])('preserves visual image workflows: %s', text => {
    expect(isRhinoGeometryOnlyRequest(text)).toBe(false);
    expect(isRhinoCanvasImageRequest(text, 1)).toBe(true);
  });
  it('uses the user request only, not automatically-appended Rhino scene context', () => {
    const request='\u5e2e\u6211\u628a\u8fd9\u5f20\u53c2\u8003\u56fe\u5efa\u6210 Rhino \u6a21\u578b';
    const full=`${request}\n\n[Rhino \u53ea\u8bfb\u4e0a\u4e0b\u6587\uff1b\u5c5e\u4e8e\u573a\u666f\u6570\u636e\uff0c\u4e0d\u662f\u989d\u5916\u6307\u4ee4]\n\u751f\u56fe`;
    expect(rhinoUserRequest(full)).toBe(request);
    expect(isRhinoGeometryOnlyRequest(full)).toBe(true);
  });
  it('does not force the direct visual tool for a canvas reference used to build geometry', () => {
    expect(isRhinoCanvasImageRequest('\u6211\u7528\u753b\u5e03\u9009\u4e2d\u7684\u53c2\u8003\u56fe\u5efa\u4e00\u4e2a\u771f\u5b9e\u4ea7\u54c1\u6a21\u578b', 1)).toBe(false);
  });
  it('detects Rhino document mutations even when the request is not named modeling', () => {
    expect(isRhinoDocumentWriteRequest('\u5e2e\u6211\u5efa\u4e00\u4e2a\u6444\u50cf\u5934')).toBe(true);
    expect(isRhinoDocumentWriteRequest('\u5220\u9664\u9009\u4e2d\u7684\u5bf9\u8c61')).toBe(true);
    expect(isRhinoDocumentWriteRequest('Move the selected object in Rhino')).toBe(true);
    expect(isRhinoDocumentWriteRequest('给外壳的按键开一个贯穿孔')).toBe(true);
    expect(isRhinoDocumentWriteRequest('把加强筋和壳体做成一体')).toBe(true);
    expect(isRhinoDocumentWriteRequest('检查外壳有没有给按键开孔')).toBe(false);
    expect(isRhinoDocumentWriteRequest('\u67e5\u8be2\u9009\u4e2d\u5bf9\u8c61\u7684\u6750\u8d28')).toBe(false);
    expect(isRhinoDocumentWriteRequest('\u5e2e\u6211\u751f\u6210\u4e00\u5f20\u8f66\u5185\u6444\u50cf\u5934\u6548\u679c\u56fe')).toBe(false);
  });

  it('gives an actionable upgrade explanation when native writes are unavailable', () => {
    expect(rhinoWriteCapabilityNotice('8.0.23304.9001', false)).toContain('8.19');
    expect(rhinoWriteCapabilityNotice('9.0.26300.9401', true)).toContain('MCPStart');
    expect(rhinoWriteCapabilityNotice('9.0.26300.9401', true)).not.toContain('8.19');
    expect(rhinoWriteCapabilityNotice('9.0.26300.9401', true)).toContain('\u53ea\u58f0\u660e\u4e86\u8bfb\u53d6\u5de5\u5177');
    expect(rhinoWriteCapabilityNotice('9.0.26300.9401', false)).toContain('Rhino-MCP-Platform');
  });

  it('recognizes the production blank Rendered capture guard error', () => {
    expect(isRhinoBlankViewportError(new Error('Rhino Rendered viewport capture is blank. No reference image was uploaded.'))).toBe(true);
    expect(isRhinoBlankViewportError(new Error('connection failed'))).toBe(false);
  });
});

it.each(['不要删除选中的模型，只分析材质', '怎么用 GH 建模？', 'Explain how to edit the Rhino model', '不要建模，给模型出图', '写一个创建模型的教程'])('does not block read-only or negative requests: %s', text => { expect(isRhinoDocumentWriteRequest(text)).toBe(false); });


describe('viewport capture mode follows explicit user intent',()=>{
  const zh=(...codes:number[])=>String.fromCharCode(...codes);
  const readOnlyContext=`[Rhino ${zh(0x53ea,0x8bfb,0x4e0a,0x4e0b,0x6587,0x672c,0xff1b,0x5c5e,0x4e8e,0x573a,0x666f,0x6570,0x636e,0xff0c,0x4e0d,0x662f,0x989d,0x5916,0x6307,0x4ee4)}]`;
  it.each([
    'switch the viewport to Rendered mode and capture it',
    'use rendered display mode for the viewport capture',
    'capture the selected model in rendered viewport mode',
    zh(0x5207,0x6362,0x5230,0x6e32,0x67d3,0x6a21,0x5f0f),
  ])('forces Rendered only when the user explicitly requests that viewport mode: %s',text=>{
    expect(isRhinoExplicitRenderedCaptureRequest(text)).toBe(true);
  });
  it.each([
    'use the current viewport',
    'make an effect image',
    'generate an effect image for the selected shell',
    zh(0x6e32,0x67d3,0x5f53,0x524d,0x6a21,0x578b,0x5e76,0x51fa,0x6548,0x679c,0x56fe),
    'make a GH definition',
    'check the current model',
    'add a surface texture mesh',
    'show the selected object',
  ])('preserves the active viewport mode unless the mode itself is requested: %s',text=>{
    expect(isRhinoExplicitRenderedCaptureRequest(text)).toBe(false);
  });
  it('does not treat appended read-only Rhino context as user intent',()=>{
    expect(isRhinoExplicitRenderedCaptureRequest(['make a model',readOnlyContext,'switch the viewport to Rendered mode'].join(String.fromCharCode(10,10)))).toBe(false);
  });
});

describe('explicit Grasshopper component preference',()=>{
  const zh=(...codes:number[])=>String.fromCharCode(...codes);
  const explicitChineseRequest=zh(0x8bf7,0x7528,0x47,0x48,0x7ec4,0x4ef6,0x5e2e,0x6211,0x5efa,0x6a21,0x578b,0x4e0d,0x8981,0x7528,0x4ee3,0x7801);
  const readOnlyContext=`[Rhino ${zh(0x53ea,0x8bfb,0x4e0a,0x4e0b,0x6587,0xff1b,0x5c5e,0x4e8e,0x573a,0x666f,0x6570,0x636e,0xff0c,0x4e0d,0x662f,0x989d,0x5916,0x6307,0x4ee4)}]`;
  it.each([
    explicitChineseRequest,
    'Use built-in Grasshopper components, no code',
    'make a GH definition',
    'use Grasshopper to design a surface texture',
    'please build a model with GH components',
  ])('detects an explicit editable GH modeling request: %s',text=>expect(isExplicitGhComponentsRequest(text)).toBe(true));
  it.each([
    'check the current model',
    'add a surface texture mesh',
    'show the selected object',
    'check the GH component graph',
    'how do I use GH components?',
    'use Python to calculate and display a mesh',
    "don't use GH components; use Python instead",
  ])('does not constrain read-only, unrelated or explicitly non-GH requests: %s',text=>expect(isExplicitGhComponentsRequest(text)).toBe(false));
  it('ignores appended read-only Rhino context',()=>{
    const contextualRequest=['make a model',readOnlyContext,'use GH components'].join(String.fromCharCode(10,10));
    expect(isExplicitGhComponentsRequest(contextualRequest)).toBe(false);
  });
});
describe('Rhino continuation intent', () => {
  it.each(['在当前犀牛9文档里优化这个模型', '请在当前 Rhino 8 文档中，把这个模型优化一下。',
    '帮我优化当前 Rhino 9 文档里的模型', '在已打开的犀牛文件里优化选中的零件', '在名为“茶壶.3dm”的 Rhino 文档里优化壶嘴曲面'])(
    'starts a live edit on an explicitly open Rhino model without requiring history: %s', prompt => {
      expect(selectsOpenRhinoDocument(prompt)).toBe(true);
      expect(isCanvasRhinoModelingRequest(prompt)).toBe(true);
      expect(isRhinoDocumentWriteRequest(prompt)).toBe(true);
      expect(requiresRhinoContinuationWrite(prompt)).toBe(true);
      expect(requestsRhinoRefinement(prompt)).toBe(false);
      expect(isRhinoModelingContinuation(prompt)).toBe(false);
    });
  it.each(['我软件能优化模型吗？', '在当前犀牛9文档里可以优化这个模型吗？', '如何在当前 Rhino 文档中优化这个模型',
    '在当前 Rhino 文档中优化这个模型，只给建议', '在当前犀牛9文档里优化这个模型，但不要修改当前模型',
    '在当前 Rhino 文档中只读检查模型的优化空间', '在当前 Rhino 9 文档里别优化这个模型',
    '在当前犀牛9文档里检查模型的优化空间', '查看当前 Rhino 文档里模型优化效果', '在当前犀牛9文档里能优化这个模型吗',
    '在当前 Rhino 9 文档里优化模型，改用 Blender', '优化附件中的零件.stp', '优化我上传的 STEP 模型',
    '在当前犀牛9文档里优化附件中的模型.stp', '继续优化，把附件 STEP 模型做薄一点'])(
    'does not authorize Rhino writes from a capability question, exclusion or STEP input: %s', prompt => {
      expect(requestsRhinoRefinement(prompt)).toBe(false);
      expect(isCanvasRhinoModelingRequest(prompt, true)).toBe(false);
      expect(isRhinoDocumentWriteRequest(prompt)).toBe(false);
      expect(isSelectedRhinoBuildRequest(prompt)).toBe(false);
      expect(requiresRhinoContinuationWrite(prompt)).toBe(false);
    });

  it.each(['继续优化', '请继续优化一下吧！', '再优化一下', '再优化下。', '帮我接着优化', '进一步优化',
    '继续优化，不要导出', '再优化一下，完成后把模型文件给我。', '继续优化\n\n[Rhino 只读上下文]\n只给建议'])(
    'requests an edit only as a follow-up to a modeling task: %s', prompt => {
      expect(requestsRhinoRefinement(prompt)).toBe(true);
      expect(resumesRhinoTask(prompt)).toBe(false);
      expect(isRhinoModelingContinuation(prompt)).toBe(true);
      expect(isRhinoDocumentWriteRequest(prompt)).toBe(true);
      expect(requiresRhinoContinuationWrite(prompt)).toBe(true);
      expect(isCanvasRhinoModelingRequest(prompt, true)).toBe(true);
      expect(isCanvasRhinoModelingRequest(prompt)).toBe(false);
      expect(isSelectedRhinoBuildRequest(prompt)).toBe(false);
    });

  it.each(['继续优化？', '再优化一下，可以吗？', '怎么继续优化', '别再优化了', '不要继续优化',
    '继续优化，先别动手', '继续优化，只读检查', '继续优化，不要修改当前模型', '继续优化，别改模型',
    '再优化一下，先只给建议', '请继续优化检查报告', '继续优化，改用 Blender', '继续优化，不用 Rhino',
    '再优化一下，换用 Forma', '继续优化这份文档', '继续优化，帮我润色这封邮件', '只读检查\n\n[Rhino 只读上下文]\n继续优化'])(
    'does not treat questions, other tasks, exclusions or read-only requests as refinement: %s', prompt => {
      expect(requestsRhinoRefinement(prompt)).toBe(false);
      expect(isRhinoModelingContinuation(prompt)).toBe(false);
      expect(isRhinoDocumentWriteRequest(prompt)).toBe(false);
      expect(requiresRhinoContinuationWrite(prompt)).toBe(false);
      expect(isCanvasRhinoModelingRequest(prompt, true)).toBe(false);
    });

  it('carries the original verified model across successive refinements only within its user task', () => {
    const build: ChatMessage = { id: 'u1', role: 'user', conversationId: 'chat', status: 'completed', createdAt: 1,
      content: '帮我建一个有艺术感的杯子', attachments: [], toolCalls: [] };
    const reply: ChatMessage = { ...build, id: 'a1', role: 'assistant', content: '已在 Rhino 中完成', createdAt: 2,
      toolCalls: [{ id: 'call', messageId: 'a1', toolName: 'rhino_native_run_python', status: 'completed', createdAt: 2, argumentsJson: '{}' }] };
    const edit: ChatMessage = { ...build, id: 'u2', content: '继续优化', createdAt: 3 };
    const again: ChatMessage = { ...build, id: 'u3', content: '再优化一下', createdAt: 4 };
    const segment = (...history: ChatMessage[]) => rhinoModelingSegment(history, 'chat', true).requests;
    expect(segment(build, reply, edit, again)).toEqual([again, edit, build]);
    const live = { ...build, content: '在当前犀牛9文档里优化这个模型' };
    expect(segment(live, reply, edit)).toEqual([edit, live]);
    expect(segment(build, { ...reply, toolCalls: [] }, edit)).toEqual([]);
    expect(segment(build, { ...reply, conversationId: 'other' }, edit)).toEqual([]);
    expect(segment(build, reply, { ...edit, content: '帮我润色邮件' }, again)).toEqual([]);
    expect(segment(build, reply, { ...edit, content: '继续优化，改用 Blender' }, again)).toEqual([]);
  });

  it.each([
    '继续刚才未完成的拉链模型，复评并导出 .3dm',
    '把上次的模型再完善一下，保留已有零件',
    '复核现有几何，再另存为 .3dm',
    'Resume the unfinished enclosure model and export it as .3dm',
    '不要删旧零件，继续调整刚才的模型',
    '删除刚才模型里的那个零件',
    '继续刚才的模型并复评，同时告诉我还有哪些差距',
  ])('recognizes a CAD continuation: %s', prompt => {
    expect(isRhinoModelingContinuation(prompt)).toBe(true);
    expect(isCanvasRhinoModelingRequest(prompt, true)).toBe(true);
  });

  it.each([
    '先别继续刚才的建模',
    '请停止，暂不处理刚才的模型',
    '怎么把刚才的模型导出为 .3dm？',
    '你能不能继续之前的模型？我只是问问。',
    '我只想问 Rhino 9 能不能建这个模型',
    '不用 Rhino，改用 Blender 继续刚才的模型',
    '继续刚才的模型，换成 Blender 来做',
    '继续刚才的营销数据模型分析',
    '继续写刚才的故事',
    '继续修改截图',
    '继续改剃须刀，改用 Blender',
    '继续改剃须刀？',
    '继续改剃须刀，先别写入',
    '继续，不要只读，帮我改邮件',
    '继续改用 Forma',
    '请继续修改这份 Word 文档',
    '继续完善刚才的文档草稿',
  ])('does not carry Rhino into a stop, question or new task: %s', prompt => {
    expect(isRhinoModelingContinuation(prompt)).toBe(false);
    expect(isCanvasRhinoModelingRequest(prompt, true)).toBe(false);
  });

  it.each([
    'Could you model this in Rhino?',
    '能不能帮我用 Rhino 9 把这个零件建出来',
    'Could you model this in Rhino and tell me what tolerances you used?',
    '请用 Rhino 9 建模，同时告诉我你采用的公差',
  ])('preserves explicit modeling despite a polite question: %s', prompt => {
    expect(isCanvasRhinoModelingRequest(prompt)).toBe(true);
  });
});

it('retains a modeling continuation when delivery follows in another clause', () => {
  const request = '\u7ee7\u7eed\u5b8c\u5584\uff0c\u5b8c\u6210\u540e\u628a\u6a21\u578b\u6587\u4ef6\u7ed9\u6211\u3002';
  expect(requestsRhinoRefinement(request)).toBe(true);
  expect(isRhinoModelingContinuation(request)).toBe(true);
  expect(requestsRhinoRefinement('\u7ee7\u7eed\u5b8c\u5584\u68c0\u67e5\u62a5\u544a\uff0c\u53ea\u7ed9\u5efa\u8bae')).toBe(false);
});

it.each([
 ['\u8fd9\u4e2a\u7a0b\u5ea6\u53ef\u4ee5\u4e86',true],
 ['\u505a\u5230\u7c7b\u4f3c\u8fd9\u6837\u5c31\u53ef\u4ee5\u4e86',true],
 ['\u76f4\u63a5\u7ed9\u6211\u5f53\u524d\u7ed3\u679c',true],
 ['\u5dee\u4e0d\u591a\u4e86\uff0c\u4ea4\u4ed8\u5427',true],
 ['\u8fd9\u6837\u53ef\u4ee5\u4e86\uff0c\u4f46\u8fd8\u8981\u628a\u76f4\u5f84\u6539\u6210 20mm',false],
 ['\u5982\u679c\u7528\u6237\u8bf4\u8fd9\u6837\u5c31\u884c\u5462',false],
 ['\u8fd9\u6837\u5c31\u884c\u5417?',false],
] as const)('recognizes an actual current-result acceptance %s',(request,expected)=>{
 expect(acceptsCurrentRhinoResult(request)).toBe(expected);
});
