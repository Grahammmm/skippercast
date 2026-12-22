import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {frontDoor} from '../release/rebuild-a/server/worker/front-door.mjs';
import {listGuestFiles} from '../scripts/guest-files.mjs';

const origin='https://skippercast.com',scope='/rebuild-a/0123456789abcdef0123/';
const sha256=text=>createHash('sha256').update(text).digest('hex');
const source=path=>readFile(new URL('../'+path,import.meta.url),'utf8');

// A small build. A name without a dot is a page, stored as name.html.
async function release(t,files,extra={}){
  const dist=await mkdtemp(join(tmpdir(),'guest-files-'));
  t.after(()=>rm(dist,{recursive:true,force:true}));
  const root=join(dist,'client',scope),entry=join(dist,'server/edition.mjs');
  await mkdir(join(dist,'server'));
  for(const [name,text] of Object.entries({...files,...extra})){
    const file=join(root,name.includes('.')?name:name+'.html');
    await mkdir(dirname(file),{recursive:true});
    await writeFile(file,text);
  }
  await writeFile(entry,'export default '+JSON.stringify({scope,directory:{areas:[]},staticFiles:Object.keys(files)})+';\n');
  // What a browser or the next deploy gets from the site that serves this build.
  const site=async(url,init)=>{
    const edition=JSON.parse((await readFile(entry,'utf8')).slice('export default '.length,-2));
    const ASSETS={fetch:async({url:asset})=>{
      const name=decodeURI(new URL(asset).pathname.slice(scope.length));
      return new Response(await readFile(join(root,name.includes('.')?name:name+'.html')));
    }};
    return frontDoor({},edition,'candidate').fetch(new Request(url,init),{ASSETS},{});
  };
  return {dist,root,site,list:async()=>(await site(origin+scope+'files.json')).json()};
}

test('the site publishes the hash of each file it serves, and nothing about any other file',async t=>{
  const files={'app.js':'app','data/places.json':'{}',coverage:'<h1>Coverage</h1>','map.old.js':'old map'};
  // Share cards are read by the front door only. The site answers 404 for them.
  const {dist,site,list}=await release(t,files,{'art/cards/area.png':'card'});
  await listGuestFiles(dist,{'map.old.js':'2026-12-20'});
  assert.deepEqual(await list(),{
    'app.js':{sha256:sha256('app')},'data/places.json':{sha256:sha256('{}')},
    coverage:{sha256:sha256('<h1>Coverage</h1>')},'map.old.js':{sha256:sha256('old map'),left:'2026-12-20'}
  });
  const answer=await site(origin+scope+'files.json');
  assert.equal(answer.headers.get('cache-control'),'no-store, no-transform');
  for(const name of Object.keys(await list()))assert.equal((await site(origin+scope+name)).status,200,name);
  assert.equal((await site(origin+scope+'art/cards/area.png')).status,404);
  // Writing it again, after a change to the build, does not list the list.
  await listGuestFiles(dist);
  assert.deepEqual(Object.keys(await list()),Object.keys(files));
});

test('the build writes the list after its last change to the guest files',async()=>{
  assert.match(await source('scripts/build-worker.mjs'),/\nawait addGuestBoats\('dist'\);\nawait listGuestFiles\('dist'\);\nconsole\.log/);
});
