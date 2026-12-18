import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import edition from '../release/rebuild-a/server/edition.mjs';
import {frontDoor,picture,regionPack} from '../release/rebuild-a/server/worker/front-door.mjs';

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

test('a preview includes the launch advisory and the watch starting at the requested return', async()=>{
  const {decodeCard,details,outlook}=await import('../release/rebuild-a/server/worker/card-info.mjs');
  const read=q=>decodeCard(new URL(base+q),edition.directory);
  const day=read(plan),now=day.at-3600,back=day.at+5*3600;
  const early={name:'Small Craft Advisory',from:day.at,until:back,expires:back};
  const watch={name:'Gale Watch',from:back,until:back+3600,expires:back};
  const later={...watch,name:'Storm Watch',from:back+1};
  const zone={zone:day.area.zones[0],checked:now,events:[later,watch,early,watch]};
  const pack={id:day.area.region,saved:now,zones:[zone]};
  const trip=read('?place=morro-bay&card=Boat.2026-12-18.7.reef-fish');
  for(const alerts of [zone.events,[early,watch,later]]){
    zone.events=alerts;
    assert.deepEqual(outlook(day,pack,now),{alert:true,note:'Small Craft Advisory · Gale Watch'});
    assert.doesNotMatch(outlook(trip,pack,now).note,/Watch/);
  }
  const {drawCard}=await import('../release/rebuild-a/server/worker/card-layout.mjs');
  const art=await readFile(new URL('client'+edition.scope+'art/cards/morro-bay.png',kit));
  const assets={fetch:async()=>new Response(art)};
  const key=base+'data/'+pack.id+'.json',shared=base+'verified/all/';
  const rows=new Map([[key,pack],[key+'/weather',{id:pack.id,saved:now,zones:[]}]]);
  let reads=0,writes=0;
  const storage={open:async()=>({
    match:async path=>{
      reads++;
      const row=rows.get(path);
      if(row instanceof Error)throw row;
      if(row)return Response.json(row);
    },
    put:async()=>{writes++;}
  })};
  const digest=async blob=>createHash('sha256').update(new Uint8Array(await blob.arrayBuffer())).digest('hex');
  const render=async (note,alert=true)=>{
    reads=0;
    const png=await picture(new URL(base+'share.png'+plan),edition,assets,storage,now);
    const expected=await drawCard(art,{...details(day),alert,note});
    assert.equal(await digest(png),await digest(expected),note);
    assert.ok(reads<=32);
    assert.equal(writes,0);
  };
  // A newer weather-only response cannot erase the verified alert list.
  pack.saved=zone.checked=now-1;
  await render('Small Craft Advisory · Gale Watch');
  watch.from++;
  await render('Small Craft Advisory · Recheck before leaving');
  watch.from--;
  // Another region recorded the watch after this port was already saved.
  // A late regional put can also replace its shortcut with the old pack.
  const gale={...zone,checked:now,events:[watch]};
  const point={windAt:now,seaAt:now,hours:Array.from({length:6},(_,i)=>[day.at+i*3600,7,8,null,3])};
  rows.get(key+'/weather').points={[day.place.point]:point};
  zone.events=[];
  let release;
  const writing=new Promise(resolve=>{release=resolve;}).then(()=>rows.set(key,pack));
  rows.set(shared+'confirmed',{next:2,state:{[zone.zone]:gale}});
  rows.set(key,{...pack,saved:now,zones:[gale]});
  await render('Gale Watch · Recheck before leaving');
  release();
  await writing;
  const regional=await regionPack(pack.id,edition,()=>assert.fail('No refresh'),storage,()=>now);
  assert.deepEqual(regional.zones[0].events,[watch]);
  await render('Gale Watch · Recheck before leaving');
  rows.delete(key);
  await render('Gale Watch · Recheck before leaving');
  rows.set(key,pack);
  await render('Gale Watch · Recheck before leaving');
  // A late history shortcut still has to follow its closed successors.
  zone.events=[early];
  rows.set(shared+'confirmed',{next:2,state:{[zone.zone]:zone}});
  for(let i=2;i<6;i++){
    rows.set(shared+i+'/closed',now);
    rows.set(shared+i+'/body',[{...gale,checked:zone.checked}]);
  }
  await render('Small Craft Advisory · Gale Watch');
  rows.set(shared+'5/body',[gale]);
  await render('Gale Watch · Recheck before leaving');
  rows.set(shared+'6/closed',new Error('cache failed'));
  await render('Small Craft Advisory · Gale Watch');
  // An unreadable or unbounded tail cannot advertise a forecast. A later
  // bulletin can clear a prior one only after a complete read.
  rows.set(shared+'5/body',[{...gale,events:[]}]);
  await render('Small Craft Advisory · Recheck before leaving');
  zone.events=[];
  await render('Check weather and marine alerts',false);
  rows.set(shared+'6/closed',now);
  await render('Check weather and marine alerts',false);
  rows.delete(shared+'6/closed');
  await render('Wind to 7 kt · Seas to 3 ft · Check alerts',false);
  for(let i=6;i<28;i++){
    rows.set(shared+i+'/closed',now);
    rows.set(shared+i+'/body',[gale]);
  }
  await render('Gale Watch · Recheck before leaving');
  assert.equal(reads,32);
  rows.set(shared+'confirmed',{next:28,state:{[zone.zone]:{...gale,checked:now+1,events:[]}}});
  zone.events=[early];
  await render('Small Craft Advisory · Recheck before leaving');
  zone.events=[early,watch,later];
  early.expires=now;
  assert.match(outlook(day,pack,now).note,/Gale Watch.*Recheck/);
  watch.name='Untrusted notice';
  assert.doesNotMatch(outlook(day,pack,now).note,/Untrusted/);
});
