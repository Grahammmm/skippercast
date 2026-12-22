// The list of the guest files this site serves, with the hash of each. A deploy
// reads it from the live site, so tabs of an earlier release keep their files.
// It names only what the front door serves already, from the edition's own list.
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const list='files.json';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
// The front door serves a page without its extension.
const path=(root,name)=>join(root,name.includes('.')?name:name+'.html');

async function open(dist){
  const entry=join(dist,'server/edition.mjs');
  const edition=JSON.parse((await readFile(entry,'utf8')).match(/^export default (.*);\n?$/)[1]);
  return {entry,edition,root:join(dist,'client',edition.scope)};
}

// left: for a file that is no longer in the build, the day it left.
export async function listGuestFiles(dist,left={}){
  const {entry,edition,root}=await open(dist);
  const names=edition.staticFiles.filter(name=>name!==list),files={};
  for(const name of names)files[name]={sha256:sha256(await readFile(path(root,name))),left:left[name]};
  await writeFile(join(root,list),JSON.stringify(files)+'\n');
  await writeFile(entry,'export default '+JSON.stringify({...edition,staticFiles:[...names,list]})+';\n');
}
