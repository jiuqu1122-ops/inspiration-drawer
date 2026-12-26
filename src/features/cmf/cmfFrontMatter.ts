import { pngResolution, psdResolution } from './cmfResolution';
import { loadLayerImage, makeLayerCanvas } from '../canvas/layers/canvasLayerAssets';
import { cmfDocumentFields, type CmfProject, type CmfView } from './cmfProject';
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
  const canvas = frontMatterCanvas(project, page);
  return {id:'cmf-document-'+page,name:page==='cover'?'封面':'部件汇总 '+(page+1),width:canvas.width,height:canvas.height,image:canvas.toDataURL('image/png'),marks:[]};
}

export function frontMatterCanvas(project:CmfProject, page:'cover'|number) {
  const layout = {...defaultLayout,...project.layout};
  const [wantedW,wantedH] = pagePixels(layout) ?? [1600,1000];
  if (wantedW*wantedH>28_000_000 || Math.min(wantedW,wantedH)<32) throw new Error('请调整页面尺寸，封面与汇总页支持 32 像素以上、2800 万像素以内的画幅。');
  const { canvas, context: ctx } = makeLayerCanvas(wantedW, wantedH);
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
    let s=value.slice(0, 280);
    if(ctx.measureText(s).width>width) {
      while(s.length && ctx.measureText(s+'…').width>width) s=s.slice(0,-1);
      s+='…';
    }
    ctx.fillText(s,x,y);
  }
  const details = (Object.keys(cmfDocumentFields) as (keyof typeof cmfDocumentFields)[])
    .filter(key => project.documentInfo?.[key]?.trim())
    .map(key => cmfDocumentFields[key] + '  ' + project.documentInfo![key]);
  if(page==='cover') {
    label('CMF',left,78,24,300,true);line(104);
    label(project.name,left,h*.51,58,right-left,true);
    label('颜色 · 材质 · 表面处理',left,h*.51+58,25,right-left);
    details.forEach((text,i) => {
      const col = (right - left) / details.length;
      label(text, left + i * col, h - 134, 19, col - 14);
    });
    line(h-100);label(project.views.length+' 个产品视图   /   '+project.parts.length+' 个部件',left,h-57,20,right-left);
  } else {
    label(project.name,left,58,18,right-left);label('部件汇总',left,109,35,right-left,true);
    const widths=[.09,.16,.23,.15,.18,.19].map(n=>n*(right-left));
    const tableRow=(cells:string[],y:number,bold=false,swatch?:string)=>{
      let x=left; cells.forEach((s,i)=>{
        const chip = i === 2 && swatch && /^#[a-f0-9]{6}$/i.test(swatch);
        if (chip) {
          ctx.fillStyle = swatch!;
          ctx.fillRect(x, y-15, 17, 17);
          ctx.strokeStyle=ink + '44';ctx.strokeRect(x, y-15, 17, 17);
        }
        const pad = chip ? 25 : 0;
        const available = widths[i] - 12 - pad;
        if (i === 2 && !bold) {
          // Keep the suffix of the color reference even on the narrowest paper size.
          ctx.fillStyle = ink;
          ctx.font = '17px "Microsoft YaHei",sans-serif';
          const prefix = /^(PANTONE\S*) (.+)$/i.exec(s);
          if (prefix && ctx.measureText(s).width > available * 1.12) {
            ctx.font = '14px "Microsoft YaHei",sans-serif';
            ctx.fillText(prefix[1], x + pad, y - 10, available);
            ctx.fillText(prefix[2], x + pad, y + 5, available);
          } else ctx.fillText(s, x + pad, y, available);
        } else label(s, x + pad, y, bold ? 16 : 17, available, bold);
        x += widths[i];
      });
    };
    tableRow(['编号','部件名称','颜色','材质','表面处理','备注'],158,true);line(174);
    const materials=new Map(project.materials.map(m=>[m.id,m]));
    project.parts.slice(page*summaryRows,(page+1)*summaryRows).forEach((p,i)=>{
      const m=materials.get(p.materialId??''),y=206+i*36;
      tableRow([p.code,p.name,m?.color || m?.hex || '—',m?.material??'—',m?.finish??'—',p.note??''],y,false,m?.hex || m?.color);line(y+11);
    });
    label((page+1)+' / '+Math.max(1,Math.ceil(project.parts.length/summaryRows)),left,h-35,16,right-left);
    if (details.length) label(details.join('     /     '),left+125,h-35,15,right-left-125);
  }
  return canvas;
}
