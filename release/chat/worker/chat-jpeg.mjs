// The browser sends a resized baseline JPEG. Treat even that as untrusted.
// Rebuild the stream without APP0–15 (including EXIF, GPS, XMP, ICC and
// thumbnails) or COM. Reject other containers, multiple scans and trailers.
export const maxPhoto=480000; // base64 characters, 360 kB decoded
export function photoBytes(value){
  if(typeof value!=='string' || !value.length || value.length>maxPhoto || value.length%4)return;
  let s;
  try{s=atob(value);}catch{return;}
  if(btoa(s)!==value || !s.startsWith('\xff\xd8'))return;
  const byte=i=>s.charCodeAt(i),word=i=>byte(i)*256+byte(i+1);
  let result=s.slice(0,2),at=2,frame=false,quant=false,huffman=false;
  for(let count=0;count<64 && at+4<=s.length;count++){
    const pos=at,marker=byte(at+1),length=word(at+2),start=at+4;
    if(byte(at)!==255 || length<2)return;
    at+=2+length;
    if(at>s.length)return;
    if(marker>=0xe0 && marker<=0xef || marker===0xfe)continue;
    if(marker===0xdb){
      if(length!==67 || byte(start)>3)return;
      quant=true;
    }else if(marker===0xc4){
      if(length<20 || length>275 || ![0,1,16,17].includes(byte(start)))return;
      let n=0;
      for(let i=1;i<=16;i++)n+=byte(start+i);
      if(length!==19+n)return;
      huffman=true;
    }else if(marker===0xc0){
      if(frame || length!==17 || byte(start)!==8 || byte(start+5)!==3)return;
      for(const dim of [word(start+1),word(start+3)])if(dim<32 || dim>1024)return;
      frame=true;
    }else if(marker===0xda){
      if(!frame || !quant || !huffman || length!==12 || byte(start)!==3 || at+2>=s.length)return;
      // An encoded 0xff must be stuffed, except the final end-of-image.
      for(let i=at;i<s.length;i++)if(byte(i)===255){
        const next=byte(++i);
        if(next===0)continue;
        if(next===0xd9 && i===s.length-1)return btoa(result+s.slice(pos));
        return;
      }
      return;
    }else return;
    result+=s.slice(pos,at);
  }
}
