import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const openModule = () => import('./mediaReadPreviews');
// A genuine 4x2 PNG. Only browser decoding, encoding and IndexedDB interfaces are fixtures.
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAAFElEQVR42mOUcIljgAEmOOt56SkAFeEC5EVKX5sAAAAASUVORK5CYII=';
function renderer() {
  const bitmap={width:1600,height:900,close:vi.fn()};
  const decode=vi.fn(async (_:Blob)=>bitmap), draw=vi.fn();
  const encode=vi.fn((done:BlobCallback)=>done(new Blob(['safe raster'],{type:'image/jpeg'})));
  vi.stubGlobal('createImageBitmap',decode);
  vi.stubGlobal('document',{createElement:()=>({getContext:()=>({drawImage:draw,fillRect:vi.fn()}),toBlob:encode})});
  return {bitmap,decode,draw,encode};
}
function database() {
  let rows=new Map<string,unknown>();
  const db={close:vi.fn(),transaction:()=>{
    const staged=new Map(rows);
    const store={get:(key:string)=>{const req={result:structuredClone(staged.get(key)),onsuccess:null as null|(()=>void)};queueMicrotask(()=>req.onsuccess?.());return req;},
      put:(value:unknown,key:string)=>staged.set(key,structuredClone(value)),delete:(key:string)=>staged.delete(key)};
    const tx={objectStore:()=>store,abort:vi.fn(),onabort:null as null|(()=>void),oncomplete:null as null|(()=>void)};
    queueMicrotask(()=>queueMicrotask(()=>{rows=staged;tx.oncomplete?.();}));return tx;
  }};
  vi.stubGlobal('indexedDB',{open:vi.fn(()=>{const req={result:db,onsuccess:null as null|(()=>void)};queueMicrotask(()=>req.onsuccess?.());return req;})});
  return {records:()=>rows};
}
beforeEach(()=>{vi.resetModules();vi.stubGlobal('indexedDB',undefined);});
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});

describe('bounded media observation preview storage',()=>{
  it('re-encodes four genuine observations and preserves their Native positions when one cannot be decoded',async()=>{
    const api=await openModule(),{decode,draw,bitmap}=renderer();
    const marker=await api.saveMediaReadPreviews('message','call',[png,'https://untrusted/image.png',png,png],'conversation');
    expect(marker).toEqual({version:1,indices:[0,2,3]});expect(decode).toHaveBeenCalledTimes(3);
    expect(draw).toHaveBeenCalledWith(bitmap,0,0,1280,720);
    const previews=await api.loadMediaReadPreviews('message','call');
    expect(previews.map(p=>p.index)).toEqual([0,2,3]);
    expect(previews.every(p=>p.blob.type==='image/jpeg'&&p.blob.size===11)).toBe(true);
    expect(bitmap.close).toHaveBeenCalledTimes(3);
  });
  it('persists a whole document batch and keeps media and image caps separate', async () => {
    database(); const { decode } = renderer(); const api = await openModule();
    const pages = Array(20).fill(png);
    const indices = pages.map((_, i) => i);
    for (const [name, count] of [['document_render', 21], ['inspect_cad', 5], ['read_media', 5], ['read_image', 2]] as const) {
      expect(await api.saveMediaReadPreviews('m', name, Array(count).fill(png), 'A', name)).toBeUndefined();
    }
    expect(decode).not.toHaveBeenCalled();
    expect(await api.saveMediaReadPreviews('m', 'doc', pages, 'A', 'document_render')).toEqual({ version: 1, indices });
    vi.resetModules();
    expect((await (await openModule()).loadMediaReadPreviews('m','doc')).map(p => p.index)).toEqual(indices);
  });
  it('survives a fresh module load through IndexedDB while isolating message/call keys',async()=>{
    const db=database();renderer();const first=await openModule();
    await first.saveMediaReadPreviews('m:a','b',[png],'A');
    await first.saveMediaReadPreviews('m','a:b',[png,png],'B');
    expect(vi.mocked(indexedDB.open)).toHaveBeenCalledWith('drawer-media-read-previews',1);
    expect(db.records().size).toBe(3);
    vi.resetModules();const second=await openModule();
    expect(await second.loadMediaReadPreviews('m:a','b')).toHaveLength(1);
    expect(await second.loadMediaReadPreviews('m','a:b')).toHaveLength(2);
    await second.deleteMediaReadConversationPreviews('A');
    expect(await second.loadMediaReadPreviews('m:a','b')).toEqual([]);
    expect(await second.loadMediaReadPreviews('m','a:b')).toHaveLength(2);
  });
  it('rejects URL/path/SVG inputs, too many observations and Native-oversized source bytes before decoding',async()=>{
    const api=await openModule(),{decode}=renderer();
    for(const images of [[png,png,png,png,png],['E:/receipt/fake.png'],['data:image/svg+xml;base64,PHN2Zy8+'],['data:image/png;base64,AAAA'],
      ['data:image/png;base64,'+btoa('x'.repeat(1_450_001))]]) expect(await api.saveMediaReadPreviews('m','c',images,'A')).toBeUndefined();
    expect(decode).not.toHaveBeenCalled();expect(await api.loadMediaReadPreviews('m','c')).toEqual([]);
  });
  it('cannot repopulate either durable or fallback storage after conversation deletion crosses a save',async()=>{
    const api=await openModule(),{decode,bitmap}=renderer();
    let finish!:(value:typeof bitmap)=>void;
    decode.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
    const pending=api.saveMediaReadPreviews('m','c',[png],'A');
    await api.deleteMediaReadConversationPreviews('A');finish(bitmap);
    expect(await pending).toBeUndefined();expect(await api.loadMediaReadPreviews('m','c')).toEqual([]);
    expect(bitmap.close).toHaveBeenCalledOnce();
  });
  it('evicts old memory entries and returns detached position records',async()=>{
    const api=await openModule();renderer();
    for(let i=0;i<25;i++) await api.saveMediaReadPreviews('m',String(i),[png],'A');
    expect(await api.loadMediaReadPreviews('m','0')).toEqual([]);
    const loaded=await api.loadMediaReadPreviews('m','24');loaded[0].index=3;loaded.pop();
    expect((await api.loadMediaReadPreviews('m','24'))[0].index).toBe(0);
  });
  it('bounds a blocked IndexedDB open and uses a bounded memory fallback',async()=>{
    vi.useFakeTimers();vi.stubGlobal('indexedDB',{open:()=>({})});renderer();
    const api=await openModule(),save=api.saveMediaReadPreviews('m','c',[png],'A');
    await vi.advanceTimersByTimeAsync(801);
    expect(await save).toEqual({version:1,indices:[0]});
    expect(await api.loadMediaReadPreviews('m','c')).toHaveLength(1);
  });
});
