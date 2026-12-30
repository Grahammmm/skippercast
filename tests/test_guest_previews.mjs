import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {inflateSync} from 'node:zlib';
import edition from '../release/rebuild-a/server/edition.mjs';
import {frontDoor,picture,regionPack} from '../release/rebuild-a/server/worker/front-door.mjs';
import {bySeriousness} from '../packages/coast/src/alert-order.ts';

const kit=new URL('../release/rebuild-a/',import.meta.url);
const {files}=JSON.parse(await readFile(new URL('guest.json',kit)));
const origin='https://skippercast.com', base=origin+edition.scope;
const plan='?place=morro-bay&view=map&layer=species&plan=v1-1465-12-12-CBA-1ec9y1nx-1eb9y1nx-1ed9y1nx&card=Boat.2026-12-18.7.reef-fish';
const worker=entry=>frontDoor({fetch:()=>assert.fail('No upstream reads')},edition,entry);
const silent={fetch:()=>assert.fail('No art needed')};

test('home links give preview readers the trip picture without moving older maps or cache fills',async()=>{
  const fallback={fetch:req=>new Response(req.url,{status:202})};
  const active=frontDoor(fallback,edition,'candidate'),undo=frontDoor(fallback,edition,'bridge');
  const read=(suffix,headers={},method='GET')=>new Request(origin+'/'+suffix,{method,headers});
  const shore='?place=monterey&lang=en&card=Shore.2026-12-24.7.reef-fish';
  for(const query of [plan,shore]){
    for(const headers of [{Accept:'*/*'},{}])for(const method of ['GET','HEAD']){
      const request=read(query,headers,method);
      const response=await active.fetch(request);
      assert.equal(response.status,302);
      assert.equal(response.headers.get('location'),edition.scope+query);
      assert.match(response.headers.get('cache-control'),/no-store/);
      assert.equal(await response.text(),'');
      assert.equal((await undo.fetch(request)).status,202);
    }
    const html=await (await active.fetch(new Request(base+query,{headers:{Accept:'*/*'}}))).text();
    const image=base+'share.png'+query.replaceAll('&','&amp;');
    assert.ok(html.includes('property="og:image" content="'+image+'"'));
    assert.ok(html.includes('name="twitter:image" content="'+image+'"'));
    assert.match(html,query===plan?/C → B → A/:/Monterey · Shore trip/);
    const permanent=new URL(origin+query);
    permanent.searchParams.sort();
    const identity='property="og:url" content="'+permanent.href.replaceAll('&','&amp;')+'"';
    assert.ok(html.includes(identity));
    const alias=await (await active.fetch(new Request(base+permanent.search,{headers:{Accept:'*/*'}}))).text();
    assert.ok(alias.includes(identity), 'query order does not create a second card identity');
    const again=await active.fetch(new Request(permanent,{headers:{Accept:'*/*'}}));
    assert.equal(again.status,302);
    assert.equal(again.headers.get('location'),edition.scope+query);
  }
  const any={Accept:'*/*'};
  for(const query of ['', '?view=map','?place=morro-bay','map?region=morro-bay',shore+'&note=example',
    shore+'&place=monterey',shore.replace('12-24','02-31'),shore.replace('reef-fish','unknown'),
    plan.replace('CBA','CAA'),plan.replace('morro-bay','monterey')]){
    assert.equal((await active.fetch(read(query,any))).status,202,query);
  }
  for(const req of [read(shore,{...any,'Sec-Fetch-Mode':'same-origin'}),read(plan,{Accept:'application/json'}),
    read(plan,{Accept:'*/*;q=0'}),read(shore,any,'POST'),new Request('https://other.example/'+shore,{headers:any})]){
    assert.equal((await active.fetch(req)).status,202);
  }
});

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
  for(const suffix of ['','?place=morro-bay']){
    const plain=await (await read(suffix)).text(),en=base+suffix;
    const prefix=en+(suffix?'&amp;':'?')+'lang=';
    const english=prefix+'en',es=prefix+'es';
    // The port list leaves the planner's files to app.js. A trip still names them.
    const shell=suffix?edition.html:edition.html.replace(/(?:<link rel="modulepreload" [^>]*fetchpriority="low">\s*)+/,'');
    assert.equal(plain,shell.replace('</head>','<link rel="canonical" href="'+en+'">\n'+
      '<link rel="alternate" hreflang="en" href="'+english+'">\n'+
      '<link rel="alternate" hreflang="es" href="'+es+'">\n</head>'));
  }
  assert.equal(await (await read(plan,'bridge')).text(),edition.html);
});

test('a crab spot carries one dated caution alongside access or navigation details',async()=>{
  for(const [style,letter] of [['Shore','P'],['Boat','A']]){
    const query='?place=morro-bay&view=map&layer=species&card='+style+'.2026-12-23.10.dungeness.s1-'+letter+'-123-456-x';
    for(const lang of ['en','es']){
      const response=await worker('candidate').fetch(new Request(base+query+'&lang='+lang),{ASSETS:silent});
      const html=await response.text();
      const alt=html.match(/property="og:image:alt" content="([^"]+)"/)[1];
      assert.match(alt,lang==='es'?/guía fechada.*cierre sanitario.*CDFW/i:/dated guide.*health closure.*CDFW/i);
      assert.equal(alt.match(/CDFW/g).length,1);
      assert.ok(alt.includes((lang==='es'?'Punto ':'Spot ')+letter));
      assert.match(alt,style==='Shore'?/acceso|access/:/navigation|navegar/);
    }
  }
});

