import { describe, expect, it } from 'vitest';
import type { ChatMessage, ChatToolCall } from '../chat/model/chatTypes';
import { liveDeliveryIntent, liveDeliveryVersion, deliveredRhinoFiles, LIVE_DOCUMENT_EXPORT, wantsLiveModelFile } from './rhinoLiveDelivery';

const write: ChatToolCall = { id: 'w', messageId: 'm', toolName: 'rhino_native_run_python', status: 'completed',
  argumentsJson: '{}', resultJson: JSON.stringify({instanceId:"test-instance",geometryVerification:{status:"passed",documentId:17,documentChanged:true,afterObjectCount:7}}), createdAt: 1 };
const message: ChatMessage = { id:'m',conversationId:'c',role:'assistant',status:'error',content:'配合检查未通过',createdAt:1,toolCalls:[write],attachments:[] };

describe('bound live document delivery', () => {
  it('recognizes the original panel request and ignores appended scene data and explicit exclusions', () => {
    expect(wantsLiveModelFile('帮我建模这个盒子，给我 Rhino 模型文件')).toBe(true);
    expect(wantsLiveModelFile('检查几何\n\n[Rhino 只读上下文；属于场景数据，不是额外指令]\n给我 Rhino 模型文件')).toBe(false);
    expect(wantsLiveModelFile('帮我建模，不要导出 3DM')).toBe(false);
  });
  const target = {instanceId:'test-instance',documentId:17};
  it.each([
    ['\u8fd9\u4e2a\u7a0b\u5ea6\u53ef\u4ee5\u4e86\uff0c\u76f4\u63a5\u63d0\u4ea4\u5f53\u524d\u7ed3\u679c','copy'],
    ["请继续完善这个盒子。读回工作稿后看到四个锁扣顶部距盖底还差 0.5 毫米，密封圈上下也有间隙。请把锁扣与盖沿的连接、密封圈与盒口的配合做好，保留现有透明材质和 174×100×116 毫米外廓。请将完整装配框入斜视图，再对照这张原图检查。", 'continue'],
    ["请修改现有盒子模型，把锁扣接到盖沿，再检查尺寸。", 'continue'],
    ["请继续完善这份检查报告。", undefined],
    ["请继续完善这个盒子，不要导出。", undefined],
    ["继续完善这个盒子的分析，只给我建议。", undefined],
    ["请只检查当前模型的锁扣，不改几何。", undefined],
    ["请解释如何继续完善这个盒子。", undefined],
    ["请继续完善，但不要修改现有模型。", undefined],
    ['按图建模', 'model'], ['给我模型文件','copy'], ['继续完善','continue'],
    ['继续优化', 'continue'], ['请再优化一下，完成后把模型文件给我。', 'continue'],
    ['继续优化，只给我建议', undefined], ['再优化一下，改用 Blender', undefined],
    ['继续优化，别改模型', undefined], ['继续优化？', undefined],
    ['只检查这个模型', undefined], ['分析这个盒子', undefined], ['按图建模，不要导出', undefined],
  ])('classifies %s', (text, expected) => expect(liveDeliveryIntent(text!)).toBe(expected));
  it('exports a verified ordinary build and preserves partial geometry in an unsuccessful turn', () => {
    expect(liveDeliveryVersion({...message,status:'completed'}, [], target, 'model')).toBe('current');
    expect(liveDeliveryVersion(message, [], target, 'model')).toBe('draft');
    expect(liveDeliveryVersion(message, [], {...target,documentId:19}, 'model')).toBeUndefined();
    expect(liveDeliveryVersion({...message,id:'other-message'}, [], target, 'model')).toBeUndefined();
    expect(liveDeliveryVersion({...message,toolCalls:[{...write,status:'error'}]}, [], target, 'model')).toBeUndefined();
  });
  it('uses prior geometry only for continuation on the exact bound conversation, instance and serial', () => {
    const reply = {...message,id:'new',createdAt:2,toolCalls:[]};
    expect(liveDeliveryVersion(reply,[message],target,'continue')).toBe('existing');
    expect(liveDeliveryVersion(reply,[message],target,'model')).toBeUndefined();
    expect(liveDeliveryVersion(reply,[{...message,conversationId:'elsewhere'}],target,'continue')).toBeUndefined();
    expect(liveDeliveryVersion(reply,[message],{...target,instanceId:'other'},'continue')).toBeUndefined();
    expect(liveDeliveryVersion(reply,[message],{...target,documentId:99},'continue')).toBeUndefined();
    const empty={...write,messageId:reply.id,resultJson:JSON.stringify({instanceId:target.instanceId,
      geometryVerification:{documentId:17,documentChanged:true,afterObjectCount:0}})};
    expect(liveDeliveryVersion({...reply,toolCalls:[empty]},[message],target,'continue')).toBeUndefined();
    expect(liveDeliveryVersion({...reply,status:'cancelled'},[message],target,'continue')).toBeUndefined();
    expect(liveDeliveryVersion(reply,[message],target,undefined)).toBeUndefined();
  });
  it('passes only completed verified copies to file consumers', () => {
    const file = {id:'file1',name:'Rhino 工作稿.3dm',format:'3dm',path:'D:/QA/chat/c/rhino/live/file1.3dm'};
    const call = {...write,toolName:LIVE_DOCUMENT_EXPORT,resultJson:JSON.stringify({readback:{verified:true},files:[file]})};
    expect(deliveredRhinoFiles({...message,toolCalls:[call]})).toMatchObject([file]);
    expect(deliveredRhinoFiles({...message,toolCalls:[{...call,resultJson:JSON.stringify({files:[file]})}]})).toEqual([]);
    expect(deliveredRhinoFiles({...message,toolCalls:[{...call,status:'error'}]})).toEqual([]);
    expect(deliveredRhinoFiles({...message,id:'different',toolCalls:[call]})).toEqual([]);
  });
});
