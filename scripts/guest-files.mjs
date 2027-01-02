// The list of the guest files this site serves, with the hash of each. A deploy
// reads it from the live site, so tabs of an earlier release keep their files.
// It names only what the front door serves already, from the edition's own list.
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';

const list='files.json';
const origin='https://skippercast.com';
const dayMs=86_400_000;
const maxAsset=25*1024*1024; // Workers Static Assets limit
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
// The front door serves a page without its extension.
const path=(root,name)=>join(root,name.includes('.')?name:name+'.html');

async function open(dist){
  const entry=join(dist,'server/edition.mjs');
  const edition=JSON.parse((await readFile(entry,'utf8')).match(/^export default (.*);\n?$/)[1]);
  return {entry,edition,root:join(dist,'client',edition.scope)};
}

// Carry static guest subresources, not withdrawn pages, Worker routes or
// build-only art. Only name regular URL segments in the public asset trees.
const assetName=name=>!name.includes('..') && !/^(?:(?:files\.json|sw\.js|share\.png)$|art\/cards\/|data\/backup\/)/.test(name) &&
  /^(?:(?:art|boats|catalog|data|depth|maps)\/(?:[a-zA-Z0-9_-]+\/)*)?[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:js|css|json|png|svg|txt|webmanifest|webp|woff2)$/.test(name);

function utcDay(value){
  if(typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))throw Error('Invalid guest departure day');
  const time=Date.parse(value);
  if(!Number.isFinite(time) || new Date(time).toISOString().slice(0,10)!==value)throw Error('Invalid guest departure day');
  return time;
}

async function readPublic(fetchFile,scope,name,limit,budget){
  const url=origin+scope+name;
  const signal=AbortSignal.any([budget,AbortSignal.timeout(15_000)]);
  const response=await fetchFile(url,{redirect:'error',credentials:'omit',signal});
  if(response.status!==200 || response.redirected || (response.url && response.url!==url) || !response.body)
    throw Error(`Could not read public guest file ${name} (HTTP ${response.status})`);
  const chunks=[];
  let size=0;
  for await(const chunk of response.body){
    size+=chunk.byteLength;
    if(size>limit)throw Error(`Public guest file too large: ${name}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,size);
}

// One build (both passes) uses the same production list, verified bytes and
// UTC departure day, even if the origin or clock changes during the build.
export function guestCarry(day,fetchFile=fetch){
  const now=utcDay(day);
  let previous,previousScope;
  return (scope,current)=>{
    if(!/^\/rebuild-a\/[a-f0-9]{20}\/$/.test(scope) || (previousScope && scope!==previousScope))
      throw Error('Unknown guest carry scope');
    previousScope=scope;
    return previous??=(async()=>{
      const budget=AbortSignal.timeout(4*60_000);
      const manifest=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await readPublic(fetchFile,scope,list,1024*1024,budget)));
      if(!manifest || typeof manifest!=='object' || Array.isArray(manifest) || !Object.keys(manifest).length)
        throw Error('Invalid public guest file list');
      const pending=[];
      for(const [name,file] of Object.entries(manifest)){
        if(!file || typeof file.sha256!=='string' || !/^[a-f0-9]{64}$/.test(file.sha256))throw Error('Invalid public guest file hash');
        const left=file.left===undefined?day:file.left;
        const age=now-utcDay(left);
        if(age<0)throw Error('Future guest departure day');
        if(!assetName(name) || current.has(name) || age>=14*dayMs)continue;
        pending.push({name,left,sha256:file.sha256});
      }
      let remaining=128*1024*1024;
      for(const file of pending){
        file.bytes=await readPublic(fetchFile,scope,file.name,Math.min(maxAsset,remaining),budget);
        if(sha256(file.bytes)!==file.sha256)throw Error(`Public guest file hash mismatch: ${file.name}`);
        remaining-=file.bytes.length;
      }
      return pending;
    })();
  };
}

let productionCarry;
// left: for a file that is no longer in the build, the day it left.
export async function listGuestFiles(dist,left={},carry){
  const {entry,edition,root}=await open(dist);
  const names=edition.staticFiles.filter(name=>name!==list),files={};
  for(const name of names)files[name]={sha256:sha256(await readFile(path(root,name))),left:left[name]};
  if(!carry && process.env.SKIPPERCAST_GUEST_CARRY==='1')
    carry=productionCarry??=guestCarry(new Date().toISOString().slice(0,10));
  const carried=[];
  if(carry)for(const file of await carry(edition.scope,new Set(names))){
    if(Object.hasOwn(files,file.name))continue;
    const target=path(root,file.name);
    await mkdir(dirname(target),{recursive:true});
    await writeFile(target,file.bytes,{flag:'wx'});
    files[file.name]={sha256:file.sha256,left:file.left};
    carried.push(file.name);
  }
  // The front door's preloads take the last matching name: the current files win.
  const served=[...carried,...names];
  await writeFile(join(root,list),JSON.stringify(Object.fromEntries(served.map(name=>[name,files[name]])))+'\n');
  await writeFile(entry,'export default '+JSON.stringify({...edition,staticFiles:[...served,list]})+';\n');
}
