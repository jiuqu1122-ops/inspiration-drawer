import { useState } from 'react';
import { Copy, Pencil, Plus, Trash2 } from 'lucide-react';
import type { CmfMaterial } from './cmfProject';

type Sample = CmfMaterial & { category: string; hex: string };
const key = 'drawer.cmf.material-library.v1';
const presets: Sample[] = [
  ['塑料','炭黑 · 细磨砂','炭黑','#242629','PC + ABS','细磨砂 VDI 24'],
  ['塑料','暖白 · 细磨砂','暖白','#e9e5da','PC','细磨砂 VDI 21'],
  ['金属','深灰 · 阳极氧化','深灰','#676a6a','铝合金 6063','喷砂 + 阳极氧化'],
  ['金属','本色 · 拉丝','不锈钢本色','#c2c4c4','不锈钢 304','拉丝'],
  ['涂层','石墨 · 软触','石墨黑','#303132','PC','软触漆'],
  ['涂层','珍珠白 · 高光','珍珠白','#f2f0ea','PC','喷涂 + UV 高光'],
].map(([category,name,color,hex,material,finish],i)=>({id:'cmf-sample-'+i,category,name,color,hex,material,finish}));
function readLibrary(): Sample[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (Array.isArray(value) && value.every(s => s && ['id','category','name','color','material','finish'].every(k=>typeof s[k]==='string')
      && /^#[a-f0-9]{6}$/i.test(s.hex))) return value;
  } catch { /* Use standard samples when local storage is unavailable. */ }
  return presets;
}
export function CmfMaterialLibrary({ current, canApply, apply }: {current?:CmfMaterial;canApply:boolean;apply:(s:CmfMaterial)=>void}) {
  const [items,setItems] = useState(readLibrary), [query,setQuery] = useState(''), [draft,setDraft] = useState<Sample>(), [error,setError] = useState('');
  function store(items: Sample[]) {
    try { localStorage.setItem(key,JSON.stringify(items));setItems(items);setError('');return true; }
    catch {setError('本机材质库未能保存。');return false;}
  }
  const visible = items.filter(s=>[s.name,s.category,s.material,s.finish,s.color,s.hex].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  return <section className="cmf-library"><div className="cmf-library-search"><input aria-label="搜索材质" type="search" placeholder="搜索材质或工艺" value={query} onChange={e=>setQuery(e.target.value)}/>
    <button type="button" title="新增材质样本" aria-label="新增材质样本" onClick={()=>setDraft({id:crypto.randomUUID(),category:'自定义',name:'',color:'',hex:'#888e97',material:'',finish:''})}><Plus/></button></div>
    {current && <button type="button" onClick={()=>setDraft({...current,id:crypto.randomUUID(),category:'自定义',hex:current.hex ?? (/^#[a-f0-9]{6}$/i.test(current.color)?current.color:'#888e97')})}>将当前材质存入库</button>}
    {draft && <form className="cmf-sample-form" onSubmit={e=>{e.preventDefault();if(!draft.name.trim()||!draft.category.trim())return;
      if(store([...items.filter(s=>s.id!==draft.id),draft]))setDraft(undefined);}}>
      {(['name','category','color','hex','material','finish'] as const).map((k,i)=><label key={k}>{['样本名称','分类','色名','色值','材质','表面处理'][i]}
        <input required={k==='name'||k==='category'} maxLength={240} type={k==='hex'?'color':'text'} value={draft[k]} onChange={e=>setDraft({...draft,[k]:e.target.value})}/></label>)}
      <div className="cmf-actions"><button className="cmf-primary">保存样本</button><button type="button" onClick={()=>setDraft(undefined)}>取消</button></div>
    </form>}
    {error && <p role="alert">{error}</p>}
    {Array.from(new Set(visible.map(s=>s.category))).map(category=><section key={category}><h4>{category}<small>{visible.filter(s=>s.category===category).length}</small></h4>
      {visible.filter(s=>s.category===category).map(s=><div className="cmf-sample" key={s.id}><button type="button" disabled={!canApply} title={'应用 '+s.name} onClick={()=>apply(s)}>
        <span className="cmf-swatch" style={{background:s.hex}}/><span><b>{s.name}</b><small>{[s.material,s.finish].filter(Boolean).join(' · ')}</small></span></button>
        <div className="cmf-sample-actions"><button type="button" title="编辑样本" onClick={()=>setDraft({...s})}><Pencil/></button><button type="button" title="复制样本" onClick={()=>setDraft({...s,id:crypto.randomUUID(),name:s.name+' 副本'})}><Copy/></button><button type="button" title="移除库中样本" onClick={()=>store(items.filter(x=>x.id!==s.id))}><Trash2/></button></div>
      </div>)}</section>)}
    {!visible.length && <p>没有匹配的材质</p>}
  </section>;
}
