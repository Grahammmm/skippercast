// This module can travel with the approved guest files. It has no dependency on
// the private repository or any deployment service. Use only on fresh build output.
import {mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';

export function passThrough(script,build){
  const navigation="  if (request.mode === 'navigate') return 'shell';";
  const at=script.indexOf(navigation);
  if(!/^[a-f0-9]{10}$/.test(build)||!script.includes("const BUILD = '"+build+"';")||
     at<0||at!==script.lastIndexOf(navigation)||script.includes('/rebuild-a/')||
     !script.slice(0,at).includes('function routeFor(request, origin)'))
    throw Error('Check legacy service worker and build');
  return script.replace(navigation,"  if (url.pathname.startsWith('/rebuild-a/')) return null;\n"+navigation);
}

const modulePaths=['bridge.mjs','candidate.mjs','edition.mjs','worker/front-door.mjs','worker/regions.mjs','tools/feeds.mjs',
  'worker/share-card.mjs','worker/card-info.mjs','worker/card-data.mjs','worker/card-layout.mjs','worker/card-type.mjs','worker/card-png.mjs'];
// What a guest edition was made for. The site's sw.js and precache.json change with every client change, so they are
// checked against each other and the Worker below, not against a stored copy that every pull request would have to renew.
export const inputs=['_headers','data/home-ports.json','regions/index.json'];

async function regular(path){
  if(await realpath(path)!==path)throw Error('Use regular files');
  return readFile(path);
}

async function verified(path,digest){
  const bytes=await regular(path);
  if(createHash('sha256').update(bytes).digest('hex')!==digest)throw Error('Build input changed '+path);
  return bytes;
}

export async function attachGuest(output,source=dirname(fileURLToPath(import.meta.url))){
  const dist=await realpath(output),kit=await realpath(source);
  const {scope,base,files}=JSON.parse(await readFile(join(kit,'guest.json'),'utf8'));
  if(!/^\/rebuild-a\/[a-f0-9]{20}\/$/.test(scope))throw Error('Unknown scope');
  const client=join(dist,'client'),server=join(dist,'server');
  for(const name of inputs)await verified(join(client,name),base[name]);
  const {build}=JSON.parse(await regular(join(client,'precache.json')));
  const original=String(await regular(join(client,'sw.js')));
  const script=passThrough(original,build);
  const index=join(server,'index.js');
  if(await realpath(index)!==index||!(await readFile(index)).includes('/landing.'+build+'.html'))
    throw Error('Worker and assets disagree');
  for(const name of modulePaths)if(!files['server/'+name])throw Error('Missing guest module');
  const pending=[];
  for(const [name,digest] of Object.entries(files)){
    if(!/^[-A-Za-z0-9./_]+$/.test(name)||name.includes('..')||
       !(name.startsWith('client'+scope)||modulePaths.some(p=>name==='server/'+p)))
      throw Error('Outside guest scope');
    pending.push([join(dist,name),await verified(join(kit,name),digest)]);
  }
  // Never copy the private checkout, overwrite an earlier edition, or ship a
  // precompiled production Worker with a stale revision or different handlers.
  await mkdir(join(client,'rebuild-a'));
  for(const folder of ['tools','worker'])await mkdir(join(server,folder));
  for(const [target,bytes] of pending){
    await mkdir(dirname(target),{recursive:true});
    await writeFile(target,bytes,{flag:'wx'});
  }
  await writeFile(join(client,'sw.js'),script);
}
