import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cp,mkdir,mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import original from '../release/rebuild-a/server/edition.mjs';
import {frontDoor} from '../release/rebuild-a/server/worker/front-door.mjs';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions,applyGuestDiff,guestEditionOrder} from '../scripts/guest-editions.mjs';
import {addGuestBrand} from '../scripts/guest-brand.mjs';
import {addGuestBoats,draftBoats} from '../scripts/guest-boats.mjs';
import {packLaunch} from '../scripts/guest-worker.mjs';

const kit=new URL('../release/rebuild-a/',import.meta.url);
const drafts=new URL('../scripts/guest-boats/',import.meta.url);
const scope=original.scope;
const read=path=>readFile(path,'utf8');
const origin='https://skippercast.com';
const hash=text=>createHash('sha256').update(text).digest('hex').slice(0,16);
// The 33 profiles AGE-5688 withholds until each owner approves in writing. Failures show the id, never the record.
const boats=JSON.parse(await read(new URL('list.json',drafts)));
const literal=text=>text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const marks=boats.map(b=>[b.id,new RegExp('(?<![\\w-])(?:'+[b.id,b.name].map(literal).join('|')+')(?![\\w-])|'+
  [b.boatSource,b.booking].map(url=>literal(url)+'(?=["\'<\\s])').join('|'))]);
// Two places in Mission Bay share their name with a boat.
const named=text=>marks.filter(([,mark])=>mark.test(text.replace(/Fiesta (?:Bay|Island)/g,''))).map(([id])=>id);

// The next guest release reconstructs the source with the same public patch reader.
test('a later guest release can replay the removal without copying the boat table',async()=>{
  const file='highlights.js',source={[file]:await read(new URL('client'+scope+file,kit))};
  const folder=new URL('../scripts/guest/',import.meta.url);
  for(const patch of guestEditionOrder){
    if(patch==='086-withhold-boats.patch')break;
    const parts=(await read(new URL(patch,folder))).split(/^(?=--- a\/)/m);
    for(const part of parts)if(part.startsWith('--- a/'+file+'\n'))applyGuestDiff(source,part);
  }
  const removal=await read(new URL('086-withhold-boats.patch',folder));
  assert.ok(named(source[file]).length>0);
  assert.deepEqual(named(removal),[]);
  const drift={[file]:source[file].replace("'morro-bay':","'morro-bay': ")};
  assert.ok(drift[file]!==source[file]);
  assert.throws(()=>applyGuestDiff(drift,removal),/does not match/);
  applyGuestDiff(source,removal);
  assert.deepEqual(named(source[file]),[]);
  assert.ok(source[file].includes('Find local charters'));
  assert.throws(()=>applyGuestDiff(source,removal),/does not match/);
});

