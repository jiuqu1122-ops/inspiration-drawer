import { renderToStaticMarkup } from 'react-dom/server';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatToolCall } from '../model/chatTypes';
import { loadMediaReadPreviews } from '../storage/mediaReadPreviews';
import { ChatMediaReadPreview } from './ChatMediaReadPreview';
import { mediaReadReceipt } from './mediaReadReceipt';

vi.mock('../storage/mediaReadPreviews',()=>({loadMediaReadPreviews:vi.fn()}));
const state=vi.hoisted(()=>({pictures:[] as {index:number;url:string}[],loaded:false}));
vi.mock('react',async original=>{
  const react=await original<typeof import('react')>();
  return {...react,useEffect:vi.fn(),useState:(initial:unknown)=>Array.isArray(initial)
    ? [state.pictures,(value:typeof state.pictures)=>{state.pictures=value;}]
    : typeof initial==='boolean' ? [state.loaded,(value:boolean)=>{state.loaded=value;}] : react.useState(initial)};
});
const receiptCall=(patch:Partial<ChatToolCall>={}):ChatToolCall=>({id:'c',messageId:'m',toolName:'read_media',status:'completed',createdAt:1,argumentsJson:'{}',
  resultJson:JSON.stringify({source:'dsh-native',nativeTool:'read_media',operation:'media_read',metadata:{kind:'video',durationSeconds:12},
    coverage:{startSeconds:0,durationSeconds:12,complete:true,nextStartSeconds:null},transcription:{status:'complete',noSpeech:true},
    frames:[{index:1,timestampSeconds:2,path:'E:/raw/one.png'},{index:2,timestampSeconds:10,path:'E:/raw/two.png'}],
    observationFiles:[{path:'E:/safe/sheet.png',mediaType:'image/png'}],contactSheets:[{path:'E:/safe/sheet.png',columns:2,rows:2,frames:[{index:1,timestampSeconds:2},{index:2,timestampSeconds:10}]}],
    sampling:{mode:'overview'},mediaReadPreview:{version:1,indices:[0]}}),...patch});
const render=(call=receiptCall())=>renderToStaticMarkup(<ChatMediaReadPreview call={call} receipt={mediaReadReceipt(call)!}/>);
const mount=(call=receiptCall())=>{render(call);return vi.mocked(useEffect).mock.lastCall![0]() as ()=>void;};
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
const raster=()=>new Blob(['safe decoded raster'],{type:'image/jpeg'});
beforeEach(()=>{
  vi.clearAllMocks();state.pictures=[];state.loaded=false;let seq=0;
  vi.spyOn(URL,'createObjectURL').mockImplementation(()=>`blob:observation-${++seq}`);
  vi.spyOn(URL,'revokeObjectURL').mockImplementation(()=>{});
});
afterEach(()=>vi.restoreAllMocks());

describe('safe media read gallery',()=>{
  it('renders coverage, speech and contact-sheet time labels using only scoped local blobs',async()=>{
    vi.mocked(loadMediaReadPreviews).mockResolvedValueOnce([{index:0,blob:raster()}]);
    const cleanup=mount();await flush();const html=render();
    expect(loadMediaReadPreviews).toHaveBeenCalledExactlyOnceWith('m','c');
    for(const text of ['00:00–00:12','抽取 2 帧','不代表连续观看','该区间未识别出可辨认的语音','采样拼图 1','00:02、00:10','aria-haspopup="dialog"','blob:observation-1']) expect(html).toContain(text);
    expect(html).not.toMatch(/E:\/|data:image|已看完|连续看完/);
    cleanup();expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:observation-1');
  });
  it('does not allocate URLs when an old cache read resolves after switching receipt',async()=>{
    let finish!:(value:{index:number;blob:Blob}[])=>void;
    vi.mocked(loadMediaReadPreviews).mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}));
    const old=mount();old();
    vi.mocked(loadMediaReadPreviews).mockResolvedValueOnce([{index:0,blob:raster()}]);
    const current=mount(receiptCall({messageId:'new-message'}));await flush();finish([{index:0,blob:raster()}]);await flush();
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);expect(loadMediaReadPreviews).toHaveBeenLastCalledWith('new-message','c');current();
  });
  it('rejects unmarked, duplicate, oversized and SVG blobs without rendering arbitrary image data',async()=>{
    vi.mocked(loadMediaReadPreviews).mockResolvedValueOnce([{index:1,blob:raster()},{index:0,blob:new Blob(['<svg/>'],{type:'image/svg+xml'})},
      {index:0,blob:new Blob([new Uint8Array(512*1024+1)],{type:'image/png'})}]);
    const cleanup=mount();await flush();const html=render();
    expect(html).toContain('本机缩略图暂不可用或已清理');expect(html).not.toContain('<img');expect(html).not.toContain('<dialog');
    expect(URL.createObjectURL).not.toHaveBeenCalled();cleanup();
  });
  it('keeps an old record readable without a preview marker and never calls a file reader',()=>{
    const original=receiptCall(),result=JSON.parse(original.resultJson!);delete result.mediaReadPreview;
    const html=render({...original,resultJson:JSON.stringify(result)});
    expect(html).toContain('此记录未保存本机缩略图');expect(html).toContain('00:02、00:10');
    expect(loadMediaReadPreviews).not.toHaveBeenCalled();expect(useEffect).not.toHaveBeenCalled();
  });
});
