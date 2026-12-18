// PNG scanlines are one indexed byte per pixel after the filter byte.
// The reviewed panoramas end at a full-flush block boundary. Keep their
// compressed data intact and append the independently drawn rows as IDAT.
// https://www.w3.org/TR/png-3/  https://www.rfc-editor.org/rfc/rfc1950
export const cols=1200,sky=216,rows=630;
export const stride=cols+1;
const signature=new Uint8Array([137,80,78,71,13,10,26,10]);
const sums=Uint32Array.from({length:256},(_,i)=>{
  for(let k=0;k<8;k++)i=i&1?0xedb88320^(i>>>1):i>>>1;
  return i;
});
const pack=number=>new Uint8Array([number>>>24,number>>>16,number>>>8,number]);
function chunk(name,bytes){
  const out=new Uint8Array(bytes.length+12);
  out.set(pack(bytes.length));
  for(let n=0;n<4;n++)out[4+n]=name.charCodeAt(n);
  out.set(bytes,8);
  let crc=-1;
  for(let i=4;i<out.length-4;i++)crc=sums[(crc^out[i])&255]^(crc>>>8);
  out.set(pack(~crc),out.length-4);
  return out;
}
export function head(h){
  return [signature,chunk('IHDR',new Uint8Array([...pack(cols),...pack(h),8,3,0,0,0]))];
}
export const tail=chunk('IEND',new Uint8Array());
export function panorama(palette,body,check){
  const end=new Uint8Array([3,0,...check]);
  return [...head(sky),chunk('PLTE',palette),chunk('IDAT',body),chunk('IDAT',end),tail];
}

async function transform(data,stream){
  const writer=stream.writable.getWriter();
  const write=writer.write(data).then(()=>writer.close());
  const reader=stream.readable.getReader();
  const pieces=[];
  let n=0;
  const read=async()=>{
    for(;;){
      const {done,value}=await reader.read();
      if(done)return;
      pieces.push(value);n+=value.length;
    }
  };
  await Promise.all([write,read()]);
  const out=new Uint8Array(n);
  let i=0;
  for(const piece of pieces){out.set(piece,i);i+=piece.length;}
  return out;
}

function combine(a,b,length){
  const base=65521;
  const lo=((a&65535)+(b&65535)+base-1)%base;
  const hi=((a>>>16)+(b>>>16)+length*((a&65535)+base-1))%base;
  return pack((hi<<16)|lo);
}
export async function assemble(art,pixels){
  if(pixels.length!==stride*(rows-sky))throw Error('Wrong card height');
  const data=new DataView(art.buffer,art.byteOffset,art.byteLength);
  // Only the bundled, fixed-layout asset can supply the leading blocks.
  const at=33+780,end=at+data.getUint32(at)+12;
  if(art.length!==end+18+tail.length || data.getUint32(16)!==cols || data.getUint32(20)!==sky ||
    data.getUint32(33)!==768 || data.getUint32(end)!==6 || data.getUint16(end+8)!==768 ||
    data.getUint32(end-8)!==65535)throw Error('Unknown card art');
  const dynamic=await transform(pixels,new CompressionStream('deflate'));
  const check=new DataView(dynamic.buffer).getUint32(dynamic.length-4);
  dynamic.set(combine(data.getUint32(end+10),check,pixels.length),dynamic.length-4);
  return new Blob([...head(rows),art.subarray(33,end),chunk('IDAT',dynamic.subarray(2)),tail],{type:'image/png'});
}
