// Put Chat's browser files beside the finished guest, and its handlers in front
// of the site's Worker. No ordinary guest file changes. Nothing loads or answers
// a question until Chat is switched on (docs/cloudflare.md).
import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join,posix} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chatFiles} from '../release/chat/tools/buddy/files.mjs';

const kit=new URL('../release/chat/',import.meta.url);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

// Every copied file has to be the reviewed one.
export function reviewed(from=kit){
  const {files,site}=JSON.parse(readFileSync(new URL('source.json',from),'utf8'));
  return new Map(Object.entries({...files,...site}).map(([name,expected])=>{
    const bytes=readFileSync(new URL(name,from));
    if(digest(bytes)!==expected)throw Error(`release/chat/${name} differs from source.json`);
    return [name,bytes.toString()];
  }));
}

export async function addGuestChat(dist,source=reviewed()){
  const entry=join(dist,'server/edition.mjs');
  const edition=JSON.parse(readFileSync(entry,'utf8').match(/^export default (.*);\n?$/)[1]);
  const {scope,staticFiles}=edition;
  if(!/^\/rebuild-a\/[0-9a-f]{20}\/$/.test(scope))throw Error('Check guest scope');
  const root=join(dist,'client',scope);
  const guest=path=>readFileSync(join(root,path),'utf8');
  const write=(path,text)=>{mkdirSync(dirname(path),{recursive:true});writeFileSync(path,text,{flag:'wx'});};
  // The guest page uses the newest hashed copy of each module. Chat has to use
  // the same one, or it would hold a second, separate copy of the trip.
  const module=path=>{
    const id=path.slice(0,-3)+'.';
    const name=staticFiles.findLast(file=>file.startsWith(id) && /^[0-9a-f]{16}\.js$/.test(file.slice(id.length)));
    if(!name && !staticFiles.includes(path))throw Error('Missing guest module '+path);
    return name??path;
  };
  const {tripCatalog}=await import(pathToFileURL(join(root,module('places.js'))));
  const folder='chat',files=chatFiles({folder,read:path=>source.get(path),guest,module,
    loaded:[...edition.html.matchAll(/"([^"]+\.js)"/g)].map(([,path])=>path.replace(scope,'')),
    species:tripCatalog(JSON.parse(guest('data/guide.json')).species,true),art:'ivory-'});
  // A browser may keep a guest file for a year only if its name holds the hash of
  // its bytes. Name the files it refers to first, then the file itself.
  const names=new Map();
  const publish=id=>{
    if(names.has(id))return names.get(id);
    const text=files.get(id).replace(/(['"])(\.\/)?([a-z]+\.(?:js|css))\1/g,
      (same,quote,here='',other)=>files.has(other)?quote+here+publish(other)+quote:same);
    const name=id.replace('.','.'+digest(text).slice(0,16)+'.');
    write(join(root,folder,name),text);
    staticFiles.push(folder+'/'+name);
    names.set(id,name);
    return name;
  };
  for(const id of files.keys())publish(id);
  writeFileSync(entry,'export default '+JSON.stringify(edition)+';\n');

  const server=join(dist,'server/chat'),shared=new Set();
  for(const [name,text] of source){
    if(!name.startsWith('worker/') || name==='worker/chat-store.mjs')continue;
    write(join(server,name),text);
    for(const [,path] of text.matchAll(/from '\.\.\/public\/([^']+)'/g))shared.add(path);
  }
  // One forecast calculation for the page and the Worker.
  for(const path of shared)write(join(server,'public',path),
    'export * from '+JSON.stringify(posix.join('../../../client',scope,module(path)))+';\n');
  const targets=tripCatalog(JSON.parse(guest('data/places.json')).targets,true);
  write(join(dist,'server/chat.mjs'),`import site, * as candidate from './candidate.mjs';
import edition from './edition.mjs';
import {withChat} from './chat/worker/chat.mjs';
export * from './candidate.mjs';
const chat={chatStart:${JSON.stringify(folder+'/'+names.get('start.js'))},targets:${JSON.stringify(targets)}};
export default withChat(site,fetch,{...edition,chatStart:chat.chatStart,directory:{...edition.directory,targets:chat.targets}},candidate['chatEngine']);
`);
}
