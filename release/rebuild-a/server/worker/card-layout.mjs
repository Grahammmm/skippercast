import {metrics,glyphs} from './card-type.mjs';
import {assemble,cols,rows,sky,stride} from './card-png.mjs';

let alpha;
function font(){
  if(alpha)return alpha;
  if(Uint8Array.fromBase64)return alpha=Uint8Array.fromBase64(glyphs);
  const raw=atob(glyphs);
  const bytes=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
  return alpha=bytes;
}

// Palette ramps reserved by tools/art/cards.mjs.
const dark=160,sea=176,white=192,mint=208,gold=224,rust=240;
export function drawCard(art,d){
  const glyph=font();
  const pixels=new Uint8Array((rows-sky)*stride);
  const band=(x,y,w,h,base,r=0)=>{
    for(let k=0;k<h;k++){
      const distance=Math.max(0,r-k-.5,r-(h-k-.5));
      const pad=Math.round(r-Math.sqrt(r*r-distance*distance));
      const i=(y+k-sky)*stride+x+1;
      pixels.fill(base,i+pad,i+w-pad);
    }
  };
  const label=(value,x,y,px,base,limit,align='left')=>{
    const em=px,set=metrics[em];
    const chars=Array.from(value,c=>set[c]||set['?']);
    const length=chars.reduce((a,m)=>a+m[5],0);
    const scale=Math.min(px/em,limit/Math.max(1,length));
    const width=length*scale;
    let cursor=align==='right'?x-width:align==='center'?x-width/2:x;
    for(const [offset,l,t,w,h,advance] of chars){
      const left=Math.round(cursor+l*scale),top=Math.round(y+t*scale)-sky;
      const height=Math.round(h*scale),span=Math.round(w*scale);
      for(let j=0;j<height;j++){
        const row=offset+Math.floor((j+.5)*h/height)*w;
        const target=(top+j)*stride+left+1;
        for(let i=0;i<span;i++){
          const n=row+(span===w?i:Math.floor((i+.5)*w/span));
          const a=(glyph[n>>1]>>((n&1)*4))&15;
          if(a)pixels[target+i]=base+a;
        }
      }
      cursor+=advance*scale;
    }
  };
  band(0,sky,cols,rows-sky,dark);
  band(873,249,274,62,mint,31);
  label(d.place,50,305,78,dark,790);
  label(d.badge,1010,291,32,mint,225,'center');
  label(d.date,54,367,40,sea,737);
  label(d.fish,1145,367,32,dark,335,'right');
  // Several lines of alerts take their room from the padding of the trip box. Nothing in it is dropped or shrunk.
  const trip=d.note.split('\n'),lines=d.current||trip,n=lines.length,tight=n>1;
  const [top,tall,first,second,mid]=tight?[391,98,432,471,440]:[397,135,454,500,465];
  if(d.current){
    // Lead with the selected hours' warning, then the entrance check.
    // Extra regional notices get their own date in the footer.
    const [y,h,start,step]=trip.length===3?[382,141,411,33]:
      trip.length===2?[387,120,418,37]:[top,tall,first,second-first];
    band(45,y,1110,h,white,27);
    [...trip,d.detail].forEach((line,i)=>label(line,59,start+i*step,32,white,1082));
  }else band(45,top,1110,tall,white,27);
  if(d.order){
    label(d.subject,78,first,40,white,565);
    label(d.detail,79,second,32,white,570);
    const order=d.order;
    for(let i=0;i<order.length;i++){
      const x=884+150*(i-(order.length-1)/2);
      band(x-40,mid-40,80,80,gold,40);
      label(order[i],x,mid+15,40,gold,56,'center');
      if(i===0)continue;
      band(x-99,mid-3,48,6,207,3);
      for(let j=0;j<14;j++)for(const sign of [-1,1])band(x-57-j,mid-3+sign*j,7,6,207,2);
    }
  }else if(!d.current){
    label(d.subject,78,tight?first:453,40,white,1020);
    label(d.detail,79,tight?second:501,32,white,1020);
  }
  const packed=d.current && trip.length===3 && n===3;
  const base=packed?613:n>2?610:596;
  lines.forEach((line,i)=>label(line,55,base-(packed?33:38)*(n-1-i),32,d.alert||d.current?rust:dark,i<n-1?1090:tight?780:745));
  label('skippercast.com',1143,base,32,sea,310,'right');
  return assemble(art,pixels);
}
