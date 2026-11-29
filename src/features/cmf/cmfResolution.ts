export function psdResolution(dpi:number) {
  return {resolutionInfo:{horizontalResolution:dpi,verticalResolution:dpi,horizontalResolutionUnit:'PPI',verticalResolutionUnit:'PPI',widthUnit:'Inches',heightUnit:'Inches'}} as const;
}

// Canvas encoders choose their own resolution. Set PNG's physical pixel density in metres.
export function pngResolution(bytes:Uint8Array,dpi:number) {
  const chunk=new Uint8Array(21), view=new DataView(chunk.buffer);
  view.setUint32(0,9);chunk.set([112,72,89,115],4);
  const perMetre=Math.round(dpi/0.0254);
  view.setUint32(8,perMetre);view.setUint32(12,perMetre);chunk[16]=1;
  let crc=-1;
  for(const byte of chunk.subarray(4,17)){
    crc ^= byte;
    for(let bit=0;bit<8;bit++) crc=(crc>>>1)^((crc&1)?0xedb88320:0);
  }
  view.setUint32(17,(~crc)>>>0);
  const source=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  for(let offset=8;offset+12<=bytes.length;offset+=source.getUint32(offset)+12) {
    if(source.getUint32(offset+4)===0x70485973 && source.getUint32(offset)===9){bytes.set(chunk,offset);return bytes;}
    if(source.getUint32(offset+4)===0x49444154)break;
  }
  const result=new Uint8Array(bytes.length+chunk.length);
  result.set(bytes.subarray(0,33));result.set(chunk,33);result.set(bytes.subarray(33),54);
  return result;
}
