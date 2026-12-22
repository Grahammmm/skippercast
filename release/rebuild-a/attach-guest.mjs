// This module can travel with the approved guest files. It has no dependency on
// the private repository or any deployment service. Use only on fresh build output.
import {mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';

export const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');

export function passThrough(script){
  const navigation="  if (request.mode === 'navigate') return 'shell';";
  const at=script.indexOf(navigation);
  if(at<0||at!==script.lastIndexOf(navigation)||script.includes('/rebuild-a/')||
     !script.slice(0,at).includes('function routeFor(request, origin)'))
    throw Error('Check legacy service worker');
  return script.replace(navigation,"  if (url.pathname.startsWith('/rebuild-a/')) return null;\n"+navigation);
}

const modulePaths=['bridge.mjs','candidate.mjs','edition.mjs','worker/front-door.mjs','worker/regions.mjs','tools/feeds.mjs',
  'worker/share-card.mjs','worker/card-info.mjs','worker/card-data.mjs','worker/card-layout.mjs','worker/card-type.mjs','worker/card-png.mjs'];
// What a guest edition was made for.
export const inputs=['_headers','data/home-ports.json','regions/index.json'];
// These change with the site, so no hash of them is stored here: every pull request would have to renew it. The build
// hands over the hashes of what it wrote. Its id would not do, two builds can share it: it covers the pages and the
// names of the scripts and styles, not these files.
const built=['client/sw.js','client/precache.json','server/index.js'];

async function verified(path,digest){
  if(await realpath(path)!==path)throw Error('Use regular files');
  const bytes=await readFile(path);
  if(sha256(bytes)!==digest)throw Error('Build input changed '+path);
  return bytes;
}

export async function attachGuest(output,made,source=dirname(fileURLToPath(import.meta.url))){
  const dist=await realpath(output),kit=await realpath(source);
  const {scope,base,files}=JSON.parse(await readFile(join(kit,'guest.json'),'utf8'));
  if(!/^\/rebuild-a\/[a-f0-9]{20}\/$/.test(scope))throw Error('Unknown scope');
  const client=join(dist,'client'),server=join(dist,'server');
  for(const name of inputs)await verified(join(client,name),base[name]);
  const [sw]=await Promise.all(built.map(name=>verified(join(dist,name),made[name])));
  const script=passThrough(String(sw));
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