test('a Spanish trip keeps language links free of trip choices and uses the verified return warning',async()=>{
  const read=async query=>worker('candidate').fetch(new Request(base+query),{ASSETS:silent});
  const query=plan+'&lang=es',page=await read(query),html=await page.text();
  assert.match(page.headers.get('x-robots-tag'),/noindex/);
  assert.match(html,/<html lang="es"/);
  const en=base+'?place=morro-bay&amp;view=map&amp;layer=species',es=en+'&amp;lang=es';
  assert.deepEqual([...html.matchAll(/<link rel="(?:canonical|alternate)"[^>]+>/g)].map(m=>m[0]),[
    '<link rel="canonical" href="'+es+'">',
    '<link rel="alternate" hreflang="en" href="'+en+'&amp;lang=en">',
    '<link rel="alternate" hreflang="es" href="'+es+'">']);
  assert.match(html,/Morro Bay · Ruta en lancha/);
  for(const [place,launch,esName,enName] of [['port-san-luis',1082,'grúa','hoist'],['shelter-cove',1311,'rampa con tractor','tractor']]){
    const link=plan.replace('morro-bay',place).replace('1465',launch);
    assert.ok((await (await read(link+'&lang=es')).text()).includes(' · '+esName));
    assert.ok((await (await read(link)).text()).includes(' · '+enName));
  }
  assert.match(html,/og:locale" content="es_US"/);
  assert.match(html,/7:00 – 12:00 PT/);
  assert.match(html,/No usar para navegar/);
  assert.ok(html.includes('share.png'+query.replaceAll('&','&amp;')));
  const {decodeCard,details,outlook}=await import('../release/rebuild-a/server/worker/card-info.mjs');
  const {drawCard}=await import('../release/rebuild-a/server/worker/card-layout.mjs');
  const trip=decodeCard(new URL(base+query),edition.directory);
  const now=trip.at-3600,back=trip.at+5*3600;
  const event={name:'Gale Warning',from:back,until:back+3600,expires:back};
  const pack={id:trip.area.region,saved:now,zones:[{zone:trip.area.zones[0],checked:now,events:[event]}]};
  const expected={alert:true,note:'Aviso de galerna al regreso\nVuelve a revisar antes de salir'};
  assert.deepEqual(outlook(trip,undefined,now,pack),expected);
  const art=await readFile(new URL('client'+edition.scope+'art/cards/morro-bay.png',kit));
  const assets={fetch:async()=>new Response(art)};
  // The port shortcut is empty. A warning survives only in the verified history.
  const storage={open:async()=>({match:async key=>key===base+'verified/all/confirmed'?
    Response.json({next:2,state:{[pack.zones[0].zone]:pack.zones[0]}}):undefined})};
  const png=await picture(new URL(base+'share.png'+query),edition,assets,storage,now);
  const digest=data=>createHash('sha256').update(new Uint8Array(data)).digest('hex');
  const wanted=await drawCard(art,{...details(trip),...expected});
  assert.equal(digest(await png.arrayBuffer()),digest(await wanted.arrayBuffer()));
});

test('only the requested coast is read and only a public selection can fetch a picture',async()=>{
  const site=worker('candidate');
  const get=(query,ASSETS)=>site.fetch(new Request(base+'share.png'+query),{ASSETS});
  for(const query of [plan+'&lang=es&lang=en',plan+'&lang=fr',plan+'&note=private',plan+'&card=second',plan.replace('1465','1298'),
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
  const others=day.area.zones.slice(1).map(code=>({zone:code,checked:now-1,events:[]}));
  const pack={id:day.area.region,saved:now,zones:[zone,...others]};
  const trip=read('?place=morro-bay&card=Boat.2026-12-18.7.reef-fish');
  for(const alerts of [zone.events,[early,watch,later]]){
    zone.events=alerts;
    assert.deepEqual(outlook(day,pack,now),{alert:true,note:'Small Craft Advisory · Gale Watch at return'});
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
  await render('Small Craft Advisory · Gale Watch at return');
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
  await render('Gale Watch at return · Recheck before leaving');
  release();
  await writing;
  const regional=await regionPack(pack.id,edition,()=>assert.fail('No refresh'),storage,()=>now);
  assert.deepEqual(regional.zones[0].events,[watch]);
  await render('Gale Watch at return · Recheck before leaving');
  rows.delete(key);
  await render('Gale Watch at return · Recheck before leaving');
  rows.set(key,pack);
  await render('Gale Watch at return · Recheck before leaving');
  // A late history shortcut still has to follow its closed successors.
  zone.events=[early];
  rows.set(shared+'confirmed',{next:2,state:{[zone.zone]:zone}});
  for(let i=2;i<6;i++){
    rows.set(shared+i+'/closed',now);
    rows.set(shared+i+'/body',[{...gale,checked:zone.checked}]);
  }
  await render('Small Craft Advisory · Gale Watch at return');
  rows.set(shared+'5/body',[gale]);
  await render('Gale Watch at return · Recheck before leaving');
  rows.set(shared+'6/closed',new Error('cache failed'));
  await render('Small Craft Advisory · Gale Watch at return');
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
  await render('Gale Watch at return · Recheck before leaving');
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

// The palette index of every pixel, read back from the finished PNG.
const pixels=async blob=>{
  const b=Buffer.from(await blob.arrayBuffer()),data=[];
  for(let at=8;at<b.length;at+=12+b.readUInt32BE(at))if(b.toString('latin1',at+4,at+8)==='IDAT')data.push(b.subarray(at+8,at+8+b.readUInt32BE(at)));
  const raw=inflateSync(Buffer.concat(data)),px=Buffer.alloc(1200*630);
  assert.equal(raw.length,1201*630);
  for(let y=0;y<630;y++)for(let x=0;x<1200;x++){
    const a=x?px[y*1200+x-1]:0,u=y?px[(y-1)*1200+x]:0,c=x&&y?px[(y-1)*1200+x-1]:0,p=a+u-c;
    const [pa,pb,pc]=[a,u,c].map(v=>Math.abs(p-v));
    px[y*1200+x]=raw[y*1201+1+x]+[0,a,u,(a+u)>>1,pa<=pb&&pa<=pc?a:pb<=pc?u:c][raw[y*1201]];
  }
  return px;
};

// The PNG warned for both the trip and now. Both text alternatives omitted both warnings.
test('a shared Trip has the same dated notices and bar reminder in the picture and both text alternatives',async t=>{
  const {decodeCard,details,outlook}=await import('../release/rebuild-a/server/worker/card-info.mjs');
  const query='?place=morro-bay&view=trip&card=Boat.2026-12-29.7.reef-fish';
  const site=worker('candidate'),trip=decodeCard(new URL(base+query),edition.directory),now=trip.at-1800;
  const event=name=>({name,from:now-60,until:trip.at+3600,expires:trip.at+7200});
  const zone=(zone,name)=>({zone,checked:now,events:[event(name)]});
  const pack={id:trip.area.region,saved:now,zones:trip.area.zones.map(z=>zone(z,'Small Craft Advisory')),
    shore:[zone('CAZ340','High Surf Advisory'),zone('CAZ999','Coastal Flood Warning')]};
  t.mock.timers.enable({apis:['Date'],now:now*1000});
  const original=Object.getOwnPropertyDescriptor(globalThis,'caches');
  t.after(()=>{if(original)Object.defineProperty(globalThis,'caches',original);else delete globalThis.caches;});
  const reads=[],writes=[];
  let unavailable=false;
  globalThis.caches={open:async name=>{
    reads.push(name);
    if(unavailable)throw Error('cache unavailable');
    return {match:async key=>{
      reads.push(key);
      if(key===base+'data/'+pack.id+'.json')return Response.json(pack);
    },put:async key=>writes.push(key)};
  }};
  const page=async suffix=>{
    const result=await site.fetch(new Request(base+suffix),{ASSETS:silent});
    assert.equal(result.status,200);
    assert.match(result.headers.get('cache-control'),/no-store/);
    return result.text();
  };
  for(const lang of ['en','es']){
    const suffix=query+'&lang='+lang,card=decodeCard(new URL(base+suffix),edition.directory);
    const html=await page(suffix),info=details(card),{note,current}=outlook(card,pack,now);
    assert.ok(current?.length);
    assert.ok(html.includes('name="description" content="'+info.description+'"'));
    for(const match of ['property="og:image:alt"','name="twitter:image:alt"']){
      const alt=html.split(match+' content="')[1].split('"')[0];
      assert.ok(alt.includes(note),alt);
      assert.ok(alt.includes(current.join(' ')),alt);
      assert.ok(alt.includes(info.detail),alt);
      assert.doesNotMatch(alt,/CAZ999|Coastal Flood Warning|[\r\n]/);
      if(lang==='en')assert.match(alt,/Small Craft Advisory.*Now.*High Surf Advisory/);
    }
  }
  assert.ok(reads.includes(base+'data/'+pack.id+'.json'));
  const baseline=reads.length;
  for(const invalid of ['?place=morro-bay',query+'&card=second',query+'&note=ignored',plan]){
    const html=await page(invalid);
    assert.doesNotMatch(html,/High Surf Advisory|Small Craft Advisory/);
  }
  assert.equal(reads.length,baseline,'only a validated Trip should look up alerts');
  pack.shore[0].checked=now-601;
  const stale=await page(query);
  assert.match(stale,/property="og:image:alt" content="[^"]*Small Craft Advisory[^"]*Recheck alerts/);
  assert.doesNotMatch(stale,/High Surf Advisory/);
  pack.shore[0].checked=now;
  pack.zones[0].events=[event('Unlisted "event" <markup>')];
  const other=await page(query);
  assert.match(other,/property="og:image:alt" content="[^"]*Marine alert/);
  assert.doesNotMatch(other,/Unlisted|<markup>/);
  const {drawCard}=await import('../release/rebuild-a/server/worker/card-layout.mjs');
  const art=await readFile(new URL('client'+edition.scope+'art/cards/morro-bay.png',kit));
  const assets={fetch:async()=>new Response(art)};
  const digest=async blob=>createHash('sha256').update(new Uint8Array(await blob.arrayBuffer())).digest('hex');
  const checkPicture=async summary=>{
    const png=await picture(new URL(base+'share.png'+query),edition,assets,globalThis.caches,now);
    const expected=await drawCard(art,{...details(trip),...summary});
    assert.equal(await digest(png),await digest(expected));
  };
  const end=trip.at+trip.duration*3600;
  for(const z of pack.zones)z.events=[event('Small Craft Advisory'),{name:'Gale Warning',from:end,until:end+3600,expires:end}];
  // Both names stay when a zone has no current check, and the picture and its text then ask for a recheck.
  const [first,second]=pack.zones;
  for(const [why,zones] of Object.entries({complete:[first,second],absent:[first],unchecked:[first,{...second,checked:null,events:[]}],
    old:[first,{...second,checked:now-7*3600,events:[]}],'later than the file':[first,{...second,checked:now+1,events:[]}],'without a list':[first,{...second,events:null}]})){
    pack.zones=zones;
    for(const [lang,names,cue] of [['en',/Gale Warning at return.*Small Craft Advisory/,'Recheck alerts'],
      ['es',/Aviso de galerna al regreso.*Advertencia para embarcaciones pequeñas/,'Revisa las alertas']]){
      const card=decodeCard(new URL(base+query+'&lang='+lang),edition.directory);
      const parts=outlook(card,undefined,now,pack).note.split(/ · |\n/);
      assert.equal(parts.length,why==='complete'?2:3,why);
      assert.equal(parts.at(-1)===cue,why!=='complete',why);
      const html=await page(query+'&lang='+lang);
      const alts=[...html.matchAll(/(?:property="og:image:alt"|name="twitter:image:alt") content="([^"]+)"/g)];
      assert.equal(alts.length,2);
      for(const [,alt] of alts){
        assert.match(alt,names);
        assert.equal(alt.includes(cue),why!=='complete',why+': '+alt);
      }
    }
    await checkPicture(outlook(trip,undefined,now,pack));
    // Other trip styles keep their rule: two names and no added cue.
    for(const z of zones)for(const e of z.events||[])e.from=Math.min(e.from,end-1);
    assert.equal(outlook({...trip,mode:'Charter'},undefined,now,pack).note,'Gale Warning · Small Craft Advisory',why);
    first.events[1].from=end;
  }
  pack.zones=[first,second];
  // Broken hourly rows must not break the shared page or hide unrelated verified surf.
  for(const z of pack.zones)z.events=[];
  pack.points={[trip.place.point]:{windAt:now,seaAt:now,hours:[null]}};
  const damaged=await page(query);
  assert.match(damaged,/property="og:image:alt" content="[^"]*Check weather and marine alerts[^"]*High Surf Advisory/);
  await checkPicture(outlook(trip,undefined,now,pack));
  unavailable=true;
  await checkPicture(outlook(trip,undefined,now));
  const fallback=await page(query);
  assert.match(fallback,/property="og:image:alt" content="[^"]*Check weather and marine alerts/);
  assert.doesNotMatch(fallback,/High Surf Advisory|Small Craft Advisory/);
  assert.deepEqual(writes,[]);
});

test('Boat link previews name a land-zone High Surf Warning in the trip window',async t=>{
  const {decodeCard}=await import('../release/rebuild-a/server/worker/card-info.mjs');
  const site=worker('candidate'),at=Date.parse('2026-12-31T18:00:00Z')/1000,now=at-3600,end=at+3*3600;
  t.mock.timers.enable({apis:['Date'],now:now*1000});
  let pack;
  const original=Object.getOwnPropertyDescriptor(globalThis,'caches');
  t.after(()=>{if(original)Object.defineProperty(globalThis,'caches',original);else delete globalThis.caches;});
  globalThis.caches={open:async()=>({match:async key=>
    key===base+'data/'+pack.id+'.json'?Response.json(pack):undefined})};
  const warning={name:'High Surf Warning',from:now,until:end+3600,expires:end+3600};
  for(const [place,zone] of [['bodega-bay','CAZ505'],['pillar-point','CAZ505'],['santa-cruz','CAZ529'],
    ['monterey','CAZ530'],['port-san-luis','CAZ340'],['morro-bay','CAZ340']]){
    const url=new URL(base+'?place='+place+'&card=Boat.2026-12-31.10.reef-fish');
    const trip=decodeCard(url,edition.directory);
    assert.equal(trip.at,at);
    const row={zone,checked:now,events:[warning]};
    pack={id:trip.area.region,saved:now,zones:trip.area.zones.map(zone=>({zone,checked:now,events:[]})),
      shore:[row],points:{[trip.place.point]:{windAt:now,seaAt:now,hours:[0,1,2,3].map(i=>[at+i*3600,7,9,0,2])}}};
    const preview=async (lang,shore)=>{
      pack.shore=shore;
      url.searchParams.set('lang',lang);
      const response=await site.fetch(new Request(url,{headers:{Accept:'*/*'}}),{ASSETS:silent});
      assert.equal(response.status,200);
      const html=await response.text();
      const alts=[...html.matchAll(/(?:property="og:image:alt"|name="twitter:image:alt") content="([^"]+)"/g)];
      assert.equal(alts.length,2);
      assert.equal(alts[0][1],alts[1][1]);
      return alts[0][1].split(/ · (?:Now|Ahora) · /);
    };
    for(const [lang,name,advisory,weather] of [
      ['en','High Surf Warning','High Surf Advisory','Seas to 2 ft · Check alerts'],
      ['es','Aviso de oleaje alto','Advertencia de oleaje alto','Olas de hasta 2 ft · Revisa las alertas']]){
      const [note,...current]=await preview(lang,[row]);
      assert.ok(note.includes(name),place+' '+lang+': '+note);
      assert.deepEqual(current,[],'an active trip warning is not repeated under Now');
      if(place!=='monterey')continue;
      const [clear]=await preview(lang,[]);
      assert.ok(clear.includes(weather),clear);
      const [before,footer]=await preview(lang,[{...row,events:[{...warning,until:at}]}]);
      assert.equal(before,clear);
      assert.ok(footer?.includes(name),'warning ending at departure remains a current notice');
      const later={...warning,from:end+1};
      assert.deepEqual(await preview(lang,[{...row,events:[later]}]),[clear]);
      assert.deepEqual(await preview(lang,[{...row,checked:undefined,events:[{...warning,from:at}]}]),[clear]);
      const [unchanged,advice]=await preview(lang,[{...row,events:[{...warning,name:'High Surf Advisory'}]}]);
      assert.equal(unchanged,clear);
      assert.ok(advice?.includes(advisory),'an advisory remains a current notice, not a trip warning');
    }
  }
});

test('the trip picture separates current regional notices from the trip decision and keeps the bar check',async()=>{
  const {decodeCard,details,outlook}=await import('../release/rebuild-a/server/worker/card-info.mjs');
  const {drawCard}=await import('../release/rebuild-a/server/worker/card-layout.mjs');
  const query='?place=morro-bay&card=Boat.2026-12-29.7.reef-fish',url=new URL(base+'share.png'+query);
  const trip=decodeCard(url,edition.directory),now=trip.at-8*3600;
  const event=(name,until=trip.at+3600)=>({name,from:now-60,until,expires:until});
  const marine=[event('Marine Weather Statement',trip.at),event('Small Craft Advisory')];
  const zone=(zone,events)=>({zone,checked:now,events});
  const land=zone('CAZ340',[event('High Surf Advisory')]);
  const pack={id:trip.area.region,saved:now,zones:[...trip.area.zones.map(z=>zone(z,marine)),zone('PZZ450',[event('Storm Warning')])],shore:[land]};
  const read=(over={})=>outlook(trip,undefined,now,{...pack,...over});
  const result=read(),current=result.current.join(' ');
  assert.equal(result.note,'Small Craft Advisory · Recheck before leaving');
  assert.match(current,/Dec 28.*23:00 PT.*High Surf Advisory.*Marine Weather Statement/);
  assert.doesNotMatch(current,/Small Craft Advisory|Storm Warning/);
  assert.deepEqual(read({zones:pack.zones.toReversed()}).current,result.current);
  assert.ok(!read({id:'other'}).current);
  assert.ok(!read({saved:now+1}).current);
  assert.match(read({saved:now-1}).current.join(' '),/Recheck alerts/);
  assert.doesNotMatch(read({saved:now-1}).current.join(' '),/High Surf Advisory|Marine Weather Statement/);
  const guide=JSON.parse(await readFile(new URL('client'+edition.scope+'data/guide.json',kit)));
  for(const place of edition.directory.ports)for(const mode of ['Boat','Charter']){
    const info=details({...trip,place,mode});
    assert.equal(info.detail.includes('Check the harbor bar before crossing.'),mode==='Boat' && guide.access[place.id]?.entrance?.caution==='bar',place.id);
  }
  const art=await readFile(new URL('client'+edition.scope+'art/cards/morro-bay.png',kit));
  const assets={fetch:async()=>new Response(art)},storage={open:async()=>({match:async key=>
    key===base+'data/'+pack.id+'.json'?Response.json(pack):undefined})};
  const hash=async response=>createHash('sha256').update(new Uint8Array(await response.arrayBuffer())).digest('hex');
  const image=await hash(await picture(url,edition,assets,storage,now));
  assert.equal(image,await hash(await drawCard(art,{...details(trip),...result})));
  assert.notEqual(image,await hash(await drawCard(art,{...details(trip),...result,current:undefined})));
  const es=decodeCard(new URL(url.href+'&lang=es'),edition.directory);
  assert.match(details(es).detail,/barra del puerto/);
  assert.match(outlook(es,pack,now).current.join(' '),/oleaje alto.*Comunicado meteorológico marítimo/);
  land.events.push(event('Unreviewed text'));
  assert.doesNotMatch(read().current.join(' '),/Unreviewed/);
  land.checked=null;
  assert.match(read().current.join(' '),/Recheck/);
  assert.doesNotMatch(read().current.join(' '),/High Surf Advisory/);
  // Even a busy coast fits the same image. Keep the strongest alert, say
  // when others do not fit, and do not lose a recheck after a partial read.
  const names=['Tsunami Warning','Hurricane Force Wind Warning','Storm Warning','Gale Warning',
    'Special Marine Warning','Hazardous Seas Warning','Tsunami Watch','Tsunami Advisory','Gale Watch',
    'Storm Watch','Hazardous Seas Watch','Small Craft Advisory','Marine Weather Statement'];
  const crowded=read({zones:[zone('PZZ645',names.map(n=>event(n,trip.at)))]});
  assert.match(crowded.current.join(' '),/Tsunami Warning.*More alerts.*Recheck alerts/);
  assert.ok(crowded.current.length<=3);
  const {metrics}=await import('../release/rebuild-a/server/worker/card-type.mjs');
  crowded.current.forEach((line,i)=>{
    const width=Array.from(line,c=>metrics[32][c][5]).reduce((a,b)=>a+b);
    assert.ok(width*30/32<=(i<crowded.current.length-1?1090:780),line);
  });
  assert.ok(!read({shore:[],zones:[zone('PZZ645',[event('Gale Warning',now)])]}).current);
});

test('a trip picture names a warning once when only one zone continues into the trip',async()=>{
  const {decodeCard,outlook}=await import('../release/rebuild-a/server/worker/card-info.mjs');
  for(const place of ['morro-bay','humboldt-bay']){
    const trip=decodeCard(new URL(base+'share.png?place='+place+'&card=Boat.2026-12-29.7.reef-fish'),edition.directory);
    const now=trip.at-3600,event=(name,until)=>({name,from:now,until,expires:until});
    const pair=place==='morro-bay'?['PZZ645','PZZ670']:['PZZ450','PZZ470'];
    assert.ok(pair.every(z=>trip.area.zones.includes(z)));
    const zones=pair.map((zone,i)=>({zone,checked:now,events:[
      event('Gale Warning',i?trip.at-600:trip.at+3600),event('Marine Weather Statement',trip.at)
    ]}));
    const coast=place==='morro-bay'?['CAZ340']:['CAZ103','CAZ104'];
    const shore=coast.map(zone=>({zone,checked:now,events:[event('High Surf Advisory',trip.at+3600)]}));
    const pack={id:trip.area.region,saved:now,zones,shore};
    for(const es of [false,true])for(const mode of ['Boat','Charter','Spearfishing','Shore']){
      const read=over=>outlook({...trip,mode,es},undefined,now,{...pack,...over});
      const result=read(),current=result.current.join(' '),combined=result.note+' '+current;
      const gale=es?'Aviso de galerna':'Gale Warning';
      assert.equal(combined.split(gale).length,2,place+' '+mode+' '+combined);
      assert.equal(current.includes(gale),mode==='Shore');
      assert.equal(current.includes(es?'Advertencia de oleaje alto':'High Surf Advisory'),mode==='Boat'||mode==='Charter');
      assert.ok(current.includes(es?'Comunicado meteorológico marítimo':'Marine Weather Statement'));
      assert.deepEqual(read({zones:zones.toReversed()}),result);
    }
    const only=zones.map(z=>({...z,events:z.events.slice(0,1)}));
    assert.ok(!outlook(trip,undefined,now,{...pack,zones:only,shore:[]}).current);
  }
});

test('a shared picture names every alert it has room for, most serious first, and says when others are left out',async()=>{
  const {decodeCard,details,outlook}=await import('../release/rebuild-a/server/worker/card-info.mjs');
  const {landZones}=await import('../release/rebuild-a/server/worker/regions.mjs');
  const {drawCard}=await import('../release/rebuild-a/server/worker/card-layout.mjs');
  const {metrics}=await import('../release/rebuild-a/server/worker/card-type.mjs');
  const afloat=['Tsunami Warning','Tsunami Advisory','Tsunami Watch','Hurricane Force Wind Warning','Hurricane Force Wind Watch',
    'Special Marine Warning','Storm Warning','Storm Watch','Gale Warning','Gale Watch','Hazardous Seas Warning','Hazardous Seas Watch','Small Craft Advisory'];
  const ashore=[...afloat,'High Wind Watch',...['Coastal Flood','High Surf'].flatMap(s=>[s+' Warning',s+' Advisory',s+' Watch']),'Beach Hazards Statement'];
  const order=(a,b)=>bySeriousness({event:a},{event:b});
  const width=s=>Array.from(s,c=>metrics[32][c][5]).reduce((a,b)=>a+b,0);
  const links={Route:plan};
  for(const style of ['Boat','Charter'])links[style]='?place=morro-bay&card='+style+'.2026-12-18.7.reef-fish';
  for(const style of ['Shore','Spearfishing'])links[style]='?place=monterey&card='+style+'.2026-12-18.7.reef-fish';
  for(const [style,query] of Object.entries(links)){
    const land=/^S/.test(style),names=land?ashore:afloat,other=land?'Coastal alert':'Marine alert';
    const read=(events,lang='')=>{
      const trip=decodeCard(new URL(base+query.replace('&card=',lang+'&card=')),edition.directory),now=trip.at-3600;
      const shore=landZones.get(trip.area.region),code=land?shore[0]:trip.area.zones[0],back=trip.at+trip.duration*3600;
      const rows=events.map(e=>({from:trip.at,until:back+1,expires:back,...e.name?e:{name:e}}));
      // Every zone was checked. Only the first has alerts.
      const checked=codes=>codes.map(zone=>({zone,checked:now,events:zone===code?rows:[]}));
      const pack={id:trip.area.region,saved:now,zones:checked(trip.area.zones),shore:land?checked(shore):[]};
      const {note,...rest}=outlook(trip,pack,now),lines=note.split('\n');
      // No line is ever cut, or drawn below 30 px. The last of several shares its row with skippercast.com.
      lines.forEach((line,i)=>assert.ok(width(line)*30/32<=(lines.length===1?745:i<lines.length-1?1090:780),line));
      assert.ok(lines.length<=3,note);
      return {trip,now,back,pack,...rest,note,parts:lines.flatMap(line=>line.split(' · '))};
    };
    for(const name of names)assert.deepEqual(read([name]).parts,[name,'Recheck before leaving'],style);
    // The page's own order decides which names stay. A name is on the picture or the picture says there are more.
    const eight=land?['Coastal Flood Advisory','High Surf Advisory','High Surf Warning','Coastal Flood Warning','Storm Warning','Special Marine Warning','Tsunami Watch','Tsunami Warning']:
      ['Small Craft Advisory','Hazardous Seas Warning','Storm Watch','Gale Warning','Storm Warning','Special Marine Warning','Tsunami Watch','Tsunami Warning'];
    const sets=[names,eight,...names.flatMap((a,i)=>names.slice(i+1).flatMap((b,j)=>[[b,a],...names.slice(i+j+2).map(c=>[c,b,a])]))];
    // An expired bulletin asks for a recheck at every length, and only the names of a very long list give way to it.
    const expired={name:'Gale Watch',expires:0};
    for(const set of sets)for(const old of [[],[expired]]){
      const {note,parts}=read([...old,...set]),shown=parts.filter(p=>!/^(More alerts|Recheck|Recheck alerts)$/.test(p));
      const left=set.filter(name=>!shown.includes(name));
      assert.ok(shown.length && shown.every((name,i)=>set.includes(name) && (!i || order(shown[i-1],name)<=0)),note);
      for(const name of left)assert.ok(order(shown.at(-1),name)<=0,note+' leaves out '+name);
      assert.equal(/^Recheck( alerts)?$/.test(parts.at(-1)),old.length>0,note);
      assert.equal(parts.at(-1-old.length)==='More alerts',left.length>0,note);
      if(set!==names)assert.deepEqual(left,[],note);
    }
    // An unlisted event is never printed. It leads a named alert, except a tsunami warning.
    assert.equal(read(['Untrusted notice']).note,other+' · Recheck before leaving');
    assert.equal(read(['Untrusted notice','Gale Warning']).note,other+' · Gale Warning');
    assert.equal(read(['Untrusted notice','Tsunami Warning']).note,'Tsunami Warning · '+other);
    // Only the exact statement is named, and only on a trip that reads land zones. Spanish has no reviewed name for it.
    const beach='Beach Hazards Statement';
    for(const name of [beach.toLowerCase(),beach+' ',beach+' for a named beach'])assert.equal(read([name]).note,other+' · Recheck before leaving');
    if(!land)assert.equal(read([beach]).note,'Marine alert · Recheck before leaving');
    assert.equal(read([beach],'&lang=es').note,read(['Untrusted notice'],'&lang=es').note);
    const coastal=[beach,'Coastal Flood Advisory','Coastal Flood Warning'];
    if(land)for(const set of [coastal,coastal.toReversed()])assert.equal(read(set).note,'Coastal Flood Warning\nCoastal Flood Advisory · Beach Hazards Statement');
    // The four alerts of a live Crescent City trip: both warnings, then both watches, in any feed order.
    const wind='High Wind Watch',four=['Storm Warning','Gale Warning',wind,'Coastal Flood Watch'];
    for(const name of [wind.toLowerCase(),wind+' ',wind+' for a named beach','High Wind Warning'])assert.equal(read([name]).note,other+' · Recheck before leaving');
    if(!land)assert.equal(read([wind]).note,'Marine alert · Recheck before leaving');
    assert.equal(read([wind],'&lang=es').note,read(['Untrusted notice'],'&lang=es').note);
    if(land)for(const set of [four,four.toReversed(),[wind,'Coastal Flood Watch','Storm Warning','Gale Warning']]){
      assert.deepEqual(read(set).parts,four);
      assert.deepEqual(read([expired,...set]).parts,[...four,'Recheck alerts']);
    }
    // The eight, an unlisted notice and an expired bulletin still fit together.
    const full=read([expired,'Untrusted notice',...eight]);
    assert.deepEqual(full.parts.slice(0,2),['Tsunami Warning',other]);
    assert.deepEqual(full.parts.slice(1,-1).toSorted(),[other,...eight.filter(name=>name!=='Tsunami Warning')].toSorted());
    assert.equal(full.parts.at(-1),land?'Recheck':'Recheck alerts');
    const most='Tsunami Warning · '+other+' · Hurricane Force Wind Warning\nSpecial Marine Warning · Storm Warning · Tsunami Advisory\nTsunami Watch · Gale Warning · More alerts';
    assert.equal(read(['Untrusted notice',...names]).note,most);
    const longest=read([expired,'Untrusted notice',...names]);
    assert.equal(longest.note,most.replace('Gale Warning · More alerts','More alerts · Recheck alerts'));
    // Boat alerts include the return instant, not the next second. Other activities are unchanged.
    const back=read(['Tsunami Warning']).back;
    for(const delta of [-1,0,1]){
      const late=read([{name:'Gale Warning',from:back+delta,until:back+3600,expires:back}]);
      const shown=delta<0 || delta===0 && (style==='Boat'||style==='Route');
      if(shown)assert.deepEqual(late.parts,[delta===0?'Gale Warning at return':'Gale Warning','Recheck before leaving']);
      else assert.equal(late.note,style==='Shore'?'Check wind, surf and local access':'Check weather and marine alerts');
    }
    const {trip,now}=read(['Tsunami Warning']);
    // An advisory ending at departure belongs under Now, not in the trip warning.
    const ended=read([{name:'Small Craft Advisory',from:now-1,until:trip.at,expires:back}]);
    assert.doesNotMatch(ended.note,/Small Craft Advisory/);
    if(style==='Boat')assert.match(ended.current.join(' '),/Now.*Small Craft Advisory/);
    if(style==='Boat'||style==='Route'){
      const gale={name:'Gale Warning',from:back,until:back+3600,expires:back};
      const exact=read(['Small Craft Advisory',gale]);
      assert.deepEqual(exact.parts,['Gale Warning at return','Small Craft Advisory']);
      assert.deepEqual(read(['Small Craft Advisory',gale],'&lang=es').parts,['Aviso de galerna al regreso','Advertencia para embarcaciones pequeñas']);
      // One zone's gale is in effect earlier and another's starts at return. Like the Trip, say both.
      for(const [lang,during,cue] of [['','Gale Warning','Recheck before leaving'],['&lang=es','Aviso de galerna','Vuelve a revisar antes de salir']]){
        const both=[during,during+(lang?' al regreso':' at return'),cue];
        const {trip,now,pack,parts}=read(['Gale Warning',gale],lang);
        assert.deepEqual(parts,both);
        const [first,second]=pack.zones,[early,late]=first.events;
        for(const [a,b] of [[early,late],[late,early]]){
          first.events=[a];second.events=[b];
          assert.deepEqual(outlook(trip,pack,now).note.split(/ · |\n/),both);
        }
        first.events=[late];second.events=[late];
        assert.deepEqual(outlook(trip,pack,now).note.split(/ · |\n/),both.slice(1));
      }
      assert.match(read([{...gale,expires:now}]).note,/Recheck.*marine alert/);
      exact.pack.zones[0].checked=now-7*3600;
      assert.match(outlook(exact.trip,exact.pack,now).note,/Recheck.*marine alert/);
    }
    // Spanish has no reviewed tsunami name yet, so it keeps its general label and never shows the English one.
    assert.equal(read(['Tsunami Warning','Gale Warning'],'&lang=es').note,(land?'Alerta costera':'Alerta marina')+' · Aviso de galerna');
    const three=read(land?['Coastal Flood Advisory','Coastal Flood Warning','Tsunami Warning']:['Small Craft Advisory','Gale Warning','Tsunami Warning']);
    if(land)assert.equal(three.note,'Tsunami Warning\nCoastal Flood Warning · Coastal Flood Advisory');
    // The Worker's own picture: the alert ink is all there, and the trip, route and address lose nothing to it.
    const art=await readFile(new URL('client'+edition.scope+'art/cards/'+three.trip.place.id+'.png',kit));
    const digest=async blob=>createHash('sha256').update(new Uint8Array(await blob.arrayBuffer())).digest('hex');
    const ink=(px,[x,y,right,bottom],from,to)=>{
      let n=0;
      for(let j=y;j<bottom;j++)for(let i=x;i<right;i++)n+=px[j*1200+i]>from && px[j*1200+i]<to;
      return n;
    };
    const all=[0,216,1200,630],plain=await pixels(await drawCard(art,{...details(three.trip),note:' '}));
    for(const {trip,now,pack,alert,note} of [three,read(eight),full,longest,...land?[read(coastal),read(four),read([expired,...four])]:[]]){
      const storage={open:async()=>({match:async key=>key===base+'data/'+pack.id+'.json'?Response.json(pack):undefined})};
      const png=await picture(new URL(base+'share.png'+query),edition,{fetch:async()=>new Response(art)},storage,now);
      assert.equal(await digest(png),await digest(await drawCard(art,{...details(trip),alert,note})),style);
      const px=await pixels(png),n=note.split('\n').length,base32=n>2?610:596;
      assert.ok(px.subarray(0,1200*385).equals(plain.subarray(0,1200*385)),'the place and date stay put');
      for(const [from,to] of [[160,176],[176,192],[192,208],[224,240]])assert.equal(ink(px,all,from,to),ink(plain,all,from,to),style+' ink '+from);
      let rust=0;
      for(let i=0;i<n;i++){
        const y=base32-38*(n-1-i),row=ink(px,[54,y-25,i<n-1?1146:836,y+9],240,256);
        assert.ok(row>500,note);
        rust+=row;
      }
      assert.ok(n<2 || base32-38*(n-1)-25>489,'below the trip box');
      assert.equal(rust,ink(px,all,240,256),'no alert ink outside its rows');
      assert.equal(ink(px,[870,base32-25,1146,base32+9],176,192),ink(plain,[870,571,1146,605],176,192),'skippercast.com is whole');
    }
  }
});
