import { useState, type Dispatch, type SetStateAction } from 'react';
import { ChevronDown, Frame, Type } from 'lucide-react';
import type { CmfProject, CmfView } from './cmfProject';
import { defaultLayout, defaultStyle, pagePixels, type SheetLayout, type MarkStyle } from './cmfSheetOptions';

function Choices({ title, value, items, change }: { title: string; value: string; items: string[][]; change: (v: string) => void }) {
  return <div className="cmf-choice"><span>{title}</span><div role="group" aria-label={title}>
    {items.map(([key,label]) => <button type="button" key={key} aria-pressed={key === value} onClick={() => change(key)}>{label ?? key}</button>)}
  </div></div>;
}
function Color({ title, value, change, auto }: { title: string; value: string; change: (v: string) => void; auto?: boolean }) {
  return <div className="cmf-choice"><span>{title}</span><div className="cmf-swatches" role="group" aria-label={title}>
    {auto && <button type="button" aria-pressed={value === 'auto'} onClick={() => change('auto')}>自动</button>}
    {['#ffffff','#21242a','#f2eee5','#e04d32','#357ac6'].map(hex => <button type="button" key={hex} title={hex} aria-label={title + hex}
      aria-pressed={hex === value} style={{background:hex}} onClick={() => change(hex)} />)}
    <input type="color" aria-label={'自选' + title} value={value === 'auto' ? '#21242a' : value} onChange={e => change(e.target.value)} />
  </div></div>;
}
function clearKeys<T extends object>(overrides: Partial<T> | undefined, patch: Partial<T>) {
  if (!overrides) return;
  const next = { ...overrides };
  for (const key of Object.keys(patch) as (keyof T)[]) delete next[key];
  return next;
}
export function CmfSheetControls({ project, view, partId, setProject }: {
  project: CmfProject; view: CmfView; partId: string; setProject: Dispatch<SetStateAction<CmfProject>>;
}) {
  const [pageOnly, setPageOnly] = useState(false), [selectedOnly, setSelectedOnly] = useState(false);
  const mark = view.marks.find(m => m.partId === partId);
  const layout = { ...defaultLayout, ...project.layout, ...(pageOnly && view.layout) };
  const individual = selectedOnly && !!mark;
  const style = { ...defaultStyle, ...project.style, ...(individual && mark.style) };
  const pixels = pagePixels(layout);
  function setLayout(patch: Partial<SheetLayout>) {
    setProject(p => ({ ...p, layout: pageOnly ? p.layout : {...p.layout, ...patch}, views: p.views.map(v => {
      if(pageOnly && v.id!==view.id) return v;
      const marks = patch.side || patch.placement ? v.marks.map(m=>({...m,cardPosition:undefined})) : v.marks;
      return {...v,marks,layout:pageOnly ? {...v.layout,...patch} : clearKeys(v.layout,patch)};
    }) }));
  }
  function setStyle(patch: Partial<MarkStyle>) {
    setProject(p => ({ ...p, style: individual ? p.style : {...p.style,...patch}, views:p.views.map(v => ({...v,
      marks:v.marks.map(m => individual ? (v.id === view.id && m.partId === partId ? {...m,style:{...m.style,...patch}} : m) : {...m,style:clearKeys(m.style,patch)})})) }));
  }
  const pageChoice = (title:string,key:keyof SheetLayout,items:string[][]) => <Choices title={title} value={String(layout[key])} items={items} change={v=>setLayout({[key]:v})}/>;
  const styleChoice = (title:string,key:keyof MarkStyle,items:string[][]) => <Choices title={title} value={String(style[key])} items={items} change={v=>setStyle({[key]:v})}/>;
  function menu(label:string, icon:React.ReactNode, body:React.ReactNode) {
    return <details className="cmf-sheet-menu" name="cmf-sheet-menu" data-cmf-popover>
      <summary title={label} aria-label={label}>{icon}<span>{label}</span><ChevronDown className="cmf-menu-chevron" /></summary><div className="cmf-popup">{body}</div></details>;
  }
  return <>{menu('版式',<Frame/>,<>
    <Choices title="应用范围" value={pageOnly?'one':'all'} items={ [['all','全部页'],['one','当前页']] } change={v=>setPageOnly(v==='one')}/>
    {pageChoice('卡片位置','placement',[['outside','图外'],['inside','图内']])}
    {pageChoice('排列位置','side',[['both','两侧'],['left','左侧'],['right','右侧']])}
    <Color title="图纸背景" value={layout.background} change={background=>setLayout({background})}/>
    <h4>页面尺寸</h4>
    {pageChoice('画幅','size',[['auto','自适应'],['A3'],['A4'],['A5'],['16:9'],['4:3'],['1:1'],['custom','自定义']])}
    {layout.size !== 'auto' && pageChoice('方向','orientation',[['landscape','横向'],['portrait','纵向']])}
    <Choices title="单位" value={layout.unit} items={ [['px'],['mm']] } change={unit=>{
      if(unit===layout.unit)return;
      const factor=unit==='mm'?25.4/layout.dpi:layout.dpi/25.4;
      const convert=(v:number)=>Math.min(20000,Math.max(1,Math.round(v*factor*100)/100));
      setLayout({unit,customWidth:convert(layout.customWidth),customHeight:convert(layout.customHeight)});
    }}/>
    <div className="cmf-dimensions">{(layout.size === 'custom' ? ['customWidth','customHeight','dpi'] as const : ['dpi'] as const).map(k =>
      <label key={k}>{k==='dpi'?'DPI':k==='customWidth'?'宽度':'高度'}<input type="number" min="1" max={k==='dpi'?1200:20000} value={layout[k]}
        onChange={e=>{const n=e.target.valueAsNumber;if(Number.isFinite(n)&&n>=1&&n<=(k==='dpi'?1200:20000)) setLayout({[k]:n});}} /></label>)}</div>
    <output>{pixels ? (layout.unit==='mm' ? pixels.map(n=>+(n*25.4/layout.dpi).toFixed(2)).join(' × ')+' mm · ' : '')+pixels.join(' × ')+' px' : '尺寸随图片与标注调整'}</output>
  </>)}{menu('样式',<Type/>,<>
    <Choices title="应用范围" value={individual?'one':'all'} items={mark?[['all','全部标注'],['one','当前标注']]:[['all','全部标注']]} change={v=>setSelectedOnly(v==='one')}/>
    {styleChoice('字号','text',[['small','小'],['medium','中'],['large','大']])}
    <h4>引线</h4><Color title="引线颜色" auto value={style.line} change={line=>setStyle({line})}/>
    {styleChoice('线宽','weight',[['thin','细'],['normal','标准'],['bold','粗']])}
    {styleChoice('标注点','point',[['dot','圆点'],['ring','圆环'],['none','无']])}
    <h4>序号</h4><Choices title="显示序号" value={String(style.numbered)} items={ [['true','显示'],['false','隐藏']] } change={v=>setStyle({numbered:v==='true'})}/>
    {style.numbered && <><label className="cmf-follow"><input type="checkbox" checked={style.follow} onChange={e=>setStyle({follow:e.target.checked})}/>跟随引线颜色</label>
    {!style.follow && <Color title="序号颜色" value={style.numberColor} change={numberColor=>setStyle({numberColor})}/>}</>}
    <h4>卡片</h4><Choices title="边框" value={String(style.framed)} items={ [['true','有框'],['false','无框']] } change={v=>setStyle({framed:v==='true'})}/>
    {style.framed && <><Color title="卡片底色" value={style.fill} change={fill=>setStyle({fill})}/><Color title="边框颜色" value={style.border} change={border=>setStyle({border})}/></>}
  </>)}</>;
}
