import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cp,mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import original from '../release/rebuild-a/server/edition.mjs';
import {frontDoor} from '../release/rebuild-a/server/worker/front-door.mjs';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions,applyGuestDiff} from '../scripts/guest-editions.mjs';
import {addGuestBrand} from '../scripts/guest-brand.mjs';
import {addGuestBoats} from '../scripts/guest-boats.mjs';

const kit=new URL('../release/rebuild-a/',import.meta.url);
const scope=original.scope;
const read=path=>readFile(path,'utf8');
const origin='https://skippercast.com';

test('only reviewed charter pages use the scoped guest router and survive shared links from older releases',async t=>{
  const dist=await mkdtemp(join(tmpdir(),'guest-boats-'));
  t.after(()=>rm(dist,{recursive:true,force:true}));
  const root=join(dist,'client',scope);
  await mkdir(join(dist,'server'));
  await cp(new URL('server/edition.mjs',kit),join(dist,'server/edition.mjs'));
  await cp(new URL('client'+scope,kit),root,{recursive:true,filter:p=>!p.split('/').at(-1).includes('.')||p.endsWith('.html')||p.endsWith('/app.webmanifest')||p.endsWith('.js')||p.endsWith('/style.css')||p.endsWith('/data/guide.json')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  await addGuestBrand(dist);
  await t.test('the guest Charter picker keeps better distant grounds when a Boat needs a short run',async()=>{
    const edition=JSON.parse((await read(join(dist,'server/edition.mjs'))).match(/^export default (.*);\n?$/)[1]);
    const data=async id=>JSON.parse(await read(new URL('client'+scope+'data/'+id+'.json',kit)));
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
  await t.test('a Port visit restores the selected sailing only on that vessel',async()=>{
    const edition=JSON.parse((await read(join(dist,'server/edition.mjs'))).match(/^export default (.*);\n?$/)[1]);
    const {highlights}=await import(join(root,edition.staticFiles.findLast(p=>/^highlights\.[a-f0-9]+\.js$/.test(p))));
    const data=async id=>JSON.parse(await read(new URL('client'+scope+'data/'+id+'.json',kit)));
    const [places,guide]=await Promise.all(['places','guide'].map(data));
    const visit=port=>String(highlights({guide,place:places.ports.find(p=>p.id===port),
      mode:'Charter',day:'2026-12-21',slot:10,target:'halibut'}));
    const old=Object.getOwnPropertyDescriptor(globalThis,'history');
    try{
      globalThis.history={state:{sailing:{port:'port-san-luis',id:'patriot',choices:'&day=1&adults=3'}}};
      const avila=visit('port-san-luis');
      assert.ok(avila.includes('boats/patriot#from=port-san-luis:Charter:2026-12-21:10:halibut&amp;day=1&amp;adults=3"'));
      assert.ok(avila.includes('halibut&amp;resume=patriot&amp;day=1&amp;adults=3"'));
      const newport=visit('newport-beach');
      assert.match(newport,/boats\/patriot-newport#from=newport-beach:Charter/);
      assert.doesNotMatch(newport,/&amp;(?:day|resume|adults)=/);
      const direct=group=>'boats/endeavor#from=morro-bay:Charter:2026-12-21:10:halibut'+group+'"';
      for(const [id,trip,group] of [
        ['avenger','&day=2&ride=90','&adults=3&rods=1&kits=2'],
        ['bent-rod','&limit=4','&rod=1&tackle=1'],
        ['avenger','&ride=45','']
      ]){
        globalThis.history.state={sailing:{port:'morro-bay',id,choices:trip+group}};
        const morro=visit('morro-bay');
        assert.ok(morro.includes(direct(group.replaceAll('&','&amp;'))),id+' group on Endeavor');
        assert.ok(morro.includes(('&resume='+id+trip+group+'"').replaceAll('&','&amp;')));
      }
      globalThis.history.state=null;
      assert.doesNotMatch(visit('port-san-luis'),/&amp;(?:day|resume|adults)=/);
    }finally{
      if(old)Object.defineProperty(globalThis,'history',old);
      else delete globalThis.history;
    }
  });
  await addGuestBoats(dist);
  const edition=JSON.parse((await read(join(dist,'server/edition.mjs'))).match(/^export default (.*);\n?$/)[1]);
  const keys=edition.staticFiles.filter(s=>s.startsWith('boats/'));
  assert.equal(keys.length,132);
  const links=keys.filter(k=>/^boats\/links-[a-f0-9]{16}\.js$/.test(k));
  assert.equal(links.length,1);
  const linkRules=await read(join(root,links[0]));
  assert.equal(links[0],'boats/links-'+createHash('sha256').update(linkRules).digest('hex').slice(0,16)+'.js');
  const calculators=keys.filter(k=>/^boats\/day-[a-f0-9]{16}\.js$/.test(k));
  assert.equal(calculators.length,10);
  assert.ok(calculators.includes('boats/day-e38c32dcfb9e3eab.js'));
  assert.ok(calculators.includes('boats/day-345ce6fda7ae989d.js'));
  assert.ok(calculators.includes('boats/day-f2b16d5b2b91958d.js'));
  assert.ok(calculators.includes('boats/day-d8f19c48aa8d888b.js'));
  assert.ok(calculators.includes('boats/day-61e98c835b7bfaef.js'));
  const script=await read(new URL('../scripts/guest-boats/day.js',import.meta.url));
  // The public calendar labels and the guest calculator must both ship.
  const dated={'day.js':script};
  applyGuestDiff(dated,await read(new URL('../scripts/guest-boats/day-55e31ff92f6cff66.patch',import.meta.url)));
  const current='day-'+createHash('sha256').update(dated['day.js']).digest('hex').slice(0,16)+'.js';
  assert.equal(current,'day-55e31ff92f6cff66.js');
  assert.equal(await read(join(root,'boats',current)),dated['day.js']);
  assert.ok(calculators.includes('boats/day-7fd35ca06e4a8318.js'));
  assert.ok(calculators.includes('boats/day-c0e1dfc66245583c.js'));
  const sheets=keys.filter(k=>/^boats\/day-[a-f0-9]{16}\.css$/.test(k));
  assert.equal(sheets.length,3);
  assert.ok(sheets.includes('boats/day-6b0abad2473bd4f1.css'));
  assert.ok(sheets.includes('boats/day-efeb171771e1aeaf.css'));
  assert.ok(calculators.includes('boats/day-f875782734a3d9db.js'));
  assert.ok(calculators.includes('boats/day-6521150abbcbbcc3.js'));
  for(const key of [...calculators,...sheets]){
    const hash=createHash('sha256').update(await read(join(root,key))).digest('hex').slice(0,16);
    assert.equal(key,'boats/day-'+hash+'.'+key.split('.').at(-1));
  }
  assert.equal(new Set(keys).size,keys.length);
  const pages=keys.filter(k=>!k.includes('.'));
  assert.equal(pages.length,52);
  assert.doesNotMatch(edition.sw,/\/boats\//);
  const all=await read(join(root,'boats/all.html'));
  // An older list template would flatten two different gear policies.
  // Check the choices that reach the browser in all three documents.
  const magic=await read(join(root,'boats/magic.html'));
  const terms=page=>JSON.parse(page.match(/data-trips="([^"]+)"/)[1].replaceAll('&quot;','"'));
  const offers=terms(magic).map(([name,request])=>[name,request]);
  assert.equal(offers.length,2);
  assert.match(offers[0][0],/½ day.*Rods and tackle included/);
  assert.match(offers[0][1],/included/);
  assert.doesNotMatch(offers[0][1],/excluded|unknown/);
  assert.match(offers[1][0],/Full day.*Rentals available/);
  assert.match(offers[1][1],/price unknown.*excluded/);
  for(const page of [all,await read(join(root,'boats/near-morro-bay.html'))]){
    const card=page.split('href="'+scope+'boats/magic"')[1].split('</a>')[0];
    assert.deepEqual(terms(card),offers);
  }
  for(const page of [all,await read(join(root,'boats/near-port-san-luis.html'))])
    assert.ok(page.includes('data-examples="[[19,420,360,9342],[18,420,480,11418]]"'));
  let landings=0;
  const byPort=new Map([...all.matchAll(/data-port="([^"]+)"\s+data-targets="([^"]+)"/g)]
    .map(([,port,list])=>[port,list.split(' ')]));
  const targets=port=>byPort.get(port);
  assert.ok(targets('morro-bay').includes('reef-fish'));
  assert.ok(targets('morro-bay').includes('halibut'));
  assert.ok(!targets('morro-bay').includes('lobster'));
  assert.ok(targets('dana-point').includes('lobster'));
  for(const {id} of edition.directory.ports)assert.ok(pages.includes('boats/near-'+id));
  for(const key of pages){
    const html=await read(join(root,key+'.html'));
    assert.doesNotMatch(html,/day-(?:7fd35ca06e4a8318|f875782734a3d9db|6521150abbcbbcc3)\.js/);
    assert.doesNotMatch(html,/day-(?:d8f19c48aa8d888b|61e98c835b7bfaef)\.js/);
    assert.ok(html.includes(current),key);
    assert.doesNotMatch(html,/day-(?:345ce6fda7ae989d|e38c32dcfb9e3eab)\.js/);
    // Load the link rules before a customer can follow a boat link.
    const rules='<script src="'+scope+links[0]+'"></script>';
    assert.equal(html.split(rules).length,2,key);
    assert.ok(html.indexOf(rules)<html.indexOf('</head>'),key);
    assert.ok(html.indexOf(rules)<html.indexOf(current),key);
    assert.doesNotMatch(html,/day-(?:f2b16d5b2b91958d|6b0abad2473bd4f1)\./);
    assert.doesNotMatch(html,/day-(?:c0e1dfc66245583c|efeb171771e1aeaf)\./);
    assert.match(html,/cast-eye-touch\.png/);
    assert.match(html,/cast-eye-reverse\.svg/);
    assert.doesNotMatch(html,/mailto:|tel:|<form|fish kept|catch counts|art\/mark\.svg/i);
    const picture=html.match(/property="og:image" content="([^"]+)"/)[1];
    const local=picture.startsWith(origin+scope+'art/coasts/ivory-');
    if(local){
      landings++;
      assert.equal(picture,origin+scope+'art/coasts/ivory-'+key.slice('boats/near-'.length)+'.webp');
      assert.match(html,/Local operators/);
      // AGE-6431 F10: an operator list without boats says why and what to do next.
      assert.match(html,/We don’t list individual [^<]+ boats yet\. Book through one of these local operators instead\./);
      assert.match(html,/href="https:\/\//);
      assert.doesNotMatch(html,/data-cents|price=|fare example/);
    }else assert.ok(picture.startsWith(origin+scope+'boats/'));
    assert.ok(html.includes('name="twitter:image" content="'+picture+'"'));
    assert.ok(edition.staticFiles.includes(picture.slice((origin+scope).length)));
    for(const [,path] of html.matchAll(/(?:href|src)="([^"]+)"/g))
      assert.ok(path.startsWith('https://') || path.startsWith(scope) || path.startsWith('/favicon') || path.startsWith('/cast-eye') || path.startsWith('#'),path);
    if(key==='boats/all'||key.startsWith('boats/near-')){
      if(!local){
        assert.match(html,/data-pending/);
        assert.doesNotMatch(html,/\$[0-9,.]+ per adult/);
      }
      continue;
    }
    // A copied example can be for a different sailing and group.
    assert.match(html,/class="quote"[^>]*data-ready hidden/);
    assert.match(html,/data-pending[\s\S]*reload with JavaScript enabled/);
    assert.doesNotMatch(html,/Estimate for 2 adults|hours on the water/);
    assert.match(html,/id="start">Depart<\/b>/);
    assert.match(html,/id="end">Return<\/b>/);
    assert.ok(all.includes('href="'+scope+key+'"'));
    assert.match(html,/art\/coasts\/ivory-[a-z-]+\.webp/);
    assert.match(html,/Check trips with the operator/);
    assert.match(html,/Confirm your group size with the operator/);
    if(key==='boats/endeavor'){
      assert.match(html,/id="party"[^>]*max="40"/);
      assert.match(html,/How much time is left to fish\?/);
      assert.match(html,/data-duration="600" data-cents="14532"/);
    }
    if(key==='boats/sunny-day'){
      assert.match(html,/id="party"[^>]*max="4"/);
      assert.match(html,/id="length"><\/span>/);
      assert.match(html,/data-duration="480"/);
      assert.match(html,/id="ride"/);
    }
    if(key==='boats/bent-rod'){
      assert.match(html,/id="party"[^>]*max="6"/);
      assert.match(html,/id="unit"/);
      assert.doesNotMatch(html,/id="ride"/);
    }
    assert.ok(html.indexOf('class="render"')<html.indexOf('class="scene"'));
  }
  assert.equal(landings,11);
  const worker=frontDoor({fetch:()=>assert.fail('legacy')},edition,'candidate');
  const env={ASSETS:{fetch:r=>read(join(root,new URL(r.url).pathname.slice(scope.length)+'.html')).then(html=>new Response(html,{headers:{'Content-Type':'text/html'}}))}};
  const visit=path=>worker.fetch(new Request(origin+path,{headers:{Accept:'text/html'}}),env,{});
  const old='/rebuild-a/0123456789abcdef0123/boats/';
  const saved=await visit(old+'endeavor');
  assert.equal(saved.status,302);
  assert.equal(saved.headers.get('Location'),scope+'boats/endeavor');
  assert.equal((await visit(old+'endeavor?quote=1')).status,404);
  assert.equal((await visit(old+'unlisted')).status,404);
  const page=await visit(saved.headers.get('Location'));
  assert.equal(page.status,200);
  assert.equal(page.headers.get('Cache-Control'),'no-store, no-transform');
  const savedPage=await page.text();
  assert.match(savedPage,/data-day="21" data-start="480" data-duration="360" data-cents="9342"/);
  assert.match(savedPage,/class="quote"[^>]*data-ready hidden/);
  assert.doesNotMatch(savedPage,/\$93\.42 per adult/);
});
