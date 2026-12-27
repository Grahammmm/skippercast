// The page asks the switch, then loads Chat from here. It downloads none of
// Chat before a yes. Losing any file fails the whole attempt, so the page
// can try again and never opens a half-loaded Chat.
// WebKit remembers a failed import until the page is reloaded, and that
// would also break the map for a file they share. Import only once every
// file has arrived. The import then finds the same immutable files in the
// browser's cache. The build adds each module that site.js needs.
const files=['site.js','buddy.css'];

export async function load(api){
  await Promise.all(files.map(async name=>{
    const file=await fetch(new URL(name,import.meta.url),{redirect:'error',signal:AbortSignal.timeout(30000)});
    if(!file.ok)throw Error('Missing '+name);
    await file.arrayBuffer();
  }));
  const style=document.createElement('link');
  try{
    style.rel='stylesheet';
    style.href=new URL('buddy.css',import.meta.url).href;
    await new Promise((done,failed)=>{style.onload=done;style.onerror=failed;document.head.append(style);});
    const {connect}=await import('./site.js');
    // A fault in Chat itself is reported, never retried as a second Chat.
    queueMicrotask(()=>connect(api));
  }catch(error){style.remove();throw error;}
}
