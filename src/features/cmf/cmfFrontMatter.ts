import { pngResolution, psdResolution } from './cmfResolution';
import { loadLayerImage, makeLayerCanvas } from '../canvas/layers/canvasLayerAssets';
import type { CmfProject, CmfView } from './cmfProject';
import { defaultLayout, pagePixels, contrastInk } from './cmfSheetOptions';

export async function exportDocumentPage(view:CmfView,format:'png'|'psd',dpi:number) {
  if(format==='png') return pngResolution(new Uint8Array(await (await fetch(view.image)).arrayBuffer()),dpi);
  const {context}=makeLayerCanvas(view.width,view.height);
  context.drawImage(await loadLayerImage(view.image),0,0);
  const imageData=context.getImageData(0,0,view.width,view.height);
  const {writePsdUint8Array}=await import('ag-psd');
  return writePsdUint8Array({width:view.width,height:view.height,imageResources:psdResolution(dpi),imageData,children:[{name:view.name,imageData}]});
}

export const summaryRows = 14;
export function frontMatterView(project:CmfProject, page:'cover'|number): CmfView {
  const layout = {...defaultLayout,...project.layout};
  const [wantedW,wantedH] = pagePixels(layout) ?? [1600,1000];
  if (wantedW*wantedH>28_000_000 || Math.min(wantedW,wantedH)<32) throw new Error('请调整页面尺寸，封面与汇总页支持 32 像素以上、2800 万像素以内的画幅。');
  const canvas = document.createElement('canvas');
  canvas.width=wantedW;canvas.height=wantedH;
  const ctx=canvas.getContext('2d')!;
  const scale=Math.min(wantedW/1200,wantedH/760);
  const w=wantedW/scale,h=wantedH/scale,left=52,right=w-left;
  ctx.scale(scale,scale);
  const ink=contrastInk(layout.background);
  ctx.fillStyle=layout.background;ctx.fillRect(0,0,w,h);
  function line(y:number) {
    ctx.strokeStyle=ink;ctx.globalAlpha=.23;ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(right,y);ctx.stroke();ctx.globalAlpha=1;
  }
  function label(value:string,x:number,y:number,size:number,width:number,bold=false) {
    ctx.fillStyle=ink;ctx.font=(bold?'600 ':'')+size+'px "Microsoft YaHei",sans-serif';
    let s=value;
    if(ctx.measureText(s).width>width) {
      while(s.length && ctx.measureText(s+'…').width>width) s=s.slice(0,-1);
      s+='…';
    }
    ctx.fillText(s,x,y);
  }
  if(page==='cover') {
    label('CMF',left,78,24,300,true);line(104);
    label(project.name,left,h*.51,58,right-left,true);
    label('颜色 · 材质 · 表面处理',left,h*.51+58,25,right-left);
    line(h-100);label(project.views.length+' 个产品视图   /   '+project.parts.length+' 个部件',left,h-57,20,right-left);
  } else {
    label(project.name,left,58,18,right-left);label('部件汇总',left,109,35,right-left,true);
    const widths=[.10,.18,.16,.17,.20,.19].map(n=>n*(right-left));
    const tableRow=(cells:string[],y:number,bold=false)=>{
      let x=left; cells.forEach((s,i)=>{label(s,x,y,bold?16:17,widths[i]-12,bold);x+=widths[i];});
    };
    tableRow(['编号','部件名称','颜色','材质','表面处理','备注'],158,true);line(174);
    const materials=new Map(project.materials.map(m=>[m.id,m]));
    project.parts.slice(page*summaryRows,(page+1)*summaryRows).forEach((p,i)=>{
      const m=materials.get(p.materialId??''),y=206+i*36;
      tableRow([p.code,p.name,m?.color??'—',m?.material??'—',m?.finish??'—',p.note??''],y);line(y+11);
    });
    label((page+1)+' / '+Math.max(1,Math.ceil(project.parts.length/summaryRows)),left,h-35,16,right-left);
  }
  return {id:'cmf-document-'+page,name:page==='cover'?'封面':'部件汇总 '+(page+1),width:wantedW,height:wantedH,image:canvas.toDataURL('image/png'),marks:[]};
}