test('the guest edition publishes local charter help and no named boat until its owner approves',async t=>{
  const dist=await mkdtemp(join(tmpdir(),'guest-boats-'));
  t.after(()=>rm(dist,{recursive:true,force:true}));
  const root=join(dist,'client',scope);
  const current=async()=>JSON.parse((await read(join(dist,'server/edition.mjs'))).match(/^export default (.*);\n?$/)[1]);
  const data=async id=>JSON.parse(await read(new URL('client'+scope+'data/'+id+'.json',kit)));
  await mkdir(join(dist,'server'));
  await cp(new URL('server/edition.mjs',kit),join(dist,'server/edition.mjs'));
  await cp(new URL('client'+scope,kit),root,{recursive:true,filter:p=>!p.split('/').at(-1).includes('.')||p.endsWith('.html')||p.endsWith('/app.webmanifest')||p.endsWith('.js')||p.endsWith('/style.css')||p.endsWith('/data/guide.json')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  await addGuestBrand(dist);
  await t.test('the guest Charter picker keeps better distant grounds when a Boat needs a short run',async()=>{
    const edition=await current();
    const load=id=>import(join(root,edition.staticFiles.findLast(p=>p.startsWith(id+'.')&&p.endsWith('.js'))));
    globalThis.document={documentElement:{hasAttribute:key=>key==='data-guest-only'}};
    const [{makeSpots,runMinutes,placePins},{options},{outlook,windowStart}]=await Promise.all(
      ['spots','spot-info','day'].map(load)).finally(()=>{delete globalThis.document;});
    const [places,guide]=await Promise.all(['places','guide'].map(data));
    const place=places.ports.find(p=>p.id==='morro-bay'),area=places.areas.find(a=>a.region===place.region);
    const day='2026-12-21',slot=10,at=windowStart(day,slot),now=at-3600;
    const hours=[0,1,2].map(h=>[at+3600*h,7,12,220,3,10,2,11,9000]);
    const far={...place,point:'far',xy:[-120.5,35.4]};
    const rough=hours.map(([time])=>[time,28,32,220,7,8,4,9,9000]);
    const pack={id:place.region,saved:now,points:{[place.point]:{windAt:now,seaAt:now,hours:rough},far:{windAt:now,seaAt:now,hours}},
      zones:area.zones.map(zone=>({zone,checked:now,events:[]})),buoys:[]};
    const frame=[85800,206500,2200,3200],origin=[101,181];
    const ctx={place,area,places:{ports:[place,far],areas:[]},guide,pack,day,slot,now,view:'map',mapGroup:'rock',target:'lingcod'};
    const group={key:'rock',scored:[{id:'lingcod'}]};
    // Better conditions 88 minutes away, rougher water 9 minutes away, and a patch outside 20 nm.
    const rocks=[[622,180,1,2],[152,180,1,2],[810,180,1,2]];
    for(const mode of ['Boat','Charter']){
      const state={...ctx,mode};
      state.r=outlook(state);
      for(const rows of [rocks,rocks.toReversed()]){
        const result=makeSpots(state,group,{exclusions:{},rock:rows.flat()},frame,origin,xy=>xy===far.xy?[623,181]:origin);
        assert.deepEqual(result.picks.map(p=>[p.letter,runMinutes(p)]),
          mode==='Boat'?[['A',9]]:[['A',88],['B',9]],mode);
        const pins=placePins(result,{width:900,height:400,left:0,top:0,scale:1,occupied:[]});
        assert.deepEqual(pins.map(p=>p.cell.letter),mode==='Boat'?['A']:['A','B']);
        const list=String(options(state,result,frame));
        if(mode==='Boat')assert.match(list,/9 min out · 102 min to fish/);
        else{
          assert.ok(result.picks[0].score>result.picks[1].score);
          assert.match(list,/captain/);
          assert.match(list,/pin:A.*88 min out.*pin:B.*9 min out/s);
          assert.doesNotMatch(list,/pin:plan|GPX|min to fish/);
        }
      }
    }
  });
  await t.test('Port names no boat in this edition or any kept for an open tab, even after an old boat link',async()=>{
    const {staticFiles}=await current(),[places,guide]=await Promise.all(['places','guide'].map(data));
    const modules=staticFiles.filter(p=>/^highlights\.[a-f0-9]{16}\.js$/.test(p));
    assert.ok(modules.length>20);
    const old=Object.getOwnPropertyDescriptor(globalThis,'history');
    try{
      for(const file of modules){
        assert.deepEqual(named(await read(join(root,file))),[],file);
        const {highlights}=await import(join(root,file));
        for(const place of places.ports){
          // The choices an earlier boat page handed back to this port.
          globalThis.history={state:{sailing:{port:place.id,id:'example-boat',choices:'&day=1&adults=3'}}};
          const port=String(highlights({guide,place,mode:'Charter',day:'2026-12-21',slot:10,target:'halibut'}));
          assert.deepEqual(named(port),[],file);
          assert.doesNotMatch(port,/-mini\.webp|See a fishing day|boats\/undefined/,file);
          if(file!==modules.at(-1))continue;
          assert.ok(port.includes('href="'+scope+'boats/near-'+place.id+'#from='+place.id+':Charter:2026-12-21:10:halibut"'),place.id);
          assert.match(port,/Find local charters/);
        }
        // The port totals name no boat and stay.
        const morro=String(highlights({guide,place:places.ports.find(p=>p.id==='morro-bay'),mode:'Charter',day:'2026-12-21',slot:10,target:'halibut'}));
        assert.ok(morro.includes('<strong>'+guide.history['morro-bay'].boats+'</strong>'),file);
      }
    }finally{
      if(old)Object.defineProperty(globalThis,'history',old);
      else delete globalThis.history;
    }
  });
  await t.test('the Charter card on Trip offers only the help that place has on Port',async()=>{
    const {staticFiles}=await current(),[places,guide]=await Promise.all(['places','guide'].map(data));
    const load=id=>import(join(root,staticFiles.findLast(p=>p.startsWith(id+'.')&&p.endsWith('.js'))));
    const [{card},{highlights}]=await Promise.all(['conditions','highlights'].map(load));
    assert.equal(places.ports.length+places.areas.length,39);
    for(const place of [...places.ports,...places.areas]){
      const ctx={guide,place,mode:'Charter',day:'2026-12-21',slot:10,target:'halibut',r:{style:{},warnings:[],checked:true}};
      const row=String(card(ctx)).match(/<button[^>]*data-do="view:port"[\s\S]*?<\/button>/)[0];
      const contacts=String(highlights(ctx)).includes('boats/near-'+place.id);
      assert.equal(contacts,places.ports.includes(place),place.id);
      assert.match(row,contacts?/Find local charters.*See port services/s:/Choose a port.*Find local charters/s,place.id);
      assert.doesNotMatch(row,/fleet|profile|fare/i,place.id);
    }
  });
  await addGuestBoats(dist);
  await packLaunch(dist);
  const edition=await current(),{ports}=edition.directory;
  const keys=edition.staticFiles.filter(s=>s.startsWith('boats/'));
  const pages=['boats/all',...ports.map(p=>'boats/near-'+p.id)];
  await t.test('only general charter pages are published, with no boat record anywhere in the edition',async()=>{
    assert.equal(boats.length,33);
    assert.equal(ports.length,18);
    assert.deepEqual(keys.filter(k=>!k.includes('.')).sort(),[...pages].sort());
    const assets=keys.filter(k=>k.includes('.'));
    // Two older sheets and two older scripts still serve a page that arrived just before a release. The fare calculators are gone.
    assert.deepEqual(assets.map(k=>k.replace(/[a-f0-9]{16}/,'#')).sort(),['boats/charters-#.js','boats/charters-#.js','boats/charters-#.js','boats/day-#.css','boats/day-#.css','boats/day-#.css']);
    for(const id of ['4acbdd4b56c64ce4','6bc72c8c3c32d460'])assert.ok(assets.includes('boats/charters-'+id+'.js'),id);
    for(const key of assets)assert.ok(key.includes('-'+hash(await read(join(root,key)))+'.'),key);
    assert.deepEqual((await readdir(join(root,'boats'))).sort(),keys.map(k=>k.slice(6)+(k.includes('.')?'':'.html')).sort());
    assert.equal(new Set(edition.staticFiles).size,edition.staticFiles.length);
    assert.doesNotMatch(edition.sw,/\/boats\//);
    assert.deepEqual(named(await read(join(dist,'server/edition.mjs'))),[]);
    for(const entry of await readdir(dist,{recursive:true,withFileTypes:true})){
      if(!entry.isFile() || /\.(?:webp|png|woff2)$/.test(entry.name))continue;
      assert.deepEqual(named(await read(join(entry.parentPath,entry.name))),[],entry.name);
    }
  });
  await t.test('every port keeps useful charter help with working links and a neutral picture',async()=>{
    const all=await read(join(root,'boats/all.html'));
    const script='boats/charters-'+hash(await read(new URL('charters.js',drafts)))+'.js',sheet='boats/day-'+hash(await read(new URL('day.css',drafts)))+'.css';
    const targets=port=>all.match(new RegExp('data-port="'+port+'"\\s+data-targets="([^"]+)"'))[1].split(' ');
    assert.ok(targets('morro-bay').includes('reef-fish') && !targets('morro-bay').includes('lobster'));
    assert.ok(targets('dana-point').includes('lobster'));
    for(const key of pages){
      const html=await read(join(root,key+'.html')),port=ports.find(p=>key==='boats/near-'+p.id);
      assert.ok(html.includes('src="'+scope+script+'"') && html.includes('href="'+scope+sheet+'"'),key);
      assert.match(html,/cast-eye-touch\.png/);
      assert.match(html,/cast-eye-reverse\.svg/);
      assert.doesNotMatch(html,/mailto:|tel:|<form|fish kept|catch counts|art\/mark\.svg/i);
      assert.doesNotMatch(html,/data-cents|data-examples|fare example|per adult|\$\d/,key);
      const picture=html.match(/property="og:image" content="([^"]+)"/)[1];
      assert.equal(picture,origin+scope+'art/coasts/ivory-'+(port||ports[0]).id+'.webp');
      assert.ok(html.includes('name="twitter:image" content="'+picture+'"'));
      for(const [,path] of html.matchAll(/(?:href|src)="([^"]+)"/g)){
        assert.ok(path.startsWith('https://') || path.startsWith(scope) || path.startsWith('/favicon') || path.startsWith('/cast-eye'),path);
        // Every link inside the edition opens a page it publishes.
        if(path.startsWith(scope) && !path.startsWith(scope+'?') && path!==scope)assert.ok(edition.staticFiles.includes(path.slice(scope.length)),path);
      }
      // J244: Share says it hands on the guide alone, before anyone taps it.
      assert.match(html,/<button id="share" aria-describedby="share-note" hidden>[^]*? Share\u00a0guide<\/button>/,key);
      assert.ok(html.includes('id="share-note">Share guide sends only this page, never a trip or date.</p>'),key);
      if(!port){
        assert.ok(!html.includes('id="trip"'));
        for(const {id} of ports)assert.ok(html.includes('href="'+scope+'boats/near-'+id+'"'),id);
        continue;
      }
      // AGE-6431 F10: an operator list without boats says why and what to do next.
      assert.match(html,/We don’t list individual [^<]+ boats\. Start with a local contact below\./);
      assert.match(html,/class="card" href="https:\/\//);
      // The way to share a departure waits for the script to find one. It leads to Trip at this port and holds no choices.
      const invite=html.match(/<section [^>]*id="trip"[^]*?<\/section>/)[0];
      assert.match(invite,/^<section [^>]* hidden>/,key);
      assert.ok(invite.includes(' data-port="'+port.id+'" data-targets="'+targets(port.id).join(' ')+'"'),key);
      assert.deepEqual([...invite.matchAll(/href="([^"]+)"/g)].map(([,href])=>href),[scope+'?place='+port.id]);
      assert.ok(invite.includes('<span id="trip-when"></span>'),key);
      assert.ok(html.includes('href="'+scope+'?place='+port.id+'&amp;view=port#boats"') || html.includes('href="'+scope+'?place='+port.id+'&view=port#boats"'),key);
    }
  });
  await t.test('all 33 boat addresses are gone, while charter pages and saved trips still open',async()=>{
    const page404='<title>Page not found</title>';
    const legacy={fetch:async request=>{
      assert.equal(new URL(request.url).pathname,'/rebuild-a/page-not-found','Only the site’s own not-found page');
      return new Response(page404,{status:404,headers:{'Content-Type':'text/html; charset=utf-8'}});
    }};
    const worker=frontDoor(legacy,edition,'candidate');
    // Serve whatever the build wrote, so a stray file would be found.
    const env={ASSETS:{fetch:async request=>{
      const key=new URL(request.url).pathname.slice(scope.length);
      const file=key.includes('.')?key:key+'.html';
      return readFile(join(root,file)).then(body=>new Response(body,{headers:{'Content-Type':file.endsWith('.html')?'text/html':'application/octet-stream'}}),()=>new Response(null,{status:404}));
    }}};
    const visit=(path,method='GET')=>worker.fetch(new Request(origin+path,{method,headers:{Accept:'text/html'}}),env,{});
    const before='/rebuild-a/0123456789abcdef0123/';
    for(const {id} of boats)for(const from of [scope,before])
      for(const path of ['boats/'+id,'boats/'+id+'.html','boats/'+id+'/','boats/'+id+'?quote=1','boats/'+id+'-boat.webp','boats/'+id+'-mini.webp'])
        for(const method of ['GET','HEAD']){
          const reply=await visit(from+path,method);
          assert.equal(reply.status,404,path);
          assert.equal(reply.headers.get('Location'),null,path);
          assert.deepEqual(named(await reply.text()),[],path);
        }
    assert.equal(await (await visit(scope+'boats/'+boats[0].id)).text(),page404);
    for(const key of ['boats/all','boats/near-morro-bay','boats/near-port-san-luis','species/lingcod','ports/morro-bay','how-we-score']){
      const saved=await visit(before+key);
      assert.equal(saved.status,302,key);
      assert.equal(saved.headers.get('Location'),scope+key);
      const page=await visit(scope+key);
      assert.equal(page.status,200,key);
      assert.equal(page.headers.get('Cache-Control'),'no-store, no-transform');
    }
    assert.equal((await visit(before+'boats/all?quote=1')).status,404);
    // A shared trip, chart and Charter card keep their place, view and choices.
    for(const query of ['?place=morro-bay','?place=morro-bay&view=port','?place=dana-point&view=map&layer=species','?place=monterey&lang=es',
      '?place=morro-bay&card=Charter.2026-12-21.10.halibut']){
      const trip=await visit(scope+query);
      assert.equal(trip.status,200,query);
      assert.deepEqual(named(await trip.text()),[],query);
      assert.equal((await visit('/'+query)).headers.get('Location'),scope+query);
    }
  });
  await t.test('the withheld profiles and calculators still work as private drafts',async()=>{
    const draft=await draftBoats(edition,[]);
    const profile=id=>String(draft.get('boats/'+id).bytes);
    const script='day-'+hash(await read(new URL('day.js',drafts)))+'.js';
    for(const {id} of boats){
      const html=profile(id);
      assert.match(html,/<button id="share" hidden>[^]*? Share<\/button>/);
      assert.ok(!edition.staticFiles.includes('boats/'+id));
      assert.ok(html.includes(script) && draft.has('boats/'+script),id);
      assert.ok(draft.has('boats/'+id+'-boat.webp') && draft.has('boats/'+id+'-mini.webp'),id);
      assert.match(html,/class="quote"[^>]*data-ready hidden/);
      assert.match(html,/data-pending[\s\S]*reload with JavaScript enabled/);
      assert.doesNotMatch(html,/Estimate for 2 adults|hours on the water|mailto:|tel:|<form/);
      assert.match(html,/id="start">Depart<\/b>/);
      assert.match(html,/id="end">Return<\/b>/);
      assert.match(html,/Check trips with the operator/);
      assert.match(html,/Confirm your group size with the operator/);
      assert.ok(html.indexOf('class="render"')<html.indexOf('class="scene"'));
    }
    // K-17: the list and the drafts put no boat beside a trip menu, a passenger limit or the day it was read.
    for(const b of boats){
      assert.deepEqual(Object.keys(b),['id','name','port','place','desk','boatSource','booking','assets'],b.id);
      assert.match(profile(b.id),/id="party"[^>]*max="99"/,b.id);
      assert.doesNotMatch(profile(b.id),/Estimate limit|capacity of|Checked \d|id="program"/,b.id);
    }
    assert.match(profile('bent-rod'),/id="unit"/);
    // K-17: no draft carries a dated fare.
    for(const [key,{bytes}] of draft)if(!key.includes('.'))assert.doesNotMatch(String(bytes),/data-cents|data-examples|data-day=|per adult|Dec \d/,key);
    // Each earlier calculator can still be rebuilt from its reviewed diff.
    const source={'day.js':await read(new URL('day.js',drafts))};
    for(const id of ['345ce6fda7ae989d','f2b16d5b2b91958d','d8f19c48aa8d888b','61e98c835b7bfaef','7fd35ca06e4a8318','c0e1dfc66245583c','6521150abbcbbcc3','f875782734a3d9db']){
      applyGuestDiff(source,await read(new URL('day-'+id+'.patch',drafts)));
      assert.equal(hash(source['day.js']),id);
      assert.ok(!keys.includes('boats/day-'+id+'.js'),id);
    }
  });
  await t.test('a browser keeps a published file for a year only if its name holds its hash',async()=>{
    const worker=frontDoor({},edition,'candidate');
    let kept=0;
    for(const key of edition.staticFiles.filter(k=>k.includes('.'))){
      const file=await worker.fetch(new Request(origin+scope+key),{ASSETS:{fetch:()=>new Response()}},{});
      if(key.startsWith('highlights.'))assert.equal(file.headers.get('Cache-Control'),'no-cache',key);
      if(file.headers.get('Cache-Control')==='no-cache')continue;
      kept++;
      const digest=createHash('sha256').update(await readFile(join(root,key))).digest('hex').slice(0,16);
      assert.ok(key.endsWith(digest+(key.endsWith('.js')?'.js':'.css')),key);
    }
    assert.equal(kept,edition.staticFiles.filter(k=>!k.startsWith('highlights.') && /[.-][a-f0-9]{16}\.(?:js|css)$/.test(k)).length);
  });
});
