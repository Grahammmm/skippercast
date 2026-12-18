import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import edition from '../release/rebuild-a/server/edition.mjs';
import {frontDoor} from '../release/rebuild-a/server/worker/front-door.mjs';

const kit=new URL('../release/rebuild-a/',import.meta.url);
const {files}=JSON.parse(await readFile(new URL('guest.json',kit)));
const origin='https://skippercast.com', base=origin+edition.scope;
const plan='?place=morro-bay&view=map&layer=species&plan=v1-1465-12-12-CBA-1ec9y1nx-1eb9y1nx-1ed9y1nx&card=Boat.2026-12-18.7.reef-fish';
const worker=entry=>frontDoor({fetch:()=>assert.fail('No upstream reads')},edition,entry);
const silent={fetch:()=>assert.fail('No art needed')};

test('a shared route has a single preview with the actual plan, and ordinary pages keep their head',async()=>{
  const read=async (query,entry='candidate')=>worker(entry).fetch(new Request(base+query),{ASSETS:silent});
  const response=await read(plan),html=await response.text();
  assert.match(html,/Morro Bay · Boat plan/);
  assert.match(html,/7 am – 12 pm PT/);
  assert.match(html,/C → B → A/);
  assert.match(html,/Not for navigation/);
  assert.match(response.headers.get('x-robots-tag'),/noindex/);
  assert.match(response.headers.get('cache-control'),/no-store/);
  const image=base+'share.png'+plan.replaceAll('&','&amp;');
  for(const name of ['property="og:image"','name="twitter:image"']){
    assert.equal(html.split(name).length,2);
    assert.ok(html.includes(name+' content="'+image+'"'));
  }
  assert.equal(html.split('name="twitter:card"').length,2);
  assert.equal(await (await read('')).text(),edition.html);
  assert.equal(await (await read('?place=morro-bay')).text(),edition.html);
  assert.equal(await (await read(plan,'bridge')).text(),edition.html);
});

test('only the requested coast is read and only a public selection can fetch a picture',async()=>{
  const site=worker('candidate');
  const get=(query,ASSETS)=>site.fetch(new Request(base+'share.png'+query),{ASSETS});
  for(const query of [plan+'&note=private',plan+'&card=second',plan.replace('1465','1298'),
    plan.replace('CBA','AAB'),plan.replace('reef-fish','bluefin'),plan.replace('12-18','02-31')])
    assert.equal((await get(query,silent)).status,404);
  let reads=0;
  const response=await get(plan,{fetch:async request=>{
    assert.equal(request.url,base+'art/cards/morro-bay.png');
    assert.equal(request.credentials,'omit');
    reads++;
    return new Response(await readFile(new URL('client'+edition.scope+'art/cards/morro-bay.png',kit)));
  }});
  assert.equal(reads,1);
  assert.equal(response.status,200);
  assert.equal(response.headers.get('content-type'),'image/png');
  const body=Buffer.from(await response.arrayBuffer());
  assert.equal(body.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.deepEqual([body.readUInt32BE(16),body.readUInt32BE(20)],[1200,630]);
});

test('every published area and port has a pinned background outside the first visit',async()=>{
  const {areas,ports}=edition.directory;
  for(const {id} of [...areas,...ports]){
    const name='client'+edition.scope+'art/cards/'+id+'.png';
    assert.ok(files[name],name);
    const bytes=await readFile(new URL(name,kit));
    assert.equal(createHash('sha256').update(bytes).digest('hex'),files[name]);
    assert.ok(!edition.sw.includes('art/cards/'+id+'.png'));
  }
});
