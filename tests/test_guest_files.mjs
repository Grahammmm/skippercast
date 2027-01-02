import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {frontDoor} from '../release/rebuild-a/server/worker/front-door.mjs';
import {guestCarry,listGuestFiles} from '../scripts/guest-files.mjs';

const origin='https://skippercast.com',scope='/rebuild-a/0123456789abcdef0123/';
const sha256=text=>createHash('sha256').update(text).digest('hex');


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

test('a renamed guest script is served through day 13 with the original bytes and departure date',async t=>{
  const old='map.0123456789abcdef.js',current='map.fedcba9876543210.js';
  const live=await release(t,{[old]:'old map','same.js':'old same'}, {'art/cards/area.png':'private','unlisted.js':'unlisted'});
  await listGuestFiles(live.dist);
  const builds=[['2026-12-29',200],['2027-01-11',200],['2027-01-12',404]];
  let prior=live;
  for(const [day,status] of builds){
    const next=await release(t,{[current]:'new map','same.js':'new same'});
    const reads=[];
    const carry=guestCarry(day,(url,init)=>{
      assert.equal(init.redirect,'error');
      assert.equal(init.credentials,'omit');
      reads.push(url);
      return prior.site(url,init);
    });
    await listGuestFiles(next.dist,{},carry);
    assert.deepEqual(reads,[origin+scope+'files.json',...(status===200?[origin+scope+old]:[])]);
    const manifest=await next.list();
    assert.deepEqual(Object.keys(manifest),[...(status===200?[old]:[]),current,'same.js']);
    assert.deepEqual(manifest['same.js'],{sha256:sha256('new same')});
    assert.equal(await (await next.site(origin+scope+'same.js')).text(),'new same');
    const response=await next.site(origin+scope+old);
    assert.equal(response.status,status);
    if(status===200){
      assert.equal(await response.text(),'old map');
      assert.equal(response.headers.get('cache-control'),'public, max-age=31536000, immutable');
      assert.deepEqual(manifest[old],{sha256:sha256('old map'),left:'2026-12-29'});
    }
    for(const name of ['unlisted.js','art/cards/area.png'])assert.equal((await next.site(origin+scope+name)).status,404);
    prior=next;
  }
});

test('carry refuses an unreadable manifest, wrong bytes or redirects, and never reads outside the public guest paths',async t=>{
  const day='2026-12-29', name='old.js', row={sha256:sha256('old')};
  const excluded=['../old.js','/admin/old.js','//outside.example/old.js','data/%2e%2e/old.js',
    'old.js?admin=true','art/cards/old.png','private/old.js','chat/old.js','sw.js','files.json','rules'];
  for(const [manifest,asset,error] of [
    [()=>new Response('unavailable',{status:503}),null,/HTTP 503/],
    [()=>new Response('<!doctype html>'),null,SyntaxError],
    [()=>Response.json({}),null,/Invalid public guest file list/],
    [()=>Response.json({[name]:{sha256:'invalid'}}),null,/Invalid public guest file hash/],
    [()=>Response.json({[name]:{...row,left:'2026-02-30'}}),null,/Invalid guest departure day/],
    [()=>Response.json({[name]:{...row,left:'2026-12-30'}}),null,/Future guest departure day/],
    [()=>Response.json({[name]:row}),()=>new Response('not found',{status:404}),/HTTP 404/],
    [()=>Response.json({[name]:row}),()=>Response.redirect(origin+'/admin/old.js'),/HTTP 302/],
    [()=>Response.json({[name]:row}),()=>new Response('wrong'),/hash mismatch/],
  ]){
    const {dist,root}=await release(t,{'new.js':'new'});
    const carry=guestCarry(day,url=>url===origin+scope+'files.json'?manifest():asset());
    await assert.rejects(listGuestFiles(dist,{},carry),error);
    for(const file of [name,'files.json'])await assert.rejects(readFile(join(root,file)),{code:'ENOENT'});
  }
  const {dist,list}=await release(t,{'new.js':'new'});
  const carry=guestCarry(day,url=>{
    assert.equal(url,origin+scope+'files.json');
    return Response.json(Object.fromEntries(excluded.map(name=>[name,row])));
  });
  await listGuestFiles(dist,{},carry);
  assert.deepEqual(Object.keys(await list()),['new.js']);
  assert.throws(()=>carry('/outside/',new Set()),/Unknown guest carry scope/);
  assert.throws(()=>carry(scope.replace('0123','ffff'),new Set()),/Unknown guest carry scope/);
});

test('carry cannot overwrite an unlisted file already on disk',async t=>{
  const {dist,root}=await release(t,{'new.js':'new'},{'old.js':'unlisted local bytes'});
  const carry=guestCarry('2026-12-29',url=>url.endsWith('/files.json')?
    Response.json({'old.js':{sha256:sha256('old')}}):new Response('old'));
  await assert.rejects(listGuestFiles(dist,{},carry),{code:'EEXIST'});
  assert.equal(await readFile(join(root,'old.js'),'utf8'),'unlisted local bytes');
  await assert.rejects(readFile(join(root,'files.json')),{code:'ENOENT'});
});
