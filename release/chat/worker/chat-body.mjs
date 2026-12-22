export async function bodyText(req,type,maximum){
  if(req.headers.get('Content-Type')?.split(';')[0]!==type || req.headers.has('Content-Encoding') ||
    !req.body || Number(req.headers.get('Content-Length'))>maximum)return;
  const reader=req.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});
  let data='',size=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)return data+decoder.decode();
      size+=value.byteLength;
      if(size>maximum){void reader.cancel();return;}
      data+=decoder.decode(value,{stream:true});
    }
  }catch{return;}
}

// An empty POST from a browser arrives here with an empty stream, not null.
// Any byte counts as a body, whatever the length header claims.
export async function emptyBody(req){
  if(Number(req.headers.get('Content-Length'))!==0)return false;
  if(!req.body)return true;
  const reader=req.body.getReader();
  for(;;){
    const {done,value}=await reader.read();
    if(done)return true;
    if(value.byteLength){void reader.cancel();return false;}
  }
}

export async function jsonBody(req,maximum){
  const data=await bodyText(req,'application/json',maximum);
  if(data)try{return JSON.parse(data);}catch{return;}
}
