const encoder=new TextEncoder();
export const strong=value=>typeof value==='string' && value.length>=32;
const encode=bytes=>btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
export const signKey=secret=>crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
export const sign=async(key,message)=>encode(await crypto.subtle.sign('HMAC',key,encoder.encode(message)));
export async function verify(key,message,tag){
  if(!/^[A-Za-z0-9_-]{43}$/.test(tag))return false;
  const bytes=Uint8Array.from(atob(tag.replaceAll('-','+').replaceAll('_','/')+'='),s=>s.charCodeAt(0));
  return crypto.subtle.verify('HMAC',key,bytes,encoder.encode(message));
}

export async function authorized(req,secret){
  if(!strong(secret))return false;
  const header=req.headers.get('Authorization');
  if(!header?.startsWith('Bearer ') || header.length>512)return false;
  const expected=await signKey(secret);
  return verify(expected,'chat-admin',await sign(await signKey(header.slice(7)),'chat-admin'));
}

export async function fingerprint(photo){
  return encode(await crypto.subtle.digest('SHA-256',encoder.encode(photo)));
}
