import { describe, expect, it } from 'vitest';
import type { ChatToolCall } from '../model/chatTypes';
import { mediaReadReceipt, mediaTimestamp } from './mediaReadReceipt';

const result = { source:'dsh-native',nativeTool:'read_media',operation:'media_read',metadata:{kind:'video',durationSeconds:180},
  coverage:{startSeconds:30,durationSeconds:120,sourceDurationSeconds:180,complete:false,nextStartSeconds:150},
  transcription:{status:'complete',noSpeech:false},transcript:'这是一个测试。',
  frames:[{index:1,timestampSeconds:60,path:'E:/cache/one.png'},{index:2,timestampSeconds:120,path:'E:/cache/two.png'}],
  observationFiles:[{path:'E:/cache/one.png',mediaType:'image/png'},{path:'E:/cache/two.png',mediaType:'image/png'}] };
const call = (value: unknown = result,patch:Partial<ChatToolCall>={}):ChatToolCall => ({id:'call',messageId:'message',toolName:'read_media',
  status:'completed',createdAt:1,argumentsJson:'{}',resultJson:JSON.stringify(value),...patch});

describe('media read facts',()=>{
  it('uses the actual section and sample times, never requested frame counts or completion claims',()=>{
    const facts=mediaReadReceipt(call({...result,sampling:{requestedFrameCount:16,sampledFrameCount:99}}))!;
    expect(facts).toMatchObject({summary:'视频 03:00 · 抽取 2 帧',interval:'00:30–02:30',next:'02:30',speech:'该区间语音已转写'});
    expect(facts.pictures.map(p=>p.timestamps)).toEqual([['01:00'],['02:00']]);
  });
  it('joins contact-sheet timestamps only against actual frame facts and the Native observation file',()=>{
    const facts=mediaReadReceipt(call({...result,observationFiles:[{path:'E:/cache/sheet.png',mediaType:'image/png'}],
      sampling:{mode:'overview'},contactSheets:[{path:'E:/cache/sheet.png',columns:2,rows:2,
        frames:[{index:1,timestampSeconds:60},{index:2,timestampSeconds:120},{index:3,timestampSeconds:177}]}]}))!;
    expect(facts.mode).toBe('全段概览');
    expect(facts.pictures).toEqual([{index:0,label:'采样拼图 1',timestamps:['01:00','02:00']}]);
  });
  it.each([[1,1],[2,1],[1,2]])('preserves real timestamps on a non-full %ix%i final sheet', (columns,rows)=>{
    const facts=mediaReadReceipt(call({...result,contactSheets:[{path:result.observationFiles[0].path,columns,rows,
      frames:[{index:1,timestampSeconds:60,row:0,column:0},{index:2,timestampSeconds:120,row:99,column:0},{index:1,timestampSeconds:70,row:0,column:0}]}]}))!;
    expect(facts.pictures[0]).toEqual({index:0,label:'采样拼图 1',timestamps:['01:00']});
  });
  it('does not use remote, inline, relative, UNC, SVG or fake sheet paths as preview sources',()=>{
    const facts=mediaReadReceipt(call({...result,observationFiles:['https://remote/image.png','data:image/png;base64,AAAA','relative.png','\\\\server\\share\\x.png','E:/secret.svg']
      .map(path=>({path,mediaType:'image/png'})),contactSheets:[{path:'https://remote/image.png',columns:2,rows:2,frames:result.frames}]}))!;
    expect(facts.pictures).toEqual([]);
    expect(facts.previewIndices).toEqual([]);
  });
  it.each(['running','error','cancelled'] as const)('does not interpret a %s receipt as a completed read',status=>{
    expect(mediaReadReceipt(call(result,{status}))).toBeUndefined();
  });
  it('requires the native readback envelope and rejects malformed or oversized input',()=>{
    for(const value of [{...result,source:'model'},{...result,nativeTool:'write'},{...result,operation:'something'},{}]) expect(mediaReadReceipt(call(value))).toBeUndefined();
    expect(mediaReadReceipt(call(result,{resultJson:'{broken'}))).toBeUndefined();
    expect(mediaReadReceipt(call(result,{resultJson:' '.repeat(2*1024**2+1)}))).toBeUndefined();
  });
  it('keeps missing metadata and speech states honest instead of assuming speech or full coverage',()=>{
    const facts=mediaReadReceipt(call({...result,metadata:{kind:'audio'},coverage:{complete:true},frames:[],observationFiles:[],transcription:{status:'not_requested'}}))!;
    expect(facts).toMatchObject({duration:undefined,interval:'未提供有效读取区间',speech:'未请求语音转写',transcript:'',next:undefined});
    expect(mediaReadReceipt(call({...result,transcription:{status:'complete',noSpeech:true}}))!.speech).toBe('该区间未识别出可辨认的语音');
    expect(mediaReadReceipt(call({...result,transcription:{status:'no_audio'}}))!.speech).toBe('无音轨');
  });
  it('bounds and filters invalid observations and keeps indices from shifting after a skipped file',()=>{
    const facts=mediaReadReceipt(call({...result,frames:[{timestampSeconds:-1},{timestampSeconds:0},{timestampSeconds:1e99},...result.frames],
      observationFiles:[{path:'https://invalid/x.png',mediaType:'image/png'},result.observationFiles[1]],mediaReadPreview:{version:1,indices:[1]}}))!;
    expect(facts.frames).toHaveLength(2);
    expect(facts.pictures).toEqual([{index:1,label:'采样画面 2',timestamps:['02:00']}]);
    expect(facts.previewIndices).toEqual([1]);
  });
  it('formats subsecond and multi-hour timestamps without carrying rounding into a fake fraction',()=>{
    expect([0,1.25,59.9999,3601.02].map(mediaTimestamp)).toEqual(['00:00','00:01.25','01:00','1:00:01.02']);
  });
});
