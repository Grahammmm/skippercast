import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {brotliCompressSync,constants} from 'node:zlib';
import {build} from 'esbuild';
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {runInNewContext} from 'node:vm';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions, applyGuestDiff, applyLivePosition, applySeafloorDetail, applyTripLog, compactEntry} from '../scripts/guest-editions.mjs';
import {packLaunch} from '../scripts/guest-worker.mjs';
import original from '../release/rebuild-a/server/edition.mjs';
import {printEntry} from './helpers/guest-entry.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url);
const {scope} = original;
const read = file => readFile(file, 'utf8');
const data = async id => JSON.parse(await read(new URL('client' + scope + 'data/' + id + '.json', kit)));
let dist, root, previous, unpacked, edition, entryText;
const file = (id, release = edition) => release.staticFiles.findLast(f => f.startsWith(id + '.') && f.endsWith('.js'));
const load = (id, release) => import(pathToFileURL(join(root, file(id, release))));
const printed = async () => printEntry(entryText,await read(join(root,file('app'))));
async function withBulletins(take=load){
  const [views,{warningDetails}]=await Promise.all([take('views'),take('reasons')]);
  const ready=ctx=>({...ctx,why:{...ctx.why,warningDetails}});
  return {...views,warnings:(ctx,r)=>views.warnings(ready(ctx),r),
    panel:(key,ctx)=>views.panel(key,key==='warnings'?ready(ctx):ctx)};
}

before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'guest-edition-'));
  root = join(dist, 'client', scope);
  const entry = join(dist, 'server/edition.mjs');
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), entry);
  await cp(new URL('client' + scope, kit), root, {
    recursive: true,
    filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')
  });
  await addChartNames(dist);
  previous = (await import(pathToFileURL(entry) + '?previous')).default;
  ({entryText} = await addGuestEditions(dist));
  unpacked = (await import(pathToFileURL(entry) + '?unpacked')).default;
  await packLaunch(dist);
  edition = (await import(pathToFileURL(entry))).default;
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

test('only the pinned seafloor-detail patch can emit relief, and earlier charts do not import it', async () => {
  const patch = await read(new URL('../scripts/guest/234-seafloor-detail.patch',import.meta.url));
  const head = '8050e8faf8095368a2d1907be3cf57e543b878c4';
  const plain = {'map.js':await read(join(root,'map.js'))};
  assert.throws(() => applySeafloorDetail(plain,patch,'0'.repeat(40)), /Unexpected #272 guest patch/);
  assert.throws(() => applySeafloorDetail(plain,patch+'\n',head), /Unexpected #272 guest patch/);
  assert.throws(() => applySeafloorDetail({...plain,'relief.js':'\n'},patch,head), /Unexpected #272 guest patch/);
  assert.throws(() => applyGuestDiff({},patch.slice(patch.indexOf('--- a/relief.js'))), /Guest source does not match/);
  const relief = file('relief'), map = file('map');
  assert.equal(relief,'relief.c8a59b1f48574549.js');
  assert.equal(createHash('sha256').update(await read(join(root,relief))).digest('hex'),
    'c8a59b1f4857454908f05e5b771ed3ac5345475ce1dbcea75374482ab72dab7c');
  const body = await read(join(root,map));
  assert.ok(body.includes(`import("./${relief}")`));
  const separate=/\b(?:position\.js|positionModule|privateView|trip-pack\.js)\b/;
  assert.doesNotMatch(await read(join(root,relief)),separate);
  assert.doesNotMatch(body,/\b(?:position\.js|trip-pack\.js)\b/);
  assert.ok(!edition.html.includes(relief));
  assert.ok(!edition.sw.match(/const shell\s*=\s*\[[^\]]*\]/)?.[0]?.includes(relief));
  assert.ok(edition.sw.match(/const overlays\s*=\s*new Set\(\[[^\]]*\]/)?.[0]?.includes(relief));
  const older = edition.staticFiles.filter(name => name.startsWith('map.') && name !== map);
  const firstRelief = older.indexOf('map.018df74c4b1029fa.js');
  assert.ok(firstRelief>0);
  // Through the last trip-log chart no release could request position.
  const previousChart=older.indexOf('map.56d8b2bbcf3115b5.js');
  assert.ok(previousChart>firstRelief);
  for (const [index,name] of older.entries()) {
    const text=await read(join(root,name));
    if(index<=previousChart){
      assert.doesNotMatch(text,separate,name);
      assert.doesNotMatch(text,/\/position\.[a-f0-9]{16}\.js/,name);
    }
    if (index<firstRelief) assert.doesNotMatch(text, /import\(["']\.\/relief\./,name);
    else assert.ok(text.includes(`import("./${relief}")`),name);
  }
  const {released} = await load('relief');
  assert.equal(released('morro-bay',{private:true}),null);
});

test('only the reviewed location patch can supply a position reader',async()=>{
  const merge='7087b390e4c07b2d43e611c9d6e4cf77eb16912e';
  const patch=await read(new URL('../scripts/guest/238-live-position.patch',import.meta.url));
  const source={'app.js':'old'};
  assert.throws(()=>applyLivePosition(source,patch,'0'.repeat(40)),/Unexpected #288 guest patch/);
  assert.throws(()=>applyLivePosition(source,patch+'\n',merge),/Unexpected #288 guest patch/);
  assert.throws(()=>applyLivePosition({...source,'position.js':'\n'},patch,merge),/Unexpected #288 guest patch/);
  assert.throws(()=>applyLivePosition(source,patch,merge),/Guest source does not match/);
  assert.deepEqual(source,{'app.js':'old'});
  assert.throws(()=>applyGuestDiff(source,patch.slice(patch.indexOf('--- a/position.js'))),/Guest source does not match/);
});

test('a live position opens on demand from the new chart and is available offline',async()=>{
  const position=file('position');
  assert.match(position??'',/^position\.[a-f0-9]{16}\.js$/);
  const js=await read(join(root,position));
  assert.equal(position,'position.'+createHash('sha256').update(js).digest('hex').slice(0,16)+'.js');
  const shell=edition.sw.match(/^const shell = \[[^\]]*\];/m)[0];
  assert.ok(shell.includes("'/" + position + "'"));
  assert.ok(!edition.html.includes(position));
  for(const id of ['ui','spots','plotter'])assert.ok(js.includes("'./"+file(id)+"'"),id);
  assert.doesNotMatch(js,/\b(?:fetch|postMessage|sendBeacon|XMLHttpRequest|WebSocket|localStorage|sessionStorage|indexedDB)\b/);
  assert.match(js,/navigator\.geolocation\.watchPosition\(/);
  assert.match(js,/navigator\.geolocation\.clearWatch\(/);
  for(const module of ['app','sharing','trip-log','share-image']){
    assert.doesNotMatch(await read(join(root,file(module))),/\/position\.[a-f0-9]{16}\.js/,module);
  }
  const map=await read(join(root,file('map')));
  assert.ok(map.includes('import("./'+position+'")'));
  const {reading,describe,limit}=await load('position');
  const now=Date.parse('2026-12-26T22:00Z');
  const here={latitude:0,longitude:0,accuracy:4,time:now};
  const held={frame:[262044,262044,200,200],rings:[[90,90,110,90,110,110,90,110,90,90]],compared:'2026-12-01'};
  assert.equal(reading(here,held,now).kind,'inside');
  assert.equal(reading({...here,accuracy:400},held,now).kind,'near');
  assert.equal(reading(here,{...held,rings:[]},now).kind,'none');
  assert.equal(reading(here,{...held,rings:[],compared:''},now).kind,'undated');
  assert.equal(describe({fix:here,held},now+(limit+1)*1000).kind,'stale');
  assert.equal(describe({problem:'denied'},now).kind,'denied');
});

test('the pinned #260 release adds only a lazy public log, with both files available offline', async () => {
  const patch=await read(new URL('../scripts/guest/236-trip-log.patch',import.meta.url));
  const merge='2544f5736bae59d70a618bcbed1eba0bd543a012';
  const sources={'map.js':'wrong','sharing.js':'wrong'};
  assert.throws(()=>applyTripLog(sources,patch,'0'.repeat(40)),/Unexpected #260 guest patch/);
  assert.throws(()=>applyTripLog(sources,patch+'\n',merge),/Unexpected #260 guest patch/);
  assert.throws(()=>applyTripLog({...sources,'trip-log.css':'\n'},patch,merge),/Unexpected #260 guest patch/);
  assert.throws(()=>applyTripLog(sources,patch,merge),/Guest source does not match/);
  assert.deepEqual(sources,{'map.js':'wrong','sharing.js':'wrong'});
  const log=file('trip-log'), css=edition.staticFiles.filter(name=>/^trip-log\.[a-f0-9]{16}\.css$/.test(name));
  // Each warning or map dependency change keeps the older log reader and
  // its exact imports. Edition 287 changes the reader for missing checks.
  const firstLog='trip-log.04072b6fa812b1c9.js', seaLog='trip-log.8db5470fdc74ecaf.js', warningLog='trip-log.6881e6715562ce1c.js';
  // Changing depth changes spots, which changes the address in the log.
  const beforeRetry='trip-log.9ffca61ae6d346f1.js', beforeReturn='trip-log.668dcae32f900b8a.js';
  const afterReturn='trip-log.af6cc8236953774a.js';
  const afterSurf='trip-log.c5e2c5acc9eb78fa.js';
  const afterSafety='trip-log.bd733373906ecc14.js';
  const beforeDec31='trip-log.ffd873585c59a5c6.js';
  const logHistory=[firstLog,seaLog,warningLog,beforeRetry,beforeReturn,afterReturn,afterSurf,afterSafety,beforeDec31,log];
  assert.deepEqual(edition.staticFiles.filter(name=>/^trip-log\.[a-f0-9]{16}\.js$/.test(name)),logHistory);
  assert.equal(css.length,1);
  const shell=edition.sw.match(/^const shell = \[[^\]]*\];/m)[0];
  const body=await read(join(root,log));
  const originalLog=await read(join(root,firstLog));
  const importsFor=(ui,day,spots)=>originalLog.replace('ui.d39d120bd0ccb671.js',ui)
    .replace('day.963f4819f2aefbfa.js',day).replace('spots.faf5bf8f91873a8b.js',spots);
  assert.equal(await read(join(root,seaLog)),importsFor('ui.d39d120bd0ccb671.js','day.60ef29a276aa57ba.js','spots.903f96198a9a0b74.js'));
  const oldDeps=['ui.48180c48433576ac.js','day.0d8a37a6796258e0.js','spots.4f43e482c7bcffaf.js'];
  assert.equal(await read(join(root,warningLog)),importsFor(...oldDeps));
  const beforeDeps=['ui.48180c48433576ac.js','day.e4c0f3885e74e881.js','spots.5debcd8f08147172.js'];
  assert.equal(await read(join(root,beforeRetry)),importsFor(...beforeDeps));
  const beforeReturnDeps=['ui.48180c48433576ac.js','day.e4c0f3885e74e881.js','spots.1623023ff6c0fc7c.js'];
  assert.equal(await read(join(root,beforeReturn)),importsFor(...beforeReturnDeps));
  const afterReturnDeps=['ui.48180c48433576ac.js','day.1c21a9ec1e8c886e.js','spots.672b6f31bcd4cc77.js'];
  assert.equal(await read(join(root,afterReturn)),importsFor(...afterReturnDeps));
  const afterSurfDeps=['ui.48180c48433576ac.js','day.fe8f289b2eb737e0.js','spots.c867d3020ca46720.js'];
  assert.equal(await read(join(root,afterSurf)),importsFor(...afterSurfDeps));
  const afterSafetyDeps=['ui.48180c48433576ac.js','day.e9095d0a32aa04cd.js','spots.31c07cd07c907a63.js'];
  assert.equal(await read(join(root,afterSafety)),importsFor(...afterSafetyDeps));
  assert.notEqual(file('day'),beforeReturnDeps[1]);
  assert.equal(body,importsFor(file('ui'),file('day'),file('spots')));
  assert.ok((await read(join(root,file('day')))).includes('./'+file('outlook')));
  assert.equal(css[0],`trip-log.${createHash('sha256').update(await read(join(root,css[0]))).digest('hex').slice(0,16)}.css`);
  for(const name of [log,css[0]]) {
    assert.ok(shell.includes(`'/${name}'`),name);
    assert.ok(!edition.html.includes(name),name);
  }
  assert.ok(body.includes(`new URL('./${css[0]}',import.meta.url)`));
  const firstReaders={map:'map.56d8b2bbcf3115b5.js',sharing:'sharing.77739cbdda45c7d3.js'};
  const thirdReaders={map:'map.1cc844825db5f457.js',sharing:'sharing.aeef41e0a5c0d853.js'};
  const fourthReaders={map:'map.2f3db6b21a34efae.js',sharing:'sharing.4f549d2933f6c478.js'};
  const seaReaders={map:'map.aaaaeb2f646e2978.js',sharing:'sharing.08ca1e5d5658d95f.js'};
  for(const [name,first] of Object.entries(firstReaders)) {
    const readers=edition.staticFiles.filter(f=>f.startsWith(name+'.') && f.endsWith('.js'));
    const texts=await Promise.all(readers.map(reader=>read(join(root,reader))));
    const start=readers.indexOf(first);
    assert.ok(start>0,first);
    const sea=readers.indexOf(seaReaders[name]), third=readers.indexOf(thirdReaders[name]);
    const fourth=readers.indexOf(fourthReaders[name]), fifth=texts.findIndex(text=>text.includes('./'+beforeReturn));
    const cutovers=[start,sea,third,fourth,fifth,...[afterReturn,afterSurf,afterSafety,beforeDec31,log].map(file=>texts.findIndex(text=>text.includes('./'+file)))];
    assert.ok(cutovers.every((at,i)=>at>(cutovers[i-1]??0)),name);
    for(const [index,reader] of readers.entries()) {
      const text=texts[index];
      if(index<start) assert.doesNotMatch(text,/import\(["']\.\/trip-log\./,reader);
      else {
        const imports=[...text.matchAll(/import\(["']\.\/(trip-log\.[a-f0-9]{16}\.js)["']\)/g)].map(m=>m[1]);
        const expected=logHistory[cutovers.findLastIndex(at=>at<=index)];
        assert.deepEqual([...new Set(imports)],[expected],reader);
        assert.doesNotMatch(text,/['"]\.\/(?:position|member|dock)\.js/,reader);
      }
    }
  }
  // A previously opened chart can still use its cached log and pinned imports
  // after the current worker has taken over, with no connection.
  const origin='https://skippercast.com', events={};
  const oldFiles=[warningLog,...oldDeps,css[0],beforeRetry,...beforeDeps,'depth.161a609f5acd14c5.js',
    beforeReturn,beforeReturnDeps[2],afterReturn,...afterReturnDeps,afterSurf,...afterSurfDeps,afterSafety,...afterSafetyDeps];
  const saved=new Map(await Promise.all(oldFiles.map(async name=>[scope+name,await read(join(root,name))])));
  const cache={match:async path=>saved.has(path)?new Response(saved.get(path)):undefined};
  const self={location:{origin},registration:{scope:origin+scope},addEventListener:(key,fn)=>{events[key]=fn;}};
  runInNewContext(edition.sw,{self,caches:{...cache,open:async()=>cache},URL,Request,Headers,Response,AbortSignal,
    fetch:async()=>assert.fail('An archived reader reached the network')});
  for(const name of oldFiles){
    let response;
    events.fetch({request:new Request(origin+scope+name),respondWith:task=>{response=task;}});
    assert.ok(response,name);
    assert.equal(await (await response).text(),saved.get(scope+name),name);
  }
  assert.doesNotMatch(body,/\b(?:fetch|sendBeacon|XMLHttpRequest|WebSocket)\s*\(|['"]\.\/(?:position|member|dock)\.js/);
  assert.match(body,/const MOST=500;/);
  const {where}=await load('trip-log');
  assert.match(where({pos:{lat:0,lon:0,from:'device',accuracy:3}}),/± 10 ft$/);
  assert.match(where({pos:{lat:0,lon:0,from:'device',accuracy:1609.344}}),/± 1 mi$/);
  const privacy=await read(new URL('../dist/privacy.html',import.meta.url));
  assert.match(privacy,/private map log \(up to 500 entries, including positions you pick on the\s+map\) and saved offline map data are kept in your browser’s storage and\s+never sent to us\./);
});

test('entry compression leaves credits, strings and statement boundaries alone', () => {
  const input = [
    "const name = '🎣';",
    '// Just a build note',
    '// Copyright 2026',
    '// @license Example',
    '//! Preserve',
    "const example = `first line",
    '// keep this line of text',
    "last line`;",
    'function status() { return',
    '  // Standalone comment',
    '  42; }',
    'globalThis.answer = [name, example, status()];'
  ].join('\n');
  const compact = compactEntry(input);
  assert.equal(compact,input.replace('// Just a build note','').replace('// Standalone comment',''));
  assert.deepEqual([...runInNewContext(compact,{})],['🎣','first line\n// keep this line of text\nlast line',undefined]);
});

test('the build rejects drift, out-of-scope files and truncated hunks', () => {
  const valid = '--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-one\n+two\n';
  for (const bad of [valid.replace('-one','-wrong'), valid.replaceAll('a.js','../x'), valid.slice(0,-5)]) {
    assert.throws(() => applyGuestDiff({'a.js':'one'}, bad), /does not match/);
  }
});

test('the published planner leaves time for the harbor and return even when the wind changes the order',async()=>{
  assert.ok(file('itinerary'),'load the planner from the chart');
  const {orderDay,launches}=await load('itinerary');
  const {windowStart}=await load('day');
  assert.equal(launches('morro-bay')[0].id,1465);
  const start=windowStart('2026-12-18',7);
  const launch={letter:'R',xy:[-121,35.5]};
  const marks=[{letter:'A',xy:[-121,35.55]},{letter:'B',xy:[-121,35.45]}];
  for(const from of [0,180]){
    const at=(_,t)=>({at:t,comfort:10,fishing:6,checked:true,wind:t<start+3600?0:8,
      windFrom:from,sea:t<start+3600?0:3,waveFrom:from});
    const route=hours=>orderDay({start,back:start+hours*3600,speed:12},launch,marks,at);
    const first=route(5)[0];
    assert.equal(first.stops[0].letter,from===0?'A':'B');
    assert.equal(first.legs.at(-1).to,launch);
    assert.ok(first.arrive<=start+5*3600-1800);
    assert.ok(first.stops.every(stop=>stop.leave-stop.arrive>=900));
    assert.equal(route(2)[0].stops.length,1);
    assert.deepEqual(route(1),[]);
  }
});

test('the chart closes the loop and withholds a trace when the new survey moves a selected letter', async () => {
  assert.ok(file('course'));
  const {courseLayout} = await load('course');
  const a = {letter: 'A', x: 52, y: 94}, b = {letter: 'B', x: 215, y: 144};
  const selected = {stops: [b, a]}, ramp = [72, 215], gate = [95, 161];
  const trace = courseLayout(selected, [a, b], ramp, gate);
  assert.equal(trace.order, 'BA');
  assert.deepEqual(trace.path, [ramp, gate, [215, 144], [52, 94], gate, ramp]);
  // The 44 px chart controls sit 12 px from the right edge.
  for (const width of [320, 390, 620]) {
    const edge = courseLayout({stops: [a]}, [a], [402, 30]);
    const {x, scale} = edge.fit(width, 650, 64);
    const pixel = n => (n - x) * scale + width / 2;
    assert.ok(pixel(402) + 17 < width - 56, 'leave the launch clear of zoom');
    assert.ok(pixel(a.x) > 24);
  }
  assert.equal(courseLayout(selected, [a, {...b, y: 145}], ramp, gate), null);
  assert.equal(courseLayout(selected, [b], ramp), null);
  assert.equal(courseLayout({stops: [b, b]}, [a, b], ramp), null);
});

test('a shared course uses the original public patches after a ranking change', async () => {
  const {restoreCourse, routeCode, launches} = await load('itinerary');
  assert.equal(typeof restoreCourse, 'function');
  const {shortlist} = await load('spots'), {windowStart} = await load('day');
  const day = '2026-06-18', start = windowStart(day, 7);
  const place = {id: 'morro-bay', region:'local', center: [-120.85,35.36]}, frame = [85800,206500,2200,3200];
  const state = {place, day, area:{region:'local',zones:['bay']},
    pack:{id:'local',zones:[{zone:'bay',checked:start-60,events:[]}]}, slot: 7, r: {start}, mode: 'Boat', view: 'map', heat: true, target: 'reef-fish'};
  const list = [[265,581],[311,519],[209,625]].map(([x,y]) => ({x,y,distance:5200}));
  const code = routeCode(launches(place.id)[0], 15, 18, 'CBA', shortlist(list,frame[1]), frame);
  const read = (cells, now = start - 1) => restoreCourse(state, code, cells, frame, now, () => null);
  const copy = read(list.toReversed());
  assert.equal(copy.speed, 18);
  assert.equal(copy.back, 15);
  assert.equal(copy.route.order, 'CBA');
  assert.equal(copy.preferred, 'CBA');
  // An existing automatic plan stays automatic on a local redraw. A new
  // recipient keeps the sent order even if the forecast has re-ranked it.
  const auto = {...copy, preferred: undefined};
  const redraw = itinerary => restoreCourse({...state, itinerary}, code, list, frame, start - 1, () => null);
  assert.equal(redraw(auto).preferred, undefined);
  assert.equal(redraw({...auto, code: code.replace('CBA', 'ABC')}).preferred, 'CBA');
  assert.equal(copy.route.complete, false);
  assert.deepEqual(copy.route.stops.map(s => s.x), [209,311,265]);
  assert.equal(read(list.slice(1)), null);
  assert.equal(read(list, start + 1), null);

  // A captain forwarding the day from Trip should see the same route as the crew.
  const {planPath}=await load('views'), {address,restoreLink,offerTrip,shareSelection}=await load('sharing');
  assert.doesNotMatch(planPath({...state,itinerary:copy,now:start-1}),/plan=/);
  const complete=restoreCourse(state,code,list,frame,start-1,()=>({comfort:9,checked:true,sea:1,wind:2,windFrom:0,waveFrom:90}));
  const trip={...state,view:'trip',itinerary:complete,now:start-1};
  const link=new URL(address(shareSelection(trip)),'https://example.test');
  assert.equal(link.searchParams.get('plan'),code);
  link.hash='';
  assert.equal(restoreLink(link),'#seeDay:map:Boat:2026-06-18:7:reef-fish');
  assert.doesNotMatch(planPath(trip),/plan=/);
  assert.doesNotMatch(address(shareSelection(trip,true)),/plan=/);
  assert.doesNotMatch(address(shareSelection({...trip,slot:10})),/plan=/);
  assert.doesNotMatch(address(shareSelection({...trip,itinerary:{...copy,shown:false}})),/plan=/);

  // The crew can ask for B on its own. The default used to send the full course
  // when plotted and gave no way to include an unplotted day from the editor.
  const {spotChoices}=await load('itinerary');
  const closeUp={letter:'B',x:311,y:519};
  for(const shown of [true,false]){
    const itinerary={...complete,shown};
    const spot={title:'Spot B',draft:shown?undefined:{course:{order:'CBA'}}};
    const sender={...state,itinerary,spot,closeUp,now:start-1,turn:94};
    let first;
    offerTrip(sender,{querySelector:()=>null},choice=>{first=choice;});
    const single=new URL(address(first),'https://example.test');
    assert.equal(single.searchParams.has('plan'),false);
    assert.match(single.hash,/~s1-B-31100-51900-94$/);
    const hash=single.hash;
    single.hash='';
    assert.equal(restoreLink(single),hash);
    const {point,plan}=spotChoices(sender);
    assert.equal(address(point),address(first));
    assert.equal(address(plan),address(shareSelection(trip)));
    assert.doesNotMatch(address(plan),/\.s1-|~s1-|\.m1-|~m1-/);
    assert.equal(spotChoices({...sender,now:start+1}).plan,undefined);
    assert.equal(spotChoices({...sender,closeUp:{...closeUp,x:310}}).plan,undefined);
    assert.equal(itinerary.shown,shown);
  }

  // Dispatch through the installed app, including its share-menu state.
  // The older permission prompt can finish after an immediate point copy.
  const app=await printed();
  const menu=app.slice(app.indexOf('let sharing = c'),app.indexOf('function show(key'));
  const actions=app.slice(app.indexOf('case "sharePlan":'),app.indexOf('case "selectLink":'));
  const dialog={open:true,querySelector:()=>dialog.status};
  const writes=[],pasted=[];
  let grant;
  const wait=new Promise(resolve=>{grant=resolve;});
  const sharingSource=await readFile(join(root,file('sharing')),'utf8');
  const queue=sharingSource.match(/let sending,shareId;[\s\S]+?(?=export function send\()/)?.[0];
  assert.ok(queue,'Read the clipboard queue from the published sharing module');
  const send=async (key,selection)=>{
    const url=address(selection);
    writes.push(url);
    if(writes.length===1)await wait;
    pasted.push(url);
  };
  const sendLink=runInNewContext(queue.replace('export async function','async function')+'\nsendLink',
    {send,navigator:{},tr:text=>text});
  const c={sharing:{sendLink}};
  const copyFrom=runInNewContext(menu+`
    (next,request)=>{
      if(dialog.status)dialog.status.isConnected=false;
      dialog.status={isConnected:true};
      sharing=next;
      const key='copyPlan';
      switch(key){${actions}}
    }`,{c,dialog,guestOnly:true,navigator:{},tr:text=>text,readPin:null,current:null,show:null});
  const {point,plan}=spotChoices({...state,closeUp,spot:{title:'Spot B'},itinerary:complete,now:start-1});
  copyFrom(plan,1);
  copyFrom(point,2);
  const started=writes.length;
  grant();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(pasted.at(-1),address(point),'Only the point should be left on the clipboard');
  assert.equal(started,1);
  assert.deepEqual(pasted,[address(plan),address(point)]);
});

test('a shared stop uses the itinerary hours, leg and warning through the return',async()=>{
  const {restoreCourse,routeCode,launches}=await load('itinerary');
  const {shortlist}=await load('spots'), {windowStart,clock}=await load('day');
  const {spotInfo,driftWindow}=await load('spot-info');
  const day='2026-12-20',start=windowStart(day,10),frame=[85800,206500,2200,3200];
  const place={id:'morro-bay',name:'Morro Bay',center:[-120.85,35.36]};
  const card={id:'reef-fish',name:'Reef fish'};
  const ctx={mode:'Boat',view:'map',heat:true,slot:10,target:card.id,mapGroup:'rock',
    guide:{species:[card]},day,place,r:{start,card}};
  const marks=[[265,581],[311,519],[209,625]].map(([x,y])=>({x,y,distance:5200}));
  const launch=launches(place.id)[0];
  const code=routeCode(launch,19,18,'CAB',shortlist(marks,frame[1]),frame);
  const storm={name:'Gale Warning',from:start+5*3600,until:start+12*3600};
  const at=(_,t)=>({comfort:1,fishing:t>=storm.from?1:5,checked:true,warnings:t>=storm.from?[storm]:[]});
  const held=ctx.itinerary=restoreCourse(ctx,code,marks.toReversed(),frame,start-1,at);
  assert.match(held.route.bulletin,/Gale Warning from 3:00 pm/);
  assert.equal(held.visit(ctx,held.route.stops.at(-1),false,start-1),undefined);
  place.region='local';
  ctx.area={region:'local',zones:['bay']};
  ctx.pack={id:'local',zones:[{zone:'bay',checked:start-60,events:[]}]};
  const earlier=routeCode(launch,16,18,'CAB',shortlist(marks,frame[1]),frame);
  const plan=ctx.itinerary=restoreCourse(ctx,earlier,marks.toReversed(),frame,start-1,
    ()=>({comfort:9,checked:true,sea:1,wind:2,windFrom:0,waveFrom:90,fishing:5}));
  const stop=plan.route.stops.at(-1);
  assert.equal(stop.letter,'B');
  const visit=plan.visit(ctx,stop,false,start-1);
  const spot={...stop,stop:visit,rank:2,origin:place.name,run:23,name:'Patch',shared:true,
    rating:{members:[{target:card.id,warnings:[],fishing:{score:5}}],factors:{},cap:10,station:'Coast',score:5}};
  const html=String(spotInfo(ctx,spot,undefined,frame));
  assert.ok(html.includes('Stop 3 · '+clock(stop.arrive)+' – '+clock(stop.leave)+' PT'));
  assert.ok(html.includes('Fishing '+stop.score+'/10 · '+plan.route.stay+' min'));
  assert.match(html,/From Spot A at 18 kt/);
  assert.match(html,/Not for navigation/);
  assert.doesNotMatch(html,/at 12 kt|10 am – 1 pm|Highest remaining hour|How we got 5/);
  const drift=driftWindow(visit);
  assert.ok(drift.from>=stop.arrive && drift.from+900<=stop.leave);
  assert.equal(plan.visit(ctx,{...stop,y:stop.y+1},false,start-1),undefined);
  plan.shown=false;
  assert.equal(plan.visit(ctx,stop,false,start-1),undefined);
  assert.deepEqual(plan.visit(ctx,stop,true,start-1),visit);
});

test('planned stops keep regional warnings, skip forecast gaps and link the named target',async()=>{
  const {orderDay,tripHours,scheduledStop,itineraryKey}=await load('itinerary');
  const {windowStart}=await load('day');
  const {spotInfo,driftWindow}=await load('spot-info');
  const day='2026-12-20',start=windowStart(day,10),now=start-3600,back=start+18000;
  const reef={id:'reef-fish',name:'Reef fish'},area={region:'test',zones:['a']};
  const place={id:'monterey',name:'Monterey',region:'test',point:'p',center:[-121.89,36.6]};
  const ramp={letter:'R',xy:place.center,name:'Launch'},mark={letter:'A',x:4,y:5,xy:[-121.89,36.65]};
  const hours=Array.from({length:6},(_,i)=>[start+i*3600,6,10,220,2.5,12,2.2,11,8000]);
  const events=[{name:'Gale Watch',from:start,until:back,expires:back}];
  function render(hours,card=reef,alerts=[]){
    const rating={station:'Reef',members:[{target:card.id,warnings:[],fishing:{score:5}}],factors:{},cap:10,score:5};
    const pack={id:'test',saved:now,zones:[{zone:'a',checked:now,events:alerts}],points:{p:{windAt:now,seaAt:now,hours,second:{windAt:now,seaAt:now,missing:[]}}}};
    const ctx={pack,area,place,day,now,mode:'Boat',target:card.id,slot:10,mapGroup:card.id==='reef-fish'?'rock':'soft',guide:{species:[card]},r:{start,card}};
    const route=orderDay({start,back,speed:12},ramp,[mark],tripHours(ctx))[0];
    ctx.itinerary={key:itineraryKey(ctx),shown:true,ramp,route,speed:12};
    const stop=scheduledStop(ctx,mark,false,now);
    const html=String(spotInfo(ctx,{...mark,stop,rating,name:'Reef',origin:ramp.name,rank:2}));
    if(alerts.length)assert.match(route.bulletin,/Gale Watch/);
    return {visit:stop,stop:route.stops[0],html};
  }
  assert.equal(render(hours,reef,events).visit,undefined);
  const missing=render([]);
  assert.equal(missing.visit,undefined);
  assert.equal(missing.stop.score,null);
  assert.equal(driftWindow(missing.stop),undefined);
  assert.doesNotMatch(missing.html,/Planned stop/);
  const full=render(hours),partial=render(hours.filter((_,i)=>i!==1));
  // The lost row also held the gust of the hour before it.
  const valid=full.stop.readings.filter(r=>r.at>start+3600);
  assert.ok(valid.length>0 && valid.every(r=>r.checked && Number.isFinite(r.score)));
  assert.deepEqual(partial.stop.readings.filter(r=>r.checked),valid);
  assert.equal(partial.visit,undefined);
  assert.doesNotMatch(partial.html,/Planned stop/);
  assert.equal(partial.stop.score,Math.round(10*valid.reduce((s,r)=>s+r.score,0)/valid.length)/10);
  assert.equal(render([]).stop.score,null);

  assert.match(full.html,/Groundfish-Summary/);
  assert.doesNotMatch(full.html,/Health-Advisories/);
  const crab=render(hours,{id:'dungeness',name:'Dungeness crab'}).html;
  assert.match(crab,/Dungeness crab · Planned stop/);
  assert.doesNotMatch(crab,/Groundfish-Summary/);
  assert.ok(crab.includes('href="'+scope+'species/dungeness"'));
  assert.ok(crab.includes('https://wildlife.ca.gov/Fishing/Ocean/Health-Advisories'));
  assert.ok(crab.includes('https://wildlife.ca.gov/Conservation/Marine/Invertebrates/Crabs#recreational'));
  assert.ok(crab.includes('https://wildlife.ca.gov/Conservation/Marine/MPAs/'));
  assert.match(crab,/Not for navigation/);
  const sand=render(hours,{id:'halibut',name:'California halibut'}).html;
  assert.ok(sand.includes('href="https://wildlife.ca.gov/Fishing/Ocean"'));
  assert.doesNotMatch(sand,/Groundfish-Summary|Health-Advisories|species\/dungeness/);
});

test('Trip and chart share the same score without downloading the old explanation too', async () => {
  const name = 'catalog/fishing-score', current = await load(name), old = await load(name, previous);
  // Open tabs can still ask the older file for its explanation. Current guests get reasons on demand.
  const at = Date.parse('2026-12-12T15:00Z') / 1000;
  const input = {mode:'Boat', target:'halibut', now:at, base:5, sun:[at,at+36000], turns:[[at-3600,'L',-1],[at+18000,'H',5]]};
  const state = {recent:true, checked:true, rows:[[at,3,4,220,1,9,0.9,10,8000]], warnings:[]};
  const result = old.fishingHour(input, state, at);
  assert.match(old.explainFishing(result), /Fishing 7\.5\/10/);
  assert.deepEqual(current.fishingHour(input, state, at), result);
  assert.equal(current.explainFishing, undefined);
  // Leave the unused developer notes in the source. Keep the links and every input.
  const {notes, ...weights} = old.weights;
  assert.ok(notes.basis);
  assert.deepEqual(current.weights, weights);
});

test('every decorative thumbnail keeps its file and the deferred fish descriptions remain available offline',async()=>{
  const {fishArt}=await load('ui'),{spotlight}=await load('highlights');
  const {studio}=await import(pathToFileURL(join(root,'catalog/art.js')));
  assert.ok(edition.sw.match(/^const shell = \[[^\]]*\];/m)[0].includes("'/catalog/art.js'"));
  for(const id of Object.keys(studio)){
    const thumb=String(fishArt(id));
    assert.ok(thumb.includes('/mini/'+id+'.webp'),id);
    assert.match(thumb,/alt="" aria-hidden="true"/);
  }
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const place=places.ports.find(p=>p.id==='morro-bay'), area=places.areas.find(a=>a.region===place.region);
  const ctx={place,places,area,guide,day:'2026-12-29',slot:7,mode:'Boat',now:1798484400};
  assert.match(String(spotlight(ctx,'lingcod')),/alt="Lingcod"/);
  assert.ok(String(spotlight({...ctx,why:await load('reasons')},'lingcod')).includes(studio.lingcod));
  assert.match(String(fishArt('reef-fish')),/\/mini\/rockfish\.webp/);
  assert.match(String(fishArt('other')),/\/fish\/other\.svg/);
});

test('the town forecast time is in the current on-demand coast reader, not the previous one',async()=>{
  const coast=file('coast');
  const beforeForecastTime='coast.b382d26b70368256.js'; // The reader just before edition 300.
  assert.match(await read(join(root,coast)),/data-forecast-saved/);
  assert.doesNotMatch(await read(join(root,beforeForecastTime)),/data-forecast-saved/);
  assert.ok((await read(join(root,file('app')))).includes(`import("./${coast}")`));
  assert.ok(!edition.html.includes(coast));
});

test('the packaged Trip and chart still fit the guest JavaScript budgets',async t=>{
  // Include the chart fallback, scoped imports and the actual preloads.
  // Measure original responses, using esbuild only to follow static imports.
  async function size(entryPoints) {
    const {metafile}=await build({absWorkingDir:root,entryPoints,outdir:'out',bundle:true,format:'esm',
      write:false,metafile:true,plugins:[{name:'on-demand',setup(b){
        b.onResolve({filter:/.*/},args=>args.kind==='dynamic-import'?{external:true}:undefined);
      }}]});
    const entries=Object.keys(metafile.inputs);
    const files=await Promise.all(entries.map(id=>readFile(join(root,id))));
    const bytes=files.reduce((n,f)=>n+brotliCompressSync(f,{params:{[constants.BROTLI_PARAM_QUALITY]:5}}).length,0);
    return {entries,bytes};
  }
  const scripts=html=>[...html.matchAll(/<(?:script|link)\b[^>]*?(?:href|src)="([^"]+\.js)"/g)]
    .map(([,url])=>url.slice(scope.length));
  const trip=await size(scripts(edition.html));
  // A linked port also starts the forecast early. Count its reader once,
  // including when both script tags refer to the same file.
  const {guestDocument}=await import('../release/rebuild-a/server/worker/share-card.mjs');
  const port=new URL('https://skippercast.com'+scope+'?place=morro-bay');
  const linked=await size(scripts(guestDocument(edition.html,port,edition.directory,undefined,edition.staticFiles)));
  assert.ok(linked.entries.includes(file('reads')));
  assert.ok(!linked.entries.includes('catalog/art.js'));
  t.diagnostic('Linked trip JS '+linked.bytes+' B');
  assert.ok(linked.bytes<=61000,'Linked trip JavaScript: '+linked.bytes);
  // Explicit Trip links carry the reader in the page. Count its compressed
  // bytes here too, even though there is no extra script request.
  const explicit=new URL(port);
  explicit.searchParams.set('view','trip');
  const html=guestDocument(edition.html,explicit,edition.directory,undefined,edition.staticFiles,edition.tripReader);
  const page=await size(scripts(html));
  assert.ok(!page.entries.includes(file('reads')));
  const choices=file('trip-choices');
  assert.match(choices,/^trip-choices\.[a-f0-9]{16}\.js$/);
  assert.ok(!trip.entries.includes(choices) && !linked.entries.includes(choices) && !page.entries.includes(choices));
  assert.ok((await read(join(root,file('app')))).includes(`import("./${choices}")`));
  assert.ok(edition.sw.match(/^const shell = \[[^\]]*\];/m)?.[0].includes(`'/${choices}'`), 'choices still work offline');
  const inline=html.match(/<script data-reads="[^"]+">([^<]*)<\/script>/)?.[1];
  assert.equal(inline,edition.tripReader.code);
  const total=page.bytes+brotliCompressSync(inline,{params:{[constants.BROTLI_PARAM_QUALITY]:5}}).length;
  t.diagnostic('Explicit Trip JS '+total+' B');
  assert.ok(total<=61000,'Explicit Trip JavaScript: '+total);
  const chart=await size([file('map')]);
  for(const name of ['app','day','views','places','connect'])assert.ok(trip.entries.includes(file(name)),name);
  for(const name of ['spanish','picker','coast','coast-map','coast-dive','paddle','coast-names','sharing'])assert.ok(!trip.entries.includes(file(name)),name);
  for(const name of ['map','spots','depth']){
    assert.ok(chart.entries.includes(file(name)),name);
    assert.ok(!trip.entries.includes(file(name)),name);
    assert.ok(!linked.entries.includes(file(name)),name);
  }
  t.diagnostic('Trip JS '+trip.bytes+' B, chart JS '+chart.bytes+' B');
  assert.ok(trip.bytes<=61000,'Trip JavaScript: '+trip.bytes);
  assert.ok(chart.bytes<=38250,'Chart JavaScript: '+chart.bytes);

  // Opening the planner after the chart downloads only the additional modules.
  // Match the preview's Brotli level for static scripts and count each URL once.
  const packed=async name=>brotliCompressSync(await readFile(join(root,name)),
    {params:{[constants.BROTLI_PARAM_QUALITY]:10}}).length;
  const boat=await size([file('itinerary')]);
  const extra=boat.entries.filter(name=>!chart.entries.includes(name));
  for(const id of ['itinerary','plotter','transit','planned-stops'])assert.ok(extra.includes(file(id)),id);
  for(const id of ['chart-frame','chart-frame-north','chart-frame-central']){
    const coast=file(id);
    assert.ok(!extra.includes(coast),'Only load the requested coast');
    assert.ok(await packed(coast)<=49500,'Coast JavaScript: '+coast);
  }
  const planner=(await Promise.all(extra.map(packed))).reduce((a,b)=>a+b,0);
  t.diagnostic('Additional boat planner JS '+planner+' B');
  assert.ok(planner<=30500,'Additional boat planner JavaScript: '+planner);
});

// A cut to save bytes can take a helper that only the entry uses. The entry takes its helpers when it runs,
// so the bundler above finds nothing missing, and the page fails only when a guest sets an alert.
test('the planner modules still have every helper that the entry takes from them', async () => {
  const taken=(await printed()).match(/const \[([^\]]+)\] = await planner;/)[1].match(/\{[^}]+\}/g);
  for(const [i,id] of ['connect','views','day'].entries()){
    const names=taken[i].match(/\w+/g), module=await load(id);
    assert.ok(names.length>3,id);
    assert.deepEqual(names.filter(name=>module[name]===undefined),[],id);
  }
});

test('without the guest mark, Save trip and the trip link keep their own sheets and need no share menu', async t => {
  const {panel}=await load('views'), {windowStart}=await load('day');
  t.after(()=>{delete globalThis.location;});
  globalThis.location=new URL('https://example.test'+scope);
  const card={id:'reef-fish',name:'Reef fish'}, day='2026-12-18', start=windowStart(day,10);
  // No sharing module here: a call into it would throw.
  const ctx={place:{id:'morro-bay',name:'Morro Bay'},guide:{species:[card]},mode:'Boat',day,slot:10,target:card.id,view:'trip',heat:true,now:start-3600,r:{start,card},pin:null};
  const save=String(panel('saveTrip',ctx)), link=String(panel('tripLink',ctx));
  assert.match(save,/<h2 id="sheet-title">Save trip<\/h2>/);
  for(const action of ['pinTrip','tripLink','syncTrip'])assert.ok(save.includes('data-do="'+action+'"'),action);
  assert.doesNotMatch(save,/sharePlan|share-status/);
  assert.match(link,/<h2 id="sheet-title">Trip link<\/h2>/);
  assert.match(link,/place=morro-bay&(?:amp;)?lang=en#seeDay:trip:Boat:2026-12-18:10:reef-fish<\/textarea>/);
  const pin={place:'morro-bay',name:'Morro Bay',start,slot:10,mode:'Boat',target:card.id,day};
  assert.match(String(panel('saveTrip',{...ctx,pin})),/data-do="forgetPin"/);
});

test('a lettered pin says which spot it is, where it is and its score', async () => {
  const {pinButtons} = await load('spots');
  const pin = cell => String(pinButtons([{name: 'Rock · 5.9 mi northwest', cell}]));
  assert.match(pin({letter: 'A', score: 6}), /aria-label="Spot A, Rock · 5\.9 mi northwest, Fishing 6 out of 10"><b>A<\/b>/);
  assert.match(pin({letter: 'S'}), /aria-label="Spot S, Rock · 5\.9 mi northwest"><b>S<\/b>/);
});

test('Shore access keeps public parking separate from habitat and withholds the closed Ventura pier', async () => {
  assert.ok(file('shore') && file('shore-lines'));
  const {access, segments, shoreView} = await load('shore');
  const {sand, rocks} = await load('shore-lines');
  const {project} = await load('map');
  const {ports} = await data('places'), guide = await data('guide');
  assert.deepEqual([sand.length, rocks.length], [988, 1416]);
  assert.equal(ports.length, 18);
  for (const place of ports) {
    const {frame} = JSON.parse(await read(new URL('client'+scope+'maps/'+place.region+'.json', kit)));
    const ctx = {place, guide, mode:'Shore', day:'2026-12-18', slot:7, target:'surfperch', now:1797494400,
      r:{start:1797606000, card:{name:'Surfperch'}, style:{grid:{name:'Morro Rock'}, feet:2, period:10}}};
    const choices = access(ctx, 'surf', frame, project, () => false);
    assert.ok(choices.some(p => p.beach && !p.outside), place.id);
    assert.ok(choices.every(p => p.parking && p.url.startsWith('https://') && p.score === undefined));
    assert.ok(access(ctx,'surf',frame,project,()=>true).every(p => !p.match));
    if (place.id === 'ventura') assert.ok(!choices.some(p => p.letter === 'P'));
    if (place.id === 'oceanside') assert.match(String(shoreView(ctx, choices, 'list').content), /Tamarack lot closed/);
    if (place.id === 'morro-bay') assert.ok(segments(sand,frame).length > 1);
  }
});

test('Spearfishing looks up the beach and compares only in-limit contour samples in water',async()=>{
  const {entryName,beaches}=await load('beaches');
  const {approach,exposure,clarity,screenDive}=await load('dive');
  assert.equal(Object.keys(beaches).length,18);
  assert.equal(entryName('port-san-luis','Spearfishing','pismo'),'Pismo Beach');
  assert.equal(entryName('port-san-luis','Shore','pismo beach pier'),'Pismo Beach Pier');
  assert.equal(entryName('port-san-luis','Boat','pismo'),undefined);
  assert.equal(entryName('ventura','Shore','pier'),undefined);
  const frame=[84541,206150,2039,1608],point={x:600,y:500};
  const lines=[{metres:20*.3048,points:[601,501,601,501.35],west:601,east:601,north:501,south:501.35}];
  const args={lines,point,frame,max:20,yards:100,key:'rock',water:()=>true,blocked:()=>false,
    habitat:{exclusions:{rings:[]},rock:[600,500,1,2],soft:[]}};
  const reading=approach(args);
  assert.ok(reading.match && reading.feet===20 && reading.yards<=100);
  for(const changed of [{max:15},{yards:10},{water:()=>false},{blocked:()=>true},{habitat:null},{lines:[]}]){
    assert.equal(approach({...args,...changed}),undefined);
  }
  assert.equal(exposure(point,frame,[270,270,270],x=>x>590),'land');
  assert.equal(exposure(point,frame,[270,null,270],()=>true),null);
  assert.equal(clarity({visibility:9999}),null);
  assert.match(clarity({lead:{rain:3,hours:8}}),/runoff/i);
  const r={start:100,checked:true,recent:true,warnings:[{name:'Small Craft Advisory'}]};
  assert.match(screenDive({r,now:10,target:'reef-fish',diveLimit:20},{}),/no dive recommendation/);
});

test('the coastal rock overview extends the map without modifying any survey cells', async () => {
  const {estimates}=await load('seabed');
  const bands=Object.assign({},...await Promise.all(['north','central','south'].map(async id=>(await load('estimated-'+id)).bands)));
  const {areas}=await data('places');
  assert.equal(areas.length,21);
  for(const {region:id} of areas){
    const json=async name=>JSON.parse(await read(new URL('client'+scope+'maps/'+id+name+'.json',kit)));
    const {frame}=await json(''), original=await json('.habitat');
    const result=estimates(frame,bands,original);
    assert.ok(result.length>0,id);
    assert.deepEqual(original,await json('.habitat'));
    assert.deepEqual(estimates(frame,bands,{...original,exclusions:null}),[]);
    if(id==='morro-bay')assert.equal(result.length/4,1153);
    if(id==='fort-bragg-point-arena')assert.ok(!original.rock.length && result.length/4>1500);
  }
  const shape=[3,1,20,10], span={0:'BEC'}, empty={exclusions:{rings:[]},rock:[],soft:[]};
  assert.deepEqual(estimates(shape,span,empty),[1,1,1,1,3,1,1,1]);
  for(const key of ['rock','soft'])assert.deepEqual(estimates(shape,span,{...empty,[key]:[0,0,1,1]}),[3,1,1,1]);
});

test('a Pismo Beach Pier method comparison keeps the outing and names a supported target',async()=>{
  const {readTrip,methodChoices}=await load('coast');
  const {tripCatalog}=await load('places');
  const {windowStart}=await load('day');
  const places=await data('places');
  places.targets=tripCatalog(places.targets,true);
  const day='2026-12-21',now=windowStart(day,7);
  const menu=readTrip('#coast:p62:choose:Shore:'+day+':13:surfperch',now);
  assert.ok(menu?.choosing);
  const choices=methodChoices(places,menu);
  assert.equal(choices.find(c=>c.key==='Shore').href,'#coast:p62:Shore:'+day+':13:surfperch');
  const boat=choices.find(c=>c.key==='Boat');
  assert.equal(boat.card.id,'reef-fish');
  assert.equal(boat.href,'#coast:p62:Boat:'+day+':13:reef-fish');
  const both=readTrip('#coast:avalon:choose:Charter:'+day+':10:yellowtail',now);
  assert.equal(methodChoices(places,both).find(c=>c.key==='Boat').href,'#coast:avalon:Boat:'+day+':10:yellowtail');
  assert.equal(readTrip('#coast:p62',now).mode,undefined);
});

test('Pismo Pier uses its own shore waves and opens the same trip at Port San Luis',async()=>{
  const {readTrip,forecast,serviceTrip}=await load('coast');
  const {coastalPoint,nearHour}=await load('conditions');
  const {tripCatalog}=await load('places');
  const {windowStart}=await load('day');
  const places=await data('places'),day='2026-12-13',start=windowStart(day,7),now=start-3600;
  places.targets=tripCatalog((await data('guide')).species,true);
  const trip=readTrip('#coast:p62:Shore:'+day+':7',now);
  const result=forecast(places,trip,null,now,false);
  const port=scope+'?place=port-san-luis&view=port#seeDay:port:Shore:'+day+':7';
  assert.equal(serviceTrip(trip,result),port+':halibut');
  assert.equal(serviceTrip(trip,{...result,service:{...result.service,group:'unknown'}}),port);
  assert.equal(serviceTrip({...trip,mode:'Kayak'},result),'','the old port route would open Boat');
  const iso=t=>new Date(t*1000).toISOString();
  const issuedAt=iso(now-18*3600),fetchedAt=iso(now-12*3600);
  const hours=[0,3].map(i=>({at:iso(start+i*3600),waveFt:i?4:2,periodS:i?10:12,qualityFlag:1,secondaryFlag:0}));
  const row={id:'SL097',sourceId:'cdip-SL097',name:'Pismo Beach Pier',lat:35.13593,lon:-120.6609,issuedAt,fetchedAt,hours};
  const feed={region_id:'morro-bay',source_id:'cdip-mop',schema_version:1,generated_at:fetchedAt,nearshore:[row],
    sources:[{id:row.sourceId,issuedAt,kind:'forecast',outcome:'ok'}]};
  const grid=coastalPoint(feed,result.place,now);
  assert.deepEqual(nearHour(grid,start,now),{feet:4,period:12,from:null});
  assert.equal(nearHour(grid,start,now+1),undefined);
  assert.equal(coastalPoint(feed,result.service,now),undefined,'the service harbor has a separate station');
  hours[1].secondaryFlag=1;
  assert.equal(nearHour(coastalPoint(feed,result.place,now),start,now),undefined);
});

test('coastal dive comparisons use the guest chart and restrictions without promising entry',async()=>{
  assert.ok(file('coast-dive'),'optional guest depth comparison');
  const {diveCharts,compareDepths,waveExposure}=await load('coast-dive');
  const {lookup}=await load('coast-names');
  const {readTrip,nearby}=await load('coast');
  const {chart,pinAt,project}=await load('coast-map');
  const {paddlePlan}=await load('paddle');
  const {windowStart}=await load('day');
  const places=await data('places'),start=windowStart('2026-12-20',10);
  const json=async path=>{
    assert.ok(path.startsWith(scope+'maps/') || path.startsWith(scope+'depth/'),path);
    return JSON.parse(await read(new URL('client'+path,kit)));
  };
  for(const [id,depth,yards] of [['g256043',20,449],['g1654970',10,122],['g252243',10,56]]){
    const link='#coast:'+id+':Spearfishing:2026-12-20:10:reef-fish';
    const trip=readTrip(link,start-60),p=trip.spot;
    assert.equal(p.id,id);
    assert.equal(readTrip(link+':'+depth,start-60),undefined);
    const survey=await diveCharts(p.region,json);
    const picks=(limit,reach=500)=>compareDepths(survey,p,limit,reach,trip.target);
    const [self,...nearby]=picks(depth);
    assert.deepEqual([self.spot.id,self.reading.feet,self.reading.yards],[id,depth,yards]);
    assert.ok(self.source.credit && nearby.every(q=>!q.spot.caution && q.spot.region===p.region &&
      q.spot.island===p.island && q.reading.feet<=depth && q.reading.yards<=500));
    assert.ok(!picks(5).some(q=>q.spot.id===id));
    assert.equal(picks(depth,100).some(q=>q.spot.id===id),yards<=100);
    if(id==='g256043'){
      assert.deepEqual(nearby.map(q=>q.spot.id),['g256031','g242056']);
      assert.equal(nearby[0].spot.access,'');
      assert.equal(nearby[1].spot.access,'CCC 1061');
      assert.equal(lookup('g254125').caution,'zone','protected water near the listed approach');
      const area=places.areas.find(a=>a.region===p.region);
      const waveFrom=[0,3600,7200].map(t=>[start+t,180]);
      const state={start,recent:true,metrics:{wave:1},point:{waveFrom,seaKm:{[area.id]:2}}};
      const exposed=()=>waveExposure(survey.map,self,{area,place:area,state},start-60,false);
      assert.equal(exposed(),'open');
      waveFrom.splice(1,1);
      assert.equal(exposed(),null);
    }
  }
  for(const id of ['g224133','g253313','g1872393','g1703090','p71','g248967','g1702709','p16','g238389']){
    const p=lookup(id),survey=await diveCharts(p.region,json);
    assert.deepEqual(compareDepths(survey,p,50,500,'halibut'),[]);
  }
  const day=nearby(lookup('g1703075'),'Shore','halibut');
  assert.equal(day[0].id,'p15','the pier beside Cayucos Beach has its own listed approach');
  assert.ok(!day.some(s=>s.id==='p71'));
  const p=lookup('p71'),m=await chart(p.region,json);
  const pin=pinAt(m,...project(p.xy,m.frame).map(Math.round));
  assert.equal(pin.caution,'hearst');
  assert.ok(!paddlePlan(pin,10,'k1.own.2.15.NW').site);
  const region=lookup('g252243').region;
  const missing=async path=>path.endsWith('.habitat.json')?{...await json(path),exclusions:{rings:[]}}:json(path);
  await assert.rejects(diveCharts(region,missing),/restrictions/);
});

test('a guest kayak link keeps its launch and returns with wind and visibility even beside a gap',async()=>{
  assert.ok(file('paddle'),'the kayak planner is packaged as an optional module');
  const {paddlePlan,span,unlisted,waterOptions}=await load('paddle');
  const {lookup}=await load('coast-names');
  const {readTrip}=await load('coast');
  const {windowStart}=await load('day');
  const places=await data('places'),now=windowStart('2026-12-12',7);
  const url='#coast:two-harbors:Kayak:2026-12-13:10:reef-fish:';
  const setup='k1.two-harbors.1.16.NE',plan=readTrip(url+setup,now);
  assert.equal(paddlePlan(plan.spot,plan.slot,plan.setup).code,setup);
  assert.ok(!readTrip(url+setup+'.6',now),'local surf observations stay out of links');
  assert.ok(!readTrip(url.replace('Kayak','Boat')+setup,now));
  const held=paddlePlan(lookup('p13'),10,setup);
  assert.ok(held.choices.some(p=>p.id==='two-harbors'));
  assert.equal(held.site,null,'a protected pier must not silently move the launch');
  assert.equal(waterOptions(held).length,0);

  const spot=lookup('olde-port-beach'),trip={mode:'Kayak',spot,day:'2026-12-13',slot:10};
  const pick=paddlePlan(spot,10),start=windowStart(trip.day,10),back=start+4*3600;
  const hours=[0,2,3,4].map(i=>[start+i*3600,9,12,i===4?0:180,2,10,1,12,i===4?1200:8000]);
  const pack={id:'morro-bay',points:{avila:{windAt:now,seaAt:now,hours}},saved:now,zones:[]};
  const read=offline=>span(places,pick,trip,pack,now,offline);
  const r=read(false);
  assert.ok(!r.usable && !r.wind.complete);
  assert.equal(r.wind.out?.at,back);
  assert.equal(r.visibility,null);
  assert.equal(r.partialLow?.km,1.2);
  assert.equal(r.partialLow?.at,back);
  assert.ok(!read(true).wind.outward && !read(true).partialLow);
  hours.splice(1,0,[start+3600,10,12,180,2,10,1,12,8000]);
  const full=read(false);
  assert.ok(full.usable && full.wind.complete);
  assert.equal(full.visibility,1.2);
  assert.equal(full.wind.out?.at,back);

  // The map says which places it held back and which lies just past the limit.
  // After a full list of three the rest were never screened, so it says nothing of them.
  const near=waterOptions(pick),none=unlisted(pick,near,[]);
  assert.ok(near.length>3);
  assert.deepEqual(none.withheld.map(p=>p.id).sort(),near.map(p=>p.id).sort());
  assert.ok(none.outside.miles>pick.range);
  const listed=unlisted(pick,near,near.slice(1,4));
  assert.deepEqual(listed.withheld,[near[0]]);
  assert.equal(listed.outside,undefined);
});

test('the regional forecast on a kayak pin includes the return block and no later hours',async()=>{
  const {readTrip,forecast}=await load('coast');
  const {resolvePin}=await load('coast-map');
  const {paddlePlan,span}=await load('paddle');
  const {windowStart}=await load('day');
  const places=await data('places'),day='2026-12-13',now=windowStart(day,7);
  const pin=await resolvePin('pin-morro-bay-86291-207353',places,async path=>JSON.parse(await read(new URL('client'+path,kit))));
  const at=h=>windowStart(day,h);
  const hours=Array.from({length:11},(_,i)=>[at(10+i),7+i,12+i,180,2,10,1,12,8000]);
  const pack={id:pin.region,saved:now,points:{avila:{windAt:now,seaAt:now,hours}},
    zones:places.areas.find(a=>a.region===pin.region).zones.map(zone=>({zone,checked:now,events:[
      {name:'Gale Watch',from:at(19)+60,until:at(21),expires:at(21)}
    ]}))};
  for(const back of [11,16,19]){
    const trip=readTrip('#coast:'+pin.id+':Kayak:'+day+':10:halibut:k1.own.1.'+back+'.S',now,pin);
    const launch=span(places,paddlePlan(pin,10,trip.setup),trip,pack,now,false);
    const {state}=forecast(places,trip,pack,now,false);
    assert.equal(state.metrics.wind,back-3);
    assert.deepEqual(state.rows,launch.r.rows);
    assert.equal(state.warnings.some(w=>w.name==='Gale Watch'),back===19);
    assert.equal(state.comfortScore,back===19?1:null);
    const broken=structuredClone(pack);
    broken.points.avila.hours=hours.filter(h=>h[0]!==at(back));
    const partial=forecast(places,trip,broken,now,false).state;
    assert.equal(partial.metrics,null);
    assert.deepEqual(partial.warnings,state.warnings);
  }
});

test('the guest picker only links a public HTML guide and sends no trip or account context',async()=>{
  const {outputFiles}=await build({absWorkingDir:root,write:false,bundle:true,format:'cjs',entryPoints:[file('picker')]});
  const module={exports:{}},requests=[];
  let reply;
  runInNewContext(outputFiles[0].text,{module,history:{},clearTimeout,removeEventListener(){},AbortSignal,
    fetch:async(path,options)=>{requests.push([path,options]);return reply();}});
  const {returnToList}=module.exports;
  returnToList({},{querySelector:()=>null});
  assert.equal(requests.length,0,'no check on other screens');
  for (const [status,type,attached,shown] of [[404,'text/html',true,false],[200,'text/plain',true,false],
    [0,'offline',true,false],[200,'text/html',false,false],[200,'text/html;charset=utf-8',true,true]]) {
    const guide={isConnected:attached,hidden:true};
    reply=()=>{if(!status)throw Error('unavailable');return new Response(null,{status,headers:{'content-type':type}});};
    returnToList({search:'example trip'},{querySelector:q=>q==='[data-place-guide]'?guide:null});
    await new Promise(resolve=>setImmediate(resolve));
    const [path,options]=requests.pop();
    assert.equal(path,'/places');
    assert.equal(options.method,'HEAD');
    assert.equal(options.credentials,'omit');
    assert.equal(options.referrerPolicy,'no-referrer');
    assert.equal(options.redirect,'error');
    assert.equal(options.cache,'no-store');
    assert.equal(guide.href,shown?'/places':undefined);
    assert.equal(guide.hidden,!shown);
  }
});

test('the first action opens the pin map and only a chosen style skips the question',async()=>{
  // The ordinary Node import has no guest document at module load time.
  // Bundle the picker with its own UI instance so the Spanish catalog applies to it.
  const {outputFiles}=await build({absWorkingDir:root,write:false,bundle:true,format:'cjs',
    stdin:{resolveDir:root,contents:`export * from './${file('picker')}';export {useSpanish} from './${file('ui')}';`}});
  const module={exports:{}};
  runInNewContext(outputFiles[0].text,{module,document:{documentElement:{hasAttribute:k=>k==='data-guest-only'}}});
  const {welcome,pickMode,useSpanish}=module.exports;
  const ctx={places:edition.directory,search:'',list:'ports',coast:'Central',mode:'Boat'};
  const first=String(welcome(ctx,true));
  assert.match(first,/hidden data-place-guide>2027 fishing calendar and access/);
  assert.doesNotMatch(first,/href="\/places"/);
  assert.match(first,/data-pick-coast href="#coast:map:morro-bay".*Drop a pin.*id="search"/s);
  // A new guest learns what this is and that it is free before choosing, with Drop a pin still first.
  assert.match(first,/Drop a pin.*<p class="intro">Free wind, wave, tide and fishing forecasts for the California coast\. No account needed\.<\/p>.*id="search"/s);
  assert.doesNotMatch(String(welcome({...ctx,planTarget:{id:'halibut',name:'California halibut',region_groups:['South']}},true)),/class="intro"/);
  // A Spanish guest reads the same introduction in Spanish, after Marcar en el mapa.
  useSpanish(await load('spanish'));
  try{
    const es=String(welcome(ctx,true));
    assert.match(es,/Calendario y accesos de 2027 \(en inglés\)/);
    assert.match(es,/Marcar en el mapa.*<p class="intro">Pronósticos gratuitos de viento, olas, mareas y pesca para la costa de California\. Sin necesidad de cuenta\.<\/p>.*id="search"/s);
    assert.doesNotMatch(es,/Free wind/);
  }finally{useSpanish(undefined);}
  let href;
  const anchor={setAttribute:(key,value)=>{if(key==='href')href=value;}};
  const picker={querySelector:s=>s==='[data-pick-coast]'?anchor:null,querySelectorAll:()=>[]};
  for(const mode of ['Boat','Shore','Spearfishing','Charter']){
    ctx.mode=mode;
    pickMode(ctx,picker);
    assert.equal(href,'#coast:map:morro-bay::'+mode);
    assert.ok(String(welcome({...ctx,coast:'South'})).includes('#coast:map:san-diego::'+mode));
  }
  assert.match(String(welcome(ctx,true)),/data-pick-coast href="#coast:map:morro-bay"/);
});

test('a cold coastal search only offers a port that can keep the leading position',async()=>{
  const {outputFiles}=await build({absWorkingDir:root,entryPoints:[file('picker')],write:false,bundle:true,format:'cjs'});
  const module={exports:{}};
  runInNewContext(outputFiles[0].text,{module,document:{documentElement:{hasAttribute:k=>k==='data-guest-only'}}});
  const show=search=>String(module.exports.directory({places:edition.directory,search,list:'ports',coast:'Central',mode:'Boat'}));
  const exact=show('Santa Barbara');
  assert.match(exact,/Ports and regions · 1.*coast-results.*data-do="choose:santa-barbara".*Looking along the coast/s);
  assert.deepEqual([...exact.matchAll(/data-do="choose:([^"\s]+)"/g)].map(m=>m[1]),['santa-barbara']);
  assert.match(show('Santa Bar'),/Ports and regions · 0.*Looking along the coast/s);
  assert.doesNotMatch(show('Santa Bar'),/data-do="choose:|href="#coast:/);
});

// J323: a style chosen at the home address was lost at a town, and All places then planned a boat trip.
test('a place opens in the chosen style, and only one known style in the address of the list counts',async()=>{
  const {outputFiles}=await build({absWorkingDir:root,entryPoints:[file('picker')],write:false,bundle:true,format:'cjs'});
  const page={module:{exports:{}},URL,location:{href:''},history:{state:null,replaceState(state,title,url){page.location.href=String(url);}},
    document:{documentElement:{hasAttribute:k=>k==='data-guest-only'}}};
  runInNewContext(outputFiles[0].text,page);
  const {welcome,pickMode,placesLink}=page.module.exports,base='https://sc.test'+scope,list=base+'?view=places';
  const picker={querySelector:()=>null,querySelectorAll:()=>[]};
  const open=(address,more)=>{
    page.location.href=address;
    const ctx={places:edition.directory,search:'',list:'ports',coast:'South',mode:'Boat',...more},set=[];
    const text=String(welcome(ctx,true,mode=>{set.push(mode);ctx.mode=mode;}));
    return {ctx,set,avalon:text.match(/href="(#coast:avalon[^"]*)"/)?.[1],pressed:[...text.matchAll(/data-do="setMode:(\w+)" aria-pressed="true"/g)].map(m=>m[1])};
  };
  for(const mode of ['Shore','Spearfishing','Boat','Charter']){
    assert.equal(placesLink(mode),scope+'?view=places&style='+mode);
    const {ctx,...shown}=open('https://sc.test'+placesLink(mode));
    assert.deepEqual(shown,{set:[mode],avalon:'#coast:avalon:'+mode,pressed:[mode]});
    // The next choice replaces it. No other part of the address changes.
    pickMode(Object.assign(ctx,{mode:'Charter'}),picker);
    assert.equal(page.location.href,list+'&style=Charter');
  }
  // Kayak has no place in the list. It is left out, not sent as another style.
  for(const mode of ['Kayak','Pier','constructor','',undefined])assert.equal(placesLink(mode),scope+'?view=places');
  const plain={set:[],avalon:'#coast:avalon',pressed:['Boat']};
  for(const query of ['','&style=','&style=Kayak','&style=Pier','&style=shore','&style=constructor','&style=Shore%0A','&style=Shore&style=Shore','&mode=Shore']){
    const {ctx,...shown}=open(list+query);
    assert.deepEqual(shown,plain,query);
  }
  // The home address, an address without the list and a species guide keep their own ways.
  for(const address of ['https://sc.test/',base,base+'?style=Shore']){
    const {ctx,...shown}=open(address);
    assert.deepEqual(shown,plain,address);
    pickMode(Object.assign(ctx,{mode:'Shore'}),picker);
    assert.equal(page.location.href,address);
  }
  const planTarget={id:'halibut',name:'California halibut',region_groups:['South']};
  assert.deepEqual(open(list+'&style=Shore#target=halibut',{planTarget}).set,[]);
  // Back from a port: its trip has the later style, and hands over its own departure.
  const back=open(list+'&style=Shore',{place:edition.directory.ports[0],mode:'Charter'});
  assert.deepEqual([back.set,back.avalon,back.pressed],[[],'#coast:avalon',['Charter']]);
  assert.equal(page.location.href,list+'&style=Charter');
  // J326: it has the words and coast of its own entry, and that trip's style. A list with none starts empty.
  page.history.state={list:{id:1,search:'Dana Point',coast:'North',list:'ports',mode:'Shore'}};
  const again=open(list+'&style=Shore',{place:edition.directory.ports[0],mode:'Charter'});
  assert.deepEqual([again.ctx.search,again.ctx.coast,again.ctx.mode,again.set],['Dana Point','North','Charter',[]]);
  page.history.state=null;
  assert.equal(open(list,{search:'Dana Point'}).ctx.search,'');
});

// J240: Back loads the home address again. Safari refuses more than 100 changes to an entry in a short time.
test('the home entry keeps the last words typed in few writes, and a tap keeps its own place at once',async()=>{
  const {outputFiles}=await build({absWorkingDir:root,entryPoints:[file('picker')],write:false,bundle:true,format:'cjs'});
  let now=1e12,timer,writes=0,refuse=false;
  const times=[];
  const history={state:{initialPlace:''},replaceState(state,title,address){
    if(refuse)throw Error('Too many');
    assert.equal(address,undefined,'the words never reach the address');
    writes++;times.push(now);this.state=JSON.parse(JSON.stringify(state));
  }};
  const module={exports:{}},on=new Map(),location=new URL('https://sc.test/');
  runInNewContext(outputFiles[0].text,{module,history,URL,location,scrollY:54,Date:{now:()=>now},
    addEventListener:(name,run)=>on.set(name,run),removeEventListener:(name,run)=>{if(on.get(name)===run)on.delete(name);},
    setTimeout:(run,wait)=>{timer={run,at:now+wait};return 1;},clearTimeout:()=>{timer=undefined;},
    document:{documentElement:{hasAttribute:k=>k==='data-guest-only'}}});
  const {keepWords,keepList}=module.exports;
  const ctx={search:'',coast:'South',list:'ports',mode:'Boat'};
  const pass=ms=>{now+=ms;if(timer && now>=timer.at){const {run}=timer;timer=undefined;run();}};
  for(let n=1;n<=200;n++){ctx.search='s'.repeat(n);keepWords(ctx);pass(50);}
  assert.ok(writes<=21,writes+' writes in ten seconds');
  pass(500);
  const {id}=history.state.list;
  assert.equal(typeof id,'number');
  assert.deepEqual(history.state,{initialPlace:'',list:{id,search:'s'.repeat(200),coast:'South',list:'ports',mode:'',down:54}});
  // A letter still waiting cannot replace the row that opened the trip.
  const row={getAttribute:name=>name==='href'?'#coast:p75':null,matches:()=>false};
  ctx.search='Santa Cruz pie';keepWords(ctx);
  ctx.search='Santa Cruz pier';keepWords(ctx);
  keepList(ctx,{closest:()=>row});
  pass(500);
  assert.equal(history.state.list.search,'Santa Cruz pier');
  assert.equal(history.state.list.used,'#coast:p75');
  // A page that goes away writes the letter still waiting, and listens for that only while one waits.
  assert.equal(on.size,0);
  // J326: the first letters and a cleared field are kept at once, so nothing waits yet.
  const type=(text,wait)=>{for(let n=1;n<=text.length;n++){ctx.search=text.slice(0,n);keepWords(ctx);pass(wait);}};
  pass(60000);
  ctx.search='Avila';keepWords(ctx);
  ctx.search='';keepWords(ctx);
  assert.equal(history.state.list.search,'');
  assert.equal(on.size,0);
  type('Santa Cruz fishing pier',15);
  assert.notEqual(history.state.list.search,ctx.search);
  assert.deepEqual([...on.keys()],['beforeunload','pagehide']);
  for(const leave of on.values())leave();
  assert.equal(history.state.list.search,'Santa Cruz fishing pier');
  // It may stay after all, for a download. The next letter is kept as before.
  ctx.search='Avila Pier';
  pass(500);
  assert.equal(history.state.list.search,'Avila Pier');
  assert.equal(on.size,0);
  // A species guide opens a trip in the same page. A letter still waiting then belongs to the list that was left.
  ctx.planTarget={id:'lingcod'};
  ctx.search='Capitol';keepWords(ctx);pass(100);
  ctx.search='Capitola';keepWords(ctx);
  ctx.planTarget=undefined;
  history.state=null;
  pass(500);
  assert.equal(history.state,null);
  ctx.search='Avila';keepWords(ctx);pass(100);
  ctx.search='Avila Pier';keepWords(ctx);pass(500);
  assert.equal(history.state.list.search,'Avila Pier');
  // A trip, a plain entry or another list gets no waiting letter, from the timer or on leaving. Back is in guest-pier-search.spec.ts.
  ctx.planTarget={id:'lingcod'};
  const first=history.state;
  for(const other of [null,{initialPlace:''},{fromCard:true},{list:{id:2,search:'Monterey'}}]){
    history.state=first;
    ctx.search='Capitol';keepWords(ctx);
    ctx.search='Capitola';keepWords(ctx);
    history.state=other;
    const before=JSON.stringify(other);
    for(const leave of on.values())leave();
    pass(500);
    assert.equal(JSON.stringify(history.state),before);
    assert.equal(on.size,0);
  }
  // A guide list keeps to one letter each half second, however fast the typing.
  history.state=first;pass(60000);
  const steady=writes;
  type('Avila '.repeat(23),15);
  assert.ok(writes-steady<10,writes-steady+' writes in a guide list');
  pass(500);
  assert.equal(history.state.list.search,ctx.search);
  assert.equal(history.state.list.id,first.list.id);
  ctx.planTarget=undefined;
  // J326: All places keeps its words too. A trip, a coastal page and another list never get them.
  const list=scope+'?view=places&style=Shore',write=address=>{
    location.href='https://sc.test'+address;history.state=null;
    ctx.search='Dana Point';keepWords(ctx);keepList(ctx,{closest:()=>row});pass(500);
    return history.state?.list.search;
  };
  assert.equal(write(list),'Dana Point');
  for(const address of [scope+'?place=dana-point#seeDay:trip:Boat:2026-12-23:10:reef-fish',scope+'?place=dana-point&view=map',scope+'#coast:p75',list+'#coast:p75',scope+'ports/dana-point'])
    assert.equal(write(address),undefined,address);
  write(list);
  ctx.search='Dana Point Harbor';keepWords(ctx);
  history.state={list:{id:2,search:'Capitola'}};
  pass(500);
  assert.equal(history.state.list.search,'Capitola');
  // Safari drops a change made while the page leaves. Each letter of a name, a deletion and the next name is kept at once.
  pass(60000);write(list);
  for(const text of ['Pillar Point Harbor Fishing Pier','Santa Cruz']){
    for(let n=1;n<=text.length;n++){ctx.search=text.slice(0,n);keepWords(ctx);assert.equal(history.state.list.search,ctx.search);pass(15);}
    ctx.search='';keepWords(ctx);
    assert.equal(history.state.list.search,'');
  }
  // The longest name fits in All places. Longer typing, and more than 17 letters at the home address, waits for a pause
  // or for the page to leave, and goes to no other list.
  const {names}=await load('coast-names'),longest=Math.max(...names.map(([,name])=>name.length)),busy='Dana Point Harbor Pier '.repeat(3)+'Pier';
  assert.ok(longest>32 && longest<=44,longest+' letters');
  for(const [address,most] of [[list,44],['/',17]])for(const leave of [()=>pass(500),()=>{for(const run of on.values())run();}]){
    pass(60000);write(address);type(busy,15);
    assert.equal(history.state.list.search,busy.slice(0,most));
    assert.deepEqual([...on.keys()],['beforeunload','pagehide']);
    const own=history.state;
    history.state={list:{id:3,search:'Capitola'}};leave();
    assert.equal(history.state.list.search,'Capitola');
    history.state=own;ctx.search+='s';keepWords(ctx);leave();
    assert.equal(history.state.list.search,busy+'s');
    assert.equal(history.state.list.id,own.list.id,'the entry keeps its number');
    // On leaving, the timer may write the same words once more. Then nothing is left that writes or listens.
    pass(500);
    const before=writes;pass(5000);assert.equal(writes,before);
    assert.equal(on.size,0);
  }
  // At any pace, also with many short searches or pauses, it stays well under Safari's limit.
  for(const address of [list,'/'])for(const wait of [15,50,85,150,300,501,700])for(const text of ['ab','abcd','Santa Cruz','s'.repeat(80)])for(const pause of [0,501]){
    write(address);pass(60000);times.length=0;
    for(const start=now;now-start<60000;pass(pause))type(text,wait);
    assert.ok(times.every((t,i)=>!(times[i+82]-t<30000)),[address,text,wait,pause].join());
  }
  refuse=true;
  assert.doesNotThrow(()=>keepList(ctx,{closest:()=>null}));
});

test('move a kayak pin without coastal observations or a silent change of launch',async()=>{
  const {pinLink,readTrip,readPinMap}=await load('coast');
  const {resolvePin}=await load('coast-map');
  const {paddlePlan}=await load('paddle');
  const {windowStart}=await load('day');
  const now=windowStart('2026-12-12',10);
  const original=':Kayak:2026-12-13:13:halibut:k1.two-harbors.3.19.NE';
  const trip=readTrip('#coast:two-harbors'+original,now);
  const map=pinLink({...trip,observed:3,limit:20});
  assert.equal(map,'#coast:map:outer-islands-borderland:two-harbors'+original);
  const {tail}=readPinMap(map);
  assert.equal(tail,original);
  assert.equal(readPinMap(map+':observed'),undefined);
  assert.equal(readPinMap(map.replace('Kayak','Shore')),undefined);
  assert.equal(readPinMap('#coast:map:morro-bay:g1656455').tail,'');
  const pin=await resolvePin('pin-morro-bay-86291-207353',await data('places'),
    async path=>JSON.parse(await read(new URL('client'+path,kit))));
  const moved=readTrip('#coast:'+pin.id+tail,now,pin);
  assert.equal(moved.target,'halibut');
  assert.equal(moved.slot,13);
  const launch=paddlePlan(pin,moved.slot,moved.setup);
  assert.equal(launch.site,null);
  assert.equal(launch.range,3);
  assert.equal(launch.back,19);
  assert.ok(launch.choices.some(c=>c.id==='olde-port-beach'));
});

test('confirming a custom kayak entry keeps its heading, moving it requires a choice',async()=>{
  const {moveTail,resolvePin}=await load('coast-map');
  const {readTrip,readPinMap,pinLink}=await load('coast');
  const {paddlePlan,planner}=await load('paddle');
  const places=await data('places'),now=(await load('day')).windowStart('2026-12-12',7);
  const get=path=>read(new URL('client'+path,kit)).then(JSON.parse);
  const home=await resolvePin('pin-morro-bay-86291-207353',places,get);
  const start=readTrip('#coast:'+home.id+':Kayak:2026-12-13:10:halibut:k1.own.half.19.S',now,home);
  const {tail,origin}=readPinMap(pinLink(start));
  for(const id of ['pin-outer-islands-borderland-89569-210414','pin-morro-bay-86292-207353',home.id]){
    const pin=await resolvePin(id,places,get);
    const moved=home.region===pin.region?moveTail(tail,origin,id):moveTail(moveTail(tail),undefined,id);
    const trip=readTrip('#coast:'+id+moved,now,pin);
    const plan=paddlePlan(pin,trip.slot,trip.setup);
    assert.equal(plan.range,.5);
    assert.equal(plan.back,19);
    if(home.id===id){
      assert.equal(plan.site.id,id);
      assert.equal(plan.heading,'S');
    }else{
      assert.equal(plan.site,null);
      assert.equal(plan.heading,'auto');
      assert.equal(plan.code,'k1.choose.half.19.auto');
      assert.ok(plan.choices.some(c=>c.own));
      const result={target:trip.target};
      const html=String(planner(places,trip,null,get).render(result,now,false));
      assert.equal(result.hideScore,true);
      assert.doesNotMatch(html,/data-kayak-launch|data-range|0 mi away/);
      assert.match(html,/Use this pin as launch.*Access unconfirmed/s);
      if(pin.region===home.region)assert.match(html,/Beach ramp · Under 0.1 mi/);
      assert.ok(html.includes('#coast:'+id+':Kayak:2026-12-13:10:halibut:k1.own.half.19.auto'));
    }
  }
});

test('the destination map reopens coastal pins in all 21 regions without routing to a port',async()=>{
  assert.ok(file('coast-map'),'the map picker is an optional guest module');
  const {chart,project,pinAt,resolvePin}=await load('coast-map');
  const {lookup}=await load('coast-names');
  const {nearby,readTrip}=await load('coast');
  const places=await data('places');
  const json=async path=>{
    assert.ok(path.startsWith(scope+'maps/'),'use the same guest version for the shoreline and exclusions');
    return JSON.parse(await read(new URL('client'+path,kit)));
  };
  assert.equal(places.areas.length,21);
  for(const a of places.areas){
    const m=await chart(a.region,json);
    const xy=a.region==='outer-islands-borderland'?lookup('two-harbors').xy:a.xy;
    const pin=pinAt(m,...project(xy,m.frame).map(Math.round));
    assert.ok(pin,a.region);
    assert.deepEqual(await resolvePin(pin.id,places,json),pin);
    assert.equal(readTrip('#coast:'+pin.id+':Shore',0,pin).spot.id,pin.id);
    assert.ok(nearby(pin,'Shore').every(p=>!p.caution && p.island===pin.island && p.miles<=24));
  }
  for(const [id,match] of [['p16',/Crystal Pier closed/],['p32',/Goleta Pier/],['p40',/Malibu Pier/],
    ['g1702709',/lower beaches closed/],['g238389',/Sacred Cove/],['g1702474',/Dec 15/]]){
    const site=lookup(id),map=await chart(site.region,json);
    const spot=pinAt(map,...project(site.xy,map.frame).map(Math.round));
    assert.ok(spot.caution && site.caution,id);
    assert.match(spot.notice.title,match);
    assert.equal(spot.notice.url,site.notice.url);
    if(site.caution==='zone')assert.ok(spot.protectedWater,id);
    assert.deepEqual(await resolvePin(spot.id,places,json),spot);
  }
  const m=await chart('morro-bay',json);
  const edge=pinAt(m,...project(lookup('g247633').xy,m.frame).map(Math.round));
  assert.ok(edge.protectedWater && edge.caution==='notice','keep overlapping warnings');
  const pier=lookup('p69'),orange=await chart(pier.region,json);
  const [x,y]=project(pier.xy,orange.frame).map(Math.round);
  assert.ok(!nearby(lookup('g1661376'),'Shore').some(p=>p.id===pier.id),'check access after storm damage');
  assert.equal(pinAt(orange,x-4,y).caution,'damage');
  assert.equal(lookup('p55').caution,'','do not transfer the beachfront closure to the harbor pier');
  assert.equal(await resolvePin('pin-unknown-81000-212345',places,()=>assert.fail('unexpected fetch')),undefined);
  await assert.rejects(chart(m.id,path=>path.endsWith('.habitat.json')?null:json(path)));
});

test('a typo finds the nearest names and an uncovered town leads to covered places',async()=>{
  const {closeNames,nearestCovered,searchCoast,coastSites}=await load('coast-names');
  const places=await data('places');
  const all=[...places.ports,...places.areas];
  const names=(query,...rest)=>closeNames(query,all,...rest).map(({p,place})=>(p || place).name);
  for(const [typo,name] of [['montery','Monterey'],['san deigo','San Diego'],['san fransisco','San Francisco'],['pismo beech','Pismo Beach']]){
    assert.equal(searchCoast(typo).length,0,typo);
    assert.equal(names(typo)[0],name);
  }
  for(const query of ['','sf','xyzzyqq','constructor'])assert.deepEqual(names(query),[],query);
  assert.ok(closeNames('montery',all,()=>false).every(o=>o.place),'a species plan offers no coastal name that its fish does not reach');
  for(const spot of coastSites.filter(p=>!p.region)){
    const near=nearestCovered(places,spot);
    assert.equal(near.length,3,spot.name);
    assert.ok(near.every(({p,port})=>port?places.ports.includes(p):p.region && p.access && !p.caution),spot.name);
  }
});

test('a pier is found by the words people add to its name, and no other word is ignored',async()=>{
  const {searchCoast}=await load('coast-names');
  const ids=query=>searchCoast(query).map(p=>p.id);
  // J233: two of these found nothing, and Santa Cruz pier put Capitola Wharf (p14) first.
  for(const query of ['Santa Cruz pier','Santa Cruz fishing pier','fishing pier santa cruz','Sánta Crúz Fishing','Santa Cruz fi','Santa Cruz fishin'])
    assert.deepEqual(ids(query),['p75','p14'],query);
  assert.deepEqual(ids('Santa Cruz Municipal Wharf'),['p75']);
  assert.equal(ids('Santa Cruz Wharf')[0],'p75');
  assert.deepEqual(ids('Capitola fishing pier'),['p14']);
  // Names that have the word stay first, in their earlier order.
  assert.equal(ids('San Diego fishing pier')[0],'p91');
  assert.ok(ids('San Diego fishing pier').includes('p78'));
  assert.deepEqual(ids('Los Angeles fishing pier').slice(0,3),['p88','p59','p90']);
  assert.deepEqual(ids('Fish Rock'),['g1658539','g223539','g223537']);
  for(const query of ['Santa Cruz fishing license','Santa Cruz big pier','Capitola Municipal Wharf','Davenport fishing pier',
    'Santa Cruz Island fishing pier','Fish Rock pier','xyzzyqq fishing pier'])assert.deepEqual(ids(query),[],query);
});

// J243: from a species guide the search had no piers or beaches, and a coastal page exchanged the fish for another one.
test('a species guide finds places on its own coasts and hands over the fish and style',async()=>{
  const {searchCoast,lookup}=await load('coast-names');
  const {readTrip,forecast,methodChoices,serviceTrip,nearby}=await load('coast');
  const {tripCatalog}=await load('places');
  const {windowStart}=await load('day');
  const places=await data('places'),day='2026-12-24',now=windowStart(day,7);
  places.targets=tripCatalog(places.targets,true);
  const offered=id=>{
    const groups=places.targets.find(s=>s.id===id).region_groups;
    return p=>places.areas.some(a=>a.region===p.region && groups.includes(a.group));
  };
  assert.deepEqual(searchCoast('Santa Cruz Municipal Wharf',offered('lingcod')).map(p=>p.id),['p75']);
  assert.deepEqual(searchCoast('Santa Cruz fishing pier',offered('kelp-bass')),[]);
  // Twelve results are shown. A common word must not spend them on other coasts and then seem to find nothing.
  for(const word of ['cove','beach','pier']){
    const south=searchCoast(word,offered('kelp-bass'));
    assert.equal(south.length,12,word);
    assert.ok(south.every(offered('kelp-bass')),word);
  }
  const open=(place,mode,fish)=>readTrip(['#coast',place,mode,day,10,fish].join(':'),now);
  const fish=trip=>{const {target,state}=forecast(places,trip,null,now,false);return [target,state.card?.id];};
  for(const id of ['lingcod','rockfish','cabezon','kelp-greenling','dungeness','white-seabass'])for(const mode of ['Shore','Spearfishing','Boat','Charter']){
    const trip=open('p75',mode,id);
    if(!offered(id)(trip.spot))continue;
    assert.deepEqual(fish(trip),[id,id],mode+' '+id);
    assert.equal(methodChoices(places,trip).find(c=>c.key===mode).href,'#coast:p75:'+mode+':'+day+':10:'+id);
    assert.ok(serviceTrip(trip,forecast(places,trip,null,now,false)).endsWith(':'+mode+':'+day+':10:'+id));
  }
  // A fish that is not found on this coast, and one that is usual for the style, keep their earlier rules.
  assert.deepEqual(fish(open('p75','Shore','lobster')),['surfperch','surfperch']);
  assert.deepEqual(fish(open('p75','Shore','constructor')),['surfperch','surfperch']);
  assert.equal(methodChoices(places,open('avalon','Boat','yellowtail')).find(c=>c.key==='Shore').card.id,'surfperch');
  // My boat is highlighted at first. Correcting it on the coastal page must not cost the fish.
  for(const id of ['lingcod','rockfish'])for(const c of methodChoices(places,open('p75','Boat',id)))assert.equal(c.card.id,id,c.key);
  assert.deepEqual(nearby(lookup('p75'),'Shore','lingcod'),nearby(lookup('p75'),'Shore','reef-fish'));
});

// J251: Change place, then a pier, started again at the next departure with another fish and did not say so.
test('a place opened from a trip takes its departure, and names a fish it cannot take',async()=>{
  const {carryTrip,readTrip,methodChoices,forecast}=await load('coast');
  const {tripCatalog}=await load('places');
  const {windowStart}=await load('day');
  const places=await data('places'),guide=await data('guide'),day='2026-12-26',now=windowStart('2026-12-23',10);
  places.targets=tripCatalog(places.targets,true);
  const from=(mode,target,more)=>({place:places.ports[0],mode,day,slot:7,target,...more});
  const carry=(id,mode,fish)=>{
    const {hash,replaced}=carryTrip(places,from(mode,fish),'#coast:'+id),trip=readTrip(hash,now);
    assert.deepEqual([trip.spot.id,trip.choosing,trip.mode,trip.day,trip.slot,trip.changed],[id,true,mode,day,7,false]);
    // The style it names opens for the fish it names.
    assert.equal(methodChoices(places,trip).find(c=>c.key===mode).href,['#coast',id,mode,day,7,trip.target].join(':'));
    return [trip.target,replaced?.id];
  };
  assert.deepEqual(carry('p86','Shore','surfperch'),['surfperch',undefined]);
  // The usual fish of a style are suggestions. Another one stays on the coasts its guide covers.
  assert.deepEqual(carry('p1','Shore','dungeness'),['dungeness',undefined]);
  assert.deepEqual(carry('p1','Boat','dungeness'),['dungeness',undefined]);
  assert.deepEqual(carry('olde-port-beach','Shore','white-seabass'),['white-seabass',undefined]);
  assert.deepEqual(carry('p86','Shore','dungeness'),['halibut','dungeness']);
  assert.deepEqual(carry('p86','Boat','dungeness'),['reef-fish','dungeness']);
  assert.deepEqual(carry('p1','Boat','yellowtail'),['reef-fish','yellowtail']);
  // The same answer as the guide's own link, for every fish, style and coast.
  for(const id of ['p1','p75','p86'])for(const mode of ['Shore','Boat','Charter','Spearfishing'])for(const {id:fish} of places.targets){
    const guided=forecast(places,readTrip(['#coast',id,mode,day,7,fish].join(':'),now),null,now,false).target;
    assert.deepEqual(carry(id,mode,fish),guided===fish?[fish,undefined]:[carry(id,mode,'')[0],fish],[id,mode,fish].join(' '));
  }
  // Shore lists striped bass, but not in the South.
  assert.deepEqual(carry('p75','Shore','striped-bass'),['striped-bass',undefined]);
  assert.deepEqual(carry('p86','Shore','striped-bass'),['halibut','striped-bass']);
  // Reef fish is listed for every style and includes these.
  for(const mode of ['Shore','Boat','Charter','Spearfishing'])assert.deepEqual(carry('p86',mode,'lingcod'),['lingcod',undefined],mode);
  // Every fish a port trip can have has a name here, so none is replaced in silence.
  for(const {id} of tripCatalog(guide.species,true))assert.ok(places.targets.some(s=>s.id===id),id);
  // No open trip, a place outside the forecast area, an unknown place or an address with its own trip: nothing to add.
  for(const trip of [undefined,from('Shore','surfperch',{place:null}),from('Shore','surfperch',{day:''})])
    assert.equal(carryTrip(places,trip,'#coast:p86'),undefined);
  const {searchCoast}=await load('coast-names');
  const outside=['bay','creek','point','marina','beach','pier','cove'].flatMap(word=>searchCoast(word,p=>!p.region))[0];
  assert.ok(outside);
  for(const hash of ['#coast:'+outside.id,'#coast:constructor','#coast:p86:Shore','#coast:p86:Shore:2026-12-24:10:halibut','#coast:map:san-diego'])
    assert.equal(carryTrip(places,from('Shore','surfperch'),hash),undefined,hash);
});

test('coastal place names preserve islands, distinguish piers and keep closed places out of suggestions',async()=>{
  const {searchCoast,lookup}=await load('coast-names');
  const {nearby}=await load('coast');
  for(const [query,id] of [['Avalon','avalon'],['Two Harbours','two-harbors'],['Monterey Municipal Wharf 2','p46'],
    ['Carlsbad State Beach','c1432'],['Oceanside Harbor Beach','c1412'],['Oceanside Harbor Pier','p55'],['Oceanside Pier','p56']])
    assert.equal(searchCoast(query)[0]?.id,id,query);
  assert.equal(lookup('constructor'),undefined);
  assert.equal(searchCoast('Central Beach')[0].id,'g1869806');
  assert.equal(lookup('g1869806').caution,'');
  for(const mode of ['Shore','Spearfishing','Kayak']){
    const options=nearby(lookup('g1660513'),mode,'surfperch');
    assert.equal(options.find(p=>p.id==='g1869806')?.access,'','no public approach claimed for Central Beach');
    assert.ok(options.some(p=>p.id==='g1702476' && p.access==='CCC 1586'));
    assert.ok(options.every(p=>!p.caution && p.id!=='g1702475'));
  }
  assert.equal(lookup('p6').access,'CDFW 6');
  assert.ok(!nearby(lookup('avalon'),'Shore').some(p=>p.id==='p6'));
  for(const id of ['g1661167','g248520']){
    const choices=nearby(lookup(id),'Shore','halibut');
    assert.equal(choices.length,3);
    assert.ok(!choices.some(p=>p.id==='p16'),'Crystal Pier is listed but closed');
  }
  for(const id of ['p8','g1702455'])assert.ok(nearby(lookup(id),'Shore').some(p=>!p.access),id);
  assert.equal(searchCoast('Royal Palms')[0].id,'g1702709');
  assert.ok(!lookup('g251479').notice,'White Point in San Luis Obispo');
  assert.deepEqual(nearby(lookup('anacapa-island'),'Shore'),[]);
  const island=nearby(lookup('two-harbors'),'Shore');
  assert.ok(island.length && island.every(p=>p.island==='catalina' && !p.caution));
  const shore=nearby(lookup('p55'),'Shore','surfperch').map(p=>p.id);
  assert.ok(shore.includes('c1412') && !shore.includes('g1702717'));
  assert.equal(lookup('g1702717').name,'Harbor Beach');
  assert.ok(lookup('p56').caution);
  assert.equal(lookup('p55').caution,'');
  assert.ok(!nearby(lookup('p55'),'Shore').some(p=>p.id==='p56'));
});

test('the Shore card keeps access limits beside the forecast after the heading scrolls away',async()=>{
  // Expose the renderer only in the temporary test copy of the guest.
  const fixture=join(root,'shore-card.mjs');
  await writeFile(fixture,await read(join(root,file('coast')))+'\nexport {approach,readings};\n');
  const {approach,readings}=await import(pathToFileURL(fixture));
  const {lookup}=await load('coast-names');
  const state={recent:true,checked:true,comfortScore:4,turns:[],style:{wind:8,gust:11},
    warnings:[{name:'Small Craft Advisory'}],fishing:{score:3,cap:3}};
  const result={state,place:{station:'Reference point'},miles:6,options:[{id:'surfperch'}],target:'surfperch'};
  const card=(id,flags={})=>{
    const spot={...lookup(id),...flags};
    const html=String(readings({spot,mode:'Shore',slot:10,day:'2026-12-20'},result,false,false,approach(spot)));
    const shore=html.split('</section>')[0];
    assert.match(shore,/data-shore-check.*Small Craft Advisory.*Breaking surf is unknown.*Reference point/s);
    assert.match(shore,/Protected areas.*Beach and pier rules/s);
    return shore;
  };
  for(const [id,notice] of [['leo-carrillo',/Leo Carrillo State Park is closed.*Skip this entry/s],
    ['p16',/Crystal Pier closed for repairs.*protected water/s],['p32',/Goleta Pier.*limited.*hoist is closed/s],
    ['g1702709',/Royal Palms lower beaches closed.*upper lot remain open/s],['g254159',/Point Dume access road closed to vehicles/],
    ['g238389',/Sacred Cove beaches closed/],['g224133',/Gerstle Cove boat launch closed.*no-take/s],
    ['g227739',/Lovers Point–Julia Platt State Marine Reserve · no take.*Do not fish inside the reserve.*Edward-F-Ricketts-Lovers-Point-Julia-Platt/s],
    ['g1873509',/no beach or ocean access/],['p76',/Dec 18, 2026.*water contact.*100 yards.*Santa Monica Pier/s],
    ['p86',/Ventura Pier is closed beyond Beach House Fish/],['p69',/San Clemente Pier access unconfirmed/],
    ['p97',/Near or inside protected water/],['p71',/San Simeon Pier and the lower parking lot/]]){
    const html=card(id);
    assert.match(html,notice);
    assert.match(html,/Forecast only/);
    assert.doesNotMatch(html,/on arrival|open sections|Check local signs|data-shore-target|coast-score/);
  }
  assert.match(card('g247633',{caution:'notice',protectedWater:true}),/Corallina Cove access is closed.*Near or inside protected water/s);
  assert.match(card('g1869806'),/Check access and private property.*Public access unconfirmed/s);
  assert.doesNotMatch(card('p76'),/Pier closed|deck closed/i);
  assert.doesNotMatch(card('g1869806'),/on arrival|Check local signs/);
  assert.match(card('c1432'),/Tamarack lot closed to vehicles.*coast-score.*data-shore-target/s);
  assert.doesNotMatch(card('p55'),/west end|lot closed/);
  assert.match(card('p62'),/open sections.*Addie Street.*data-shore-target/s);
});

test('Trip, Port and the map give the notice on the Ventura Pier page, and no other port has it',async()=>{
  const fixture=join(root,'pier-notice.mjs');
  await writeFile(fixture,await read(join(root,file('coast')))+'\nexport {warning};\n');
  const {warning}=await import(pathToFileURL(fixture)),{lookup}=await load('coast-names');
  const {parkingNote}=await load('highlights'),{useSpanish}=await load('ui');
  const {ports}=edition.directory,note=id=>String(parkingNote(ports.find(p=>p.id===id)));
  try{
    for(const [words,closed] of [[undefined,/closed beyond Beach House Fish\. Check .*page_id=600.*for reopening\./],
      [await load('spanish'),/cerrado más allá de Beach House Fish\. Consulta a .*page_id=600.*para confirmar la reapertura\./]]){
      useSpanish(words);
      assert.match(note('ventura'),closed);
      assert.equal(note('ventura').replace('caption','adverse'),String(warning(lookup('p86'))));
      assert.match(note('oceanside'),/Tamarack.*17.*2026.*page_id=653/s);
      assert.deepEqual(ports.filter(p=>/Ventura|Beach House Fish/.test(note(p.id))).map(p=>p.id),['ventura']);
      assert.deepEqual(ports.filter(p=>parkingNote(p)).map(p=>p.id).sort(),['oceanside','ventura']);
    }
  }finally{useSpanish(undefined);}
});

test('the picker and language install with Trip and visited coastal search and estimates work offline',async()=>{
  const origin='https://sc.test',events={},store=new Map(),added=new Map(),calls=[];
  const self={location:{origin},registration:{scope:origin+scope},addEventListener:(k,f)=>{events[k]=f;}};
  const caches={open:async()=>({
    addAll:items=>{for(const item of items)added.set(new URL(item.url).pathname,item.cache);},
    match:key=>store.get(key)?.clone(),put:(key,response)=>store.set(key,response.clone())
  })};
  let online=false,bad=false;
  const pending=[];
  const fetch=async (url,options)=>{
    pending.push([url,options.priority,options.cache,options.credentials,options.redirect]);
    calls.push(url);
    if(!online)throw Error('Offline');
    if(bad)return new Response('<html>',{headers:{'Content-Type':'text/html'}});
    return new Response(await read(join(root,url.slice(scope.length))),{headers:{'Content-Type':'text/javascript'}});
  };
  runInNewContext(edition.sw,{self,caches,URL,Request,Headers,Response,AbortSignal,AbortController,Blob,setTimeout,clearTimeout,fetch});
  let task;
  store.set(scope+'how-we-score',new Response('Guide'));
  events.install({waitUntil:p=>{task=p;}});await task;
  assert.ok(store.delete(scope) && store.delete(scope+'how-we-score'));
  // Only a name with the hash of its bytes may come from the browser's own cache.
  for(const id of ['app','picker','spanish','source-links'])assert.equal(added.get(scope+file(id)),'default',id);
  for(const path of ['data/places.json','data/guide.json','source-links.js',file('highlights')])assert.equal(added.get(scope+path),'no-cache',path);
  assert.ok(!edition.html.includes(file('spanish')));
  assert.ok(!edition.html.includes(scope+'friend.js'));
  assert.deepEqual(calls,[]);
  for(const id of ['coast','coast-names','coast-map','coast-dive','paddle'])assert.ok(!added.has(scope+file(id)));
  assert.deepEqual([...added.keys()].filter(path=>/\/(seabed|estimated-)/.test(path)),[]);
  const get=async id=>{
    let response;
    events.fetch({request:new Request(origin+scope+file(id)),respondWith:p=>{response=p;}});
    return response;
  };
  online=bad=true;
  assert.equal((await get('estimated-central')).status,503);
  assert.equal(store.size,0);
  bad=false;
  for(const connected of [true,false]){
    online=connected;
    for(const id of ['seabed','estimated-central','coast-names','coast','coast-map','coast-dive','paddle'])
      assert.equal(await (await get(id)).text(),await read(join(root,file(id))));
    assert.equal(store.size,7);
  }
  assert.deepEqual(calls,['estimated-central','seabed','estimated-central','coast-names','coast','coast-map','coast-dive','paddle'].map(id=>scope+file(id)));
  assert.equal((await get('estimated-north')).status,503);
  assert.ok(pending.every(([,priority])=>priority==='auto'));
  for(const [name,priority] of [['coasts/small/area-morro-bay','low'],['fish/mini/lingcod','low'],
    ['coasts/area-morro-bay','auto'],['fish/studio/lingcod','auto']]){
    const url=scope+'art/'+name+'.webp';
    let response;
    events.fetch({request:new Request(origin+url),respondWith:p=>{response=p;}});
    assert.equal((await response).status,503);
    assert.deepEqual(pending.at(-1),[url,priority,'no-cache','omit','error']);
  }
  const reply=[];
  events.message({data:{region:'morro-bay',saved:222,attempt:3},source:{postMessage:value=>reply.push(value)},
    waitUntil:p=>{task=p;}});
  await task;
  assert.deepEqual({...reply[0]},{region:'morro-bay',saved:222,ready:false,attempt:3});
});

test('while an old release is open, the page of a newer one finds its scripts in any installed cache',async()=>{
  const origin='https://sc.test',events={},asked=[];
  const self={location:{origin},registration:{scope:origin+scope},addEventListener:(k,f)=>{events[k]=f;}};
  const renamed='map.0123456789abcdef.js',sheet='style.fedcba9876543210.css';
  // The newer worker has installed its files and waits. This one is still in charge.
  const waiting=new Map([renamed,sheet,'unknown.js'].map(name=>[scope+name,name+' of the next release']));
  let online=false,broken=false;
  const caches={open:async()=>({match:async()=>undefined,put:async()=>assert.fail('Keep the caches apart')}),
    async match(path){
      if(broken)throw Error('Storage unavailable');
      return waiting.has(path)?new Response(waiting.get(path)):undefined;
    }};
  const fetch=async request=>{
    asked.push(request);
    if(!online)throw new TypeError('Offline');
    return new Response('from the site');
  };
  runInNewContext(edition.sw,{self,caches,URL,Headers,Response,AbortSignal,fetch});
  const read=path=>{
    let answer;
    const request=new Request(origin+scope+path);
    events.fetch({request,respondWith:p=>{answer=p;}});
    return {request,answer};
  };
  for(const name of [renamed,sheet])
    assert.equal(await (await read(name).answer).text(),name+' of the next release');
  assert.deepEqual(asked,[]);
  await assert.rejects(read('app.0123456789abcdef.js').answer,/Offline/);
  // A release that is no longer on this device comes from the site, as the page asked for it.
  online=true;asked.length=0;
  const miss=read('app.0123456789abcdef.js');
  assert.equal(await (await miss.answer).text(),'from the site');
  assert.equal(asked[0],miss.request);
  broken=true;
  assert.equal(await (await read(renamed).answer).text(),'from the site');
  // Without the hash a name does not say which release it belongs to.
  for(const path of ['unknown.js','map.0123456789abcde.js','map.0123456789abcdef.js.map','map.0123456789abcdef.json'])
    assert.equal(read(path).answer,undefined,path);
});

test('a pending map retry survives an older controlling worker without taking credit for its earlier save',async()=>{
  const app=await printed();
  const receiver=app.match(/let saveId = [\s\S]*?if \(sw\) \{[\s\S]*?\n\}/)[0];
  const send=app.match(/function storeRegion\(region\) \{[\s\S]*?\n\}/)[0];
  // The keeper names the saved departure (edition 128). Without one, a retry brought files and saved no trip.
  for(const stored of ['Trip and map saved.',undefined])for(const tagged of [false,true])for(const olderFirst of [false,true])for(const ready of [false,true]){
    const events={},sent=[],messages=[],origin='https://sc.test',region='morro-bay',saved=222;
    const worker={scriptURL:origin+scope+'sw.js',postMessage:q=>sent.push(q)};
    const sw={controller:worker,addEventListener:(k,f)=>{events[k]=f;}};
    const c={pack:{id:region,saved},regionReady:null,stored};
    const attempt=runInNewContext(receiver+'\n'+send+`
      manual=>{storeRegion(c.pack.id);if(manual)saveNotice={attempt:saveId,text:''};}`,{
      c,navigator:{serviceWorker:sw},guestOnly:true,front:false,location:{origin},URL,activePanel:null,
      tr:text=>text,message:t=>messages.push(t),window:{addEventListener(){}},
      document:{documentElement:{hasAttribute:()=>false},querySelectorAll:()=>[]}
    });
    const reply=(i,ok,source=worker)=>events.message({source,data:{region,saved,ready:ok,...(tagged?{attempt:sent[i].attempt}:{})}});
    attempt(false);reply(0,false);
    assert.equal(c.regionReady,false);
    attempt(true);reply(1,!ready,{});
    assert.equal(messages.length,0);
    reply(1,ready);
    assert.equal(c.regionReady,ready);
    const expected=ready?stored || 'Forecast checked.':'Couldn’t finish the offline copy. Try again.';
    assert.deepEqual(messages,[expected]);
    c.regionReady=null;
    attempt(false);attempt(true);
    for(const i of olderFirst?[2,3]:[3,2])reply(i,i===3?ready:!ready);
    if(!tagged){
      assert.equal(c.regionReady,null);
      assert.equal(messages.length,1);
      assert.equal(sent.length,5);
      assert.equal(sent[4].attempt,sent[3].attempt);
      reply(4,ready);
    }else assert.equal(sent.length,4);
    assert.equal(c.regionReady,ready);
    assert.deepEqual(messages,[expected,expected]);
  }
});

// J220: a worker takes control only of pages that have opened. A page still on its way asks the active worker itself.
test('a page that its worker missed asks the active one of its own registration, and believes no other',async()=>{
  const app=await printed(),origin='https://sc.test',region='morro-bay',saved=222;
  const code=app.match(/let saveId = [\s\S]*?if \(sw\) \{[\s\S]*?\n\}/)[0]+'\n'+app.match(/function storeRegion\(region\) \{[\s\S]*?\n\}/)[0]+'\nstoreRegion';
  const settle=async()=>{for(let i=0;i<9;i++)await new Promise(resolve=>setImmediate(resolve));};
  const visit=async({state='activated',script=scope+'sw.js',controller=null,slot='active',pack={}}={})=>{
    const on={},turns=[],sent=[],make=url=>({scriptURL:origin+url,state:'activated',postMessage:q=>sent.push(q)});
    const worker={...make(script),state,addEventListener:(_,f)=>turns.push(f)};
    const sw={controller:controller && make(controller),addEventListener:(k,f)=>{on[k]=f;},register:async()=>slot?{[slot]:worker}:undefined};
    const c={pack:{id:region,saved,...pack},regionReady:null};
    const store=runInNewContext(code,{c,navigator:{serviceWorker:sw,onLine:true},guestOnly:true,front:false,location:{origin},URL,activePanel:null,
      tr:t=>t,message(){},window:{addEventListener:(k,f)=>{on[k]=f;}},readAhead(){},
      document:{documentElement:{hasAttribute:()=>false},querySelectorAll:()=>[]}});
    on.load();await settle();
    return {c,sent,worker,sw,make,store,
      reply:(source,data={})=>on.message({source,data:{region,saved,ready:true,attempt:sent.at(-1)?.attempt,...data}}),
      turn:async next=>{worker.state=next;turns.forEach(f=>f());await settle();},
      control:next=>{sw.controller=next;on.controllerchange();}};
  };
  const late=await visit();
  assert.deepEqual([late.sent.length,late.sent[0].region,late.sent[0].claim],[1,region,true]);
  // Another worker and another trip do not count.
  late.reply(late.make(scope+'sw.js'));late.reply(null);late.reply(late.worker,{region:'sound'});
  assert.equal(late.c.regionReady,null);
  late.reply(late.worker);
  assert.equal(late.c.regionReady,true);
  // It takes the page now. It has its question already, and the next one asks for no control.
  late.control(late.worker);
  assert.deepEqual([late.sent.length,late.c.regionReady],[1,true]);
  late.store(region);
  assert.deepEqual([late.sent.length,late.sent[1].claim],[2,false]);
  // The next release takes over. Its predecessor's yes is worth nothing, before or after.
  const next=late.make(scope+'sw.js');
  late.control(next);
  assert.deepEqual([late.sent.length,late.c.regionReady],[3,null]);
  late.reply(late.worker);
  assert.equal(late.c.regionReady,null);
  late.reply(next);
  assert.equal(late.c.regionReady,true);

  // A worker replaced before it answered is not heard, and none that only waits is asked.
  const lost=await visit();
  lost.worker.state='redundant';lost.reply(lost.worker);
  assert.equal(lost.c.regionReady,null);
  for(const v of [await visit({slot:'waiting',state:'installed'}),await visit({slot:'installing',state:'installing'}),
    await visit({script:'/sw.js'}),await visit({controller:scope+'sw.js'}),await visit({slot:''})])assert.equal(v.sent.length,0);
  // One still becoming active is asked when it is, unless it took the page by then.
  for(const taken of [false,true]){
    const v=await visit({state:'activating'});
    assert.equal(v.sent.length,0);
    if(taken)v.control(v.worker);
    await v.turn('activated');
    assert.deepEqual([v.sent.length,v.sent[0].claim],[1,!taken]);
  }
  // The older map's worker controls the page. The guest's own is still the one to ask.
  const mapped=await visit({controller:'/sw.js'});
  assert.equal(mapped.sent.length,1);
  mapped.reply(mapped.sw.controller);
  assert.equal(mapped.c.regionReady,null);
  mapped.reply(mapped.worker);
  assert.equal(mapped.c.regionReady,true);
  // A backup forecast is still never stored.
  const backup=await visit({pack:{recovery:true}});
  assert.deepEqual([backup.sent.length,backup.c.regionReady],[0,false]);
});

test('the worker takes a page that it missed only when a page of its scope asks, before it answers',async()=>{
  const origin='https://sc.test',here=origin+scope+'?place=morro-bay';
  for(const [data,url,able,claims] of [[{claim:true},here,true,1],[{claim:true},here,false,1],[{},here,true,0],[{claim:'yes'},here,true,0],
    [{claim:true},origin+'/',true,0],[{claim:true},'https://other.test'+scope,true,0]]){
    const events={},log=[],tasks=[];
    const cache={match:async()=>undefined,put:async()=>{}};
    const self={location:{origin},registration:{scope:origin+scope},navigator:{},addEventListener:(k,f)=>{events[k]=f;},
      clients:{matchAll:async()=>[],claim:async()=>{await new Promise(done=>setTimeout(done,20));log.push('claim');if(!able)throw Error('Not active');}}};
    runInNewContext(edition.sw,{self,caches:{open:async()=>cache},URL,Headers,Response,AbortSignal,AbortController,Blob,setTimeout,clearTimeout,fetch:async()=>{throw Error('Offline');}});
    events.message({data:{region:'morro-bay',saved:222,attempt:3,...data},source:{url,postMessage:m=>log.push(m.ready)},waitUntil:p=>tasks.push(p)});
    await Promise.all(tasks);
    assert.deepEqual(log,[...Array(claims).fill('claim'),false],JSON.stringify([data,url,able]));
  }
});

test('wide guest charts keep measured index contours and preserve empty relief pixels',async()=>{
  const {decodeDepth,paintDepth}=await load('depth');
  const {contrast}=await load('shelf');
  const json=async group=>JSON.parse(await read(new URL('client'+scope+group+'/morro-bay.json',kit)));
  const chart=await json('maps'),lines=decodeDepth(await json('depth'),chart);
  for(const width of [320,390,768,1440]){
    const scale=Math.min(width/chart.frame[2],650/chart.frame[3]);
    const view={width,height:650,scale,top:0,left:0,water:()=>true,avoid:[],panel:64,overview:true};
    const {visible}=paintDepth(null,lines,view);
    assert.ok(new Set(visible.map(p=>p.metres)).size>=3);
    assert.ok(visible.every(p=>p.index && p.minzoom<=Math.floor(11.02+Math.log2(scale))));
  }
  const rgba=new Uint8ClampedArray([1,50,155,0,22,20,140,201,22,48,140,201]);
  contrast(rgba);
  assert.deepEqual([...rgba.slice(0,4)],[1,50,155,0]);
  assert.ok(rgba[9]-rgba[5]>60);
  assert.equal(rgba[11],201);
});

test('older and grouped directories keep each offshore choice once and in range', async()=>{
  const {tripCatalog,targetOptions}=await load('places');
  const {ports}=await data('places'),{species}=await data('guide');
  const old=[{id:'reef-fish',name:'Reef fish',region_groups:['North','Central','South']},...species];
  const stale=old.filter(s=>s.id!=='yellowtail').concat(['yellowtail','bonito'].map(id=>({
    id,name:id,region_groups:['North','Central','South']
  })));
  for(const saved of [old,species,stale]){
    const list=tripCatalog(saved,true);
    assert.deepEqual(tripCatalog(list,true),list);
    for(const port of ports){
      const targets=targetOptions(list,port).map(t=>t.id);
      assert.equal(targets.filter(id=>id==='bluefin').length,1);
      for(const id of ['bonito','yellowtail'])assert.equal(targets.includes(id),port.group==='South');
      assert.ok(!targets.includes('salmon'));
    }
  }
});
test('new seasonal bands stay with the current Trip while the old file stays unchanged', async()=>{
  const {prepareFishing}=await load('outlook'),{ports,areas}=await data('places');
  const place=ports.find(p=>p.id==='san-diego'),area=areas.find(a=>a.region===place.region);
  const readMonth=(target,day)=>prepareFishing({place,area,target,day,mode:'Boat'},null);
  assert.equal(readMonth('bonito','2026-09-01').base,7);
  assert.equal(readMonth('bonito','2026-12-01').base,2);
  assert.equal(readMonth('bluefin','2026-09-01').kind,'neutral');
  assert.equal(createHash('sha256').update(await read(join(root,'catalog/seasons.js'))).digest('hex'),
    'db5bbc15915faa466fccc00fb13ac78e8a3b23c3b86f99634998be1d69172038');
  assert.match(file('catalog/seasons'),/^catalog\/seasons\.[a-f0-9]{16}\.js$/);
});

test('search zones separate ocean targets and reject a missing water mask or expired temperature',async()=>{
  const {sectors,weight}=await load('offshore'),{surface}=await load('ocean-data'),{project}=await load('map');
  const ctx={target:'bluefin',day:'2026-12-18',place:{xy:[-117.25,32.7]}};
  const frame=[90877,210487,801,1503],now=1800000000;
  const rows=[[-117.525,32.575],[-117.525,32.775],[-117.475,32.775],[-117.375,33.075],[-117.325,32.875]]
    .map(([lon,lat])=>({lon,lat,edge:true,temperature:17}));
  const hidden=sectors(rows,ctx,frame,project,()=>false);
  assert.deepEqual(hidden,{cells:[],picks:[]});
  const shown=sectors(rows,ctx,frame,project,()=>true);
  assert.equal(shown.cells.length,4);
  assert.equal(shown.picks.map(p=>p.letter).join(''),'ABC');
  assert.ok(shown.cells.some(c=>c.name.includes('Canyon')));
  assert.ok(shown.cells.every(c=>c.lat>32.65));
  assert.equal(weight({edge:true,distance:12},'bonito',5),0);
  assert.ok(weight({edge:true,distance:12,range:[50,85]},'bonito',5)>0);
  assert.equal(weight({edge:true,distance:12},'yellowtail',5),0);
  assert.ok(weight({bank:true},'yellowtail',5)>0);
  assert.deepEqual(surface({sst:{until:now,rows:[[33.025,-117.475,17,.1,null,null]]}},now),[]);
});
test('bluefin zones keep five miles from land, not from the port, and small islands are land',async()=>{
  const {sectors}=await load('offshore'),{project}=await load('map');
  const ctx={target:'bluefin',day:'2026-12-18',place:{xy:[-117.25,32.7]}},frame=[90877,210487,801,1503];
  // Off Del Mar, 17 miles from San Diego. The beach is at 117.26° W.
  const beach=project([-117.26,33],frame)[0],h=frame[3],sea=[0,0,beach,0,beach,h,0,h,0,0],[x,y]=project([-117.475,32.875],frame);
  const zones=(lon,lat,...islands)=>sectors([{lon,lat,edge:true}],ctx,frame,project,()=>true,[],[sea,...islands]).cells.length;
  assert.equal(zones(-117.325,32.925),0);
  assert.equal(zones(-117.375,32.925),1);
  assert.equal(zones(-117.525,32.875),1,'open sea past the west edge');
  assert.equal(zones(-117.525,32.875,[x,y,x+8,y,x+8,y+8,x,y]),0,'a small island is land');
});
// Both once showed islands or Palos Verdes as water, in files that keep their bytes.
test('two redrawn charts show their land, travel with a saved trip and fall back to the saved old one',async()=>{
  const {surveyCache}=await load('depth'),{chart,project,surveyedWater}=await load('coast-map');
  const json=async path=>JSON.parse(await read(new URL('client'+path,kit)));
  const sums=JSON.parse(edition.sw.match(/^const charts = JSON\.parse\('(.*)'\);$/m)[1]);
  const bundle=edition.sw.match(/const bundle=(\[.*?\]);/)[1];
  for(const [id,...points] of [
    ['santa-barbara-channel',[-119.78,34.03],[-120.13,34.02],[-120.37,34.035]],
    ['san-pedro-orange-county',[-118.33,33.76],[-118.26,33.785]]]){
    const name='maps/'+id+'-land.json',old=await json(scope+'maps/'+id+'.json');
    assert.ok(edition.staticFiles.includes(name));
    assert.equal(sums['/'+name],createHash('sha256').update(await readFile(join(root,name))).digest('base64'));
    assert.ok(runInNewContext(bundle,{id,charts:sums}).includes('/'+name),'saved with a trip');
    const fresh=JSON.parse(await read(join(root,name)));
    assert.deepEqual({...fresh,rings:0},{...old,rings:0},'only the shore changed');
    for(const missing of [false,true]){
      const ask=async path=>{
        if(!path.includes('-land.'))return json(path);
        if(missing)throw Error('No signal');
        return fresh;
      };
      const maps=[await chart(id,ask),(await surveyCache()(id,ask,async()=>({width:1,height:1})).backdrop)[0]];
      for(const map of maps)for(const point of points)
        assert.equal(surveyedWater(map,...project(point,map.frame)),missing,id+' '+point);
    }
  }
  assert.ok(runInNewContext(bundle,{id:'morro-bay',charts:sums}).includes('/maps/morro-bay.json'));
});
test('the open search sheet drops expired readings and leaves a replacement alone',async()=>{
  const {watchZone}=await load('offshore');
  let now=19,tick;
  const node={innerHTML:'66°F',isConnected:true};
  const root={open:true,querySelector:()=>node};
  watchZone(root,20,()=>now,fn=>{tick=fn;});
  assert.equal(node.innerHTML,'66°F');
  now=20;tick();
  assert.match(node.innerHTML,/expired/);
  assert.doesNotMatch(node.innerHTML,/°F/);
  node.isConnected=false;node.innerHTML='elsewhere';
  watchZone(root,20,()=>now);
  assert.equal(node.innerHTML,'elsewhere');
});
test('the first offshore view keeps A on screen without hiding B, C or the home port',async()=>{
  const {zoneOpening}=await load('offshore'),{placePins}=await load('spots');
  const picks=[[545,210],[250,220],[160,372]].map(([x,y],i)=>({x,y,name:'Area',letter:'ABC'[i]}));
  const frame={width:390,height:650,fit:.3,metres:62,occupied:[
    {x:10,y:571,w:370,h:60},{x:330,y:15,w:44,h:148},{x:12,y:525,w:105,h:24}
  ]};
  const marks=([x,y,scale])=>placePins({picks,cells:picks,name:p=>p.name},{
    ...frame,scale,left:x-frame.width/(2*scale),top:y-frame.height/(2*scale),occupied:[...frame.occupied]
  },44,44).map(pin=>pin.cell.letter).join('');
  const initial=[230,290,.85],port=[180,238];
  assert.equal(marks(initial),'BC');
  const view=zoneOpening(picks,port,frame,initial);
  assert.equal(marks(view),'ABC');
  assert.ok(view[2]>=frame.fit && frame.width*frame.metres/view[2]>20000);
  assert.deepEqual(zoneOpening(picks,port,frame,view),view);
});

test('buoy observations keep their own clocks in Trip and credits for a different forecast day',async()=>{
  const {regionalReads}=await import('../release/rebuild-a/server/worker/regions.mjs');
  const {tides,panel}=await load('views'),{outlook}=await load('day');
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const place=places.ports.find(p=>p.id==='morro-bay'),area=places.areas.find(a=>a.region===place.region);
  const at=Date.parse('2026-12-28T22:00:00Z')/1000, now=at+600;
  const iso=t=>new Date(t*1000).toISOString(), wave=(offset,WVHT)=>({time:iso(at+offset),WVHT});
  const readPack=async (rows,units='m',today=null,sample={})=>{
    const src={id:'offshore',name:'Cape San Martin offshore',status:'ok',kind:'observation',checked_at:iso(now),
      data:{station:'46028',sample_at:iso(at),units:{WVHT:units,WSPD:'m/s',WTMP:'degC'},
        observations:[{...wave(0,today),WSPD:6,WTMP:19.2,...sample},...rows]}};
    return regionalReads(edition.directory,async req=>req.url.endsWith('/conditions/regions/morro-bay/latest.json')
      ?Response.json({schema_version:1,region_id:area.region,generated_at:iso(now),sources:{offshore:src}})
      :new Response(null,{status:503}),()=>now)(area.region);
  };
  const render=(pack,clock=now)=>{
    const c={places,guide,place,area,pack,mode:'Boat',target:'reef-fish',now:clock,day:'2027-01-02',slot:13};
    const ctx={...c,r:outlook(c)};
    return [String(tides(ctx)),String(panel('sources',ctx))];
  };
  const rows=[wave(-1800,1),wave(120,8),null,wave(-600,3.5),wave(-900,4)];
  for(const order of [rows,rows.toReversed()]){
    const pack=await readPack(order);
    const b=pack.buoys[0];
    assert.deepEqual([b.time,b.feet,b.knots,b.fahrenheit],[at,null,12,67],'old clients never date the earlier wave at 2 pm');
    for(const text of render(pack)){
      assert.match(text,/NDBC 46028/);
      assert.match(text,/Cape San Martin offshore/);
      assert.match(text,/Dec 28 at 2:00 pm PT/);
      assert.match(text,/Water 67 °F/);
      assert.match(text,/Waves 11\.5 ft · Dec 28 at 1:50 pm PT/);
      assert.match(text,/trip forecast is separate/i);
    }
    for(const text of render(pack,at-600+7200))assert.match(text,/Waves 11\.5 ft/);
    for(const text of render(pack,at-600+7201)){
      assert.match(text,/No recent wave height/);
      assert.doesNotMatch(text,/11\.5 ft/);
      assert.match(text,/Water 67 °F/);
    }
    for(const text of render(pack,at+7201)){
      assert.match(text,/Saved observations are out of date/);
      assert.doesNotMatch(text,/11\.5 ft|Water 67 °F/);
    }
  }
  for(const args of [[rows,'ft'],[[null,wave(1,9),wave(-30,41),wave(-60,-1),wave(-75,'3'),wave(-7201,1)]]]){
    for(const text of render(await readPack(...args)))assert.match(text,/No recent wave height/);
  }
  for(const text of render(await readPack(rows,'m',0))){
    assert.match(text,/Waves 0 ft/);
    assert.doesNotMatch(text,/1:50 pm|No recent wave height/);
  }
  for(const text of render(await readPack(rows,'m',2.7,{DPD:null}))){
    assert.match(text,/Waves 8\.9 ft/);
    assert.doesNotMatch(text,/1:50 pm|No recent wave height/);
  }
  const only=await readPack(rows,'m',null,{WSPD:null,WTMP:null});
  assert.equal(only.buoys[0].time,at-600);
  for(const text of render(only)){
    assert.match(text,/1:50 pm PT/);
    assert.match(text,/Waves 11\.5 ft/);
    assert.doesNotMatch(text,/2:00 pm PT/);
  }
});

test('Trip and Port separate annual fleet history from recent catches',async()=>{
  const {catchNote}=await load('views'),{highlights}=await load('highlights');
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const place=places.ports.find(p=>p.id==='morro-bay'),history=guide.history[place.id];
  const ctx={place,guide,r:{history},mode:'Boat',day:'2027-01-02',slot:13,target:'reef-fish'};
  for(const text of [String(catchNote(ctx)),String(highlights(ctx))]){
    assert.ok(text.includes(String(history.year)));
    assert.ok(text.includes(history.url));
    assert.match(text,/Recent local catch reports are unavailable here/);
  }
});

test('About preserves linked credits and the nearby official rules follow the selected port',async()=>{
  assert.ok(file('about'),'deliver the About information with the guest site');
  const guest=join(dist,'about-test');
  await cp(root,guest,{recursive:true,filter:path=>!extname(path)||path.endsWith('.js')});
  const prior=Object.getOwnPropertyDescriptor(globalThis,'document');
  let notes,rules;
  try{
    globalThis.document={documentElement:{hasAttribute:name=>name==='data-guest-only'}};
    const take=id=>import(pathToFileURL(join(guest,file(id))));
    ({notes}=await take('about'));
    ({rules}=await take('views'));
  }finally{
    if(prior)Object.defineProperty(globalThis,'document',prior);
    else delete globalThis.document;
  }
  const {ports}=await data('places');
  const ctx={mode:'Boat',target:'reef-fish',guide:{historyURL:'https://wildlife.ca.gov/'},
    r:{rules:[],start:1797606000},place:ports.find(p=>p.id==='morro-bay')};
  const text=String(notes('sources',ctx));
  assert.match(text,/<details><summary>Map &amp; data credits/);
  assert.match(text,/NOAA NGS CUSP/);
  assert.match(text,/SIL Open Font License/);
  assert.doesNotMatch(text,/Survey credits/);
  assert.match(String(rules(ctx)),/Fishing-Map\/Central"/);
  ctx.place=ports.find(p=>p.id==='san-diego');
  assert.match(String(rules(ctx)),/Fishing-Map\/Southern"/);
  ctx.place={name:'Area'};
  assert.doesNotMatch(String(rules(ctx)),/Fishing-Map/);
});

test('select alerts for the chosen hours before showing regional notices or expired updates',async()=>{
  const {warnings}=await withBulletins();
  const {assess}=await load('day');
  const start=1797606000,now=start-3600,area={name:'Morro Bay',zones:['Outer','Inner'],region:'coast'};
  const event={from:start,until:start+1,expires:start+3600,name:'Small Craft Advisory'};
  const other={name:'Gale Watch',from:start+10801,until:start+14400,expires:start+14400};
  const zones=[{zone:'Outer',checked:now,events:[other]},{zone:'Inner',checked:now,events:[event]}];
  const ctx={now,area,mode:'Boat',place:{region:'coast'},alertScope:{land:['CAZ340']},
    pack:{id:'coast',zones,shore:[{zone:'CAZ340',checked:now,events:[]}],county:[{zone:'CAC079',checked:now,events:[]}]}};
  const draw=()=>String(warnings({...ctx,r:{...assess(ctx,start,3),slot:7}}));
  for(const listed of [zones,[...zones].reverse()]){
    ctx.pack.zones=listed;
    assert.match(draw(),/During this trip.*Small Craft Advisory.*After this trip.*Gale Watch/s);
    assert.doesNotMatch(draw().split('After this trip')[0],/Gale Watch/);
  }
  event.until=start;event.from=start-60;
  assert.match(draw(),/No listed alert overlaps/);
  other.from--; // The exact return is selected; one second after is not.
  assert.match(draw(),/During this trip.*Gale Watch.*Other times.*Small Craft Advisory/s);
  other.expires=now;
  assert.match(draw(),/During this trip.*Gale Watch.*Bulletin expired/s);
  other.from++;
  assert.doesNotMatch(draw(),/No listed alert overlaps/);
  assert.match(draw(),/need a fresh check/);
  ctx.now=start+10800;
  assert.match(draw(),/Window ended/);
});

// Duet #239: Coverage region links keep the Coverage language through the front door
// and the guest then opens in it, for an area and for the Southern California place list.
test('a Coverage region link opens the guest in the language chosen on Coverage',async()=>{
  const {coverageModel,renderList}=await import('../dist/coverage-map.js');
  const {frontDoor}=await import('../release/rebuild-a/server/worker/front-door.mjs');
  const index=JSON.parse(await read(new URL('../dist/regions/index.json',import.meta.url)));
  const rows=coverageModel(index).rows.filter(r=>['morro-bay','southern-california'].includes(r.id));
  assert.equal(rows.length,2);
  const worker=frontDoor({fetch:()=>assert.fail('a Coverage link reached the legacy app')},original,'candidate');
  const entry=file('places');
  const {outputFiles}=await build({absWorkingDir:root,entryPoints:[entry],write:false,bundle:true,
    format:'cjs',define:{'import.meta.url':JSON.stringify(pathToFileURL(join(root,entry)).href)}});
  // An English browser with no guest choice, and a Spanish browser with an English guest choice.
  for(const [lang,languages,choice] of [['es',['en-US'],null],['en',['es-MX'],'es']]){
    const hrefs=[...renderList({...coverageModel(index),rows},lang,{checkDepth:false}).matchAll(/<a href="([^"]+)">/g)]
      .map(m=>m[1].replaceAll('&amp;','&'));
    assert.deepEqual(hrefs,['/?place=area-morro-bay&view=map&lang='+lang,'/?view=places&lang='+lang]);
    for(const href of hrefs){
      const response=await worker.fetch(new Request(new URL(href,'https://skippercast.com'),
        {headers:{'Sec-Fetch-Mode':'navigate',Accept:'text/html'}}));
      assert.equal(response.status,302,href);
      const location=new URL(response.headers.get('location'),'https://skippercast.com');
      assert.equal(location.pathname,scope);
      assert.equal(location.searchParams.get('lang'),lang);
      const module={exports:{}},documentElement={hasAttribute:k=>k==='data-guest-only'};
      const localStorage={getItem:()=>choice,setItem(){}};
      const history={replaceState(_state,_title,url){location.href=url.href;}};
      runInNewContext(outputFiles[0].text,{module,URL,location,history,localStorage,navigator:{languages},
        document:{documentElement,querySelector:()=>null}});
      assert.equal(await module.exports.loadLanguage(),true);
      assert.equal(documentElement.lang,lang,href);
    }
  }
});

test('the guest uses browser order only when the link and device give no language',async()=>{
  const entry=file('places');
  const {outputFiles}=await build({absWorkingDir:root,entryPoints:[entry],write:false,bundle:true,
    format:'cjs',define:{'import.meta.url':JSON.stringify(pathToFileURL(join(root,entry)).href)}});
  const spanish=['fr-CA','es-MX','en'],english=['en-US','es'];
  for(const [languages,choice,query,expected] of [
    [spanish,null,'','es'],[english,null,'','en'],[['fr-CA'],null,'','en'],
    [spanish,'en','','en'],[english,'es','','es'],
    [spanish,'es','?lang=en','en'],[english,'en','?lang=es','es'],
    [spanish,'blocked','','es'],[spanish,null,'?lang=es&lang=en','en']
  ]){
    const module={exports:{}},documentElement={hasAttribute:k=>k==='data-guest-only'};
    const location=new URL('https://example.org'+scope+query);
    let writes=0;
    const localStorage={getItem(key){
      assert.equal(key,'rebuild-a-language-v1');
      if(choice==='blocked')throw Error('Storage unavailable');
      return choice;
    },setItem(){writes++;}};
    const history={replaceState(_state,_title,url){location.href=url.href;}};
    runInNewContext(outputFiles[0].text,{module,URL,location,history,localStorage,navigator:{languages},
      document:{documentElement,querySelector:()=>null}});
    assert.equal(await module.exports.loadLanguage(),true);
    assert.equal(documentElement.lang,expected);
    assert.equal(writes,0);
    if(!query)assert.equal(location.search,expected==='es'?'?lang=es':'');
  }
});

test('a look kept by an earlier release still compares, and the signed-in app needs no style rating for one',async()=>{
  // Outside a guest page nothing waits for the style module, which only a guest page loads.
  const {lastLook,tripFor}=await load('connect'),{comparison}=await load('reasons');
  const key='rebuild-a-look-v1',now=1798048800,saved=new Map(),node={isConnected:true};
  const globals=['document','localStorage','navigator'].map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]);
  const stub=(name,value)=>Object.defineProperty(globalThis,name,{value,writable:true,configurable:true});
  const ctx={place:{id:'ventura'},mode:'Shore',target:'surfperch',day:'2026-12-27',slot:10,now,offline:false,pack:{saved:now-60},
    r:{point:{windAt:now-900,seaAt:now-900},checked:true,recent:true,forecastGap:false,fishing:{score:2.2}}};
  const digest=createHash('sha256').update(JSON.stringify(tripFor(ctx))).digest(),match=Array.from(digest).join('.');
  const prior={match,at:now-3600,file:now-3700,wind:now-7200,sea:now-7200,checked:true,recent:true,offline:false,gap:false,score:4};
  try{
    stub('document',{hidden:false});
    stub('localStorage',{getItem:name=>saved.get(name)??null,setItem:(name,value)=>saved.set(name,value)});
    stub('navigator',{locks:{request:async(_name,run)=>run()}});
    saved.set(key,JSON.stringify(prior));
    const change=await lastLook(ctx,node);
    assert.deepEqual(change.before,prior);
    assert.match(String(comparison(change)),/Fishing outlook changed from 4 to 2\.2\/10\./);
    assert.deepEqual(JSON.parse(saved.get(key)),{match,...change.check});
    // A look from more than seven days ago is not compared.
    saved.set(key,JSON.stringify({...prior,at:now-8*86400,file:now-8*86400-60}));
    assert.equal(await lastLook({...ctx,day:'2026-12-28'},node),undefined);
    assert.equal(JSON.parse(saved.get(key)).score,2.2);
    // A denied read says nothing about the kept look. It writes nothing and starts no visit.
    const kept=JSON.stringify(prior),{getItem}=localStorage;
    saved.set(key,kept);
    localStorage.getItem=()=>{throw new Error('denied');};
    assert.equal(await lastLook(ctx,node),undefined);
    assert.equal(saved.get(key),kept);
    localStorage.getItem=getItem;
    assert.deepEqual((await lastLook(ctx,node)).before,prior);
    // Malformed text and no text are both replaced by this look.
    for(const [day,text] of [['2026-12-29','{not json'],['2026-12-30',null]]){
      if(text)saved.set(key,text);else saved.delete(key);
      assert.equal(await lastLook({...ctx,day},node),undefined);
      assert.equal(JSON.parse(saved.get(key)).score,2.2);
    }
  }finally{
    for(const [name,value] of globals)if(value)Object.defineProperty(globalThis,name,value);else delete globalThis[name];
  }
});

test('a copied trip and each alternate override either language preference for this visit only',async()=>{
  const {loadLanguage,pageLanguage}=await load('places');
  const {useSpanish}=await load('ui');
  const {address,restoreLink}=await load('sharing');
  const {planPath}=await load('views');
  const ctx={place:{id:'morro-bay'},mode:'Boat',view:'map',heat:true,day:'2026-12-18',slot:7,target:'reef-fish'};
  const origin='https://example.org',links={};
  const globals=['document','location','localStorage','history'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]);
  const stub=(key,value)=>Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
  let preference,writes=0;
  const visit=async(url,expected)=>{
    useSpanish(undefined);
    stub('location',new URL(url,origin));
    assert.equal(await loadLanguage(),true);
    assert.equal(document.documentElement.lang,expected);
  };
  try{
    stub('document',{documentElement:{},querySelector:()=>null,head:{querySelector:selector=>({
      isConnected:true,setAttribute(name,value){if(name==='href')links[selector]=value;}
    })}});
    stub('localStorage',{getItem:k=>k==='rebuild-a-language-v1'?preference:null,setItem(){writes++;}});
    stub('history',{replaceState(_state,_title,url){stub('location',url);}});
    for(preference of ['es','en'])for(const lang of ['en','es']){
      await visit('/?lang='+lang,lang);
      const trip=new URL(address(ctx),origin);
      await visit(trip,lang);
      const hash=trip.hash;
      trip.hash='';
      assert.equal(restoreLink(trip),hash);
      await visit(trip,lang);
      await visit(planPath(ctx),lang);
      pageLanguage(ctx);
      const path=origin+scope+'?place=morro-bay&view=map&layer=species&lang=';
      assert.equal(links['link[rel="canonical"]'],path+lang);
      for(const code of ['en','es']){
        const href=links['link[rel="alternate"][hreflang="'+code+'"]'];
        assert.equal(href,path+code);
        await visit(href,code);
      }
      await visit('/?view=places',preference);
      assert.equal(writes,0);
    }
  }finally{
    useSpanish(undefined);
    for(const [key,old] of globals)if(old)Object.defineProperty(globalThis,key,old);else delete globalThis[key];
  }
});

test('a backup puts the unexpired warning first in both languages and retains both zone histories',async()=>{
  const {hazard,useSpanish}=await load('ui');
  const {warnings}=await withBulletins();
  const {assess,windowStart}=await load('day');
  const {rate,card}=await load('conditions');
  const {boatNotice}=await load('itinerary');
  const start=windowStart('2026-12-21',7),now=start-3600;
  const watch={name:'Gale Watch',from:start-86400,until:start+86400,expires:now};
  const gale={...watch,name:'Gale Warning',from:start-3600,expires:now+1};
  const area={name:'Morro Bay',region:'morro-bay',zones:['PZZ645','PZZ670']};
  const zones=area.zones.map(zone=>({zone,checked:null,events:[watch,gale]}));
  const c={now,area,place:{id:area.region,region:area.region},mode:'Charter',slot:7,
    guide:{access:{}},pack:{id:area.region,zones,recovery:true}};
  try{
    for(const language of [undefined,await load('spanish')]){
      useSpanish(language);
      const r={...assess(c,start,3),slot:c.slot};
      const style=rate(c,r,3);
      assert.equal(r.checked,false);
      assert.equal(style.comfortScore,null);
      assert.equal(r.warnings.length,4);
      const state={...c,r:{...r,style,reason:style.reason}};
      for(const text of [style.reason,String(card(state))]){
        assert.ok(text.includes(hazard(gale.name)));
        assert.ok(!text.includes(hazard(watch.name)));
      }
      const detail=String(warnings(state));
      assert.match(detail,/PZZ645.*Gale Warning.*PZZ670.*Gale Warning.*PZZ645.*Gale Watch.*PZZ670.*Gale Watch/s);
      assert.match(detail,language?/boletín venció/:/Bulletin expired/);
    }
  }finally{useSpanish(undefined);}
  const short={...watch,name:'Small Craft Advisory',until:start+7200};
  zones[0].events=[short,{...gale,name:short.name}];
  zones[1].events=[];
  const boat={...c,mode:'Boat',r:{start},itinerary:{back:12}};
  const notice=boatNotice(boat);
  assert.equal(notice.reason,'Small Craft Advisory · Warnings may be incomplete.');
  assert.equal(notice.checked,false);
  assert.equal(notice.warnings.length,2);
  assert.equal(boatNotice({...boat,now:now+1}).reason,'Small Craft Advisory (Recheck) · Warnings may be incomplete.');
});

test('beach warnings link to their own bulletin and distinguish the hazard from an old message',async()=>{
  const {warnings}=await withBulletins(), {assess,windowStart}=await load('day'), {useSpanish}=await load('ui');
  const start=windowStart('2027-01-02',13),now=start-86400;
  const area={name:'Morro Bay',region:'morro-bay',zones:['PZZ645']};
  const event={name:'High Surf Warning',from:start-7200,until:start+3600,expires:now+3600,office:'LOX',
    surf:'breaking waves of 15 to 22 feet with dangerous rip currents.'};
  const zone={zone:'PZZ645',checked:now,events:[]};
  const land={zone:'CAZ340',checked:now,events:[event]};
  const ctx={now,area,mode:'Shore',place:{id:area.region,region:area.region},slot:13,
    pack:{id:area.region,zones:[zone],shore:[land]}};
  const render=()=>String(warnings({...ctx,r:{...assess(ctx,start,3),slot:ctx.slot}}));
  assert.match(render(),/High Surf Warning.*15 to 22 feet with dangerous rip currents/s);
  assert.ok(render().includes('href="https://www.weather.gov/wwamap/wwatxtget.php?cwa=LOX&amp;wwa=High%20Surf%20Warning"'));
  assert.match(render(),/hazard may continue/i);
  assert.match(render(),/shmrn\.php\?mz=pzz645/);
  ctx.mode='Boat';
  ctx.alertScope={land:['CAZ346']}; // Not the beach zone checked by the Shore trip above.
  assert.doesNotMatch(render().split('<h3>During this trip</h3>')[1].split('<details')[0],/15 to 22|NWS beach/);
  delete ctx.alertScope;
  zone.checked=null;
  zone.events=[{name:'Gale Warning',from:event.from,until:event.until,expires:now-60,lastSeen:now-1800},
    {name:'Gale Watch',from:event.from,until:event.until,expires:now+60}];
  zone.seen=now; // Merge order for the zone cannot date either individual bulletin.
  const rows=render().split('<div class="zone">').slice(1);
  assert.match(rows.find(row=>row.includes('Gale Warning')),/Bulletin expired.*Last seen Jan 1 at 12:30 pm PT/s);
  assert.match(rows.find(row=>row.includes('Gale Watch')),/Last check unknown/);
  assert.match(render(),/Saved bulletin · recheck/);
  zone.events[0].lastSeen=now+1;
  assert.doesNotMatch(render(),/Last seen/);
  ctx.mode='Shore';
  event.office='https://invalid.example';
  event.surf='<script>wrong</script>';
  assert.doesNotMatch(render(),/<script>|invalid\.example/);
  assert.match(render(),/MapClick\.php\?zoneid=CAZ340/);
  try {
    useSpanish(await load('spanish'));
    assert.match(render(),/Aviso de fuerte oleaje/);
    assert.match(render(),/peligro puede continuar/);
    assert.match(render(),/Última consulta desconocida/);
  } finally {useSpanish(undefined);}
});

test('Boat shows a bar check beside the departure warning only at the three marked entrances',async()=>{
  const {trip,port,warnings}=await load('views'), {outlook}=await load('day');
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  for(const id of ['morro-bay','humboldt-bay','noyo-harbor','monterey']){
    const place=places.ports.find(p=>p.id===id), area=places.areas.find(a=>a.region===place.region);
    const start=Date.parse('2026-12-29T07:00:00-08:00')/1000,now=start-3600;
    const pack={id:area.region,saved:now,points:{},buoys:[],zones:area.zones.map(zone=>({zone,checked:now,
      events:[{name:'Small Craft Advisory',from:start,until:start+3600,expires:start+3600}]}))};
    const c={place,places,guide,area,pack,mode:'Boat',now,day:'2026-12-29',slot:7,target:'reef-fish'};
    const ctx={...c,r:outlook(c)}, bar='Check the harbor bar before crossing.';
    for(const text of [String(trip(ctx)).split('class="scores"')[0], String(port(ctx)).split('class="access-row"')[0],String(warnings(ctx))]){
      assert.equal(text.includes(bar),id!=='monterey',id);
    }
    assert.ok(!String(warnings({...ctx,mode:'Shore'})).includes(bar));
    assert.ok(!String(warnings({...ctx,guide:{missing:true}})).includes(bar));
  }
});

test('a picture keeps the same seasonal caution as Trip, only for eligible selections',async()=>{
  const {trip}=await load('views'),{outlook,windowStart}=await load('day');
  const {copy}=await load('share-image'),{useSpanish}=await load('ui');
  const [places,guide,es]=await Promise.all([data('places'),data('guide'),load('spanish')]);
  const place=places.ports.find(p=>p.id==='morro-bay'),area=places.areas.find(a=>a.region===place.region);
  const tripDay='2027-01-01',slot=13;
  try {
    for(const lang of [undefined,es]){
      useSpanish(lang);
      for(const [day,mode,target,eligible] of [
        [tripDay,'Boat','reef-fish',true],['2026-12-31','Boat','reef-fish',false],
        ['2027-04-01','Boat','reef-fish',false],[tripDay,'Shore','reef-fish',false],[tripDay,'Boat','halibut',false]]){
        const now=windowStart(day,slot)-3600;
        const pack={id:area.region,saved:now,points:{},zones:area.zones.map(zone=>({zone,checked:now,events:[]}))};
        const ctx={place,places,area,guide,pack,day,slot,mode,target,now,view:'trip'};
        const rated={...ctx,r:outlook(ctx)},art=copy(rated);
        const text=String(trip(rated)).match(/<p class="data-warning"><strong>((?:Closed to boats|Cerrado para la pesca)[^<]+)<\/strong><\/p>/)?.[1];
        assert.equal(Boolean(text),eligible,`${day} ${mode} ${target}`);
        assert.equal(art.season,text||false);
        assert.equal(copy({...rated,view:'map'}).season,false);
      }
    }
  } finally {useSpanish(undefined);}
});

test('unsent Trip pictures use the selected forecast runs, not the save time or a previous trip',async()=>{
  const {trip}=await load('views'),{outlook,windowStart}=await load('day'),{copy}=await load('share-image');
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const day='2026-12-29',slot=13,start=windowStart(day,slot),now=start-57*60;
  const saved=now-120,at=h=>now-h*3600;
  for(const [id,offset,run,second,packSaved,want] of [
    ['morro-bay',0,14,20,saved,'NOAA GFS + ECMWF · oldest run 20h old'],
    ['area-point-arguello-conception',0,12,21,saved,'NOAA GFS + ECMWF · oldest run 21h old'],
    ['morro-bay',1,14,null,saved,'NOAA GFS · oldest run 14h old'],
    ['morro-bay',0,14,32,at(31),'NOAA GFS + ECMWF · oldest run 32h old'],
    ['morro-bay',0,null,20,saved,''],
    ['morro-bay',0,-1,null,saved,'']]){
    const place=[...places.ports,...places.areas].find(p=>p.id===id),area=places.areas.find(a=>a.region===place.region);
    const point={windAt:run==null?undefined:at(run),seaAt:at(12),second:second==null?undefined:{windAt:at(second),seaAt:at(second),missing:[]},
      hours:Array.from({length:6},(_,i)=>[start+i*3600,4,6,90,2,10,2,9,20000])};
    const pack={id:area.region,saved:packSaved,points:Object.fromEntries(['central','north','south',place.point].map(p=>[p,point])),
      zones:area.zones.map(zone=>({zone,checked:now,events:[]})),buoys:[],tides:{}};
    const ctx={place,places,area,guide,pack,day,slot:slot+offset,mode:'Boat',target:'reef-fish',now,view:'trip'};
    const rated={...ctx,r:outlook(ctx)},art=copy(rated);
    const stamp=String(trip(rated)).match(/<span class="stamp">([\s\S]*?)<\/span>/)[1];
    assert.deepEqual(art.runs,want?[want]:[],id);
    assert.equal(stamp.match(/<br>(NOAA [^<]+)/)?.[1].trim()??'',want,id);
    assert.match(art.sample,/^Forecast saved /);
    assert.doesNotMatch(art.sample,/oldest run|NOAA|ECMWF/);
    assert.match(art.date,offset?/2 pm.*5 pm PT/:/1 pm.*4 pm PT/);
    assert.deepEqual(copy({...rated,view:'map'}).runs,[]);
    assert.deepEqual(copy({...rated,pack:null}).runs,[]);
  }
});

test('Bodega Bay puts the Boat entrance reminder above the Port facilities',async()=>{
  const {port}=await load('views'),{outlook,windowStart}=await load('day');
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const place=places.ports.find(p=>p.id==='bodega-bay'),area=places.areas.find(a=>a.region===place.region);
  const day='2026-12-29',slot=7,start=windowStart(day,slot),now=start-3600;
  const event={name:'Gale Warning',from:now,until:start+10800,expires:start+10800};
  const pack={id:area.region,saved:now,points:{},zones:area.zones.map(zone=>({zone,checked:now,events:[event]}))};
  for(const mode of ['Boat','Shore']){
    const ctx={place,places,guide,area,pack,mode,view:'port',now,day,slot,target:'reef-fish'};
    const screen=String(port({...ctx,r:outlook(ctx)})).split('class="access-row"');
    const caution=/Check the entrance with the harbor/;
    assert.equal(caution.test(screen[0]),mode==='Boat');
    assert.match(screen.at(-1),caution);
    assert.match(screen[0],/Gale Warning/);
  }
});

test('guest trips surface the matching NWS breaker range at a bar and before a shore trip',async()=>{
  const {trip,warnings}=await withBulletins(),{outlook,windowStart}=await load('day');
  const [places,guide,coast]=await Promise.all([data('places'),data('guide'),load('conditions')]);
  const day='2026-12-29',slot=7,start=windowStart(day,slot),now=start-3600;
  for(const [id,mode,zone,range] of [['morro-bay','Boat','CAZ340','10 to 16'],['monterey','Shore','CAZ530','20 to 25']]){
    const place=places.ports.find(p=>p.id===id),area=places.areas.find(a=>a.region===place.region);
    const event={name:'High Surf Advisory',from:now,until:start+10800,expires:start+10800,
      office:id==='morro-bay'?'LOX':'MTR',surf:`Breaking waves of ${range} ft.`};
    const pack={id:area.region,saved:now,points:{},zones:area.zones.map(zone=>({zone,checked:now,events:[]})),
      shore:[{zone,checked:now,events:[event]}]};
    const context={place,places,guide,area,pack,mode,view:'trip',now,day,slot,target:'reef-fish',styleGuide:mode==='Shore'?coast:undefined};
    const render=(ctx=context)=>{
      const rated={...ctx,r:outlook(ctx)};
      return [String(trip(rated)).split('class="scores"')[0],String(warnings(rated))];
    };
    const [decision,sheet]=render();
    assert.match(decision,mode==='Shore'?/Stay back from the surf/:/Marine alert.*harbor bar/s);
    assert.ok(decision.includes(event.surf));
    assert.match(sheet,/NWS beach bulletin/);
    assert.ok(sheet.includes(event.surf));
    if(mode==='Boat') assert.match(render({...context,guide:{...guide,access:{}}})[1],/High Surf Advisory/);
    const surf=event.surf;
    delete event.surf;
    assert.match(render()[0],/High Surf Advisory/);
    assert.ok(!render()[0].includes(surf));
    event.from=start+10801;
    event.until=event.from+3600;
    assert.doesNotMatch(render()[0],/Stay back from the surf|High Surf Advisory/);
  }
});

test('Dec 31 harbor warnings follow the local zones, hazard windows and bulletin clocks',async()=>{
  const {assess,currentWeather,windowStart,alertNames}=await load('day');
  const [places,guide]=await Promise.all([data('places'),data('guide')]);
  const start=windowStart('2026-12-31',7),now=start+2700,end=start+10800;
  const event=(name,from=start,until=end,expires=end)=>({name,from,until,expires,lastSeen:now});
  const zones=(codes,events)=>codes.map(zone=>({zone,checked:now,events:events[zone]||[]}));
  const at=(id,marine,land)=>{
    const place=places.ports.find(port=>port.id===id),area=places.areas.find(area=>area.region===place.region);
    return {place,area,guide,now,mode:'Boat',pack:{id:area.region,zones:zones(area.zones,marine),
      shore:zones(Object.keys(land),land),county:zones(['CAC111'],{})}};
  };
  const surf=event('High Surf Advisory'),flood=event('Coastal Flood Advisory');
  const returnWarning=event('High Surf Warning',end,end+86400,end+86400);
  const windy=event('High Wind Warning'),sca=event('Small Craft Advisory');
  const ventura=at('ventura',{PZZ673:[sca]},{
    CAZ349:[windy],CAZ354:[surf,flood,returnWarning],
  });
  const original=assess(ventura,start,3);
  assert.deepEqual(new Set(original.warnings.map(e=>e.name)),new Set([surf.name,flood.name,returnWarning.name]));
  assert.match(alertNames(original.warnings,true),/High Surf Warning from 10:00 am/);
  assert.doesNotMatch(currentWeather(ventura).names,/High Surf Warning|High Wind Warning|Small Craft Advisory/);
  assert.doesNotMatch(currentWeather({...ventura,now:end}).names,/High Surf Advisory|Coastal Flood Advisory/);

  const crescent=at('crescent-city',{PZZ450:[event('Hazardous Seas Warning',start,start+7200)],
    PZZ470:[event('Small Craft Advisory',start+7200,end+86400)],PZZ356:[event('Hazardous Seas Warning',start,end+21600)]},{CAZ101:[]});
  assert.equal(alertNames(assess(crescent,end,3).warnings,true),'Small Craft Advisory');

  const la=at('marina-del-rey',{},{
    CAZ354:[flood,event('Flood Watch')],CAZ366:[event('Flood Watch',now+3600,end+86400),
      event(flood.name,now+7200,end+86400)],
  });
  assert.doesNotMatch(currentWeather(la).names,/Flood/);
  assert.match(alertNames(assess(la,end,3).warnings,true),/Coastal Flood Advisory/);

  const expired=event('High Surf Advisory',start,end+86400,now-60);
  const sanDiego=at('san-diego',{},{CAZ043:[expired]});
  assert.match(currentWeather(sanDiego).names,/High Surf Advisory \(In effect · check for update\)/);
  assert.match(currentWeather({...sanDiego,offline:true}).names,/High Surf Advisory \(Bulletin expired\)/);
  assert.equal(alertNames(assess(at('san-diego',{},{CAZ043:[expired,{...expired,expires:end}]}),start,3).warnings,true),
    'High Surf Advisory');
});

test('Dec 31 county flood warnings require a polygon match and incomplete reads never show an all-clear',async()=>{
  const {outlook,currentWeather,windowStart}=await load('day'),{warnings}=await load('views');
  const why=await load('reasons');
  const [places,guide]=await Promise.all([data('places'),data('guide')]);
  const day='2026-12-31',slot=7,now=windowStart(day,slot),target='reef-fish';
  for(const [id,land,county] of [['pillar-point','CAZ509','CAC081'],['ventura','CAZ354','CAC111'],['monterey','CAZ530','CAC053']]){
    const place=places.ports.find(port=>port.id===id),area=places.areas.find(area=>area.region===place.region);
    const [x,y]=place.center;
    const box=(a,b,c,d)=>[[a,b],[c,b],[c,d],[a,d],[a,b]];
    const shape=[[box(x-.2,y-.2,x+.2,y+.2)]];
    const event={name:'Flood Advisory',from:now-100,until:now+3600,expires:now+3600,shape,lastSeen:now};
    const ctx={place,area,places,guide,why,now,day,slot,target,mode:'Boat',view:'trip',pack:{
      id:area.region,points:{},zones:area.zones.map(zone=>({zone,checked:now,events:[]})),
      shore:[{zone:land,checked:now,events:[]}],county:[{zone:county,checked:now,events:[event]}],
    }};
    const sheet=()=>String(warnings({...ctx,r:outlook(ctx)}));
    assert.match(currentWeather(ctx).names,/Flood Advisory/,id);
    assert.match(sheet(),new RegExp(county+'.*Flood Advisory','s'),id);
    event.shape=[[...shape[0],box(x-.1,y-.1,x+.1,y+.1)]];
    assert.equal(currentWeather(ctx).names,'',id);
    assert.match(sheet(),/No listed alert overlaps this window/,id);
    event.shape=null;
    assert.equal(currentWeather(ctx).partial,true,id);
    assert.match(sheet(),/Warnings may be incomplete/,id);
    assert.doesNotMatch(sheet(),/No listed alert overlaps this window/,id);
    ctx.pack.county=undefined;
    assert.doesNotMatch(sheet(),/No listed alert overlaps this window/,id);
  }
});

test('Boat trips and pictures name an overlapping High Surf Warning at every affected harbor',async()=>{
  const {trip,warnings}=await withBulletins(),{outlook,windowStart}=await load('day');
  const {copy}=await load('share-image'),{useSpanish}=await load('ui');
  const {boatNotice,itineraryKey}=await load('itinerary');
  const [places,guide,es]=await Promise.all([data('places'),data('guide'),load('spanish')]);
  const day='2026-12-31',slot=10,start=windowStart(day,slot),now=start-3600;
  const alert={name:'High Surf Warning',from:now,until:start+18000,expires:start+18000,
    office:'MTR',surf:'Breaking waves of 25 to 30 ft.'};
  const advisory={...alert,name:'High Surf Advisory'};
  for(const [id,zone] of [['bodega-bay','CAZ505'],['pillar-point','CAZ509'],['santa-cruz','CAZ529'],
    ['monterey','CAZ530'],['port-san-luis','CAZ340'],['morro-bay','CAZ340']]){
    const place=places.ports.find(p=>p.id===id),area=places.areas.find(a=>a.region===place.region);
    const pack={id:area.region,saved:now,points:{},zones:area.zones.map(zone=>({zone,checked:now,events:[]})),
      county:[{zone:'CAC079',checked:now,events:[]}]};
    const zoneRow=events=>[{zone,checked:now,events}];
    const ctx={place,places,guide,area,mode:'Boat',view:'trip',heat:true,now,day,slot,target:'reef-fish'};
    const rate=shore=>{const c={...ctx,pack:{...pack,shore}};return {...c,r:outlook(c)};};
    for(const language of [undefined,es]){
      try {
        useSpanish(language);
        const name=language?/Aviso de fuerte oleaje/:/High Surf Warning/;
        const noAlert=language?/Ninguna alerta de la lista coincide con este horario/:/No listed alert overlaps this window/;
        const warned=rate(zoneRow([alert]));
        assert.deepEqual(warned.r.warnings.map(e=>[e.name,e.zone]),[[alert.name,zone]],id);
        assert.equal(warned.r.checked,true,id);
        assert.equal(warned.r.landChecked,true,id);
        assert.match(String(trip(warned)).match(/<button class="why[^]*?<\/button>/)[0],name,id);
        assert.match(String(warnings(warned)),name,id);
        assert.doesNotMatch(String(warnings(warned)),noAlert,id);
        assert.match(copy(warned).message,name,id);
        for(const shore of [undefined,zoneRow([{...alert,from:start+10801}]),[{zone:'CAZ999',checked:now,events:[alert]}]]){
          const clear=rate(shore);
          assert.equal(clear.r.checked,true,id);
          assert.equal(clear.r.warnings.length,0,id);
          assert.equal(noAlert.test(String(warnings(clear))),!!clear.r.landChecked,id);
          assert.doesNotMatch(copy(clear).message,name,id);
        }
        assert.deepEqual(rate(zoneRow([advisory])).r.warnings.map(e=>e.name),[advisory.name],id);
        {
          const stale=rate([{zone,checked:null,events:[alert]}]);
          assert.equal(stale.r.checked,true,id); // A missing land check is not a missing marine check.
          assert.equal(stale.r.warnings[0]?.stale,true,id);
          const unchecked={...warned,pack:{...warned.pack,zones:[]}};
          assert.equal(outlook(unchecked).checked,false,id);
          assert.equal(outlook(unchecked).warnings[0]?.name,alert.name,id);
        }
        // A plan follows the same rule through its return, bar or no bar. The return second counts; the next does not.
        const plan=(event,back)=>{
          const c=rate(zoneRow([event]));
          c.itinerary={notice:boatNotice,key:itineraryKey(c),shown:true,back,ramp:{name:'Test ramp'},route:{}};
          return {c,says:[boatNotice(c).reason,String(warnings(c)).split('<details')[0],copy(c,c.itinerary).message]};
        };
        // Two hours is the shortest plan the planner makes or a shared link restores.
        for(const [from,back,named] of [[14400,15,true],[18000,15,true],[18001,15,false],[7200,12,true],[7201,12,false]]){
          const {c,says}=plan({...alert,from:start+from,until:start+from+3600,expires:start+from+3600},back);
          if(back===15)assert.equal(c.r.warnings.length,0,id); // Only the plan reaches these hours.
          assert.deepEqual(says.map(text=>name.test(text)),[named,named,named],`${id}, warning at +${from}, back at ${back}`);
        }
        assert.equal(boatNotice(plan(advisory,15).c).warnings.length,1,id);
      } finally {useSpanish(undefined);}
    }
  }
});

test('the first warning sheet separates same-day gales and storms from the selected trip',async()=>{
  const {warnings}=await withBulletins(),{assess,windowStart}=await load('day');
  const day='2026-12-29',slot=7,start=windowStart(day,slot),now=start-3600;
  const region='morro-bay',area={name:'Morro Bay',region,zones:['PZZ645','PZZ670']};
  const event=(name,from,until)=>({name,from,until,expires:start+7200});
  const craft=event('Small Craft Advisory',now,start+9*3600);
  const gale=event('Gale Watch',start+9*3600,start+30*3600);
  const storm=event('Storm Warning',start+8*3600,start+18*3600);
  const tomorrow=event('Gale Warning',start+24*3600,start+32*3600);
  const pack={id:region,zones:[{zone:'PZZ645',checked:now,events:[craft,gale]},
    {zone:'PZZ670',checked:now,events:[storm,tomorrow]},
    {zone:'PZZ655',checked:now,events:[storm]}]};
  for(const mode of ['Boat','Charter']){
    const ctx={now,area,mode,place:{region},slot,pack};
    const r={...assess(ctx,start,3),slot};
    const [during,after,other]=String(warnings({...ctx,r})).split(/<h3>After this trip<\/h3>|<details class="other-alerts">/);
    assert.match(during,/During this trip.*Small Craft Advisory/s);
    assert.doesNotMatch(during,/Gale Watch|Storm Warning/);
    assert.match(after,/Gale Watch.*4:00 pm/s);
    assert.match(after,/Storm Warning.*3:00 pm/s);
    assert.doesNotMatch(after,/Gale Warning|<strong>PZZ655<\/strong>/);
    assert.match(other,/Gale Warning.*PZZ655.*Storm Warning/s);
  }
});

test('losing Boat or Charter bulletins cannot raise the trip or hourly ratings',async()=>{
  const {outlook,timeline,windowStart}=await load('day');
  const styleGuide=await load('conditions');
  const [places,guide]=await Promise.all([data('places'),data('guide')]);
  const place=places.ports.find(p=>p.id==='morro-bay'),area=places.areas.find(a=>a.region===place.region);
  const day='2026-12-29',slot=7,start=windowStart(day,slot),now=start-3600;
  const point={windAt:now,seaAt:now,second:{windAt:now,seaAt:now,missing:[]},
    hours:[0,1,2,3].map(i=>[start+i*3600,14,18,90,6,10,4,9,9000])};
  const event={name:'Storm Warning',from:now,until:start+36000,expires:start+10800};
  const zones=area.zones.map(zone=>({zone,checked:now,events:[event]}));
  const pack={id:area.region,saved:now,points:{[place.point]:point},zones};
  const context={place,places,guide,area,pack,mode:'Boat',now,day,slot,target:'reef-fish'};
  const present=outlook(context);
  assert.equal(present.fishing.score,1);
  assert.equal(present.comfortScore,1);
  for(const lost of [[],zones.slice(0,1).map(z=>({...z,events:[]})),zones.map(z=>({...z,checked:null,events:[]}))]){
    const missing={...context,pack:{...pack,zones:lost}},r=outlook(missing);
    assert.equal(r.checked,false);
    assert.equal(r.fishing.score,1);
    assert.equal(r.comfortScore,null);
    assert.equal(r.estimate.score,1);
    assert.ok(timeline(missing).filter(h=>h.t>=start && h.t<start+10800).every(h=>h.fishing===1 && h.comfort===null));
    const charter={...missing,mode:'Charter',styleGuide};
    assert.equal(outlook({...charter,pack}).fishing.score,1);
    const charterMissing=outlook(charter);
    assert.equal(charterMissing.fishing.score,1);
    assert.equal(charterMissing.comfortScore,null);
    assert.ok(timeline(charter).filter(h=>h.t>=start && h.t<start+10800).every(h=>h.fishing===1));
  }
  const clear=outlook({...context,pack:{...pack,zones:zones.map(z=>({...z,events:[]}))}});
  assert.equal(clear.checked,true);
  assert.equal(clear.comfortScore,2);
});

test('current surf and small craft notices stay visible on an elapsed Today trip',async()=>{
  const {trip}=await load('views'), {outlook,windowStart}=await load('day');
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const day='2026-12-28',slot=7,now=windowStart(day,18);
  for(const [id,zone,name,onset,land] of [
    ['san-diego','CAZ043','High Surf Advisory',12,['CAZ043']],
    ['morro-bay','CAZ340','High Surf Advisory',12,['CAZ340']],
    ['port-san-luis','CAZ340','High Surf Advisory',12,['CAZ340']],
    ['humboldt-bay','PZZ450','Small Craft Advisory',14,['CAZ103','CAZ104']],
    ['noyo-harbor','PZZ455','Small Craft Advisory',14,['CAZ109']],
    ['crescent-city','PZZ450','Small Craft Advisory',14,['CAZ101']],
    ['bodega-bay','PZZ540','Small Craft Advisory',14,['CAZ505']],
  ]){
    const place=places.ports.find(p=>p.id===id),area=places.areas.find(a=>a.region===place.region);
    const event={name,from:windowStart(day,onset),until:now+32400,expires:now+14400};
    const row=code=>({zone:code,checked:now,events:code===zone?[event]:[]});
    const pack={id:area.region,saved:now,points:{},zones:area.zones.map(row),shore:land.map(row),county:[row('CAC073')]};
    const ctx={place,places,area,pack,guide,mode:'Boat',day,slot,now,target:'reef-fish'};
    const r=outlook(ctx);
    assert.equal(r.warnings.length,0,id);
    const shown=String(trip({...ctx,r})).match(/data-current-alerts[^>]*>([\s\S]*?)<\/p>/)?.[1];
    assert.match(shown,new RegExp(name+'[\\s\\S]*National Weather Service'),id);
    assert.doesNotMatch(shown,/Warnings may be incomplete/,id);
  }
});

test('Trip leads with the selected warning and dates the separate notices in effect now',async()=>{
  const {trip}=await load('views'),{outlook,windowStart}=await load('day'),{useSpanish}=await load('ui');
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const place=places.ports.find(p=>p.id==='humboldt-bay'),area=places.areas.find(a=>a.region===place.region);
  const day='2026-12-29',slot=7,start=windowStart(day,slot),now=start-8*3600,change=start-4*3600;
  const advisory={name:'Small Craft Advisory',from:now-3600,until:change,expires:change};
  const storm={name:'Storm Warning',from:change,until:start+4*3600,expires:change};
  const row=zone=>({zone,checked:now,events:zone==='PZZ450'?[advisory,storm]:[]});
  const pack={id:area.region,saved:now,points:{},zones:area.zones.map(row),shore:['CAZ103','CAZ104'].map(row)};
  const c={place,area,places,guide,pack,mode:'Boat',target:'reef-fish',day,slot,now};
  const strip=(over={})=>{
    const ctx={...c,...over};
    return String(trip({...ctx,r:outlook(ctx)})).match(/data-current-alerts>([\s\S]*?)<\/p>/)?.[1] || '';
  };
  assert.match(strip(),/During this trip.*Dec 29.*7 am – 10 am PT.*Storm Warning.*Alerts now.*Dec 28 at 11:00 pm PT.*Small Craft Advisory/s);
  assert.match(strip(),/shmrn\.php\?mz=pzz450/);
  assert.doesNotMatch(strip(),/mz=pzz41[05]/);
  assert.match(strip({day:'2027-01-02'}),/Alerts now.*Small Craft Advisory/s);
  assert.doesNotMatch(strip({day:'2027-01-02'}),/Storm Warning|During this trip/);
  const events=pack.zones.find(z=>z.zone==='PZZ450').events;
  const {boatNotice}=await load('itinerary');
  const itinerary={notice:boatNotice,shown:true,back:13,key:'humboldt-bay:2026-12-29:7:reef-fish',route:{}};
  const end=start+6*3600;
  events.push({name:'Gale Watch',from:end,until:end+3600,expires:end});
  assert.doesNotMatch(strip(),/Gale Watch/);
  assert.match(strip({view:'trip',heat:true,itinerary}),/7 am–1 pm PT.*Gale Watch.*Alerts now/s);
  events.pop();
  events.shift();
  assert.match(strip(),/Storm Warning/);
  assert.doesNotMatch(strip(),/Alerts now|Small Craft Advisory/);
  storm.expires=now;
  assert.match(strip(),/Storm Warning \(Bulletin expired\).*Warnings may be incomplete/s);
  try {
    useSpanish(await load('spanish'));
    events.push(advisory);
    assert.match(strip(),/07:00|7:00/);
    assert.match(strip(),/Alertas en este momento.*23:00/s);
  } finally {useSpanish(undefined);}
});

test('a Boat warning includes the exact return without changing hourly weather or clearing incomplete checks',async()=>{
  const {evaluate,assess,windowStart}=await load('day');
  const day='2026-12-29',slot=13,start=windowStart(day,slot),end=start+10800,now=start-3600;
  const area={region:'morro-bay',zones:['PZZ645','PZZ670']},place={region:area.region,point:'central'};
  const point={windAt:now,seaAt:now,second:{windAt:now,seaAt:now,missing:[]},
    hours:[0,1,2,3].map(i=>[start+i*3600,i===3?30:4,6,90,2,10,2,9,9000])};
  const endsAtDeparture={name:'Small Craft Advisory',from:now,until:start,expires:end};
  const gale={name:'Gale Warning',from:end,until:end+3600,expires:end};
  const zones=area.zones.map(zone=>({zone,checked:now,events:[endsAtDeparture,gale]}));
  const pack={id:area.region,saved:now,points:{central:point},zones};
  const ctx={day,slot,now,area,place,mode:'Boat',pack};
  for(const delta of [-1,0,1]){
    gale.from=end+delta;
    const r=evaluate(ctx);
    assert.deepEqual(r.warnings.map(e=>e.name),delta<=0?['Gale Warning','Gale Warning']:[]);
    assert.equal(r.comfortScore,delta<=0?1:10);
    assert.equal(r.reason.includes('Gale Warning from 4:00 pm'),delta===0);
    assert.equal(r.metrics.wind,4,'return-hour wind is not a trip sample');
    assert.deepEqual(r.rows.map(row=>row[0]),point.hours.slice(0,3).map(row=>row[0]));
  }
  gale.from=end;
  assert.deepEqual(assess(ctx,end-3600,1).warnings,[],'the preceding hourly assessment stays half-open');
  assert.deepEqual(evaluate({...ctx,mode:'Charter'}).warnings,[]);
  for(const incomplete of [[{...zones[0],checked:null},zones[1]],zones.slice(0,1),[]]){
    const r=evaluate({...ctx,pack:{...pack,zones:incomplete}});
    assert.equal(r.checked,false);
    assert.notEqual(r.title,'Calmer at this point');
    assert.equal(r.comfortScore,null);
  }
  gale.expires=now;
  const expired=evaluate(ctx);
  assert.equal(expired.title,'Recheck the warning');
  assert.ok(expired.warnings.every(e=>e.expired));
});

test('Trip names the sustained wind limit only when it explains a rated Boat window',async()=>{
  const {trip}=await load('views'),{comfortWhy}=await load('reasons'),{outlook,windowStart}=await load('day');
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const place=places.ports.find(p=>p.id==='morro-bay'),area=places.areas.find(a=>a.region===place.region);
  const day='2026-12-18',slot=7,start=windowStart(day,slot),end=start+10800,now=start-3600;
  const reason=/Sustained wind reaches ([\d.]+) kt, above the reference boat’s 10 kt comfort limit/;
  const render=(wind,gust=11,swell=2,events=[])=>{
    const point={windAt:now,seaAt:now,second:{windAt:now,seaAt:now,missing:[]},
      hours:[0,1,2,3].map(i=>[start+i*3600,i===3?null:wind,i?gust:null,90,2,10,swell,9,9000])};
    const pack={id:area.region,saved:now,points:{[place.point]:point},zones:area.zones.map(zone=>({zone,checked:now,events}))};
    const ctx={day,slot,now,area,place,places,guide,mode:'Boat',view:'trip',target:'reef-fish',pack};
    const r=outlook(ctx);
    const why=String(trip({...ctx,r})).match(/<button class="why [^"]*"[^>]*>.*?<\/button>/s)[0];
    return {score:r.comfortScore,why,detail:String(comfortWhy(r,ctx))};
  };
  for(const [wind,expected] of [[10.1,'10.1'],[10.01,'10.01']]){
    const {score,why,detail}=render(wind);
    assert.equal(score,2);
    assert.equal(why.match(reason)?.[1],expected);
    if(wind===10.1)assert.match(detail,/wind of 10\.1 kt/);
    assert.match(why,/data-do="warnings".*Check the harbor bar before crossing\./s);
  }
  for(const [wind,gust,swell,expected] of [[10,11,2,5],[null,11,2,null],[10.1,null,2,null],[6,11,4.1,2],[10.1,16,2,2]]){
    const {score,why,detail}=render(wind,gust,swell);
    assert.equal(score,expected);
    assert.doesNotMatch(why,reason);
    if(swell>4)assert.match(detail,/swell of 4\.1 ft/);
  }
  const gale={name:'Gale Warning',from:end,until:end+3600,expires:end+3600};
  const {score,why,detail}=render(10.1,11,2,[gale]);
  assert.equal(score,1);
  assert.match(why,/Gale Warning from 10:00 am.*Check the harbor bar before crossing\./s);
  assert.doesNotMatch(why,reason);
  assert.match(detail,/Gale Warning/);
});

test('named forecasts use the destination zones for notices even when a nearby point serves the forecast',async()=>{
  const {forecast}=await load('coast'), {lookup}=await load('coast-names'), {windowStart}=await load('day');
  const places=await data('places'),day='2026-12-29',slot=7,start=windowStart(day,slot),now=start-13*3600;
  const notice=(name,from=now,until=start+3*3600)=>({name,from,until,expires:start});
  for(const [id,marine,unrelated,land,expected] of [
    ['g229920','PZZ545',null,'CAZ006','Small Craft Advisory'],
    ['g1659184','PZZ535','PZZ560','CAZ530','Small Craft Advisory'],
    ['g1661163','PZZ650','PZZ673','CAZ354',null],
  ]){
    const spot=lookup(id),area=places.areas.find(a=>a.region===spot.region);
    const pack={id:area.region,saved:now,points:{},zones:area.zones.map(zone=>({zone,checked:now,
      events:zone===marine?[expected?notice(expected):notice('Marine Weather Statement',now,start-3600)]:
        zone===unrelated?[notice(id==='g1661163'?'Small Craft Advisory':'Gale Warning')]:[]})),
    shore:[{zone:land,checked:now,events:[notice('High Surf Advisory',start-3600)]}],
    county:[{zone:'CAC111',checked:now,events:[]}]};
    const result=forecast(places,{spot,mode:'Boat',day,slot},pack,now,false);
    assert.deepEqual(result.state.warnings.map(w=>[w.zone,w.name]),
      [...expected?[[marine,expected]]:[],[land,'High Surf Advisory']],id);
    assert.match(String(result.alerts),/Coastal alerts during this trip.*High Surf Advisory/s);
    assert.doesNotMatch(String(result.alerts),/Gale Warning/);
    if(!expected){
      assert.match(String(result.alerts),/Marine Weather Statement.*National Weather Service/s);
      assert.doesNotMatch(String(result.alerts),/Small Craft Advisory/);
    }
  }
});

test('missing, stale and unreadable alert checks show an NWS link and retain readable notices',async()=>{
  const {trip}=await load('views'),{outlook}=await load('day'),now=1798510080;
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const place=places.ports.find(p=>p.id==='san-diego'),area=places.areas.find(a=>a.region===place.region);
  const clear={zone:'PZZ740',checked:now,events:[]};
  const other={...clear,zone:'PZZ745'};
  const surf={zone:'CAZ043',checked:now,events:[{name:'High Surf Advisory',from:now,until:now+7200,expires:now+3600}]};
  const show=(zones,shore,offline=false,id=area.region)=>{
    const ctx={now,area,place,places,guide,offline,mode:'Boat',day:'2026-12-28',slot:7,target:'reef-fish',
      pack:{id,zones:[...zones,other],shore,county:[{zone:'CAC073',checked:now,events:[]}]}};
    return String(trip({...ctx,r:outlook(ctx)})).match(/<p class="strip" data-current-alerts>[\s\S]*?<\/p>/)?.[0] ?? '';
  };
  for(const text of [show([],[]),show([clear],undefined),show([clear],[surf],true),show([clear],[surf],false,'morro-bay'),
    show([{...clear,checked:now-601}],[surf]),show([clear],[{...surf,events:[...surf.events,{name:'bad'}]}]),
    show([clear],[{...surf,events:[]},surf])]){
    assert.match(text,/Warnings may be incomplete/);
    assert.match(text,/href="https:\/\/www\.weather\.gov\/marine\/"/);
    assert.doesNotMatch(text,/No.*alert/);
  }
  assert.match(show([clear],[{...surf,events:[...surf.events,{name:'bad'}]}]),/High Surf Advisory/);
  assert.match(show([clear],[surf]),/High Surf Advisory/);
  assert.doesNotMatch(show([clear],[{...surf,events:[]}]),/data-current-alerts/);
});

test('the port and named place distinguish current, expired and saved bulletins by name',async()=>{
  const {trip}=await load('views'),{outlook,windowStart}=await load('day');
  const {forecast}=await load('coast'),{lookup}=await load('coast-names');
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const day='2026-12-29',slot=7,mode='Boat',start=windowStart(day,slot),now=start-13*3600;
  const event=(name,expires=now+3600,from=now-3600)=>({name,from,expires,until:start+7200});
  const row=(zone,events=[],checked=now)=>({zone,checked,events});
  const actual=event('High Surf Advisory'), expired=event('Coastal Flood Advisory',now-60);
  const future=event('High Surf Warning',now-60,start);
  const saved=event('Marine Weather Statement');
  const expectMarkers=text=>{
    assert.match(text,/High Surf Advisory · Marine Weather Statement \(Saved bulletin\) · Coastal Flood Advisory \(Bulletin expired\)/);
    assert.match(text,/Warnings may be incomplete/);
  };
  const place=places.ports.find(p=>p.id==='san-diego'),area=places.areas.find(a=>a.region===place.region);
  const pack={id:area.region,saved:now,zones:[row('PZZ740',[saved],null),row('PZZ745')],shore:[row('CAZ043',[actual,expired,future])]};
  const ctx={place,places,area,guide,pack,mode,day,slot,now,target:'reef-fish'};
  expectMarkers(String(trip({...ctx,r:outlook(ctx)})).match(/data-current-alerts>[\s\S]*?<\/p>/)[0]);
  const spot=lookup('g1661163');
  const named={...pack,id:spot.region,zones:[row('PZZ650',[saved],null)],shore:[row('CAZ354',[actual,expired,future])]};
  const result=String(forecast(places,{spot,mode,day,slot},named,now,false).alerts);
  expectMarkers(result);
  assert.match(result,/Coastal alerts during this trip.*High Surf Warning \(Bulletin expired\).*Check for updates/s);
});

test('Trip readings use the same selected swell pairs and local forecast links as Hourly', async () => {
  const [views, day, places, guide] = await Promise.all([load('views'), load('day'), data('places'), data('guide')]);
  guide.species = (await load('places')).tripCatalog(guide.species, true);
  const place = places.ports.find(p => p.id === 'morro-bay'), area = places.areas.find(a => a.region === place.region);
  const date = '2027-01-02', start = day.windowStart(date, 13), now = start - 24 * 3600;
  const gap = /Missing swell data\./, links = html => [...html.matchAll(/href="(https:\/\/forecast\.weather\.gov\/shmrn\.php\?mz=[^"]+)"/g)].map(m => m[1]);
  const readings = (view, ctx) => String(view.trip(ctx)).match(/<section class="card readings">[\s\S]*?<\/section>/)[0];
  // The fixed reader from before the Trip swell link, not the penultimate edition.
  const earlier = await import(pathToFileURL(join(root, 'views.4aeca9b5f6e8ce56.js')));
  const expected = ['pzz645', 'pzz670'].map(z => `https://forecast.weather.gov/shmrn.php?mz=${z}`);
  for (const [absent, missingZones] of [[[13, 14, 15], false], [[14], false], [[14], true], [[16], false], [[], false]]) {
    const selected = absent.some(h => h < 16);
    const hours = Array.from({length: 24}, (_, h) => [start + (h - 13) * 3600, 4, 6, 90, 2, 10, ...(absent.includes(h) ? [null, null] : [0, 9]), 20000]);
    const point = {hours, windAt: now - 3600, seaAt: now - 3600, second: {windAt: now - 3600, seaAt: now - 3600, missing: []}};
    const waters = missingZones ? {...area, zones: []} : area;
    const pack = {id: area.region, saved: now, buoys: [], tides: {}, shore: [],
      zones: waters.zones.map(zone => ({zone, checked: now - 60, events: []})), points: {[place.point]: point}};
    const input = {place, places, area: waters, guide, view: 'trip', mode: 'Boat', target: 'reef-fish', day: date, slot: 13, now, pack};
    const ctx = {...input, r: day.outlook(input)};
    const saved = structuredClone(hours), trip = readings(views, ctx), hourly = String(views.panel('hours', ctx));
    assert.equal(gap.test(trip), selected);
    assert.equal(gap.test(hourly), selected);
    assert.deepEqual(links(trip), selected && !missingZones ? expected : []);
    assert.deepEqual(links(trip), links(hourly));
    assert.equal((hourly.match(/class="chosen"/g) || []).length, 3);
    assert.equal((hourly.match(/<tbody>[\s\S]*?<\/tbody>/)[0].match(/<tr\b/g) || []).length, 24);
    assert.deepEqual(hours, saved);
    assert.doesNotMatch(readings(earlier, ctx), gap);
    assert.equal(hourly, String(earlier.panel('hours', ctx)));
  }
});

test('changing language keeps the hours, zone and official name of a marine warning and a copied trip',async()=>{
  const {hazard,tr,useSpanish}=await load('ui');
  const {warnings,planPath}=await withBulletins();
  const {address}=await load('sharing');
  const {assess,windowStart}=await load('day');
  const day='2026-12-20',start=windowStart(day,10),now=start-3600;
  const event={from:start,until:start+14400,expires:start+10800,name:'Gale Warning'};
  const zones=[{zone:'PZZ645',checked:now,events:[event]}];
  const area={name:'Morro Bay',region:'morro-bay',zones:['PZZ645']};
  const ctx={now,area,mode:'Boat',place:{id:area.region,region:area.region},target:'reef-fish',
    day,slot:10,view:'trip',pack:{id:area.region,zones}};
  const render=()=>String(warnings({...ctx,r:{...assess(ctx,start,3),slot:ctx.slot}}));
  const link=()=>new URL(address(ctx),'https://sc.test');
  const en=link();
  assert.equal(en.searchParams.get('lang'),'en');
  assert.match(render(),/PZZ645.*Gale Warning.*10:00 am PT.*2:00 pm PT.*expires.*1:00 pm PT/s);
  const surf={
    'High Surf Advisory':'Advertencia de fuerte oleaje',
    'High Surf Warning':'Aviso de fuerte oleaje',
    'High Surf Watch':'Vigilancia de fuerte oleaje',
  };
  const closures={
    'High-surf closure at San Simeon Pier and the lower parking lot at Hearst Beach.':'El muelle de San Simeon y el estacionamiento inferior de Hearst Beach están cerrados por fuerte oleaje.',
    'State Parks posted a high-surf closure at Spooners Cove on Dec 18, 2026. Corallina Cove access is closed for erosion. Skip both until':'Parques Estatales anunció el cierre de Spooners Cove por fuerte oleaje el 18 de diciembre de 2026. El acceso a Corallina Cove está cerrado por erosión. Evita ambos hasta que',
    'confirms reopening. High-surf notice on Dec 18, 2026 at Spooners.':'confirme la reapertura. Aviso por fuerte oleaje el 18 de diciembre de 2026 en Spooners.',
  };
  for(const name of Object.keys(surf)) assert.equal(hazard(name),name);
  for(const name of Object.keys(closures)) assert.equal(tr(name),name);
  try{
    useSpanish(await load('spanish'));
    const es=link();
    assert.equal(es.searchParams.get('lang'),'es');
    assert.equal(new URL(planPath(ctx),'https://sc.test').searchParams.get('lang'),'es');
    es.searchParams.set('lang','en');
    assert.equal(es.href,en.href);
    assert.equal(hazard('Gale Watch'),'Vigilancia de galerna');
    for(const [name,text] of Object.entries(surf)) assert.equal(hazard(name),text);
    for(const [name,text] of Object.entries(closures)) assert.equal(tr(name),text);
    assert.equal(hazard('Other advisory'),'Other advisory');
    assert.match(render(),/PZZ645.*Aviso de galerna.*\(Gale Warning\).*10:00 PT.*14:00 PT.*vence.*13:00 PT/s);
    assert.match(render(),/no autorizan la salida/);
  }finally{useSpanish(undefined);}
});

test('a shared camera or reef angle is bounded by this chart and current candidates',async()=>{
  const {focus,resume}=await load('sharing');
  const app=await printed();
  assert.ok(app.includes('import("./'+file('sharing')+'")'));
  assert.match(app,/framed\?\.page === page \|\| incoming/);
  assert.match(app,/Reconnect to compare spots/);
  const ctx={view:'map',place:{id:'monterey'},heat:true,mode:'Boat',mapData:{frame:[100,200,1500,800]},
    mapCamera:{place:'monterey',x:462.542,y:501.4,across:5294.21,adjusted:true},now:999,r:{start:1000}};
  const calls=[],map={center:(...args)=>calls.push(args)},live=()=>false;
  const code=focus(ctx);
  assert.equal(code,'m1-46254-50140-5294');
  await resume(ctx,map,'m1-150001-50140-5294',live);
  await resume(ctx,map,code,live);
  assert.deepEqual(calls,[[462.54,501.4,5294]]);
  const mark={letter:'B',x:521,y:720},spot={title:'Spot B'};
  Object.assign(ctx,{closeUp:mark,turn:'711',pick:async()=>spot});
  map.picks=[mark];
  const saved=focus(ctx);
  assert.equal(saved,'s1-B-52100-72000-711');
  assert.equal(await resume(ctx,map,saved.replace('52100','52101'),live),undefined);
  assert.equal(await resume(ctx,map,saved,()=>true),undefined);
  assert.deepEqual(await resume(ctx,map,saved,live),{spot,point:mark,angle:711});
  assert.equal(await resume({...ctx,now:11800},map,saved,live),undefined);
});

test('the share poster keeps the trip and aggregate fleet distinct and private fields out',async()=>{
  const {copy}=await load('share-image');
  const start=Date.parse('2026-12-17T15:00:00Z')/1000;
  const context={
    place:{name:'Monterey',id:'monterey'},view:'trip',mode:'Boat',slot:7,heat:true,pack:{saved:start-200},
    r:{start,title:'Calmer at this point',reason:'Check back.',checked:true,card:{name:'Reef fish (rockfish, lingcod, cabezon)'},
      comfortScore:null,estimate:{score:4},fishing:{score:4.1}},
    messages:[{text:'PRIVATE'}],member:{name:'PRIVATE'},pin:{name:'PRIVATE'},diveLimit:9876,
    guide:{history:{monterey:{group:'Monterey',year:2025,kept:32188,rows:['PRIVATE']}}}
  };
  const trip=copy(context),port=copy({...context,view:'port'});
  assert.match(trip.date,/Dec 17, 2026.*7 am – 10 am PT/);
  assert.equal(trip.comfortLabel,'Est. comfort');
  assert.equal(trip.comfort,4);
  assert.equal(trip.fishing,4.1);
  assert.equal(trip.catchTotal,null);
  assert.equal(port.catchTotal,'32,188');
  assert.match(port.detail,/Monterey area · CDFW 2025/);
  const route={complete:true,worst:2,arrive:start+16080,stops:[
    {letter:'C',arrive:start+1200,leave:start+5700},
    {letter:'A',arrive:start+6500,leave:start+12720}
  ]};
  const {boatNotice}=await load('itinerary');
  const plan={speed:18,back:12,route,ramp:{name:'Public launch'},notice:boatNotice};
  const area={region:'coast',zones:['Outer']};
  const pack={id:area.region,zones:[{zone:'Outer',checked:start-200,events:[]}]};
  const share=()=>copy({...context,view:'map',now:start,area,pack,
    place:{...context.place,region:area.region},itinerary:plan},plan);
  assert.equal(share().draft,'Draft');
  assert.match(share().condition,/exceed the reference boat’s limits/);
  assert.equal(trip.draft,'');
  route.worst=3;
  assert.equal(share().draft,'');
  assert.equal(share().estimate,'Est. return 11:28 am');
  assert.match(share().date,/Back by 12 pm PT/);
  assert.deepEqual(share().visits.map(s=>s.letter+': '+s.out),['C: 8:35 am','A: 10:32 am']);
  route.worst=2;
  assert.equal(share().estimate,'');
  assert.deepEqual(share().visits,[]);
  assert.doesNotMatch(share().date,/Leave|Back by/);
  assert.match(share().message,/2 out of 10/);
  route.complete=false;
  assert.match(share().message,/hours are missing/);
  route.warning='Gale Watch';
  assert.match(share().message,/Gale Watch.*return/);
  assert.doesNotMatch(JSON.stringify([trip,port,share()]),/PRIVATE|9876/);
});
test('a portrait map export fits the same public marks in the post and story',async()=>{
  const {chartCrop}=await load('share-image');
  const pins=[{x:45,y:181,letter:'A'},{x:324,y:383,letter:'B'},{x:291,y:322,letter:'C'}];
  for(const h of [410,560]){
    const {marks,cols,scale,left,top}=chartCrop(390,656,h,pins,true);
    assert.equal(marks.length,3);
    assert.ok(cols<800);
    for(const [i,p] of marks.entries()){
      assert.equal(p.letter,pins[i].letter);
      assert.ok(p.x>=39 && p.x<=cols-39 && p.y>=39 && p.y<=h-39);
      assert.equal(p.x,left+pins[i].x*scale);
      assert.equal(p.y,top+pins[i].y*scale);
    }
    const raw=chartCrop(390,656,h,[],false);
    assert.equal(raw.cols,1080);
    assert.equal(raw.left,0);
    assert.equal(raw.top,(h-raw.scale*656)/2);
  }
});
test('edge marks stay on the chart side of the key at different aspect ratios',async()=>{
  const {chartCrop}=await load('share-image');
  for(const [w,b] of [[320,656],[390,656],[1440,782],[1366,600],[412,915]]){
    for(const h of [410,560])for(const water of [false,true]){
      const pins=[{x:28,y:28},{x:w-28,y:b-28}];
      const {cols,marks}=chartCrop(w,b,h,pins,water);
      for(const p of marks)assert.ok(p.x>40 && p.y>40 && p.x<cols-40 && p.y<h-40);
    }
  }
});

test('the Spot return stays unselected when unavailable; direct entry keeps its default', async t => {
  const [{designer}, {windowStart}]=await Promise.all(['itinerary','day'].map(id=>load(id)));
  t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-18T14:00:00Z')});
  const depart=(id,day,slot)=>({place:{id},day,slot,r:{start:windowStart(day,slot),card:{id:'halibut',name:'California halibut'}}});
  const render=(ctx,spot)=>String(designer(ctx,[],[0,0],null,null,spot).content);
  const selected=markup=>markup.match(/<select name="back">(.*?)<\/select>/s)[1].match(/<option value="([^"]*)" selected[^>]*>(.*?)<\/option>/)?.slice(1);
  const morro=depart('morro-bay','2026-12-18',13);
  assert.equal(selected(render(morro,false))[0],'18');
  assert.equal(selected(render(morro,true))[0],'16');
  const other=depart('port-san-luis','2026-12-19',8);
  assert.equal(selected(render(other,true))[0],'11');
  const late=depart('morro-bay','2026-12-18',17), unavailable=render(late,true);
  assert.deepEqual(selected(unavailable),['','8 pm · Unavailable']);
  assert.match(unavailable,/<option value="" selected disabled>/);
  assert.match(unavailable,/<span data-day-period>5 pm – 8 pm<\/span>/);
  assert.match(unavailable,/<option value="19"/); // 7 pm is offered, but not chosen.
  assert.match(unavailable,/<div data-day-output aria-live="polite"><\/div>/);
});

test('opening from a Spot keeps a same-trip shared return over an earlier editor choice', async t => {
  const [{designer,launches,restoreCourse,routeCode},{windowStart},{shortlist}]=await Promise.all(['itinerary','day','spots'].map(id=>load(id)));
  const day='2026-12-18',slot=10,start=windowStart(day,slot),now=start-3600;
  t.mock.timers.enable({apis:['Date'],now:now*1000});
  const place={id:'morro-bay',region:'local',center:[-120.85,35.36]},frame=[85800,206500,2200,3200];
  const ctx={place,day,slot,mode:'Boat',view:'map',heat:true,target:'halibut',r:{start,card:{id:'halibut',name:'California halibut'}}};
  const cells=[[265,581],[311,519],[209,625]].map(([x,y])=>({x,y,distance:5200}));
  const picks=shortlist(cells,frame[1]),ramp=launches(place.id)[0];
  const editor=(fromSpot=true)=>designer(ctx,picks,frame,()=>[0,0],()=>{},fromSpot);
  const selected=fromSpot=>String(editor(fromSpot).content).match(/<select name="back">.*?<option value="(\d+)" selected[^>]*>/s)?.[1];
  const fields={'[name=launch]':{value:ramp.id},'[name=back]':{value:13,name:'back'},'[name=speed]':{value:12},
    '[data-day-output]':{},'[data-day-period]':{}};
  const form={querySelector:selector=>fields[selector]};
  globalThis.document={querySelector:()=>null};
  t.after(()=>{delete globalThis.document;});
  editor().mount({querySelector:()=>form});
  fields['[name=back]'].value=14;
  form.onchange({target:fields['[name=back]']});
  assert.equal(selected(true),'14');

  const code=routeCode(ramp,17,18,'CBA',picks,frame);
  ctx.itinerary=restoreCourse(ctx,code,cells,frame,now,()=>null);
  assert.ok(ctx.itinerary?.shown);
  assert.equal(ctx.itinerary.back,17);
  assert.equal(selected(false),'17');
  assert.equal(selected(true),'17');
  ctx.itinerary.shown=false;
  assert.equal(selected(true),'17');
});

test('plan and downloadable image retain the alert covering the return',async()=>{
  const {orderDay,launches}=await load('itinerary');
  const {windowStart}=await load('day');
  const {copy}=await load('share-image');
  const start=windowStart('2026-12-20',7),back=start+12*3600;
  const ramp={letter:'R',xy:[-121,35.5],name:'Public ramp'},marks=[{letter:'A',xy:[-121,35.55]}];
  const alerts=[{name:'Small Craft Advisory',from:start-7200,until:back-3600},
    {name:'Gale Watch',from:back-3600,until:back+3600},
    {name:'Too late',from:back+1,until:back+3600}];
  const at=(_,t)=>({comfort:1,checked:true,warnings:alerts.filter(e=>e.from<t+3600 && e.until>t)});
  const plan=end=>orderDay({start,back:end,speed:12},ramp,marks,at)[0];
  const route=plan(back);
  assert.equal(plan(back-7200).warning,'Small Craft Advisory');
  assert.equal(route.warning,'Small Craft Advisory · Gale Watch');
  assert.match(route.bulletin,/until 6:00 pm.*Gale Watch from 6:00 pm/);
  assert.equal(plan(back-3600).warning,route.warning);
  // On the chart, a 7 am–7 pm trip used to open only the 7–10 am notice.
  const {assess}=await load('day');
  const {warnings,mapClock}=await withBulletins();
  const {boatNotice}=await load('itinerary');
  const now=start-3600;
  const events=[...alerts,{from:back,until:back+3600,name:'Storm Watch'},
    {from:start-3600,until:start,name:'Before'}].map(e=>({...e,expires:back+3600}));
  const chart={mode:'Boat',view:'map',heat:true,target:'reef-fish',slot:7,day:'2026-12-20',now,
    place:{id:'morro-bay',region:'coast'},area:{name:'Morro Bay',zones:['Outer'],region:'coast'},
    pack:{id:'coast',zones:[{zone:'Outer',checked:now,events}]}};
  chart.r={...assess(chart,start,3),slot:7};
  chart.itinerary={notice:boatNotice,shown:true,back:19,key:'morro-bay:2026-12-20:7:reef-fish',route};
  const itinerary={...chart.itinerary,ramp,speed:12};
  const art=copy({...chart,place:{...chart.place,name:'Morro Bay'},itinerary,
    r:{...chart.r,card:{name:'Reef fish'},fishing:{score:3}}},itinerary);
  assert.equal(art.draft,'Draft');
  assert.match(art.message,/Small Craft Advisory · Gale Watch · Storm Watch/);
  assert.doesNotMatch(art.message,/Too late|Before/);
  const notice=()=>String(warnings(chart)).split('Other times');
  const [active,other]=notice();
  assert.match(active,/7 am–7 pm PT.*Draft only.*During this trip.*Small Craft Advisory.*Gale Watch.*Storm Watch/s);
  const summary=active.split('Change departure')[0];
  assert.match(summary,/Small Craft Advisory until 6:00 pm · Gale Watch from 6:00 pm · Storm Watch from 7:00 pm/);
  assert.doesNotMatch(active,/Too late|Before/);
  // The same itinerary remains on screen when the crew checks Trip or Port.
  const {planPath}=await load('views');
  const {useSpanish}=await load('ui');
  try{
    for(const lang of [undefined,await load('spanish')]){
      useSpanish(lang);
      const ordered=String(warnings(chart));
      for(const view of ['trip','port']){
        const tab={...chart,view};
        assert.equal(String(warnings(tab)),ordered);
        assert.doesNotMatch(planPath(tab),/[?&]plan=/);
        for(const mismatch of [{mode:'Shore'},{view:'map',heat:false},{day:'2026-12-21'},
          {slot:10},{target:'halibut'},{place:{...chart.place,id:'avila'}},
          {itinerary:{...tab.itinerary,shown:false}},{itinerary:undefined}]){
          const other={...tab,...mismatch};
          assert.equal(String(warnings(other)),String(warnings({...other,itinerary:undefined})));
          assert.doesNotMatch(String(warnings(other)).split(/<h3>(?:After this trip|Después de este viaje)|<details/)[0],/Gale Watch|Storm Watch/);
        }
      }
    }
  }finally{useSpanish(undefined);}
  events[1].from-=1800;
  assert.match(notice()[0],/Gale Watch from 5:30 pm/);
  assert.match(other,/Too late.*Before/s);
  assert.match(String(mapClock(chart)),/data-do="warnings".*7 am–7 pm.*Draft · Small Craft Advisory/s);
  events[1].expires=now;
  assert.match(notice()[0],/fresh check.*Gale Watch.*Bulletin expired/s);
  chart.itinerary.shown=false;
  const [during,after]=String(warnings(chart)).split('<h3>After this trip');
  assert.doesNotMatch(during,/Gale Watch|Storm Watch|Draft/);
  assert.match(after,/Gale Watch.*Storm Watch/s);
  assert.match(String(mapClock(chart)),/data-do="window" aria-description="7 am – 10 am PT".*data-map-period>7–10 am</s);
  chart.now=start+3600;
  Object.assign(chart.pack.zones[0],{events:[],checked:chart.now});
  for(const [complete,reason] of [[true,'Rough ride'],[false,'Recheck']]){
    chart.itinerary={...chart.itinerary,shown:true,route:{complete,worst:2}};
    const face=String(mapClock(chart)).replace(/<[^>]*>/g,'');
    assert.match(face,/7 am–7 pm/);
    assert.match(face,/Window started/);
    assert.ok(face.includes('Draft · '+reason),face);
  }
  assert.ok(!launches('long-beach').some(p=>p.id===89));
});

test('reopen a trip without its fragment, reject a contradictory copy and omit private notes',async()=>{
  const {address,restoreLink}=await load('sharing');
  const trip={place:'morro-bay',mode:'Shore',day:'2026-12-18',slot:7,target:'surfperch',notes:'private'};
  const link=new URL(address(trip),'https://example.org');
  assert.equal(link.pathname,'/');
  assert.equal(link.search,'?place=morro-bay&lang=en&card=Shore.2026-12-18.7.surfperch');
  const hash=link.hash;
  assert.equal(hash,'#seeDay:trip:Shore:2026-12-18:7:surfperch');
  assert.equal(restoreLink(link),hash);
  link.hash='';
  assert.equal(restoreLink(link),hash);
  link.hash=hash.replace('Shore','Boat');
  assert.equal(restoreLink(link),'#seeDay:invalid');
  link.hash='';
  link.searchParams.append('card','duplicate');
  assert.equal(restoreLink(link),'#seeDay:invalid');
});
test('opening a shared chart shows only a verified place and requested start, never an elapsed or contradictory trip',async t=>{
  const {opening,restoreLink}=await load('sharing');
  t.mock.method(Date,'now',()=>Date.parse('2026-12-18T15:01:00Z'));
  const place={name:'Morro Bay',id:'morro-bay',group:'Central'};
  const screen=(day,slot,hash='',target=place)=>{
    const link=new URL('https://example.org/?place=morro-bay&view=map&layer=species&card=Boat.'+day+'.'+slot+'.reef-fish'+hash);
    link.hash=restoreLink(link);
    link.searchParams.delete('card');
    const splash={innerHTML:''};
    opening({querySelector:()=>splash},target,link);
    return splash.innerHTML;
  };
  const view=screen('2026-12-18',10);
  assert.match(view,/Morro Bay/);
  assert.match(view,/morro-bay\.webp/);
  assert.match(view,/Boat.*Dec 18.*10 am PT/);
  assert.match(view,/Checking forecast/);
  assert.doesNotMatch(view,/\/10|estimated return|no alerts|all clear/i);
  assert.equal(screen('2026-12-18',7),'');
  assert.equal(screen('2026-12-25',10),'');
  assert.equal(screen('2026-12-18',10,'#seeDay:map:Boat:2026-12-18:13:reef-fish'),'');
  assert.equal(screen('2026-12-18',10,'',{...place,id:'monterey'}),'');
});
test('an opened card offers a direct choice of a trip of my own',async()=>{
  const {top}=await load('views');
  const trip={place:{id:'monterey',name:'Monterey'},view:'trip'};
  assert.doesNotMatch(String(top(trip)),/Plan my own/);
  assert.match(String(top({...trip,fromCard:true})),/data-do="places" aria-label="Plan my own trip/);
});

test('only supported local encoders offer a clip and it follows the selected order and deadline',async()=>{
  const {movieType,sequence}=await load('share-image');
  const browser={HTMLCanvasElement:class {captureStream(){}},MediaRecorder:{isTypeSupported:type=>type.includes('vp8')}};
  assert.equal(movieType(browser),'video/webm;codecs=vp8');
  assert.equal(movieType({}),undefined);
  assert.equal(movieType({...browser,MediaRecorder:{isTypeSupported:()=>false}}),undefined);
  const day=Date.parse('2026-12-17T15:00:00Z')/1000;
  const stops=Array.from('CAB',(letter,i)=>({letter,arrive:day+1800+3600*i,leave:day+3600+3600*i}));
  const plan={ramp:{name:'Morro Bay Public Launch'},back:13,route:{stops,arrive:day+5*3600,order:'CAB'}};
  const pins=stops.map((p,i)=>({name:p.letter,x:50+200*i,y:420}));
  const result=sequence(plan,7,pins);
  assert.deepEqual([1,2,3].map(i=>result.at((i+.5)*result.duration/5).pin),pins);
  assert.deepEqual([1,2,3].map(i=>result.at((i+.5)*result.duration/5).column),[417,647,877]);
  assert.equal(result.at(99999).detail,'By 1 pm PT · 60 min spare');
  assert.throws(()=>sequence(plan,7,pins.toReversed()));
});

test('all 39 coast illustrations keep both old sizes and use the new addresses in guest views',async()=>{
  const {directory:list}=await load('picker');
  const {directory}=edition;
  const pins=JSON.parse(await read(new URL('guest.json',kit))).files;
  const ids=[...directory.areas,...directory.ports].map(p=>p.id);
  assert.equal(ids.length,39);
  const picker=['North','Central','South','areas'].map(coast=>String(list({
    places:directory,search:'',list:coast==='areas'?'areas':'ports',coast,mode:'Boat'
  }))).join('');
  for(const id of ids)for(const thumb of [true,false]){
    const prefix='art/coasts/'+(thumb?'small/':'');
    const old=prefix+id+'.webp',next=prefix+'ivory-'+id+'.webp';
    assert.ok(edition.staticFiles.includes(old) && edition.staticFiles.includes(next),id);
    if(thumb)assert.ok(picker.includes('src="'+scope+next+'"'),id);
    for(const name of [old,next]){
      const bytes=await readFile(new URL('client'+scope+name,kit));
      assert.equal(bytes.toString('ascii',8,12),'WEBP');
      assert.equal(createHash('sha256').update(bytes).digest('hex'),pins['client'+scope+name]);
    }
  }
  for(const id of ['views','places','share-image'])assert.ok((await read(join(root,file(id)))).includes('ivory-'),id);
});

test('a shared depth picture keeps the compass and key inside the frame',async t=>{
  const {render}=await load('share-image');
  const relief={width:960,height:592,hasAttribute:name=>name==='data-drift',
    getAttribute:()=>'Spot A · Surveyed bottom · 25 to 114 ft'};
  const noop=()=>{},views=[];
  const pen={save:noop,restore:noop,beginPath:noop,roundRect:noop,clip:noop,fill:noop,fillRect:noop,
    rect:(x,y,w,h)=>{pen.crop=[y,y+h];},measureText:()=>({width:50}),fillText:noop,
    drawImage:(src,...args)=>{if(src===relief && args.length===4)views.push(args);}};
  const image={getContext:()=>pen,setAttribute:(k,v)=>{image[k]=v;}};
  class Icon{naturalWidth=80;async decode(){}}
  assert.equal(typeof document,'undefined');
  assert.equal(typeof HTMLImageElement,'undefined');
  t.after(()=>{delete globalThis.document;delete globalThis.HTMLImageElement;});
  globalThis.HTMLImageElement=Icon;
  globalThis.document={fonts:{ready:Promise.resolve()},querySelector:()=>new Icon(),createElement:()=>image};
  const ctx={view:'map',mode:'Boat',place:{name:'Morro Bay'},slot:7,heat:true,
    spot:{title:'Spot A'},closeUp:{letter:'A',relief},
    r:{start:1797948000,card:{name:'Reef fish'},fishing:{score:4},comfortScore:5,reason:'Check back.',title:'Breezy'}};
  for(const height of [1350,1920]){
    const card=await render(ctx,null,height);
    assert.equal(views.length,1);
    const [x,y,w,h]=views.pop();
    assert.ok(x>=0 && x+w<=1080 && y>=pen.crop[0] && y+h<=pen.crop[1]);
    assert.equal(w*592,h*960);
    assert.match(card['aria-label'],/25 to 114 ft.*15 MIN DRIFT EXAMPLE.*Not for navigation/);
  }
});

test('a crab spot keeps the guide in the sheet, the share menu and the picture',async()=>{
  const {access,shoreView}=await load('shore'),{project}=await load('map');
  const {menu}=await load('sharing'),{copy}=await load('share-image');
  const guide=await data('guide'),place=(await data('places')).ports.find(p=>p.id==='morro-bay');
  const {frame}=JSON.parse(await read(new URL('client'+scope+'maps/morro-bay.json',kit)));
  for(const target of ['dungeness','surfperch']){
    const crab=target==='dungeness',start=1797606000;
    const ctx={guide,place,target,heat:true,view:'map',mode:'Shore',slot:7,day:'2026-12-18',
      now:start-600,pack:{saved:start-700},r:{start,card:guide.species.find(s=>s.id===target),
      checked:true,warnings:[],fishing:{score:4},title:'Calmer at this point',reason:'Check back.',style:{grid:{name:'Morro Rock'},feet:2,period:10}}};
    const choices=access(ctx,'soft',frame,project,(_,y)=>y>840);
    const closeUp=choices.find(p=>p.letter==='P'),spot=shoreView(ctx,choices,'P');
    const trip={...ctx,closeUp,spot};
    for(const sheet of [spot.content,menu(trip,false)]){
      const html=String(sheet);
      assert.equal(html.includes('href="'+scope+'species/dungeness" target="_blank" rel="noopener noreferrer"'),crab);
      assert.equal(html.includes('https://wildlife.ca.gov/Fishing/Ocean/Health-Advisories'),crab);
    }
    const picture=copy(trip);
    assert.equal(/dated guide.*health closure.*CDFW/i.test(picture.guide),crab);
    assert.match(picture.limit,/mapped restriction/);
    assert.equal(picture.fishing,null);
  }
});

test('the dive map, the species picker, Trip and the picture give one target check, and it never hides a warning',async()=>{
  const {diveTarget}=await load('source-links'),{cards,screenDive}=await load('dive'),{copy}=await load('share-image');
  const {panel,trip,tripSummary}=await load('views'),{outlook,windowStart}=await load('day'),{tripCatalog}=await load('places');
  const {choicePanel}=await load('trip-choices');
  const styleGuide=await load('conditions'),[places,guide]=await Promise.all(['places','guide'].map(data));
  guide.species=tripCatalog(guide.species,true);
  const day='2026-12-27',slot=10,now=windowStart(day,slot)-4*86400,words='Choose another target for spearfishing.';
  const read=(target,mode,port='santa-cruz',events=[])=>{
    const place=places.ports.find(p=>p.id===port),area=places.areas.find(a=>a.region===place.region);
    const point={windAt:now,seaAt:now,hours:Array.from({length:120},(_,i)=>[now+i*3600,4,6,90,2,10,2,9,9000])};
    const pack={id:place.region,saved:now,points:{[place.point]:point},buoys:[],zones:area.zones.map(zone=>({zone,checked:now,events})),
      shore:[{zone:'CAZ529',checked:now,events:[]}]};
    const ctx={places,place,area,guide,pack,day,slot,now,target,mode,view:'trip',heat:true,styleGuide:mode==='Boat'?undefined:styleGuide};
    return {...ctx,r:outlook(ctx)};
  };
  const count=(text,part)=>String(text).split(part).length-1;
  // Every fish of the catalog, in every style: only the three the dive map rejects, and only for a diver.
  for(const {id} of [...guide.species,{id:'salmon'}])for(const mode of ['Shore','Spearfishing','Boat','Charter'])
    assert.equal(!!diveTarget(id,mode),mode==='Spearfishing' && ['lobster','dungeness','salmon'].includes(id),id+' '+mode);
  const gale={name:'Gale Warning',from:now,until:now+9*86400,expires:now+9*86400};
  for(const [target,mode] of [['dungeness','Spearfishing'],['halibut','Spearfishing'],['dungeness','Boat'],['dungeness','Shore']])for(const events of [[],[gale]]){
    const ctx=read(target,mode,'santa-cruz',events),shown=target==='dungeness' && mode==='Spearfishing',label=[target,mode,events.length].join(' ');
    for(const sheet of [trip(ctx),tripSummary('Santa Cruz',ctx.r.start,slot,mode,ctx.r.card),panel('scores',ctx)])assert.equal(count(sheet,words),+shown,label);
    const options=String(choicePanel('target',ctx)).match(/<button class="option"[\s\S]*?<\/button>/g);
    for(const option of options)assert.equal(option.includes(words),mode==='Spearfishing' && /setTarget:(dungeness|salmon|lobster)"/.test(option),label);
    const picture=copy(ctx);
    assert.equal(picture.unfit||'',shown?words:'',label);
    assert.equal(!!picture.guide,target==='dungeness',label);
    if(mode==='Spearfishing')assert.equal(/Gale Warning/.test(picture.message),!!events.length,label);
    else continue;
    for(const key of ['list','1']){
      const content=String(cards(ctx,[{letter:'1',name:'Twin Lakes',x:1,y:1,order:0,reason:'Set your max depth',parking:'Lot',url:'https://example.com/'}],key).content);
      assert.equal(count(content,words),+shown,label);
      assert.equal(count(content,'Gale Warning · no dive recommendation.'),events.length,label);
      assert.equal(count(content,'Health closure in the dated guide'),+shown,label);
    }
  }
  // The seafloor alone names no fish, and neither does the yearly port picture.
  const map={...read('dungeness','Spearfishing'),view:'map'};
  assert.equal(copy(map).unfit,words);
  assert.ok(!copy({...map,heat:false}).unfit);
  assert.equal(screenDive({...map,target:'lobster'},{}),diveTarget('lobster'));
  // Beside a rejected target stands what the water says, with a depth set or not. It asks for no depth. A target that fits still does.
  const calm={grid:{name:'Reef'},feet:1,period:8,wind:4,gust:6},r={...map.r,warnings:[],checked:true,recent:true};
  const depth='Set your maximum depth to filter chart readings.',missing='Local conditions incomplete. Compare chart details only.';
  const exposed='Exposed conditions · no dive recommendation.',started='Window started. Choose a future departure.';
  for(const [change,style,says] of [
    [{},calm,''],
    [{offline:true},calm,'Offline. Recheck conditions before comparing.'],
    [{r:{warnings:[gale]}},calm,'Gale Warning · no dive recommendation.'],
    [{r:{checked:false}},calm,'Recheck marine bulletins before comparing.'],
    [{now:r.start},calm,started],
    [{r:{recent:false}},calm,missing],[{},undefined,missing],[{},{...calm,grid:undefined},missing],[{},{...calm,partial:true},missing],
    [{},{...calm,feet:3},exposed],[{},{...calm,feet:1.5,period:14},exposed],[{},{...calm,wind:11},exposed],[{},{...calm,gust:16},exposed],
    [{},{...calm,lead:{rain:3,hours:8}},'Check visibility in person before comparing.']
  ])for(const diveLimit of [undefined,20]){
    const at=target=>({...map,...change,r:{...r,...change.r,style},target,diveLimit}),label=JSON.stringify([change.now||change,style,diveLimit]);
    for(const target of ['dungeness','salmon','lobster'])for(const key of ['list','1']){
      const content=String(cards(at(target),[{letter:'1',name:'Twin Lakes',x:1,y:1,order:0,reason:'Set your max depth',parking:'Lot',url:'https://example.com/'}],key).content);
      // A notice leads the card and opens to its hours. Every other line stands under the target check.
      const known=content.match(/<summary class="notice">[\s\S]*?<strong>([^<]*)<\/strong>/)?.[1];
      assert.equal(known,at(target).r.warnings.length?says:undefined,label);
      assert.deepEqual([...content.matchAll(/<p class="score-cap">([^<]*)<\/p>/g)].map(m=>m[1]),[diveTarget(target),!known && says].filter(Boolean),label);
      assert.equal(count(content,depth),0,label);
      assert.equal(count(content,'Health closure in the dated guide'),+(target==='dungeness'),label);
    }
    const early=[at().offline,at().r.warnings.length,!at().r.checked,at().now>=r.start].some(Boolean);
    const fits=diveLimit || early?says:depth;
    assert.equal(screenDive(at('halibut'),style)||'',fits,label);
    // Only the fish's own closure comes after the conditions.
    assert.equal(screenDive({...at('lingcod'),day:'2026-02-10'},style)||'',fits||'Check current groundfish limits first.',label);
  }
});

// A shared dive spot named the first notice only. The others were behind the map's date.
test('a dive spot names every notice for its hours once, with the zones it covers, before the limit of the spot', async () => {
  const {cards} = await load('dive'), {outlook, windowStart} = await load('day'), styleGuide = await load('conditions');
  const {warningDetails}=await load('reasons'),why={warningDetails};
  const [places, guide] = await Promise.all(['places', 'guide'].map(data)), region = 'san-pedro-orange-county', area = places.areas.find(a => a.region === region);
  const day = '2026-12-24', slot = 10, start = windowStart(day, slot), now = start - 3600, end = start + 10800, LA = 'Los Angeles County Beaches', OC = 'Orange County Coastal';
  const event = (name, times = {}) => ({name, from: now, until: end + 3600, expires: end + 3600, ...times}), restricted = 'Mapped restriction · check limits';
  const open = (land, {sea = [], unread = false, key = '1', ...over} = {}) => {
    const shore = [['CAZ366', LA], ['CAZ552', OC], ['CAZ043', 'San Diego County Coastal Areas']].map(([zone, name]) => ({
      zone, name, checked: unread === true || unread === zone ? null : now, events: land[name] ?? [],
    }));
    const ctx = {places, place: places.ports.find(p => p.id === 'newport-beach'), area, guide, day, slot, now, styleGuide, why, mode: 'Spearfishing', target: 'kelp-bass', view: 'map', heat: true,
      pack: {id: region, saved: now, buoys: [], points: {}, zones: area.zones.map((zone, i) => ({zone, checked: now, events: i ? [] : sea})), shore}, ...over};
    const text = String(cards({...ctx, r: outlook(ctx)}, [{letter: '1', name: 'Cove', reason: restricted}], key).content);
    const [, row = '', times = ''] = text.match(/<details data-notices><summary class="notice">([\s\S]*?)<\/summary>([\s\S]*)/) ?? [];
    return {text, times, caps: [...text.matchAll(/class="score-cap">([^<]*)</g)].map(m => m[1]), lines: [...row.matchAll(/<(strong|small)>([\s\S]*?)<\/\1>/g)].map(m => m[2].replace(/<[^>]+>/g, ''))};
  };
  const advisory = 'Coastal Flood Advisory', warning = 'Coastal Flood Warning', stop = ' · no dive recommendation.';
  // One name in two zones with different hours, and two notices for one zone.
  const land = {[LA]: [event(advisory)], [OC]: [event(advisory, {from: start + 7200}), event(warning), event('High Surf Warning'), event('Wind Advisory', {from: end})]};
  const named = [warning + stop, 'High Surf Warning', OC, advisory, LA + ' · ' + OC + ' from 12:00 pm'], spot = open(land);
  assert.deepEqual([spot.lines, spot.caps], [named, []]);
  assert.deepEqual(open(land, {key: 'list'}).lines, named);
  // The same card has each notice's own zone and hours, and the ones for other hours.
  for (const part of ['During this trip', '<strong>CAZ366</strong>', 'CAZ552 · ' + OC, 'Other times & regional notices (1)'.replace('&', '&amp;')]) assert.ok(spot.times.includes(part), part);
  // A line about the target or the connection stood first and hid every known notice, or pushed the limit down.
  const known = {[OC]: [event(warning)]}, one = [warning + stop, OC];
  for (const [over, cap, more] of [[{target: 'lobster'}, /by hand only/, []], [{target: 'dungeness'}, /^Choose another target/, []], [{offline: true}, /^Offline\. Recheck/, ['Recheck marine bulletins']]]) {
    const {text, lines, caps} = open(known, over);
    assert.deepEqual(lines, [...one, ...more]);
    assert.equal(caps.length, 1);
    assert.match(caps[0], cap);
    assert.ok(text.indexOf('<details data-notices>') < text.indexOf('<h3>' + restricted) && text.indexOf('<h3>' + restricted) < text.indexOf('score-cap'));
    assert.equal(text.split('<h3>' + restricted).length, 2);
  }
  // An expired bulletin gives no hours. An unread coast is never quiet beside a marine alert.
  assert.deepEqual(open({[OC]: [event(warning, {from: start + 3600, expires: now - 60})]}).lines, [warning + stop, OC + ' (Recheck)', 'Coastal flood and surf alerts were not checked. See weather.gov before going to the shore.']);
  assert.deepEqual(open({}, {sea: [event('Small Craft Advisory', {until: start + 3600})], unread: true}).lines,
    ['Small Craft Advisory' + stop, 'Marine waters until 11:00 am', 'Coastal flood and surf alerts were not checked. See weather.gov before going to the shore.']);
  // A known land warning covers one zone only. A second zone still needs its own check.
  for (const key of ['1', 'list']) {
    const partial = open(known, {sea: [event('Small Craft Advisory')], unread: 'CAZ366', key});
    assert.deepEqual(partial.lines, [...one, 'Small Craft Advisory', 'Marine waters',
      'Coastal flood and surf alerts were not checked. See weather.gov before going to the shore.']);
  }
  const quiet = open({}), missing = open({}, {unread: true});
  assert.deepEqual([quiet.lines, quiet.caps, quiet.times], [[], ['Set your maximum depth to filter chart readings.'], '']);
  assert.ok(quiet.text.indexOf('score-cap') < quiet.text.indexOf('<h3>' + restricted));
  assert.deepEqual([missing.lines, missing.caps], [[], ['Recheck marine bulletins before comparing.']]);
});

// J311: the picture of a shared beach named a flood advisory that the card its link opened left out.
test('a beach or pier card names every notice for its hours, or the missing check, and keeps its own limit and access', async () => {
  const {shoreline} = await load('shore'), {project} = await load('map'), {outlook, windowStart} = await load('day');
  const {warningDetails}=await load('reasons'),why={warningDetails};
  const [places, guide] = await Promise.all(['places', 'guide'].map(data)), region = 'santa-barbara-channel', area = places.areas.find(a => a.region === region);
  const {frame} = JSON.parse(await read(new URL('client' + scope + 'maps/' + region + '.json', kit)));
  const day = '2026-12-26', slot = 7, start = windowStart(day, slot), now = Math.floor(Date.now() / 1000), COAST = 'Santa Barbara Coast', noop = () => {};
  const event = (name, times = {}) => ({name, from: start - 3600, until: start + 36000, expires: Math.max(now, start) + 36000, ...times}), flood = 'Coastal Flood Advisory';
  /** Open a card as the map does. It reads the clock itself, so the checks are as old as `age` seconds now. */
  const open = async (land, {sea = [], age = 60, landAge = age, absent = '', key = 'S', limited = false, ...over} = {}) => {
    // Every land zone the server reads for this region, less the one that is `absent`.
    const shore = [['CAZ349', COAST], ['CAZ350', COAST], ['CAZ354', 'Ventura County Beaches']]
      .map(([zone, name], i) => ({zone, name, checked: landAge === null ? null : now - landAge, events: land[i] ?? []})).filter(z => z.zone !== absent);
    const ctx = {places, place: places.ports.find(p => p.id === 'santa-barbara'), area, guide, day, slot, now: now - 60, offline: false, why, mode: 'Shore', target: 'surfperch', view: 'map', heat: true,
      pack: {id: region, saved: now - 60, buoys: [], points: {}, zones: area.zones.map((zone, i) => ({zone, checked: now - age, events: i ? [] : sea})), shore}, ...over};
    const pen = {save: noop, resetTransform: noop, restore: noop, isPointInPath: () => limited};
    const {title, content} = await shoreline({...ctx, r: outlook(ctx)}, 'surf', frame, project, pen, []).card(key), text = String(content);
    const row = text.match(/<details data-notices><summary class="notice">([\s\S]*?)<\/summary>/)?.[1] ?? '';
    return {title, text, lines: [...row.matchAll(/<(strong|small)>([\s\S]*?)<\/\1>/g)].map(m => m[2].replace(/<[^>]+>/g, ''))};
  };
  const {navigator: device, Path2D: path} = globalThis, noFetch = globalThis.fetch, set = (name, value) => Object.defineProperty(globalThis, name, {value, configurable: true, writable: true});
  set('navigator', {onLine: true}); set('Path2D', class { rect() {} addPath() {} moveTo() {} lineTo() {} }); set('fetch', async () => { throw Error('No network'); });
  try {
    // One name in two zones that share a name, with other hours in the second, beside a marine notice.
    const both = [[event(flood), event('High Surf Warning', {until: start + 3600})], [event(flood, {from: start + 7200}), event('Wind Advisory', {from: start + 10800})]];
    for (const [key, name, access] of [['S', 'East Beach', 'Cabrillo Pavilion'], ['P', 'Stearns Wharf', 'wharf parking signs']]) {
      const spot = await open(both, {key, sea: [event('Small Craft Advisory')]});
      assert.deepEqual(spot.lines, ['High Surf Warning', COAST + ' until 8:00 am', 'Small Craft Advisory', 'Marine waters', flood, COAST + ' · ' + COAST + ' from 9:00 am']);
      assert.equal(spot.title, key + ' · ' + name);
      for (const part of ['Dec 26 · 7 am – 10 am PT', access, 'data-do="mapTrip"', 'Marker is approximate.', 'Other times &amp; regional notices (1)']) assert.ok(spot.text.includes(part), part);
      assert.doesNotMatch(spot.text, /no dive recommendation/);
    }
    // The same notice in both zones for the same hours is one line. A restriction stays under it.
    const closed = await open([[event(flood)], [event(flood)]], {limited: true});
    assert.deepEqual(closed.lines, [flood, COAST]);
    assert.ok(closed.text.indexOf('data-notices') < closed.text.indexOf('Access only · mapped restriction'));
    // Other hours, another day, or no notice at all: the card is as it was.
    for (const quiet of [await open([[event(flood, {until: start})]]), await open([[event(flood)]], {day: '2026-12-28'}), await open([])]) assert.ok(!quiet.lines.length && !quiet.text.includes('data-notices'));
    // Without a check a known notice stays and says so, and an unread zone is not quiet.
    assert.deepEqual((await open([[event(flood, {from: start + 3600})]], {landAge: null})).lines, [flood, COAST + ' (Recheck)', 'Coastal flood and surf alerts were not checked. See weather.gov before going to the shore.']);
    assert.deepEqual((await open([], {landAge: null})).lines, ['Coastal flood and surf alerts were not checked. See weather.gov before going to the shore.']);
    assert.deepEqual((await open([], {age: 7 * 3600, landAge: 60})).lines, ['Recheck marine bulletins']);
    // A list that lacks one zone keeps the checked notice of another and says the coast was not all read, for the beach and the pier.
    for (const key of ['S', 'P']) for (const [land, absent] of [[[[event(flood)]], 'CAZ350'], [[[event(flood)]], 'CAZ354'], [[[], [event(flood)]], 'CAZ349']])
      assert.deepEqual((await open(land, {key, absent})).lines, [flood, COAST, 'Coastal flood and surf alerts were not checked. See weather.gov before going to the shore.'], key + absent);
    // The map opened with fresh checks and a signal. The card reads the clock and the signal again.
    assert.deepEqual((await open([[event(flood)]], {age: 6 * 3600 + 30, now: now - 60})).lines, [flood, COAST + ' (Recheck)', 'Coastal flood and surf alerts were not checked. See weather.gov before going to the shore.']);
    set('navigator', {onLine: false});
    assert.deepEqual((await open([[event(flood)]])).lines, [flood, COAST, 'Recheck marine bulletins']);
  } finally { set('navigator', device); set('Path2D', path); set('fetch', noFetch); }
});

// The card of a restricted dive spot says so. The picture of that spot used to leave it out.
test('the picture of a dive spot repeats that spot\'s own restriction, and no other picture has it', async t => {
  const {shoreline} = await load('dive'), {project} = await load('map'), {copy} = await load('share-image'), {outlook, windowStart} = await load('day'), {useSpanish, tr, hazard} = await load('ui'), styleGuide = await load('conditions');
  const [places, guide] = await Promise.all(['places', 'guide'].map(data)), region = 'san-pedro-orange-county', area = places.areas.find(a => a.region === region);
  const [chart, habitat] = await Promise.all(['', '.habitat'].map(async kind => JSON.parse(await read(new URL('client' + scope + 'maps/' + region + kind + '.json', kit)))));
  t.after(() => useSpanish(undefined));
  const inside = (rings, x, y) => rings.reduce((odd, ring) => {
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2)
      if (ring[i + 1] > y !== ring[j + 1] > y && x < (ring[j] - ring[i]) * (y - ring[i + 1]) / (ring[j + 1] - ring[i + 1]) + ring[i]) odd = !odd;
    return odd;
  }, false);
  const day = '2026-12-24', slot = 10, start = windowStart(day, slot), now = start - 3600, noop = () => {}, pen = {save: noop, resetTransform: noop, restore: noop, isPointInPath: inside};
  /** Open entry 1 of a port on the published chart, with its published closed areas unless `mask` is null, and read the picture of that card. */
  const share = async (id, names = [], {mask = habitat.exclusions.rings, ...over} = {}) => {
    const events = names.map(name => ({name, from: now, until: start + 36000, expires: start + 36000}));
    const ctx = {places, place: places.ports.find(p => p.id === id), area, guide, day, slot, now, habitat, styleGuide, mode: 'Spearfishing', target: 'kelp-bass', view: 'map', heat: true,
      pack: {id: region, saved: now, buoys: [], points: {}, zones: area.zones.map(zone => ({zone, checked: now, events: []})), shore: [{zone: 'CAZ552', checked: now, events}]}};
    ctx.r = outlook(ctx);
    const pins = shoreline(ctx, 'rock', chart.frame, project, pen, mask, chart.rings, Promise.resolve(null)), spot = await pins.card('1');
    const shared = {...ctx, spot, closeUp: pins.picks.find(p => p.letter === '1'), ...over};
    return {card: String(spot.content), ...copy(shared)};
  };
  const flood = ['Coastal Flood Advisory', 'Coastal Flood Warning'];
  for (const words of [undefined, await load('spanish')]) {
    useSpanish(words);
    const mapped = tr('Mapped restriction · check limits'), missing = tr('Restrictions layer missing'), stop = tr('{0} · no dive recommendation.', hazard('Coastal Flood Warning'));
    for (const [names, options, says] of [[[], {}, [mapped]], [flood, {}, [stop, mapped]], [[], {mask: null}, [missing]], [flood, {mask: null}, [stop, missing]]]) {
      const picture = await share('newport-beach', names, options);
      assert.deepEqual(picture.restricted, says);
      // The same words, in the same order, as the card.
      const at = says.map(text => picture.card.indexOf(text));
      assert.ok(at.every((n, i) => n > (at[i - 1] ?? -1)), says.join());
      for (const name of names) assert.ok(picture.message.includes(hazard(name)), name);
    }
    // Dana Point's entry is on the same chart, outside its restrictions. The day, the map and an open chart without a card name no spot.
    for (const names of [[], flood]) assert.deepEqual((await share('dana-point', names)).restricted, []);
    for (const over of [{view: 'trip'}, {view: 'port'}, {closeUp: undefined}]) assert.deepEqual((await share('newport-beach', flood, over)).restricted, []);
  }
  useSpanish(undefined);
  // The target check and the dated crab guide stand beside it.
  const crab = await share('newport-beach', [], {target: 'dungeness'});
  assert.deepEqual([crab.restricted, crab.unfit, /health closure/.test(crab.guide)], [['Mapped restriction · check limits'], 'Choose another target for spearfishing.', true]);
});

// A notice replaces the weather in the message of a dive picture, and "no rain forecast" is only about the hours of the trip.
test('a dive picture gives its own wind, gusts and seas, and keeps the rain before the trip apart', async t => {
  const {copy} = await load('share-image'), {outlook, windowStart} = await load('day'), {useSpanish, tr, hazard} = await load('ui'), styleGuide = await load('conditions');
  const [places, guide] = await Promise.all(['places', 'guide'].map(data)), place = places.ports.find(p => p.id === 'bodega-bay'), area = places.areas.find(a => a.region === place.region);
  const day = '2026-12-27', slot = 10, start = windowStart(day, slot), soon = start - 90 * 3600;
  t.after(() => useSpanish(undefined));
  /** The notes of the picture. `before` and `during` are mm of rain an hour. */
  const read = ({wind = 25.7, gust = 37.5, seas = 13.4, before, during = 0, alert = true, zone = 'CAZ505', mode = 'Spearfishing', now = soon, ...over} = {}) => {
    const times = Array.from({length: 120}, (_, i) => now + i * 3600), events = alert ? [{name: 'Coastal Flood Advisory', from: start, until: start + 36000, expires: start + 36000}] : [];
    const point = {windAt: now, seaAt: now, hours: times.map(t => [t, wind, gust, 90, seas, 10, 2, 9, 9000]), ...before !== undefined && {coast: times.map(t => [t, wind, gust, t < start ? before : during])}};
    const ctx = {places, place, area, guide, day, slot, now, styleGuide: mode === 'Boat' ? undefined : styleGuide, mode, target: 'reef-fish', view: 'trip', heat: true,
      pack: {id: place.region, saved: now, buoys: [], points: {[place.point]: point}, zones: area.zones.map(zone => ({zone, checked: now, events: []})), shore: [{zone, checked: now, events}]}, ...over};
    return copy({...ctx, r: outlook(ctx)});
  };
  const texts = options => read(options).notes.map(n => n.text);
  for (const words of [undefined, await load('spanish')]) {
    useSpanish(words);
    const stop = tr('{0} · no dive recommendation.', hazard('Coastal Flood Advisory')), watch = tr('Check the {0} and watch the entry with your buddy.', hazard('Coastal Flood Advisory'));
    const wind = tr('Wind up to {0} kt', '25.7'), gust = tr('gusts of {0} kt', '37.5'), seas = tr('Offshore seas') + tr(' up to {0} ft', '13.4');
    const rain = tr('Port rain model · {0} in across {1} of 72 hours before departure.', '3.4', 72), runoff = tr('Rain runoff can cloud shallow water.');
    assert.deepEqual(texts({before: 0}), [stop, wind + ' · ' + gust, seas, watch]);
    // Bodega Bay needs CAZ505. A different zone keeps its notice but calls for a fresh check.
    assert.deepEqual(texts({before: 0, zone: 'CAZ529'}), [stop, wind + ' · ' + gust, seas, tr('Check for updates on the {0} before leaving.', hazard('Coastal Flood Advisory'))]);
    assert.deepEqual(texts({before: 86.36 / 72}), [stop, wind + ' · ' + gust, seas, watch, rain + ' ' + runoff]);
    // Rain in the hours of the trip stands with the wind of those hours.
    assert.deepEqual(texts({before: 0, during: 2}), [stop, wind + ' · ' + gust + ' · ' + tr('Rain') + ' 0.24 in', seas, watch, runoff]);
    // A missing reading is named, or left out where the card has a dash. It is never a zero.
    const none = tr('No pre-trip rain history here.') + ' ' + tr('Check for recent runoff.');
    assert.deepEqual(texts(), [stop, wind + ' · ' + gust, seas, watch, none]);
    assert.deepEqual(texts({wind: null, seas: null, before: 0}).slice(1, 3), [tr('Check the wind'), tr('Offshore seas') + tr(' unavailable')]);
    assert.deepEqual(texts({gust: 9, before: 0}).slice(1, 3), [wind, seas]);
    // Without a notice the message has the wind already.
    const calm = texts({alert: false, wind: 4, gust: 6, seas: 2, before: 86.36 / 72}), dry = tr('Wind up to {0} kt', '4') + tr(' and no rain forecast');
    assert.equal(calm.length, 2);
    assert.ok(calm[0].startsWith(dry) && calm[0].split(tr('Wind up to {0} kt', '4')).length === 2 && calm[0].split(tr('Offshore seas')).length === 2, calm[0]);
    assert.match(calm[0], words ? /Ráfagas de 6 kt\.$/ : /Gusts of 6 kt\.$/);
    assert.equal(calm[1], rain + ' ' + runoff);
  }
  useSpanish(undefined);
  // Only part of the 72 hours is known, so a dry part does not clear the rest.
  assert.match(texts({alert: false, before: 0, now: start - 20 * 3600}).at(-1), /^Port rain model · 0 in across 20 of 72 hours before departure\. Check for recent runoff\.$/);
  // An offline copy keeps its warning and the rain before the trip. The picture says that its forecast is saved.
  const saved = {alert: true, offline: true}, held = ['Coastal Flood Advisory · no dive recommendation.', 'Wind up to 25.7 kt · gusts of 37.5 kt', 'Offshore seas up to 13.4 ft', 'Offline snapshot. Recheck the forecast and all marine alerts.'];
  assert.deepEqual(texts({...saved, before: 1}), [...held, 'Port rain model · 2.83 in across 72 of 72 hours before departure. Rain runoff can cloud shallow water.']);
  assert.match(read({...saved, before: 1}).flags, /^Saved forecast/);
  assert.deepEqual(texts({...saved, before: 0}), held);
  assert.deepEqual(texts(saved), [...held, 'No pre-trip rain history here. Check for recent runoff.']);
  for (const mode of ['Shore', 'Charter', 'Boat']) assert.ok(!read({mode, before: 1}).notes, mode);
});

// J306: the card of a saved dive trip left out the rain before it, so a wet week looked like a dry one.
test('a saved dive trip keeps the rain before it, with its date, and calls missing or old rain unknown', async t => {
  const {card, rate} = await load('conditions'), {assess, windowStart} = await load('day'), {useSpanish} = await load('ui');
  const [places, guide] = await Promise.all(['places', 'guide'].map(data)), place = places.ports.find(p => p.id === 'morro-bay'), area = places.areas.find(a => a.region === place.region);
  const start = windowStart('2026-12-27', 10), saved = windowStart('2026-12-23', 5), NONE = 'No pre-trip rain history here. Check for recent runoff.';
  t.after(() => useSpanish(undefined));
  const read = ({mm = 13.462 / 72, hours = 72, windAt = saved, seaAt = saved, now = saved + 600, offline = true, mode = 'Spearfishing', pack: change = {}, coast} = {}) => {
    const times = Array.from({length: 120}, (_, i) => saved + i * 3600), rows = times.filter(t => t >= start - hours * 3600).map(t => [t, 12, 14, t < start ? mm : 0]);
    const point = {windAt, seaAt, second: {windAt: saved, seaAt: saved, missing: [], coast: []}, hours: times.map(t => [t, 12, 14, 90, 2, 10, 2, 9, 9000]), coast: coast === undefined ? rows : coast};
    const pack = change && {id: place.region, saved, buoys: [], points: {[place.point]: point}, zones: area.zones.map(zone => ({zone, checked: saved, events: []})), shore: [], ...change};
    const ctx = {places, place, area, guide, pack, mode, now, offline}, state = assess(ctx, start, 3), style = rate(ctx, state, 3);
    return {style, text: String(card({...ctx, r: {...state, style}})).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')};
  };
  const online = read({offline: false}), offline = read();
  assert.match(online.text, /Rain runoff can cloud shallow water\. Unknown/);
  assert.match(online.text, / Port rain model · 0\.53 in across 72 of 72 hours before departure\. /);
  assert.doesNotMatch(online.text, /Saved forecast/);
  assert.match(offline.text, /Rain runoff can cloud shallow water\. Unknown/);
  // The primary rain model, the wave model and the save can have three different times.
  const earlier = read({windAt: saved - 5 * 3600, seaAt: saved - 2 * 3600});
  assert.match(earlier.text, /Dec 23 · 12:00 am PT\. Port rain model · 0\.53 in across 72 of 72 hours before departure\./);
  assert.doesNotMatch(earlier.text, /(?:3|5):00 am PT\. Port rain model/);
  assert.equal(earlier.style.comfortScore, null);
  assert.match(offline.text, /Saved forecast · model run Dec 23 · 5:00 am PT\. Port rain model · 0\.53 in across 72 of 72 hours before departure\./);
  assert.doesNotMatch(offline.text, /Wind may disturb/);
  // Nothing is scored from it, and a saved copy still has no comfort number.
  assert.equal(offline.style.comfortScore, null);
  for (const key of ['cost', 'gap', 'rainCost', 'rain']) assert.equal(offline.style[key], read({mm: 0}).style[key], key);
  // Known dry hours, some hours, and none are three different answers.
  assert.match(read({mm: 0}).text, /Saved forecast · .* PT\. Port rain model · 0 in across 72 of 72 hours before departure\. (?!Check for recent runoff)/);
  assert.match(read({mm: 0, hours: 20}).text, /Port rain model · 0 in across 20 of 72 hours before departure\. Check for recent runoff\./);
  const unknown = {'no rain rows': {coast: null}, 'bad rain': {mm: NaN}, 'a run after the save': {windAt: saved + 300}, 'a run in the future': {windAt: saved + 7200}, 'an old run': {windAt: saved - 19 * 3600},
    'an old save': {now: saved + 19 * 3600}, 'another region': {pack: {id: 'elsewhere'}}, 'no pack': {pack: null}};
  for (const [name, options] of Object.entries(unknown)) for (const offline of [true, false]) {
    const {text} = read({...options, offline});
    assert.ok(text.includes(NONE), name);
    assert.doesNotMatch(text, /Port rain model|Rain runoff|Saved forecast · model run/, name);
  }
  // 18 hours is the limit of the saved copy, as before.
  assert.match(read({now: saved + 18 * 3600}).text, /Port rain model · 0\.53/);
  // A departure that has passed has no earlier rain to give, and other styles never had any.
  assert.equal(read({now: start + 60}).style.lead, undefined);
  for (const mode of ['Shore', 'Charter']) for (const pack of [{}, {id: 'elsewhere'}]) assert.equal(read({mode, pack}).style.lead, undefined, mode);
  useSpanish(await load('spanish'));
  assert.match(read().text, /Pronóstico guardado · .* PT\. Modelo de lluvia del puerto · 0\.53 in en 72 de las 72 horas/);
});

test('the score, its explanation and the map picker use the same forecast',async()=>{
  const {panel}=await load('views');
  const styleGuide=await load('conditions');
  const {outlook,windowStart}=await load('day');
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const place=places.ports.find(p=>p.id==='oceanside');
  const area=places.areas.find(a=>a.region===place.region);
  const day='2026-12-21',slot=10,at=windowStart(day,slot),now=at-3600;
  const hours=[0,1,2,3].map(h=>[at+3600*h,7,12,220,3,10,2,11,9000]); // The fourth ends the last hour with its gust.
  const point={windAt:now,seaAt:now,second:{windAt:now,seaAt:now,missing:[]},hours};
  const event={from:at,until:at+10800,expires:at+3600,name:'Gale Watch'};
  const pack={id:place.region,saved:now,points:{[place.point]:point},
    zones:area.zones.map(zone=>({zone,checked:now,events:[event]})),shore:[{zone:'CAZ043',checked:now,events:[]}],buoys:[]};
  const ctx={place,places,area,guide,pack,day,slot,now,styleGuide,view:'map',mode:'Boat',target:'lingcod'};
  ctx.r=outlook(ctx);
  assert.equal(ctx.r.comfortScore,1);
  assert.match(String(panel('comfort',ctx)),/Comfort <b>1\/10<\/b>/);
  const picker=String(panel('window',ctx));
  assert.match(picker,/data-do="warnings".*Gale Watch/s);
  // One visible row names the notice. Its day says it too, to a screen reader.
  assert.equal((picker.replace(/ aria-description="[^"]*"/g,'').match(/Gale Watch/g)||[]).length,1);
  assert.deepEqual([...picker.matchAll(/data-do="day:(\S+)"[^>]* aria-description="[^"]*Gale Watch/g)].map(m=>m[1]),[day]);
  for(const z of pack.zones)z.events=[];
  ctx.r=outlook(ctx);
  assert.doesNotMatch(String(panel('window',ctx)),/data-do="warnings"/);

  // A poster used to rate a restricted pier and give every patch the port score.
  const {copy}=await load('share-image');
  const pier=copy({...ctx,mode:'Shore',heat:true,spot:{title:'P · Pier'},closeUp:{letter:'P',limited:true}});
  assert.equal(pier.limit,'Access only · mapped restriction');
  assert.equal(pier.fishing,null);
  assert.match(pier.advice,/No fishing recommendation/);

  // A pier without a bay shoreline can look landlocked in an exported chart.
  const bay={...ctx,view:'map',mode:'Shore',heat:true,mapData:{outerCoast:true},spot:{title:'P · Adorni Center Pier'}};
  assert.match(copy(bay).detail,/Outer coast only/);
  assert.doesNotMatch(pier.detail,/Outer coast only/);
  assert.doesNotMatch(copy({...bay,closeUp:{letter:'S'}}).detail,/Outer coast only/);
  // With its card closed, the only marker still carries its restriction into the picture.
  const closed=(...pins)=>copy({...bay,pins:pins.map(p=>()=>p)});
  const lone=closed({letter:'P',limited:true});
  assert.equal(lone.limit,'Access only · mapped restriction');
  assert.equal(lone.fishing,null);
  assert.equal(closed({letter:'P',outside:true}).limit,'Outside this chart · access only');
  for(const pins of [[{letter:'P'}],[{letter:'P',limited:true},{letter:'S'}]])assert.ok(!closed(...pins).limit);
  const {useSpanish}=await load('ui');
  try{
    useSpanish(await load('spanish'));
    assert.match(copy({...bay,closeUp:{letter:'P'}}).detail,/Solo costa exterior/);
  }finally{useSpanish(undefined);}

  const local={...place,station:'North Point',point:'outer'};
  pack.points.outer={...point,hours:hours.map(([t])=>[t,26,31,220,5,9,3,11,9000])};
  const rating={context:{place:local}};
  const patch=copy({...ctx,heat:true,spot:{title:'Spot B'},closeUp:{letter:'B',rating}});
  const expected=outlook({...ctx,place:local});
  assert.notEqual(ctx.r.fishing.score,expected.fishing.score);
  assert.equal(patch.fishing,expected.fishing.score);
  assert.equal(patch.comfort,expected.comfortScore);
  assert.match(patch.detail,/North Point forecast/);
  Object.assign(ctx,{mode:'Shore',target:'surfperch'});
  const score=wind=>{
    point.coast=hours.map(([t])=>[t,wind,wind,0]);
    return outlook(ctx).comfortScore;
  };
  const low=score(5),high=score(28);
  assert.equal(low,5);
  assert.ok(high>0 && high<low);
  for(const z of pack.zones)z.events=[event];
  assert.equal(score(28),high);
});

test('the three-hour chart keeps time to fish and separates a Charter question from a Boat plan',async()=>{
  const {shortlist}=await load('spots'),{options}=await load('spot-info');
  const cells=[88,53,9,9,52].map((minutes,i)=>({
    x:i*100+20,y:180,rank:2,distance:1852*minutes/5,score:minutes>52?2:1.8
  }));
  const picks=shortlist(cells,206500,true);
  assert.deepEqual(picks.map(c=>c.x),[220,320,420]);
  const ctx={mode:'Boat',mapGroup:'rock',place:{center:[-120,35],name:'Port San Luis'},
    r:{start:1797606000,checked:true,warnings:[],comfort:7,card:{name:'Lingcod'}}};
  const draw=(list,shared=false)=>String(options(ctx,{picks:list,name:p=>p.letter,shared},[85800,206500,2200,3200]));
  const card=draw(picks);
  assert.match(card,/Lingcod/);
  assert.match(card,/9 min out · 102 min to fish/);
  assert.match(card,/52 min out · 16 min to fish/);
  assert.doesNotMatch(card,/A is closer/);
  const longer=shortlist(cells.slice(0,2),206500,true);
  assert.equal(longer.length,2);
  assert.match(draw(longer),/longer day/);
  assert.doesNotMatch(draw(longer,true),/longer day|min to fish/);
  ctx.mode='Charter';
  const charter=draw(picks);
  assert.match(charter,/captain/);
  assert.match(charter,/pin:B/);
  assert.doesNotMatch(charter,/pin:plan|GPX|min to fish/);
});

test('a Boat drift requires measured bottom along the line and a planning note with the start',async()=>{
  const pack=JSON.parse(await read(new URL('client'+scope+'depth/morro-bay.json',kit)));
  const samples=(await load('depth')).sampledDepths(pack);
  const {terrain}=await load('terrain');
  const {segment,driftSummary}=await load('spot-info');
  assert.ok(file('current'),'Load the regional surface reader with the detail');
  const {driftExample}=await load('current');
  const flow=driftExample({u:.4,v:0},0,0);
  const item={x:1562,y:847},key=item.y*pack.frame[2]+item.x;
  const scene=()=>terrain(item,pack.frame,samples,[]);
  const line=(data,water=()=>true)=>segment(flow,item,data,water);
  const mesh=scene(),vector=line(mesh);
  assert.equal(vector.toward,'E');
  assert.match(String(driftSummary('A',vector)),/590 ft W of A[\s\S]*Not for navigation/);
  assert.equal(line(mesh,x=>x>=item.x),null);
  assert.equal(line({...mesh,faces:[]}),null);
  assert.ok(samples.delete(key+2));
  assert.equal(line(scene()),null);
  assert.equal(driftExample(null,10,30),null);
});

test('plotter downloads retain every ranked letter at its chart coordinate and reject incomplete sets',async()=>{
  const {frame}=JSON.parse(await read(new URL('client'+scope+'depth/morro-bay.json',kit)));
  const {waypoints}=await load('spot-info');
  assert.equal(typeof waypoints,'function');
  const points=[{x:1562,y:847,letter:'A'},{x:1521,y:793,letter:'B'},{x:1593,y:921,letter:'C'}];
  const xml=waypoints(points,frame);
  const names=[...xml.matchAll(/<name>(SC-[ABC]-[A-Z0-9]+)<\/name>/g)].map(m=>m[1]);
  assert.deepEqual(names.map(n=>n[3]),['A','B','C']);
  assert.ok(names.every(n=>n.length<=16));
  assert.equal(new Set(names.map(n=>n.slice(0,10))).size,3);
  assert.doesNotMatch(xml,/<rte|<trk|<ele/);
  assert.match(xml,/Not for navigation/);
  const entries=[...xml.matchAll(/<wpt lat="([^"]+)" lon="([^"]+)">/g)];
  assert.equal(entries.length,3);
  for(const [i,[,lat,lon]] of entries.entries()){
    const x=(+lon+180)*524288/360-frame[0];
    const y=(1-Math.asinh(Math.tan(+lat*Math.PI/180))/Math.PI)*262144-frame[1];
    assert.ok(Math.hypot(x-points[i].x,y-points[i].y)<.002);
  }
  assert.equal(waypoints([points[0],{...points[1],x:frame[2]}],frame),null);
  assert.equal(waypoints([points[0],{...points[0],letter:'C'}],frame),null);
});

test('the exact mark uses whole feet with no surface where a central depth is missing',async()=>{
  const pack=JSON.parse(await read(new URL('client'+scope+'depth/morro-bay.json',kit)));
  const samples=(await load('depth')).sampledDepths(pack);
  assert.ok(file('terrain'),'Load a guest view for the surveyed reef');
  const {terrain,reliefCard}=await load('terrain');
  const point={x:1562,y:847},key=point.y*pack.frame[2]+point.x;
  const mesh=terrain(point,pack.frame,samples,[]);
  assert.deepEqual(mesh.points[mesh.focus],[0,0,50]);
  assert.match(String(reliefCard(mesh,'A')),/Spot A · Surveyed bottom · 25 to 114 ft/);
  assert.ok(samples.delete(key));
  assert.match(String(reliefCard(terrain(point,pack.frame,samples,[]),'A')),/Too few nearby depths/);
});

test('boat marks keep the first eligible patch in each area and load its explanation separately',async()=>{
  const {shortlist}=await load('spots');
  const make=(x,distance)=>({x,y:510,distance});
  const cells=[make(16,900),make(17,901),make(38,2000),make(60,20*1852),make(175,20*1852+1)];
  assert.deepEqual(shortlist(cells,207800).map(({x,letter})=>[x,letter]),[[16,'A'],[38,'B'],[60,'C']]);
  assert.deepEqual(shortlist(cells.slice(3),207800).map(({x})=>x),[60]);
  assert.ok(cells.every(cell=>!cell.letter));
  assert.equal(edition.staticFiles.includes('dock.js'),false);
  assert.ok((await read(join(root,file('map')))).replaceAll('"',"'").includes("import('./"+file('spot-info')+"')"));
  assert.equal(typeof (await load('spot-info')).options,'function');
});

test('render keeps the regional name out of the home title and preserves a selected port', async () => {
  const app = await printed();
  const line = app.match(/^  document\.title = .+;$/m)[0];
  const title = view => {
    const document = {};
    runInNewContext(line, {document, c:{view,place:'Morro Bay'},nice:place=>place,screens:{trip:['home','Trip']}});
    return document.title;
  };
  assert.equal(title('places'), 'SkipperCast · Fishing forecasts, tides and maps');
  assert.equal(title('trip'), 'Morro Bay · Trip | SkipperCast');
  assert.match(await read(join(root,file('ui'))), /art\/cast-eye\.svg/);
  assert.match(await read(join(root,file('views'))), /art\/cast-eye-reverse\.svg/);
});

test('old modules survive and every active import is in the same offline shell', async () => {
  assert.equal(edition.scope, scope);
  assert.deepEqual(edition.directory, original.directory);
  assert.deepEqual(edition.staticFiles.slice(0,previous.staticFiles.length), previous.staticFiles);
  assert.equal(new Set(edition.staticFiles).size, edition.staticFiles.length);
  assert.equal(edition.sw.match(/const regions = .*;/)[0], previous.sw.match(/const regions = .*;/)[0]);
  assert.notEqual(edition.sw.match(/const name = .*;/)[0], previous.sw.match(/const name = .*;/)[0]);
  let withheld = 0;
  for (const entry of edition.staticFiles.filter(f => /\.[a-f0-9]{16}\.js$/.test(f))) {
    const body = await read(join(root,entry)), [id, hash] = entry.split('.');
    // An earlier Port module keeps its address, not the boats it named (AGE-5688). Every other file is as published.
    if (id === 'highlights' && file(id) !== entry && body.includes('={}[')) withheld++;
    else assert.equal(hash, createHash('sha256').update(body).digest('hex').slice(0,16));
    if (file(id) !== entry) continue;
    assert.ok(edition.sw.includes("'/" + entry + "'"), entry);
    for (const [, path] of body.matchAll(/["']\.\/([\w./-]+\.js)["']/g)) {
      const dep = entry.slice(0,entry.lastIndexOf('/') + 1) + path; // A file in catalog/ names its neighbours.
      if (['dock.js','member.js'].includes(dep)) continue;
      assert.ok(edition.staticFiles.includes(dep), dep);
      assert.ok(edition.sw.includes("'/" + dep + "'"), dep);
    }
    if (['chart-frame','chart-frame-north','chart-frame-central','plotter','transit','planned-stops','trip-log','position','trip-choices'].includes(id)) {
      assert.ok(!edition.html.includes(scope + entry), 'Keep optional tools out of the first Trip download');
      continue;
    }
    if (id === 'trip-pack') {
      assert.ok(!edition.html.includes(scope + entry), 'Keep the reader out of the first Trip download');
      const shell=edition.sw.match(/^const shell = \[[^\]]*\];/m)[0];
      const overlays=edition.sw.match(/^const overlays=new Set\(\[[^\]]*\]\);/m)[0];
      assert.ok(!shell.includes(entry) && overlays.includes("'/" + entry + "'"));
      assert.ok((await read(join(root,file('sharing')))).includes(`import('./${entry}')`), entry);
      continue;
    }
    if (!['reads','reasons','spanish','picker','coast-names','coast','coast-map','coast-dive','paddle','map','spots','share-image','sharing','about','offshore','ocean-data','shelf','seabed','relief','estimated-south','estimated-central','estimated-north','dive','beaches','shore','shore-lines','course','itinerary','current','terrain','spot-info','conditions','depth'].includes(id)) assert.ok(edition.html.includes(scope + entry + '"'), entry);
  }
  assert.equal(withheld, 25);
  assert.equal(edition.staticFiles.includes('member.js'), false);
  assert.match(await read(join(root,'how-we-score.html')), /Fishing outlook · 1 to 10/);
});

// Bug caught: 124-lovers-point went in ahead of three published editions. Rebuilt with its text, they got new
// names, and a tab opened before it could no longer load its chart, its coastal search or its share menu.
test('tabs opened before the Lovers Point notice still find each module they name', async () => {
  const kept = ['dive.d4e983ca64a10386.js','coast-dive.246295b475ac9189.js','coast.6f2984022246c0c1.js','map.03d0c06ea36c757e.js','app.9096c781c78a029b.js',
    'dive.e8aa89827b650ce4.js','coast-dive.4ceb2a62951d2c76.js','coast.b918976d505b4b9c.js','sharing.3f0cdf09f23a0e70.js','map.d374320345c470a1.js','app.9c3eb3517ad2d203.js',
    'app.3b324a35fe6a1416.js'];
  // Together, in the order of their release, and never the current file of a module.
  const start = edition.staticFiles.indexOf(kept[0]);
  assert.deepEqual(edition.staticFiles.slice(start,start + kept.length),kept);
  for (const name of kept) {
    assert.notEqual(file(name.split('.')[0]),name);
    assert.ok(!edition.html.includes(name) && !edition.sw.includes(name),name);
  }
  // Follow every import, also the ones made on a tap, from the three entries.
  const seen = new Set(kept.filter(name => name.startsWith('app.')));
  for (const name of seen) {
    assert.ok(edition.staticFiles.includes(name),name);
    const body = await read(join(root,name)), [id,digest] = name.split('.');
    if (kept.includes(name)) assert.equal(createHash('sha256').update(body).digest('hex').slice(0,16),digest,id);
    // The oldest charts are named only as a fallback; the test above covers those files.
    for (const [,path] of body.matchAll(/(?:from|import)\s*\(?\s*["']\.\/([\w./-]+\.js)["']/g)) {
      const dep = name.slice(0,name.lastIndexOf('/') + 1) + path;
      if (!['dock.js','member.js'].includes(dep)) seen.add(dep);
    }
  }
  for (const name of kept) assert.ok(seen.has(name),name);
  // They read the place names of their own time. The current page has the notice.
  const names = [...seen].filter(name => name.startsWith('coast-names.'));
  assert.equal(names.length,1);
  assert.doesNotMatch(await read(join(root,names[0])),/Lovers Point–Julia Platt/);
  assert.match(await read(join(root,file('coast-names'))),/Lovers Point–Julia Platt/);
});

test('smaller packing starts with the two-model edition and leaves every published file alone', async () => {
  // The entries and charts published before it. A name carries the digest of its file, which the test above checks, and the
  // file names its own modules in the same way. So these names fix every module of every earlier edition.
  const list = edition.staticFiles.filter(name => /^(?:app|map)\.[a-f0-9]{16}\.js$/.test(name));
  const earlier = list.splice(0,list.indexOf('app.caa672b56af66f62.js') + 1);
  assert.equal(createHash('sha256').update(earlier.join()).digest('hex').slice(0,16),'298dfe9efebad6bc');
  for (const id of ['app','map']) assert.ok(list.some(name => name.startsWith(id + '.')),id);
  for (const name of list) assert.doesNotMatch(await read(join(root,name)),/\n {2,}(?:const|let|if|return) |function loadChart\(/,name);
});

test('the new app loads its own stylesheet online and offline while guides keep their original CSS',async()=>{
  const style = edition.staticFiles.findLast(name=>/^style\.[a-f0-9]{16}\.css$/.test(name));
  assert.ok(style);
  assert.ok(edition.html.includes('href="' + scope + style + '"'));
  // Only the frozen loading sheet may be inlined. Keep script restrictions and every other directive unchanged.
  const parts = [...edition.html.matchAll(/<style>([\s\S]*?)<\/style>/g)];
  assert.equal(parts.length,1);
  const loading = parts[0][1], digest = createHash('sha256').update(loading).digest('base64');
  assert.match(loading,/\.splash:not\(:has\(button,noscript a\)\)::after/);
  const policy = 'Content-Security-Policy';
  assert.deepEqual(edition.security,{...original.security,
    [policy]:original.security[policy].replace("style-src-elem 'self';","style-src-elem 'self' 'sha256-"+digest+"';")});
  assert.ok(edition.html.includes('<link rel="preload" href="' + scope + style + '" as="style">'));
  assert.doesNotMatch(edition.html,/<link rel="stylesheet"/);
  assert.ok(edition.sw.includes("'/" + style + "'"));
  assert.ok(edition.sw.includes("'/style.css'"));
  const css = await read(join(root,style));
  assert.equal(style,'style.' + createHash('sha256').update(css).digest('hex').slice(0,16) + '.css');
  assert.match(css,/\.days \[data-limited\] strong::before/);
  // The marine alert must have a visible label beside the map time.
  // A warning icon with a one-pixel label was easy to miss.
  assert.match(css,/\.map-clock>\.sr\{position:static;[^}]*width:100%;height:auto/);
  const wrap = '.map-sheet :is(.map-actions,.log-row){flex-wrap:wrap}';
  assert.ok(css.includes(wrap));
  const priorWrap = 'style.cad914dde1178a77.css';
  assert.ok(edition.staticFiles.includes(priorWrap));
  const beforeWrap = await read(join(root,priorWrap));
  assert.equal(priorWrap,'style.'+createHash('sha256').update(beforeWrap).digest('hex').slice(0,16)+'.css');
  assert.ok(!beforeWrap.includes(wrap));
  const chart=await read(join(root,file('map')));
  assert.ok(chart.includes('Orange · surveyed rock') && chart.includes('Violet · estimated rock'));
  assert.match(css,/\.heat-key i\.estimated\{background:#c294fb\}/);
  // A tab open before language detection still asks for this exact sheet.
  const prior='style.990a0791b4764a55.css';
  assert.ok(edition.staticFiles.includes(prior));
  const before=await read(join(root,prior));
  assert.equal(prior,'style.'+createHash('sha256').update(before).digest('hex').slice(0,16)+'.css');
  assert.equal(await read(join(root,'style.css')),await read(new URL('client'+scope+'style.css',kit)));
});

test('both date strips compare the chosen hours and mark a missing day before a tap', async () => {
  const {trip,panel} = await load('views');
  const {outlook,windowStart,shift} = await load('day');
  const [places,guide] = await Promise.all(['places','guide'].map(data));
  const place = places.ports.find(p=>p.id==='morro-bay');
  const area = places.areas.find(a=>a.region===place.region);
  const day = '2026-12-17', slot = 10, now = windowStart(day,7);
  const days = Array.from({length:7},(_,i)=>shift(day,i));
  // The fourth row holds only the gust of the third hour, so the later hours still have no wind or seas.
  const hours = days.flatMap((date,i)=>i===2?[]:[0,1,2,3].map(h=>
    [windowStart(date,slot)+h*3600,...h<3?[5,9,220,2,10,2,11,9000]:[null,9,null,null,null,null,null,null]]));
  const pack = {id:place.region,saved:now,points:{[place.point]:{windAt:now,seaAt:now,second:{windAt:now,seaAt:now,missing:[]},hours}},
    zones:area.zones.map(zone=>({zone,checked:now,events:[]})),buoys:[]};
  const selection = {place,places,area,guide,pack,day,slot,mode:'Boat',target:'lingcod',now};
  const ctx = {...selection,r:outlook(selection)};
  const start=windowStart(day,slot);
  // A five-hour outing extends the selected interval past the three
  // available departure samples. Keep the gaps visible through return.
  const {boatNotice,itineraryKey}=await load('itinerary');
  const plan={...ctx,heat:true,view:'trip'};
  for(const [back,shown,count,label] of [[15,true,5,'10 am–3 pm'],[12,true,2,'10 am–12 pm'],[15,false,3,'10 am – 1 pm']]){
    plan.itinerary={key:itineraryKey(plan),notice:boatNotice,back,shown,route:{complete:false}};
    const hourly=String(panel('hours',plan));
    const chart=String(trip(plan));
    assert.equal((hourly.match(/<tr class="chosen">/g)||[]).length,count);
    assert.ok(hourly.match(/<div class="selected-hours">.*?<\/div>/)[0].includes(label));
    assert.ok(chart.match(/<svg class="plot".*?<\/svg>/s)[0].includes(label));
    assert.equal(chart.includes('Departure window'),shown);
  }
  for(const [elapsed,label] of [[0,'Today'],[1,'Began'],[10799,'Began'],[10800,'Past']]){
    const timed={...selection,now:start+elapsed};
    const shown={...timed,r:outlook(timed)};
    for(const view of [trip(shown),panel('window',shown)]){
      const button=String(view).match(/<button data-do="day:.*?<\/button>/s)[0];
      assert.ok(button.includes('<span>'+label+'</span>'),button);
      assert.equal(button.includes('data-past'),elapsed>0);
      if(elapsed)assert.doesNotMatch(button,/data-top/);
    }
  }
  for(const page of [trip(ctx),panel('window',ctx)]){
    const buttons = [...String(page).matchAll(/<button data-do="day:(.*?)"([^>]*)>(.*?)<\/button>/gs)];
    assert.deepEqual(buttons.map(match=>match[1]),days);
    for(const [i,[,date,attrs,body]] of buttons.entries()){
      const score = outlook({...selection,day:date}).fishing.score;
      const name=body.match(/<span>(.*?)<\/span>/)[1]+' '+Number(date.slice(-2));
      const spoken=attrs.match(/aria-label="([^"]+)"/)?.[1];
      assert.equal(spoken,name+' · Fishing '+score+' out of 10');
      assert.ok(body.includes('>'+score+'</strong>'));
      assert.equal(attrs.includes('data-limited'),i===2);
      assert.equal(attrs.includes('Limited data'),i===2);
    }
  }
});

// A rough route used to hide a failed alert check behind a generic reminder.
test('a missing marine check follows the boat from the editor to the draft and back', async () => {
  const [{mapClock,trip,port},{outlook,windowStart},{designer,boatNotice,itineraryKey}]=
    await Promise.all(['views','day','itinerary'].map(id=>load(id)));
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const place=places.ports.find(p=>p.id==='morro-bay'),area=places.areas.find(a=>a.region===place.region);
  const day='2099-12-29',slot=7,start=windowStart(day,slot),now=start-3600;
  const event={name:'Gale Warning',from:start+9*3600,until:start+12*3600,expires:start+13*3600};
  const missing='Warnings may be incomplete.';
  for(const checked of [null,now-21601,now,null]){
    const zones=area.zones.map((zone,i)=>({zone,checked:i?now:checked,events:i?[event]:[]}));
    const ctx={place,places,area,guide,day,slot,mode:'Boat',target:'reef-fish',heat:true,view:'map',now,
      pack:{id:place.region,saved:now,zones,points:{},buoys:[]}};
    ctx.r=outlook(ctx);
    const check=html=>assert.equal(String(html).includes(missing),checked!==now);
    const plain=String(mapClock(ctx));
    check(plain);
    assert.match(plain,/data-do="window"/);
    check(designer(ctx,[],[0,0]).content);
    ctx.itinerary={key:itineraryKey(ctx),notice:boatNotice,back:17,shown:true,route:{complete:false,over:true}};
    const draft=String(mapClock(ctx));
    check(draft);
    assert.match(draft,/data-do="warnings".*Draft · Gale Warning/s);
    for(const reason of [boatNotice(ctx).reason,String(trip({...ctx,view:'trip'})).match(/<button class="why[^]*?<\/button>/)[0],
        String(port({...ctx,view:'port'})).match(/<button class="notice"[^]*?<\/button>/)[0]]){
      check(reason);
      assert.match(reason,/Gale Warning.*Conditions exceed the reference boat/s);
    }
    zones.forEach(z=>z.events=[]);
    const rough=String(mapClock(ctx));
    check(rough);
    assert.match(rough,/Draft · Rough ride/);
    assert.equal(boatNotice(ctx).checked,checked===now);
    ctx.itinerary.route.expires=now;
    assert.equal(boatNotice(ctx).checked,false);
    check(mapClock(ctx));
    check(boatNotice(ctx).reason);
    assert.match(boatNotice(ctx).reason,/Routing forecast expired/);
    ctx.offline=true;
    assert.match(String(mapClock(ctx)),/Warnings may be incomplete/);
  }
});

// A planned 7–5 outing used to show only the first three hours as its peak.
// Compare the public screens to the highlighted intervals, including an end-dated gust.
test('a shown boat day separates its point peaks from the departure estimate', async () => {
  const [{trip,port,panel},{outlook,windowStart},{boatNotice,itineraryKey}]=
    await Promise.all(['views','day','itinerary'].map(id=>load(id)));
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const place=places.ports.find(p=>p.id==='morro-bay'),area=places.areas.find(a=>a.region===place.region);
  const day='2026-12-29',slot=7,start=windowStart(day,slot),now=start-3600;
  const hours=Array.from({length:12},(_,i)=>[start+i*3600,i>=10?44:i===9?22.7:8.6,i===0||i===11?51:i===10?31.9:14,220,
    i>=10?27:i===8?12.6:11.6,12,3,11,9000]);
  const selection=(rows,back,shown=true)=>{
    const pack={id:place.region,saved:now,points:{[place.point]:{windAt:now,seaAt:now,hours:rows}},
      zones:area.zones.map(zone=>({zone,checked:null,events:[]})),buoys:[]};
    const ctx={place,places,area,guide,day,slot,mode:'Boat',target:'reef-fish',heat:true,view:'trip',now,pack};
    ctx.r=outlook(ctx);
    ctx.itinerary={key:itineraryKey(ctx),notice:boatNotice,back,shown,route:{complete:false,over:true}};
    return ctx;
  };
  const text=view=>String(view).replace(/<[^>]+>/g,' ').replace(/\s+/g,' ');
  const screens=c=>[panel('hours',c),port({...c,view:'port'}),trip(c)].map(text);
  const full=selection(hours,17),before=JSON.stringify(full.r);
  assert.equal(full.r.estimate.wind,8.6);
  for(const screen of screens(full)){
    assert.match(screen,/Estero Bay · 7 am–5 pm PT Peak wind 22\.7 kt · Seas up to 12\.6 ft · Gusts 31\.9 kt/);
    assert.match(screen,/Departure window · 7 am – 10 am PT Estimated comfort .*Peak wind 8\.6 kt · Seas up to 11\.6 ft/);
  }
  assert.equal(JSON.stringify(full.r),before,'display must not re-rate the departure');
  // A shorter plan must leave separate departure hazards on Trip, including alerts after the return.
  const short=selection(hours,9);
  for(const [title,warnings,show] of [['Low visibility',[],true],['Above comfort limits',[],true],
    ['Marine alert',[{from:start+2*3600+1}],true],['Marine alert',[{from:start+2*3600}],false]]){
    const r={...short.r,title,warnings,reason:'Departure caution'};
    assert.equal(text(trip({...short,r})).includes(r.reason),show,title);
  }
  for(const rows of [hours.filter((_,i)=>i!==4),hours.toSpliced(5,1,hours[4]),hours.with(5,hours[5].with(1,null))]){
    for(const screen of screens(selection(rows,17))){
      assert.match(screen,/7 am–5 pm PT Some hours or readings are missing\./);
      assert.doesNotMatch(screen,/7 am–5 pm PT Peak wind/);
    }
  }
  for(const screen of screens(selection(hours,9)))assert.match(screen,/7 am–9 am PT Peak wind 8\.6 kt · Seas up to 11\.6 ft · Gusts 14 kt/);
  for(const screen of screens(selection(hours.slice(0,10),17))){
    assert.match(screen,/7 am–5 pm PT Some hours or readings are missing\. Peak wind 22\.7 kt · Seas up to 12\.6 ft · Gusts — kt/);
  }
  for(const screen of screens(selection(hours.map(row=>row.with(2,0)),17)))assert.match(screen,/7 am–5 pm PT Peak wind 22\.7 kt · Seas up to 12\.6 ft · Gusts 0 kt/);
  for(const flag of ['offline','cached']){
    for(const screen of screens({...full,[flag]:true})){
      assert.match(screen,/7 am–5 pm PT No current forecast/);
      assert.doesNotMatch(screen,/7 am–5 pm PT Peak wind/);
    }
  }
  for(const screen of screens(selection(hours,17,false)))assert.doesNotMatch(screen,/7 am–5 pm|Peak wind 22\.7/);
});

// Bug caught: a Friday guest saw the same Saturday button with and without a Small Craft Advisory at the chosen hours.
test('the week marks notices for each style at that day’s chosen hours', async () => {
  const [{trip,panel},{outlook,windowStart},styleGuide,ui,words] = await Promise.all(['views','day','conditions','ui','spanish'].map(id=>load(id)));
  const [places,guide] = await Promise.all(['places','guide'].map(data));
  const place = places.ports.find(p=>p.id==='morro-bay'), area = places.areas.find(a=>a.region===place.region);
  const today = '2026-12-18', now = windowStart(today,6), hour = 3600, sat = windowStart('2026-12-19',10);
  const hours = Array.from({length:200},(_,i)=>[now+i*hour,4,6,90,2,10,2,9,9000]), point = {windAt:now,seaAt:now,second:{windAt:now,seaAt:now,missing:[]},hours};
  const event = (from,until,more) => ({name:'Small Craft Advisory',from,until,expires:until,...more});
  /** The week for one visit: the date and spoken text of every marked day, and each button as text. */
  const week = (events,{mode='Charter',checked=now,coast,open=trip,...more}={}) => {
    const pack = {id:place.region,saved:now,points:{[place.point]:point},zones:area.zones.map((zone,i)=>({zone,checked,events:i?[]:events})),shore:coast?[{zone:'CAZ340',checked,events:coast}]:[],buoys:[]};
    const ctx = {place,places,area,guide,styleGuide,pack,view:'trip',mode,target:'reef-fish',day:today,slot:10,now,...more};
    const buttons = [...String(open({...ctx,r:outlook(ctx)})).matchAll(/<button data-do="day:(.*?)".*?<\/button>/gs)];
    assert.equal(buttons.length,7);
    const marked = buttons.filter(([b])=>b.includes('<svg')).map(([b,day])=>[day,b.match(/aria-description="([^"]+)"/)[1]]);
    for (const [b] of buttons) if (!b.includes('<svg')) assert.doesNotMatch(b,/Small Craft|captain|Check for updates/);
    return {marked,days:marked.map(([day])=>day.slice(-2)).join(' '),plain:buttons.map(([b])=>b.replace(/<svg.*?<\/svg>/s,'').replace(/ aria-description="[^"]+"/,''))};
  };
  const during = [event(sat,sat+3*hour)], when = 'December 19, 2026 · 10 am – 1 pm PT · ';
  const said = {Charter:'Ask your captain about the Small Craft Advisory before traveling.',Boat:'The Small Craft Advisory makes this a poor time to head out by boat.'};
  for (const mode of ['Charter','Boat']) for (const open of [trip,ctx=>panel('window',ctx)]) {
    assert.deepEqual(week(during,{mode,open}).marked,[['2026-12-19',when+said[mode]]]);
    // Opening the day, or another one, keeps the mark where it was.
    for (const day of ['2026-12-19','2026-12-20']) assert.equal(week(during,{mode,open,day}).days,'19');
    assert.equal(week([],{mode,open}).days,'');
  }
  // Without the mark the button is as it was: its name, date and number.
  assert.match(week(during).plain[1],/<span>Sat<\/span> <b>19<\/b>\s*<strong aria-hidden="true">[\d.]+<\/strong><\/button>$/);
  // The hours decide, to the second. Each departure has its own answer.
  for (const [from,until,slot,days] of [[3*hour-1,9*hour,10,'19'],[3*hour,9*hour,10,''],[-9*hour,0,10,''],[-9*hour,1,10,'19'],[3*hour,6*hour,13,'19'],[3*hour,6*hour,7,'']])
    assert.equal(week([event(sat+from,sat+until)],{slot}).days,days,[from,until,slot].join());
  assert.equal(week([event(now,now+9*24*hour)]).days,'18 19 20 21 22 23 24');
  // Marine notices do not rate a beach or a dive here, and another region's bulletins are not this trip's.
  for (const mode of ['Shore','Spearfishing']) assert.equal(week(during,{mode}).days,'');
  assert.equal(week(during,{pack:null}).days,'');
  assert.equal(week(during,{pack:{id:'monterey',saved:now,points:{},zones:[{zone:area.zones[0],checked:now,events:during}]}}).days,'');
  // A saved or unchecked notice keeps its mark, with that said first. An expired one asks for updates. No check alone gives no mark.
  assert.equal(week(during,{offline:true}).marked[0][1],when+'Offline · '+said.Charter);
  assert.equal(week(during,{checked:now-7*hour}).marked[0][1],when+'Check alerts · '+said.Charter);
  assert.equal(week(during,{mode:'Boat',offline:true}).marked[0][1],when+'Offline · Small Craft Advisory on file — treat this as a poor time to head out until you check for updates.');
  assert.equal(week([event(sat,sat+hour,{expires:now})]).marked[0][1],when+'Check alerts · Check for updates on the Small Craft Advisory before leaving.');
  assert.equal(week([],{checked:null}).days,'');
  // A departure that began keeps its mark. One that ended loses it.
  const first = windowStart(today,10), all = [event(first,first+9*hour)];
  assert.match(week(all,{now:first+hour,checked:first}).marked[0][1],/ PT · Window started · .*Small Craft Advisory/);
  assert.equal(week(all,{now:first+3*hour,checked:first}).days,'');
  // A marine-only notice leaves the shore dates alone. A land notice must be visible before selecting that day,
  // even if the speaker's dive summary only mentions the marine notice first.
  const coastal = (from=sat,until=sat+3*hour,expires=until) => event(from,until,{name:'Coastal Flood Advisory',expires});
  for (const mode of ['Shore','Spearfishing']) {
    const along = (coast, options={},water=[]) => week(water,{mode,coast,...options});
    const warning=[coastal()];
    for (const open of [trip,ctx=>panel('window',ctx)]) for (const day of [today,'2026-12-19','2026-12-20']) {
      const same = {open,day};
      const date = along(warning,same);
      assert.equal(date.days,'19');
      assert.match(date.marked[0][1],/10 am – 1 pm PT .*Coastal Flood Advisory$/);
      assert.deepEqual(date.plain,along([],same).plain);
      const both = along([...warning,...warning],same,during);
      assert.equal(both.days,'19');
      assert.equal(both.marked[0][1].split('Coastal Flood Advisory').length,2);
      assert.match(both.marked[0][1],/Small Craft Advisory/);
      assert.equal(along([],same,during).days,'');
    }
    for (const [from,until,slot,days] of [[3*hour-1,9*hour,10,'19'],[3*hour,9*hour,10,''],[-9*hour,0,10,''],[-9*hour,1,10,'19'],[3*hour,6*hour,13,'19'],[3*hour,6*hour,7,'']])
      assert.equal(along([coastal(sat+from,sat+until)],{slot}).days,days,[mode,from,until,slot].join());
    assert.equal(along([coastal(now,now+9*24*hour)]).days,'18 19 20 21 22 23 24');
    assert.equal(along(warning,{slot:13}).days,'');
    assert.match(along(warning,{offline:true}).marked[0][1],/Offline .*Coastal Flood Advisory$/);
    assert.match(along(warning,{checked:now-7*hour}).marked[0][1],/Check alerts .*Coastal Flood Advisory$/);
    assert.match(along([coastal(sat,sat+hour,now)]).marked[0][1],/Check alerts .*Coastal Flood Advisory$/);
    assert.equal(along([],{checked:null}).days,'');
    assert.equal(along(warning,{pack:null}).days,'');
    assert.equal(along(warning,{pack:{id:'monterey',saved:now,points:{},zones:[],shore:[{zone:'CAZ340',checked:now,events:warning}]}}).days,'');
    const active=[coastal(first,first+9*hour)];
    assert.match(along(active,{now:first+hour,checked:first}).marked[0][1],/Window started .*Coastal Flood Advisory$/);
    assert.equal(along(active,{now:first+3*hour,checked:first}).days,'');
  }
  assert.equal(week([],{mode:'Boat',coast:[coastal()]}).days,'19');
  assert.equal(week([],{mode:'Charter',coast:[coastal()]}).days,'');
  ui.useSpanish(words);
  try { assert.match(week(during).marked[0][1],/^19 de diciembre de 2026 · .* PT · Antes de viajar, consulta con el capitán sobre la alerta \(Advertencia para embarcaciones pequeñas\)\.$/); }
  finally { ui.useSpanish(undefined); }
});

test('a returned plan uses the chosen port, species, day, hour, view and layer only', async () => {
  const {planPath,expiredPlan}=await load('views');
  const {windowStart}=await load('day');
  const day='2026-12-18',slot=10,start=windowStart(day,slot);
  const ctx={place:{id:'morro-bay'},mode:'Boat',target:'reef-fish',day,slot,r:{start},
    note:'other data',member:null,heat:false,pin:{start:start+10800}};
  for(const [view,query] of [['trip',''],['port','&view=port'],['map','&view=map&layer=base']]){
    const link=planPath({...ctx,view});
    assert.equal(link,scope+'?place=morro-bay'+query+'&lang=en#seeDay:'+view+':Boat:2026-12-18:10:reef-fish');
  }
  const end=start+10800;
  assert.equal(expiredPlan(ctx,end-1),false);
  assert.equal(expiredPlan(ctx,end),true);
  assert.equal(expiredPlan(ctx,end,true),false);
  assert.equal(expiredPlan(ctx,end+1,true),true);
  assert.equal(expiredPlan(ctx,end),true);
});

test('compiled guest combines the reef target and keeps lobster in the Southern picker only', async () => {
  const {choicePanel} = await load('trip-choices');
  const {outlook,windowStart} = await load('day');
  const {tripCatalog} = await load('places');
  const [places,guide] = await Promise.all(['places','guide'].map(data));
  guide.species=tripCatalog(guide.species,true);
  for (const port of ['morro-bay','santa-barbara','morro-bay']) {
    const place=places.ports.find(p=>p.id===port), area=places.areas.find(a=>a.region===place.region);
    const day='2026-12-18',slot=7,now=windowStart(day,slot)-3600;
    const ctx={mode:'Boat',target:'reef-fish',place,places,guide,area,pack:null,day,slot,now};
    const content=String(choicePanel('target',ctx));
    assert.equal((content.match(/setTarget:reef-fish"/g)||[]).length,1);
    assert.match(content,/Rockfish, lingcod, cabezon/i);
    assert.doesNotMatch(content,/setTarget:(rockfish|lingcod|cabezon)"/);
    assert.equal(content.includes('setTarget:lobster"'),port==='santa-barbara');
    const originals=['rockfish','lingcod','cabezon'].map(target=>{
      const r=outlook({...ctx,target});
      assert.equal(r.card.id,target);
      return r.fishing.base;
    });
    assert.equal(outlook(ctx).fishing.base,Math.round(originals.reduce((a,b)=>a+b,0)*10/3)/10);
    assert.equal(!!outlook({...ctx,target:'lobster'}).card,port==='santa-barbara');
  }
});

test('the actual guest keeps four styles, two redirects and the same departure through the fleet',async()=>{
  // Load the guest flag from the build in a separate module graph. Other
  // tests also check this release with no browser document at all.
  const guest=join(dist,'guest-test');
  await cp(root,guest,{recursive:true,filter:path=>!extname(path)||path.endsWith('.js')});
  const prior=Object.getOwnPropertyDescriptor(globalThis,'document');
  try{
    globalThis.document={documentElement:{hasAttribute:name=>name==='data-guest-only'}};
    const take=id=>import(pathToFileURL(join(guest,file(id))));
    const {modes,fishingStyle}=await take('places');
    assert.deepEqual(modes,['Shore','Spearfishing','Boat','Charter']);
    assert.deepEqual(['Pier','Kayak','Spearfishing','private'].map(fishingStyle),['Shore','Boat','Spearfishing','']);
    const {highlights}=await take('highlights');
    const [places,guide]=await Promise.all(['places','guide'].map(data));
    const place=places.ports.find(p=>p.id==='morro-bay');
    for(const mode of modes){
      const card=String(highlights({mode,place,guide,day:'2026-12-18',slot:10,target:'reef-fish'}));
      assert.ok(card.includes('href="'+scope+'boats/near-morro-bay#from=morro-bay:'+mode+':2026-12-18:10:reef-fish"'));
    }
    // A saved Port link may open before its style forecast arrives.
    // Keep the warning visible, but wait for the right outlook.
    const {port,warnings}=await withBulletins(take),{outlook,windowStart}=await take('day');
    const {copy:picture}=await take('share-image');
    const styleGuide=await take('conditions'),area=places.areas.find(a=>a.region===place.region);
    const day='2026-12-18',slot=10,start=windowStart(day,slot),now=start-3600;
    const event={name:'Gale Warning',from:now,until:start+10800,expires:start+10800};
    const hours=[0,1,2].map(i=>[start+3600*i,4,6,90,14,10,8,19,9000]);
    const pack={id:place.region,saved:now,points:{[place.point]:{hours,windAt:now,seaAt:now}},buoys:[],
      zones:area.zones.map(zone=>({zone,checked:now,events:[event]}))};
    for(const mode of ['Shore','Spearfishing','Charter']){
      const c={places,place,area,guide,day,slot,now,pack,view:'port',mode,target:'reef-fish'};
      const initial=String(port({...c,r:outlook(c)}));
      assert.match(initial,/Check local conditions/);
      assert.doesNotMatch(initial,/wind and sea forecast|Fishing outlook/);
      const ready={...c,styleGuide,r:outlook({...c,styleGuide})};
      const text=String(port(ready));
      assert.match(text,/class="notice"[^>]*>[^<]*Gale Warning/);
      const post=picture({...ready,view:'map'});
      assert.match(post.message,/Gale Warning/);
      if(mode==='Shore')assert.ok(post.message.includes(ready.r.reason));
      assert.match(text,/Fishing outlook/);
      if(mode==='Charter'){
        for(const html of [initial,text])assert.match(html,/Ask your captain about the Gale Warning before leaving/);
        assert.match(text,/wind and sea forecast/);
      }else assert.match(text,/Nearshore waves unavailable\. Offshore seas up to 14 ft/);
      assert.match(String(warnings(ready)),/PZZ645.*Gale Warning.*PZZ670.*Gale Warning/s);
    }
  }finally{
    if(prior)Object.defineProperty(globalThis,'document',prior);
    else delete globalThis.document;
  }
});

test('the guest port labels the reporting year and links to its own charter guide without naming a boat', async () => {
  const {highlights} = await load('highlights');
  const [{ports},guide] = await Promise.all(['places','guide'].map(data));
  const port = id => String(highlights({place:ports.find(p=>p.id===id),guide}));
  const morro = port('morro-bay');
  assert.ok(morro.includes('Full year ' + guide.history['morro-bay'].year));
  assert.match(morro,/fish kept on charters/);
  assert.doesNotMatch(morro,/What.s included|trips into Mexico/);
  for(const {id} of ports){
    const text=port(id);
    assert.match(text,/Find local charters/);
    assert.deepEqual([...text.matchAll(/boats\/[^"]*/g)].map(([link])=>link),['boats/near-'+id]);
  }
});

test('a current alert rates poorly without triggering a watch and expiry removes the number', async () => {
  const {outlook,windowStart,matches} = await load('day');
  const {trip} = await load('views');
  const [places,guide] = await Promise.all(['places','guide'].map(data));
  const place = places.ports.find(p => p.id === 'morro-bay');
  const area = places.areas.find(a => a.region === place.region);
  const day = '2026-12-17', slot = 7, t = windowStart(day,slot), saved = t-3600;
  const hours = [0,1,2].map(i => [t+3600*i,19,24,220,8,9,4,10,8000]);
  const pack = {id:place.region,saved,points:{[place.point]:{windAt:saved,seaAt:saved,hours}},
    zones:area.zones.map(zone => ({zone,checked:saved,events:[]})),buoys:[],
    shore:[{zone:'CAZ340',checked:saved,events:[]}],county:[{zone:'CAC079',checked:saved,events:[]}]};
  const expired = {name:'Small Craft Advisory',from:t,until:t+3600,expires:t+4200};
  const current = {...expired,until:t+7200,expires:t+7200};
  const c = {places,place,guide,area,day,slot,mode:'Boat',pack,now:t+5400,target:'lingcod'};
  for (const events of [[current],[current,expired],[expired,current],[expired],[current]]) {
    pack.zones[0].events = events;
    const r = outlook(c), card = String(trip({...c,r}));
    const fresh = events.every(e => e.expires > c.now);
    assert.equal(r.comfortScore, fresh ? 1 : null);
    assert.ok(r.fishing.score >= 1 && r.fishing.score <= 3);
    assert.equal(matches(r,{target:c.target,wind:10,wave:4,comfort:1,fishing:1},c.mode), false);
    assert.ok(card.includes(fresh ? '1<em>/10</em></span><small>Marine alert' : '<em>Unavailable</em></span><small>Check conditions'));
    assert.doesNotMatch(card, /Guide only|Illustration|Sources &amp; limits/);
  }

  // A caution sentence can survive while its event list disappears. That
  // would raise the score in the picture and say no alert covered the trip.
  const {warnings}=await withBulletins(),{copy}=await load('share-image');
  const gale={name:'Gale Warning',from:t-7200,until:t+43200,expires:t+43200};
  const water=hours.map(([h])=>[h,4,6,90,2,10,2,9,9000]);
  const visit={...c,view:'trip',target:'reef-fish',now:saved,pack:{...pack,
    points:{[place.point]:{windAt:saved,seaAt:saved,hours:water}}}};
  for(const zone of pack.zones)zone.events=[gale];
  const guest={...visit,r:outlook(visit)};
  const detail=String(warnings(guest)).split('Other times')[0];
  assert.match(detail,/PZZ645.*Gale Warning.*Listed event from.*PZZ670.*Gale Warning.*Listed event from/s);
  assert.doesNotMatch(detail,/No listed alert overlaps/);
  const fishing=String(trip(guest)).split('</button>').find(b=>b.includes('Fishing outlook'));
  assert.match(fishing.replace(/<[^>]+>/g,''),/Fishing outlook\s+1\/10/);
  const image=copy(guest);
  assert.equal(image.fishing,1);
  assert.match(image.message,/Gale Warning/);
  for(const zone of pack.zones)zone.events=[];
  const clear={...visit,r:outlook(visit)};
  assert.ok(copy(clear).fishing>1);
  assert.match(String(warnings(clear)),/No listed alert overlaps/);
});

// AGE-5688 (D19): the feeds are metric, the page is not. Chlorophyll keeps its scientific unit.
test('guests read miles, feet and inches in every module, the guide and each translation', async () => {
  const {mi,inches} = await load('ui');
  assert.deepEqual([0,1,3,8,9.4,NaN].map(mi),['0','0.6','1.9','5','5.8','—']);
  assert.deepEqual([0,.05,.2,2.54,25.4,31,null].map(inches),['0','<0.01','0.01','0.1','1','1.22','—']);
  // A number, a slot or a quote, then a metric unit: the form every shown distance and rain amount takes.
  const metric = /[0-9}'"`] (?:km|mm)\b|\b(?:Rain|Lluvia) (?:in|en) mm\b/;
  for (const id of edition.staticFiles.filter(f => f.endsWith('.js') && f === file(f.replace(/\.[0-9a-f]{16}\.js$/,'')))) {
    const shown = (await read(join(root,id))).replace(/^\s*\/\/.*$/gm,'');
    assert.doesNotMatch(shown,metric,id);
  }
  assert.doesNotMatch(await read(join(root,'how-we-score.html')),metric);
  // Run the scale label of the served chart.
  const [, label] = (await read(join(root,file('map')))).match(/distanceLabel\s*=\s*([^;]+);/);
  assert.deepEqual([1609.344*3,800,799,100].map(meters => runInNewContext(label,{meters})),['≈ 3.0 mi','≈ 0.5 mi','≈ 2620 ft','≈ 330 ft']);
  const {visibilityNotes} = await load('conditions');
  assert.match(String(visibilityNotes({lead:{rain:12.7,hours:72}})),/0\.5 in across 72 of 72 hours/);
});

test('an interrupted check displays the distance and estimate without rating or watching the trip', async () => {
  const {outlook,windowStart,matches} = await load('day');
  const {trip} = await load('views');
  const [places,guide] = await Promise.all(['places','guide'].map(data));
  const place = places.ports.find(p=>p.id==='monterey');
  const area = places.areas.find(a=>a.region===place.region);
  const day='2026-12-17', slot=7, start=windowStart(day,slot), now=start-3600;
  const hours = [0,1,2].map(i => [start+3600*i,6,9,220,2,9,1,10,8000]);
  const point = {windAt:now,seaAt:now,hours,windKm:{[area.id]:6,[place.id]:0},seaKm:{[place.id]:8}};
  const pack = {id:place.region,saved:now,recovery:true,points:{[place.point]:point},
    zones:area.zones.map(zone=>({zone,checked:null,events:[]})),buoys:[]};
  const ctx = {places,place,guide,area,day,slot,mode:'Boat',pack,now,target:'lingcod'};
  const alert = {name:'Gale Warning',from:start,until:start+3600,expires:start+3600};
  for (const events of [[],[alert],[]]) {
    pack.zones[0].events=events;
    const r=outlook(ctx);
    assert.equal(r.comfortScore,null);
    assert.equal(matches(r,{target:ctx.target,wind:12,wave:4,comfort:1,fishing:1},ctx.mode),false);
    assert.equal(r.estimate?.score,1);
    const html=String(trip({...ctx,r}));
    assert.match(html,/Estimated/);
    assert.match(html,/GFS · 0 mi.*GFS-Wave · 5 mi/);
    assert.doesNotMatch(html,/GFS · 3\.7 mi/);
  }
  assert.equal(outlook({...ctx,offline:true}).estimate,null);
  assert.equal(outlook({...ctx,now:start+10800}).estimate,null);
  hours.pop();
  assert.equal(outlook(ctx).estimate,null);
});

// The stores of a browser, oldest first: a name, the addresses it keeps, and any other text for one of them.
// `opened` tells which were looked into.
const release = i => 'sc-rebuild-' + pathToFileURL(root).pathname + '-' + String(i).padStart(16,'0');
const named = (...rows) => ({
  opened: [],
  keys: async () => rows.map(([name]) => name),
  async open(name) {
    this.opened.push(name);
    const [,list,text={}] = rows.find(row => row[0] === name);
    if (!list) throw Error('Store unavailable');
    return {keys: async () => list.map(url => ({url})), match: async url => list.includes(url) ? new Response(text[url] ?? await read(new URL(url))) : undefined};
  }
});
const stores = (...lists) => named(...lists.map((list,i) => [release(i),list]));

test('offline second tab can fall back to the earlier cached chart with its own pins', async () => {
  const app = await printed();
  const loader = app.match(/async function loadChart\(\) \{[\s\S]*?\n\}/)[0];
  const fixture = join(root, 'test-loader.mjs');
  await writeFile(fixture, 'export function load(navigator, caches) {\n' + loader + '\nreturn loadChart();\n}');
  const online = (await import(pathToFileURL(fixture))).load;
  const at = name => pathToFileURL(join(root,name)).href;
  const controller = {serviceWorker:{controller:{scriptURL:at('sw.js')}}};
  const cache = stores([at('data/places.json'),at(file('ui')),at(file('map',previous))]);
  assert.equal(await online(controller, cache), await load('map'));
  // A sibling tab has the new entry but cannot reach its lazy chunk.
  const offline = join(root, 'test-offline.mjs');
  await writeFile(offline, (await read(fixture)).replace(file('map'),'missing.js'));
  const open = (await import(pathToFileURL(offline))).load;
  assert.equal(await open(controller, cache), await load('map',previous));
  // A saved chart returns tags created by its own UI module. The sheet
  // must keep its headings, and keep escaping text supplied by the feed.
  const {html,useChartTemplates}=await load('ui');
  const unsafe='<b>name</b>';
  for(const chart of edition.staticFiles.filter(f=>/^map(?:\.[a-f0-9]{16})?\.js$/.test(f) && f!==file('map'))){
    const url=pathToFileURL(join(root,chart));
    const ui=(await read(url)).match(/from\s*['"]\.\/(ui(?:\.[a-f0-9]{16})?\.js)['"]/)[1];
    const {html:old}=await import(new URL(ui,url));
    assert.equal(await open(controller,stores([],[url.href])),await import(url));
    assert.equal(String(html`${old`<h3>${unsafe}</h3>`}`),'<h3>&lt;b&gt;name&lt;/b&gt;</h3>',chart);
  }
  assert.equal(String(html`${{text:unsafe,toString:()=>unsafe}}`),'&lt;b&gt;name&lt;/b&gt;');
  await assert.rejects(useChartTemplates('../ui.js'),/Unknown chart/);
  await assert.rejects(open({},cache), /missing.js/);
  await assert.rejects(open(controller,stores()), /missing.js/);
  // Only a chart of this app counts, by its whole name.
  await assert.rejects(open(controller,stores([at(file('coast-map')),at('maps/map.js'),'https://other.test/map.js',at(file('ui'))])), /missing.js/);
  // The oldest store belongs to the worker in control. One that waits, or a chart it cannot give, does not end the search.
  const maps = edition.staticFiles.filter(f=>/^map\.[a-f0-9]{16}\.js$/.test(f)), [older,newer] = maps.slice(-3,-1);
  assert.equal(await open(controller,stores([at(older)],[at(newer)])), await import(at(older)));
  await writeFile(join(root,'map.0000000000000000.js'),"import './ui.js';\nimport './gone.js';\n");
  assert.equal(await open(controller,stores([at('map.0000000000000000.js')],[at(older)])), await import(at(older)));
  await assert.rejects(open(controller,{keys:async () => { throw Error('Storage unavailable'); }}), /missing.js/);
});

test('only the files of this app\'s own releases are searched for an earlier chart', async () => {
  const app = await printed(), at = name => pathToFileURL(join(root,name)).href, prefix = release(0).slice(0,-16);
  const loader = app.match(/async function loadChart\(\) \{[\s\S]*?\n\}/)[0].replace(file('map'),'missing.js');
  const fixture = join(root,'test-own-stores.mjs');
  await writeFile(fixture,'export function load(navigator, caches) {\n' + loader + '\nreturn loadChart();\n}');
  const {load:open} = await import(pathToFileURL(fixture));
  const own = {serviceWorker:{controller:{scriptURL:at('sw.js')}}};
  const [other,kept] = edition.staticFiles.filter(f=>/^map\.[a-f0-9]{16}\.js$/.test(f)).slice(-3,-1);

  // The names are the worker's own, for this guest, another guest and the root.
  const names = scope => runInNewContext(edition.sw.match(/const prefix = [^\n]*\nconst name = [^\n]*\nconst regions = [^\n]*\n/)[0]+'[name,regions]',{scope});
  const [shell,regions] = names(pathToFileURL(root).pathname);
  assert.equal(shell.slice(0,-16),prefix);
  assert.match(shell.slice(-16),/^[0-9a-f]{16}$/);

  // Each of these holds a chart at one of the guest's own addresses.
  const foreign = [regions,...names('/'),...names('/rebuild-a/00000000000000000000/'),'sc-shell-4488712e3d','sc-data','sc-pack-morro-bay-1','another-app',
    prefix,prefix+'0123456789abcde',prefix+'0123456789abcdef0',prefix+'0123456789ABCDEF',prefix+'next-0123456789abcdef','x'+release(1),release(1)+' copy'];
  const caches = named(...foreign.map(name=>[name,[at(other)]]),[shell,[at(kept)]]);
  assert.equal(await open(own,caches),await import(at(kept)));
  assert.deepEqual(caches.opened,[shell]);
  const without = named(...foreign.map(name=>[name,[at(other)]]));
  await assert.rejects(open(own,without),/missing.js/);
  assert.deepEqual(without.opened,[]);

  // The home address can have the older site's worker, which cannot give a guest file. Nothing is read then.
  for (const scriptURL of [new URL('/sw.js',at('')).href,at('sw.js')+'?1',at('maps/sw.js'),'https://other.test/sw.js',undefined]) {
    const list = {keys(){ throw Error('Read a store for '+scriptURL); }};
    await assert.rejects(open({serviceWorker:{controller:{scriptURL}}},list),/missing.js/);
  }
  await assert.rejects(open({serviceWorker:{controller:null}},without),/missing.js/);

  // Only a whole address of a chart counts.
  const near = [at('maps/'+kept),at(kept)+'?1',at('')+'x/'+at(kept),'https://other.test/'+at(kept),at('map.0123.js')];
  await assert.rejects(open(own,named([release(1),near])),/missing.js/);

  // A store that cannot be read, holds no chart, or holds a damaged one does not keep a good one from opening.
  const cut = 'map.1111111111111111.js',broken = 'map.2222222222222222.js',page = 'map.3333333333333333.js',tagless = 'map.4444444444444444.js';
  await writeFile(join(root,cut),'import');
  await writeFile(join(root,broken),"import {html} from './ui.js'; export function draw( {");
  await writeFile(join(root,page),'<!doctype html><title>Sign in</title>');
  await writeFile(join(root,tagless),"import './ui.0000000000000000.js';\n");
  const bad = [[release(1),null],[release(2),[]],[release(3),[at(cut)]],[release(4),[at(broken)]],[release(5),[at(page)]],[release(6),[at(tagless)]],
    [release(7),[at(other)],{[at(other)]:''}]];
  const mixed = named(...bad,[release(8),[at(kept)]]);
  assert.equal(await open(own,mixed),await import(at(kept)));
  assert.deepEqual(mixed.opened,[1,2,3,4,5,6,7,8].map(release));
  // With nothing whole, the first failure is the one the visitor's page handles.
  await assert.rejects(open(own,named(...bad)),/missing.js/);
});

test('the entry names its own chart and none of the earlier ones, which stay published', async () => {
  const app = await read(join(root,file('app'))), maps = edition.staticFiles.filter(f=>/^map\.[a-f0-9]{16}\.js$/.test(f));
  assert.ok(maps.length > 80);
  for (const name of maps) assert.equal(app.includes(name.split('.')[1]), name === file('map'), name);
  // The fallback reads the ui module of a chart from the chart itself.
  for (const name of ['map.js',...maps]) assert.equal((await read(join(root,name))).match(/ui(?:\.[0-9a-f]{16})?\.js/g).length, 1, name);
});

test('the guest loads local conditions on demand and keeps the Port season destination with the same advisory',async t=>{
  const name=file('conditions');
  assert.match(name || '',/^conditions\.[a-f0-9]{16}\.js$/);
  assert.ok(!edition.html.includes(name));
  assert.ok((await printed()).includes('import("./'+name+'")'));
  const styleGuide=await load('conditions');
  const {outlook,windowStart}=await load('day');
  const {trip,port,panel}=await load('views');
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const place=places.ports.find(p=>p.id==='morro-bay'),area=places.areas.find(a=>a.region===place.region);
  const day='2026-12-18',slot=7,start=windowStart(day,slot),now=start-3600,iso=n=>new Date(n*1000).toISOString();
  const event={name:'Small Craft Advisory',from:now,until:start+10800,expires:start+10800};
  const point={windAt:now,seaAt:now,second:{windAt:now,seaAt:now,missing:[],coast:[]},hours:[0,1,2].map(i=>[start+3600*i,4,6,90,26,10,20,19,9000]),
    coast:[0,1,2].map(i=>[start+3600*i,4,6,0])};
  const pack={id:place.region,saved:now,points:{[place.point]:point},buoys:[],
    zones:area.zones.map(zone=>({zone,checked:now,events:[event]})),shore:[{zone:'CAZ340',checked:now,events:[]}]};
  const ctx={places,place,area,guide,day,slot,now,pack,styleGuide,target:'surfperch',mode:'Shore'};
  const run=iso(now-1200);
  let reads=0;
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(url,'/feeds/conditions/regions/morro-bay/nearshore.json');
    assert.equal(options.credentials,'omit');
    reads++;
    return Response.json({schema_version:1,source_id:'cdip-mop',region_id:place.region,generated_at:iso(now),
      sources:[{id:'cdip-SL345',issuedAt:run,kind:'forecast',outcome:'ok'}],
      nearshore:[{id:'SL345',name:'Morro Rock',lat:35.36503,lon:-120.87659,sourceId:'cdip-SL345',issuedAt:run,fetchedAt:iso(now-60),
        hours:[0,3].map(i=>({at:iso(start+i*3600),waveFt:1,periodS:10,directionDeg:230,qualityFlag:1,secondaryFlag:0}))}]});
  });
  assert.equal(outlook(ctx).comfortScore,5);
  await new Promise(done=>styleGuide.load(place,'Shore',now,done));
  assert.equal(reads,1);
  assert.equal(outlook(ctx).comfortScore,10);
  // A wind that no current ECMWF run was compared with counts as missing data, also in a pack from before the comparison.
  const both=point.second;
  for(const second of [{...both,coast:[start+3600]},{...both,windAt:now-19*3600},{...both,coast:undefined,missing:[start]},undefined]){
    point.second=second;
    assert.deepEqual([outlook(ctx).comfortScore,outlook(ctx).style.detail],[5,'Limited data']);
  }
  point.second={...both,coast:[start+3*3600]};
  assert.equal(outlook(ctx).comfortScore,10,'an hour after the visit does not matter');
  point.second=both;
  assert.equal(outlook({...ctx,mode:'Boat'}).comfortScore,1);
  assert.equal(outlook({...ctx,mode:'Spearfishing'}).comfortScore,1);
  for(const mode of ['Shore','Spearfishing']){
    const full={...ctx,mode,r:outlook({...ctx,mode})};
    assert.match(String(port(full)),/data-do="tripSeason"/);
    const page=String(trip(full));
    const buttons=[...page.matchAll(/class="score" data-do="([^"]+)"/g)];
    assert.equal(buttons.length,2);
    // Either score opens the same sheet: comfort first, then fishing.
    const heads=i=>[...String(panel(buttons[i][1],full)).split('<details')[0].matchAll(/<h3[^>]*>(.*?)<\/h3>/gs)].map(m=>m[1]);
    for(const i of [0,1]){
      assert.match(heads(i)[0],mode==='Shore'?/Shore comfort/:/Dive comfort/);
      assert.match(heads(i)[1],/Fishing outlook/);
    }
    assert.equal((page.match(/id="tripSeason" tabindex="-1"/g)||[]).length,1);
    assert.doesNotMatch(page,/What’s been caught/);
    if(mode==='Spearfishing'){
      const ten={...full,diveLimit:10};
      for(const markup of [page,String(trip(ten)),String(styleGuide.depthChoices(ten))]){
        assert.ok(markup.includes('Filter chart readings'));
        assert.doesNotMatch(markup,/Reminder only|spots are not filtered/i);
      }
      assert.match(String(trip(ten)),/My max depth · 10 ft/);
      assert.match(String(styleGuide.depthChoices(ten)),/data-do="diveLimit:10" aria-pressed="true"/);
    }
  }
  point.coast[0][3]=4;
  assert.equal(outlook(ctx).comfortScore,7);
  point.windAt=now-19*3600;
  assert.equal(outlook(ctx).comfortScore,null);
});

test('guest chart and its pins resolve the same cached depth reader without the private pilot',async()=>{
  const name=file('depth');
  assert.match(name,/^depth\.[a-f0-9]{16}\.js$/);
  for(const id of ['spots','map']){
    const text=(await read(join(root,file(id)))).replaceAll('"',"'");
    assert.ok(text.includes("'./"+name+"'"),id);
    assert.doesNotMatch(text,/data-hd-contours|\.\.\/tools\/|hdEnabled/);
  }
  assert.ok(edition.sw.includes("'/"+name+"'"));
  assert.equal(edition.staticFiles.some(p=>p.includes('hd-contours')),false);
  assert.equal(typeof (await load('depth')).known,'function');
  assert.equal(typeof (await load('map')).openMap,'function');
});

test('the packaged guest picker can hide habitat without changing the fish or departure',async()=>{
  const guest=join(dist,'picker-test');
  await cp(root,guest,{recursive:true,filter:path=>!extname(path)||path.endsWith('.js')});
  const prior=Object.getOwnPropertyDescriptor(globalThis,'document');
  try{
    globalThis.document={documentElement:{hasAttribute:name=>name==='data-guest-only'}};
    const take=id=>import(pathToFileURL(join(guest,file(id))));
    const {mapView,planPath}=await take('views');
    const {choicePanel}=await take('trip-choices');
    const {mapChoices,outlook,windowStart}=await take('day');
    const {tripCatalog}=await take('places');
    const [places,guide]=await Promise.all(['places','guide'].map(data));
    guide.species=tripCatalog(guide.species);
    const place=places.ports.find(p=>p.id==='morro-bay');
    const area=places.areas.find(a=>a.region===place.region);
    const day='2026-12-18',slot=10,now=windowStart(day,slot)-3600;
    for(const [target,key] of [['halibut','soft'],['reef-fish','rock'],['surfperch','surf']]){
      const ctx={places,place,area,guide,day,slot,now,pack:null,view:'map',mode:'Shore',target,mapGroup:'rock'};
      const r=outlook(ctx);
      const choice=mapChoices(ctx);
      assert.equal(choice.key,key);
      assert.deepEqual(choice.scored.map(s=>s.id),[target]);
      if(target==='reef-fish')assert.deepEqual(choice.selected.map(s=>s.id).sort(),['cabezon','lingcod','rockfish']);
      for(const heat of [true,false,true]){
        const full={...ctx,r,heat};
        const map=String(mapView(full));
        assert.match(map,/id="legend" data-do="target"/);
        assert.equal(map.includes('No species'),!heat);
        assert.match(map,/aria-label="[^"]*Tap to inspect and center\. Use arrow keys to pan/);
        assert.match(map,/class="departure"[\s\S]*?data-map-period/);
        assert.doesNotMatch(map,/class="base-choice"|Not for navigation|Red · check restrictions/);
        const picker=String(choicePanel('target',full));
        assert.match(picker,/data-do="layer:base"/);
        assert.doesNotMatch(picker,/setTarget:lobster/);
        assert.equal(picker.includes('setTarget:'+target+'" aria-pressed="true"'),heat);
        assert.match(String(choicePanel('habitat',full)),/protected areas/);
        assert.ok(planPath(full).endsWith('layer='+(heat?'species':'base')+'&lang=en#seeDay:map:Shore:2026-12-18:10:'+target));
      }
    }
  }finally{
    if(prior)Object.defineProperty(globalThis,'document',prior);
    else delete globalThis.document;
  }
});

test('the Boat and Charter runs keep their caution even before opening any disclosure',async()=>{
  const {spotInfo}=await load('spot-info');
  const {frame}=JSON.parse(await read(new URL('client'+scope+'depth/morro-bay.json',kit)));
  const card={id:'lingcod',name:'Lingcod'};
  const r={start:1797606000,card,warnings:[],checked:true};
  const place={name:'Morro Bay',center:[-120.85,35.36]};
  const point={letter:'A',x:1562,y:847,name:'Reef',origin:place.name,run:4,rank:2,
    rating:{members:[{target:card.id,warnings:[],fishing:{score:4}}],factors:{},cap:10,station:'Estero',score:4}};
  for(const mode of ['Boat','Charter','Spearfishing','Shore'])for(const sample of [50,null]){
    const ctx={mode,place,r,slot:7,mapGroup:'rock',guide:{species:[card]}};
    // Charter uses numbered pins. Also exercise a lettered point to rule out a download outside Boat.
    for(const letter of mode==='Charter'?[undefined,'A']:['A']){
      const html=String(spotInfo(ctx,{...point,letter,sample},undefined,frame));
      const visible=html.replace(/<details\b[\s\S]*?<\/details>/g,'');
      assert.equal(visible.includes('About 50 ft deep'),!!sample);
      assert.equal(visible.includes('about 4 min at 12 kt'),mode==='Boat'||mode==='Charter');
      assert.equal(/\.gpx"/.test(html),mode==='Boat');
      if(mode==='Shore')assert.doesNotMatch(html,/Not for navigation/);
      else assert.match(visible,/Straight-line distance\.[^<]*Not for navigation\.<\/small>/,mode+' spot caution');
    }
  }
});

// AGE-6431 (duet #284, audit #262 finding 5): an English rule or source title on a
// Spanish page is marked lang="en" (WCAG 3.1.2); translated labels, including ones the
// caller already passed through tr(), stay in the page language.
test('a Spanish guest marks untranslated English source titles as English',async()=>{
  const {external,tr,useSpanish}=await load('ui');
  const rule='https://wildlife.ca.gov/Fishing/Ocean/Regulations';
  const title='Title 14 CCR sections 28.06 and 28.65 (emergency)';
  assert.doesNotMatch(String(external(rule,title)),/lang=/,'English pages need no marking');
  useSpanish(await load('spanish'));
  try{
    assert.match(String(external(rule,title)),/^<a class="external" lang="en" href="https:\/\/wildlife\.ca\.gov[^"]*"[^>]*>Title 14 CCR sections 28\.06 and 28\.65 \(emergency\) <svg/);
    assert.match(String(external('not-a-link',title)),/^<span lang="en">Title 14/);
    // A catalog label is translated and left unmarked.
    const own=String(external(rule,'Current CDFW rules'));
    assert.doesNotMatch(own,/lang=/);
    assert.doesNotMatch(own,/Current CDFW rules/);
    // So is a label the caller already translated, with or without template values.
    assert.doesNotMatch(String(external(rule,tr('Drop a pin'))),/lang=/);
    assert.doesNotMatch(String(external(rule,tr('Opening {0}…','Morro Bay'))),/lang=/);
    // A translated warning joined to an English name stays Spanish; only the name is marked.
    const {access}=await data('guide'),shore=access.ventura.shore;
    const warned=String(external(shore.url,tr(shore.name)+tr(' · check closure')));
    assert.doesNotMatch(warned,/<a[^>]*lang=/);
    assert.ok(warned.includes(`<span lang="en">${shore.name}</span> · comprueba el cierre <svg`),warned);
    assert.match(String(external('not-a-link','Pier <b> · Beach')),/^<span lang="en">Pier &lt;b&gt; · Beach<\/span>$/);
  }finally{useSpanish(undefined);}
  assert.doesNotMatch(String(external(rule,title)),/lang=/);
});

test('Port San Luis rounds the point on both the map and the share course, including without weather', async()=>{
  const {orderDay,launches,chartGrid,routeCard}=await load('itinerary');
  const {courseLayout}=await load('course');
  const {locationOf}=await load('plotter');
  const {project}=await load('spots');
  const {windowStart}=await load('day');
  const chartData=async suffix=>JSON.parse(await read(new URL('client'+scope+'maps/morro-bay'+suffix+'.json',kit)));
  const [chart,habitat]=await Promise.all([chartData(''),chartData('.habitat')]);
  const plain=windowStart('2026-12-21',10);
  assert.throws(()=>chartGrid(chart,habitat,plain),/Missing boat limits/,'no plan without the mapped closures');
  chart.limits=await (await load('map')).limitsFor(chart.frame);
  const start=windowStart('2026-12-21',10),grid=chartGrid(chart,habitat,start);
  const launch=launches('port-san-luis')[0],projected=p=>project(p,chart.frame);
  const ramp=projected(launch.xy),gate=projected(launch.outer);
  const picks=[[1692,1229],[1678,1215],[1684,1249]].map(([x,y],i)=>({
    letter:'ABC'[i],x,y,xy:locationOf([x,y],chart.frame)}));
  const field=()=>({east:0.5,north:0,wind:14,gust:19,windFrom:285,sea:7,period:8,
    waveFrom:265,swell:6,swellFrom:275,swellPeriod:10,over:true});
  assert.equal(grid.clear(gate,[1678,1215]),false);
  for(const weather of [null,field]){
    const plan={grid,start,back:start+21600,speed:12,field:weather};
    const route=orderDay(plan,launch,picks,()=>null).find(d=>d.order==='BAC');
    assert.ok(route && route.arrive<=plan.back-1800);
    assert.equal(route.over,weather?true:null);
    assert.equal(route.comparison,true);
    assert.equal(route.missingWeather,!weather);
    assert.equal(route.minutes,route.legs.reduce((sum,l)=>sum+l.minutes,0));
    const card=String(routeCard(plan,launch,route));
    assert.ok(card.includes(weather?'Weather used on all legs':'Water distance only'));
    assert.match(card,/rounds Point San Luis/);
    assert.doesNotMatch(card,/min underway|Back around|before your deadline|Try each patch|Leave at/);
    const course=courseLayout(route,picks,ramp,gate,chart);
    assert.deepEqual(course.runs[0][0],gate);
    assert.deepEqual(course.runs.at(-1).at(-1),gate);
    for(const run of course.runs)for(let i=1;i<run.length;i++)assert.ok(grid.clear(run[i-1],run[i]));
  }
});

test('a forecast that only gets older never raises the fishing score, in any style', async t => {
  const styleGuide=await load('conditions');
  const {outlook,timeline,windowStart}=await load('day');
  const {trip}=await load('views'),{comparison}=await load('reasons');
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const place=places.ports.find(p=>p.id==='morro-bay'),area=places.areas.find(a=>a.region===place.region);
  // A trip far enough ahead that the clock can pass every age limit first.
  const day='2026-12-20',slot=7,start=windowStart(day,slot),saved=start-50*3600,iso=n=>new Date(n*1000).toISOString();
  const rough=i=>[start+3600*i,16,24,300,9.6,12,8,14,9000];
  const point={windAt:saved,seaAt:saved,hours:[0,1,2,3].map(rough),coast:[0,1,2].map(i=>[start+3600*i,16,24,4])};
  const pack=(over={})=>({id:place.region,saved,points:{[place.point]:point},buoys:[],
    zones:area.zones.map(zone=>({zone,checked:saved,events:[]})),
    tides:{name:'NOAA Port San Luis reference tide predictions',checked:saved,turns:[[start-7200,'L',0],[start+14400,'H',5]]},...over});
  t.mock.method(globalThis,'fetch',async()=>Response.json({schema_version:1,source_id:'cdip-mop',region_id:place.region,generated_at:iso(saved),
    sources:[{id:'cdip-SL345',issuedAt:iso(saved),kind:'forecast',outcome:'ok'}],
    nearshore:[{id:'SL345',name:'Morro Rock',lat:35.36503,lon:-120.87659,sourceId:'cdip-SL345',issuedAt:iso(saved),fetchedAt:iso(saved),
      hours:[0,3,6].map(i=>({at:iso(start+i*3600),waveFt:7,periodS:15,directionDeg:230,qualityFlag:1,secondaryFlag:0}))}]}));
  await new Promise(done=>styleGuide.load(place,'Shore',saved,done));
  const base={places,place,area,guide,day,slot,styleGuide,pack:pack()};
  for(const [mode,target] of [['Boat','lingcod'],['Charter','lingcod'],['Shore','surfperch'],['Spearfishing','lingcod']]) for(const offline of [false,true]){
    const at=hours=>({...base,mode,target,offline,now:saved+hours*3600});
    const first=outlook(at(1)).fishing;
    assert.ok(first.score<4,mode+' starts below the limit for missing data, so a lost deduction would show');
    let last=first.score,hourly=timeline(at(1)).map(h=>h.fishing);
    for(let hours=2;hours<50;hours++){
      const ctx=at(hours),r=outlook(ctx),next=timeline(ctx).map(h=>h.fishing);
      assert.ok(r.fishing.score<=last,`${mode} at ${hours} h: ${last} to ${r.fishing.score}`);
      assert.ok(next.every((n,i)=>n<=hourly[i]),`${mode} hourly at ${hours} h`);
      last=r.fishing.score;hourly=next;
      if(hours<=18)continue;
      assert.equal(r.recent,false);
      assert.equal(r.comfortScore??null,null,'an old forecast still has no comfort score');
      assert.ok(r.fishing.partial && r.fishing.cap<=4 && r.fishing.deduction>0,mode);
      const html=String(trip({...ctx,r}));
      assert.match(html,offline?/Offline guide/:/Limited data/);
      assert.match(html,/Forecast out of date/);
    }
  }
  // A good day cannot look better than the limit once its forecast is old.
  const calm={...point,hours:[0,1,2,3].map(i=>[start+3600*i,3,5,300,1,8,1,8,9000])};
  const good={...base,mode:'Boat',target:'lingcod',pack:pack({points:{[place.point]:calm}})};
  assert.ok(outlook({...good,now:saved+3600*20}).fishing.score<=4);
  // An update that arrives without this point keeps deducting for the earlier readings.
  const now=saved+3*3600,ready={...base,mode:'Boat',target:'lingcod',now};
  const gap=outlook({...ready,pack:pack({saved:now,points:{[place.point]:{windAt:null,seaAt:null,hours:[],previous:{...point,saved}}}})});
  assert.equal(gap.forecastGap,true);
  assert.ok(gap.fishing.score<=outlook(ready).fishing.score && gap.fishing.deduction>0);
  // The note about the last visit has no rise to report.
  const seen=(hours,at)=>({at,file:saved,wind:saved,sea:saved,checked:false,recent:hours<=18,offline:false,gap:false,score:outlook({...ready,now:saved+hours*3600}).fishing.score});
  assert.doesNotMatch(String(comparison({before:seen(17,1),check:seen(19,2)})),/Fishing outlook changed/);
});

test('two answers with one forecast stamp keep every warning, whichever arrives last', async () => {
  const {keepWarnings,checkZones}=await load('day');
  const now=1_797_600_000,event=(name,until=now+36000)=>({name,from:now-3600,until,expires:until});
  const gale=event('Gale Warning'),craft=event('Small Craft Advisory');
  const pack=(checked,events,over={})=>({id:'morro-bay',saved:now-7200,points:{},buoys:[],tides:{},zones:[{zone:'PZZ645',checked,events}],...over});
  const zone=(next,held)=>keepWarnings(next,held,now).zones[0];
  // The daily fallback and another tab can carry the same bulletin.
  // A different event's timestamp or a bad clock must never date it.
  const saved=pack(null,[{...gale,lastSeen:now-60}]);
  for(const lastSeen of [now-1800,undefined,now+1]){
    const daily=pack(null,[{...gale,lastSeen},{...craft,lastSeen:now-30}]);
    for(const pair of [[saved,daily],[daily,saved]]){
      const result=zone(...pair);
      assert.equal(result.checked,null);
      assert.deepEqual(result.events.map(e=>[e.name,e.lastSeen]),[['Gale Warning',now-60],['Small Craft Advisory',now-30]]);
    }
  }
  // A warning issued between the two answers, in both orders of arrival.
  const before=pack(now-600,[]),after=pack(now-60,[gale]);
  assert.deepEqual(zone(after,before),after.zones[0]);
  assert.deepEqual(zone(before,after),after.zones[0]);
  // A cancelled warning clears only on a later check.
  assert.deepEqual(zone(pack(now-30,[]),after).events,[]);
  // The same second or a failed check proves nothing: keep both, and do not call the zone checked.
  for(const checked of [now-60,null]){
    const z=zone(pack(checked,[craft]),after);
    assert.deepEqual([z.checked,z.seen,z.events.map(e=>e.name)],[null,now-60,['Small Craft Advisory','Gale Warning']]);
    assert.equal(checkZones({zones:['PZZ645']},{zones:[z]},now,now).checked,false);
  }
  assert.deepEqual(zone(pack(null,[]),pack(now-60,[event('Old',now-1)])).events,[],'a finished warning is not kept');
  // After a tie or a failed check, a clear older than the last confirmed check still proves nothing. A later one does.
  const early=pack(now-90,[]),later=pack(now-30,[]);
  for(const checked of [now-60,null])for(const first of [[pack(checked,[]),after],[after,pack(checked,[])]]){
    const unsure=keepWarnings(...first,now);
    for(const old of [keepWarnings(early,unsure,now),keepWarnings(unsure,early,now),keepWarnings(pack(null,[]),keepWarnings(early,unsure,now),now)])
      assert.deepEqual(old.zones[0].events.map(e=>e.name),['Gale Warning'],JSON.stringify([checked,old]));
    for(const clear of [keepWarnings(later,unsure,now),keepWarnings(unsure,later,now)])assert.deepEqual(clear.zones[0].events,[]);
  }
  // A failed answer remembers the check before it, even with nothing to keep.
  assert.deepEqual(zone(early,keepWarnings(pack(null,[]),pack(now-60,[]),now)).seen,now-60);
  // Older weather with a later bulletin: keep the newer weather, take the bulletin.
  const older=pack(now-60,[gale],{saved:now-9000}),mixed=keepWarnings(older,before,now);
  assert.deepEqual([mixed.saved,mixed.zones],[before.saved,after.zones]);
  // The coastal land list follows the same rule, and an answer without one cannot clear it.
  const coast=(checked,events)=>[{zone:'CAZ340',name:'Beaches',checked,events}],flood=event('Coastal Flood Warning');
  const wet=pack(now-60,[],{shore:coast(now-60,[flood])});
  for(const shore of [coast(now-90,[]),coast(now-60,[]),coast(null,[]),[],undefined])
    assert.deepEqual(keepWarnings(pack(now-30,[],{shore}),wet,now).shore.map(z=>[z.zone,z.events.map(e=>e.name)]),[['CAZ340',['Coastal Flood Warning']]]);
  assert.deepEqual(keepWarnings(pack(now-30,[],{shore:coast(now-30,[])}),wet,now).shore[0].events,[]);
  assert.deepEqual(keepWarnings(wet,before,now).shore,wet.shore);
  assert.ok(!('shore' in keepWarnings(after,before,now)));
  // Newer weather with an earlier bulletin keeps the later bulletin. Everything else is the new answer.
  const newer=pack(now-600,[],{saved:now-300,buoys:[{id:'46011'}]}),merged=keepWarnings(newer,after,now);
  assert.deepEqual([merged.saved,merged.buoys,merged.zones],[newer.saved,newer.buoys,after.zones]);
  // Another region or an unreadable file changes nothing.
  for(const held of [null,undefined,pack(now,[gale],{id:'monterey'}),{id:'morro-bay'},pack(now,null)])assert.deepEqual(keepWarnings(before,held,now),before);
  assert.equal(keepWarnings(null,after,now),null);
});

// Every path that can replace the forecast a visitor has. In each, a later Gale Warning must survive an earlier or
// same-second clear, whichever arrives last. The quiet recheck and opening a port again are in e2e/guest-forecast-recheck.spec.ts.
const T0=1_797_600_000,GALE={name:'Gale Warning',from:T0-3600,until:T0+36000,expires:T0+36000};
const answer=(checked,warned,saved=T0-7200)=>({id:'morro-bay',saved,points:{central:{hours:[]}},buoys:[],zones:[{zone:'PZZ645',checked,events:warned?[GALE]:[]}]});
const names=pack=>pack.zones.flatMap(z=>z.events.map(e=>e.name));

test('a later warning survives the service worker message, whatever its forecast stamp and order',async()=>{
  const receiver=(await printed()).match(/let saveId = [\s\S]*?if \(sw\) \{[\s\S]*?\n\}/)[0];
  const {keepWarnings}=await load('day'),origin='https://sc.test';
  // `missed` is the active worker of a page that it never took control of.
  const open=(held,missed=false)=>{
    const events={},worker={scriptURL:origin+scope+'sw.js',state:'activated'},c={pack:held,cached:false,regionReady:true},drawn=[];
    runInNewContext(receiver+(missed?'\nmet=worker;':''),{c,worker,navigator:{serviceWorker:{controller:missed?null:worker,addEventListener:(k,f)=>{events[k]=f;}},onLine:true},guestOnly:true,front:false,location:{origin},URL,
      activePanel:null,keepWarnings,nowSec:()=>T0,update:stamp=>drawn.push(stamp),tr:t=>t,message(){},window:{addEventListener(){}},
      document:{documentElement:{hasAttribute:()=>false},querySelectorAll:()=>[]}});
    return {c,drawn,send:(update,live=true)=>events.message({source:worker,data:{region:'morro-bay',saved:held.saved,update,live}})};
  };
  for(const missed of [false,true])for(const shift of [0,-600,600]){
    const page=open(answer(T0-600,false),missed);
    page.send(answer(T0-60,true,T0-7200+shift),false);
    assert.deepEqual([names(page.c.pack),page.c.pack.saved,page.drawn],[['Gale Warning'],T0-7200+Math.max(0,shift),[true]],'shift '+shift);
    // Only newer weather from a saved copy makes the page a saved copy.
    assert.equal(page.c.cached,shift>0);
    // The clear made before the warning, one from the same second and a failed check all arrive last.
    for(const checked of [T0-600,T0-60,T0-600,null,T0-90])page.send(answer(checked,false,T0-7200+shift));
    assert.deepEqual(names(page.c.pack),['Gale Warning']);
    page.send(answer(T0-30,false,T0-7200+shift));
    assert.deepEqual(names(page.c.pack),[]);
  }
  // The same bulletins again redraw nothing.
  const page=open(answer(T0-60,true));
  page.send(answer(T0-60,true));
  assert.deepEqual(page.drawn,[]);
});

test('a later warning survives in the copy saved on the phone, on reload and in either order',async t=>{
  t.mock.method(Date,'now',()=>T0*1000);
  const origin='https://sc.test',path=scope+'data/morro-bay.json',json=body=>Response.json(body);
  const boot=(stored,locks,full)=>{
    const events={},store=new Map(stored?[[path,json(stored)]]:[]),net={next:null},told=[];
    const self={location:{origin},registration:{scope:origin+scope},clients:{matchAll:async()=>[{postMessage:m=>told.push([names(m.update),m.live])}]},navigator:locks?{locks:locks.request?locks:{request:(_,...rest)=>rest.length>1 && locks==='stuck'?Promise.reject(Error('Timeout')):rest.at(-1)()}}:{},addEventListener:(k,f)=>{events[k]=f;}};
    const refuse=()=>full==='always' || full && store.has(path);
    const caches={open:async()=>({match:async key=>store.get(key)?.clone(),delete:async key=>store.delete(key),
      put:async(key,r)=>{await net.slow?.shift();if(refuse())throw Error('Quota');store.set(key,r.clone());}})};
    runInNewContext(edition.sw,{self,caches,URL,Headers,Response,AbortSignal,AbortController,Blob,setTimeout,clearTimeout,Date,fetch:async url=>{
      if(url!==path || !net.next)throw Error('Offline');
      return json(net.next);
    }});
    // One page load or recheck. `next` is what the network has; null is offline.
    const get=async(next,headers)=>{
      net.next=next;
      let response,waits=[];
      events.fetch({request:{url:origin+path,method:'GET',mode:'cors',cache:'no-cache',headers:new Headers(headers)},respondWith:p=>{response=p;},waitUntil:p=>waits.push(p)});
      const reply=await response;await Promise.all(waits);
      return {held:reply.headers.has('X-SC-Saved'),names:names(await reply.json())};
    };
    const tell=async page=>{
      const sent=[];let done;
      events.message({data:{region:'morro-bay',saved:page.saved,zones:page.zones,shore:page.shore,attempt:1},source:{postMessage:m=>sent.push(m)},waitUntil:p=>{done=p;}});
      await done;
      return sent;
    };
    return {get,tell,net,store,heard:()=>told.splice(0),saved:()=>store.get(path).clone().json()};
  };
  const clear=answer(T0-600,false),warned=answer(T0-60,true);
  // A page that hangs with the lock in its hand holds nobody up for good.
  for(const locks of [true,false,'stuck']){
    // Every open page hears of a new warning once, live or from a saved copy, and of nothing else.
    for(const [next,live] of [[warned,true],[answer(T0-60,true,T0-9000),false],[answer(T0-60,true,T0-3600),true]]){
      const sw=boot(clear,locks);
      await sw.get(clear);
      assert.deepEqual(sw.heard(),[]);
      await sw.get(next);
      assert.deepEqual(sw.heard(),[[['Gale Warning'],live]]);
      for(const later of [next,clear,answer(T0-30,false),null])await sw.get(later);
      assert.deepEqual(sw.heard(),[]);
    }
    // Same stamp: the warning arrives first, then the earlier clear.
    let sw=boot(null,locks);
    assert.deepEqual(await sw.get(warned),{held:false,names:['Gale Warning']});
    assert.deepEqual(await sw.get(clear),{held:false,names:['Gale Warning']});
    assert.deepEqual(await sw.get(null),{held:true,names:['Gale Warning']},'reload with no signal');
    // Newer weather with the earlier bulletin, then a same-second clear and an older clear.
    for(const next of [answer(T0-600,false,T0-3600),answer(T0-60,false,T0-3600),answer(T0-90,false,T0-3600)])assert.deepEqual((await sw.get(next)).names,['Gale Warning']);
    assert.equal((await sw.saved()).saved,T0-3600);
    assert.deepEqual((await sw.get(answer(T0-30,false,T0-3600))).names,[],'a later check clears it');
    // Older weather with the later warning: never shown as current, but the saved copy and the reply carry it.
    sw=boot(answer(T0-600,false,T0-3600),locks);
    assert.deepEqual(await sw.get(warned),{held:true,names:['Gale Warning']});
    const kept=await sw.saved();
    assert.deepEqual([kept.saved,names(kept)],[T0-3600,['Gale Warning']]);
  }
  // The page asks to save. A stored warning with the page's own stamp, or with older weather, is sent to it.
  for(const saved of [T0-7200,T0-9000]){
    const sw=boot(answer(T0-60,true,saved)),sent=await sw.tell(clear);
    const updates=sent.filter(m=>m.update);
    assert.equal(updates.length,1);
    assert.deepEqual(names(updates[0].update),['Gale Warning']);
    assert.equal(updates[0].live,false);
    assert.equal(sent.at(-1).saved,clear.saved);
  }
  // A warning only the page has goes into the saved copy, so a reload keeps it. Nothing is sent back.
  const sw=boot(clear),sent=await sw.tell(warned);
  assert.deepEqual(names(await sw.saved()),['Gale Warning']);
  assert.equal(sent.filter(m=>m.update).length,0);
  assert.deepEqual(sw.heard(),[[['Gale Warning'],false]],'the other open pages');
  assert.deepEqual((await sw.get(null)).names,['Gale Warning']);
  // A full phone refuses the new copy. The next read still has the warning, with a signal and without, whether an answer
  // or an open page brought it. The clear copy is gone: room for the new one, or no saved copy at all.
  for(const full of ['always','until it is gone'])for(const by of ['answer','page'])for(const online of [true,false]){
    const sw=boot(clear,true,full),when=[full,by,online].join(' ');
    if(by==='answer')assert.deepEqual(await sw.get(warned),{held:false,names:['Gale Warning']},when);
    else await sw.tell(warned);
    assert.deepEqual(sw.heard(),[[['Gale Warning'],by==='answer']],when);
    // A page that compares its early reply gets the accepted copy itself, without a network read.
    assert.deepEqual(await sw.get(clear,{'X-SC-Accepted':'1'}),{held:false,names:['Gale Warning']},when);
    if(full==='always')assert.equal(sw.store.size,0,when);
    else assert.deepEqual(names(await sw.saved()),['Gale Warning'],when);
    assert.deepEqual(await sw.get(online?clear:null),{held:!online,names:['Gale Warning']},when);
    assert.deepEqual((await sw.get(answer(T0-30,false))).names,[],'a later check clears it');
  }
  // Two at once: an answer with newer weather has read the old copy and is slow to be stored, and an open page reports a
  // warning. The report waits past every time limit, also behind a page that hangs with its lock. Neither is lost.
  for(const hangs of [false,true]){
    const lines={},turns=async n=>{while(n--)await new Promise(next=>setImmediate(next));};
    const request=(name,...rest)=>new Promise((resolve,reject)=>{
      const run=rest.pop(),line=lines[name]??=[];
      const go=()=>Promise.resolve().then(run).then(resolve,reject).finally(()=>{line.shift();line[0]?.();});
      if(line.push(go)===1)void go();
      else if(rest.length)void turns(20).then(()=>{if(line.indexOf(go)>0){line.splice(line.indexOf(go),1);reject(Error('Timeout'));}});
    });
    if(hangs)void request('forecast:'+path,()=>new Promise(()=>{}));
    const sw=boot(clear,{request});
    let store;
    sw.net.slow=[new Promise(done=>{store=done;})];
    const both=[sw.get(answer(T0-600,false,T0-3600)),turns(50).then(()=>sw.tell(warned))];
    await turns(200);
    assert.deepEqual([sw.net.slow.length,names(await sw.saved())],[0,[]],'the report did not wait');
    store();
    await Promise.all(both);
    const kept=await sw.saved();
    assert.deepEqual([kept.saved,names(kept)],[T0-3600,['Gale Warning']]);
  }
  // With no warning at stake the older dated copy stays.
  const roomless=boot(clear,true,'always');
  assert.deepEqual(await roomless.get(answer(T0-30,false,T0-3600)),{held:false,names:[]});
  assert.equal((await roomless.saved()).saved,clear.saved);
  // Two visits share the phone but can hit different edges. A clear made before
  // the readable part of a damaged feed cannot cancel either warning on reload.
  const {regionPack}=await import('../release/rebuild-a/server/worker/front-door.mjs');
  const {keepWarnings}=await load('day'),iso=at=>new Date(at*1000).toISOString();
  const down=async()=>new Response(null,{status:503});
  t.mock.method(globalThis,'fetch',async req=>{
    if(!req.url.startsWith('https://api.weather.gov/alerts/active'))return down();
    const sea=new URL(req.url).searchParams.get('zone').startsWith('PZZ');
    const row={status:'Actual',messageType:'Alert',event:sea?'Gale Warning':'Coastal Flood Warning',
      geocode:{UGC:[sea?'PZZ645':'CAZ340']},effective:iso(T0-600),onset:iso(T0-300),ends:iso(T0+3600),expires:iso(T0+1800)};
    return new Response(JSON.stringify({type:'FeatureCollection',updated:iso(T0-90),
      features:[row,{...row,onset:'soon'}].map(properties=>({properties}))}),
      {headers:{Date:new Date((T0-60)*1000).toUTCString(),'Content-Type':'application/geo+json'}});
  });
  const rows=new Map(),cache={match:async k=>rows.get(k)?.clone(),put:async(k,r)=>rows.set(k,r.clone())};
  const partial=await regionPack('morro-bay',original,down,{open:async()=>cache},()=>T0);
  const check=checked=>({...answer(checked,false,T0),shore:[{zone:'CAZ340',checked,events:[]}]});
  const notices=p=>[...p.zones,...p.shore].filter(z=>z.events.length).map(z=>[z.checked,z.events[0].name]);
  const expected=[[null,'Gale Warning'],[null,'Coastal Flood Warning']];
  assert.deepEqual(notices(partial),expected);
  for(const [first,last] of [[partial,check(T0-90)],[check(T0-90),partial]]){
    assert.deepEqual(notices(keepWarnings(last,first,T0)),expected,'open page');
    const phone=boot(first);
    await phone.get(last);
    await phone.get(null);
    assert.deepEqual(notices(await phone.saved()),expected,'saved copy');
    await phone.get(check(T0-30));
    assert.deepEqual(notices(await phone.saved()),[],'later complete check');
  }
  // The partial bulletin also cannot clear a different, still-active warning.
  const previous=check(T0-90),surf={...GALE,name:'High Surf Warning'};
  previous.shore[0].events=[surf];
  for(const [first,last] of [[partial,previous],[previous,partial]]){
    const both=keepWarnings(last,first,T0);
    assert.deepEqual(both.shore[0].events.map(e=>e.name).sort(),['Coastal Flood Warning','High Surf Warning']);
    assert.equal(both.shore[0].checked,null);
    assert.deepEqual(notices(keepWarnings(check(T0-30),both,T0)),[]);
  }
  // An open tab from before this edition does not name its bulletins, and works as it did.
  assert.equal((await boot(warned).tell({saved:clear.saved})).filter(m=>m.update).length,0);
});

test('a page that asks for the accepted copy before there is one gets an empty answer, not an error',async()=>{
  const origin='https://sc.test',path=scope+'data/morro-bay.json',{keepWarnings}=await load('day');
  const source=(await printed()).match(/const settle = [\s\S]*?\n\}\);\n/)[0];
  const boot=(stored,broken)=>{
    const events={},store=new Map(stored),asked=[],changed=[];
    const self={location:{origin},registration:{scope:origin+scope},clients:{matchAll:async()=>[]},navigator:{},addEventListener:(k,f)=>{events[k]=f;}};
    const caches={open:async()=>{
      if(broken)throw Error('No storage');
      return {match:async key=>store.get(key)?.clone(),keys:async()=>[],delete:async key=>changed.push(key),put:async key=>{changed.push(key);}};
    }};
    runInNewContext(edition.sw,{self,caches,URL,Headers,Response,AbortSignal,AbortController,Blob,setTimeout,clearTimeout,Date,
      fetch:async url=>{asked.push(url);throw Error('Offline');}});
    const get=(url,headers)=>{
      let response;
      events.fetch({request:{url:origin+url,method:'GET',mode:'cors',headers:new Headers(headers)},respondWith:p=>{response=p;},waitUntil(){}});
      return response;
    };
    const settle=Function('regionURL','navigator','nowSec','sw','fetch','keepWarnings','c',source+'return settle;')(
      ()=>path,{},()=>T0,{controller:{}},(url,{headers})=>get(url,headers),keepWarnings,{pack:{id:'morro-bay'}});
    return {get,settle,asked,changed};
  };
  const early=answer(T0-600,false),accepted={'X-SC-Accepted':'1'};
  // Nothing stored, another coast's forecast, and a sign-in page or a failure stored in its place.
  for(const stored of [[],[[scope+'data/monterey.json',Response.json(answer(T0-60,true))]],
    [[path,new Response('<p>Sign in</p>',{headers:{'Content-Type':'text/html'}})]],[[path,Response.json(answer(T0-60,true),{status:503})]]]){
    const sw=boot(stored),none=await sw.get(path,accepted);
    assert.deepEqual([none.status,none.type,none.headers.get('Cache-Control'),none.headers.has('X-SC-Saved'),await none.text()],[204,'default','no-store',false,'']);
    // The page keeps its own answer as it is, and has nothing to show without one.
    assert.deepEqual(await sw.settle('morro-bay',early),{pack:early,late:false});
    assert.deepEqual(await sw.settle('morro-bay',undefined),{pack:undefined,late:false});
    assert.deepEqual([sw.asked,sw.changed],[[],[]],'no request, and nothing stored or removed');
    // An ordinary read still goes to the site, and still fails without one.
    assert.equal((await sw.get(path)).status,503);
    assert.deepEqual(sw.asked,[path]);
  }
  // An accepted copy is still the answer, however old, and its warning still reaches the page.
  for(const age of [7200,30*86400]){
    const sw=boot([[path,Response.json(answer(T0-60,true,T0-age))]]),reply=await sw.get(path,accepted);
    assert.deepEqual([reply.status,(await reply.json()).saved],[200,T0-age]);
    assert.deepEqual(names((await sw.settle('morro-bay',early)).pack),['Gale Warning']);
    assert.deepEqual([sw.asked,sw.changed],[[],[]]);
  }
  // Storage that cannot be read is still an error, never "nothing accepted".
  await assert.rejects(boot([],true).get(path,accepted),/No storage/);
});

test('a later warning survives the backup forecast, and an older clear after it',async()=>{
  const body=(await printed()).match(/async function recovery\(place[\s\S]*?\n\}\n/)[0];
  const {keepWarnings}=await load('day'),place={region:'morro-bay',point:'central'};
  const c={places:{areas:[{region:place.region,zones:['PZZ645']}]},pack:answer(T0-60,true)};
  const recovery=Function('c','load','nowSec','guestOnly','navigator','within',body+'return recovery;')(c,async()=>({...answer(null,false,T0-60),recovery:true}),()=>T0,true,{onLine:true},()=>{});
  const back=keepWarnings(await recovery(place,new AbortController().signal),c.pack,T0);
  assert.deepEqual([back.recovery,back.zones[0].checked,names(back)],[true,null,['Gale Warning']]);
  assert.deepEqual(names(keepWarnings(answer(T0-90,false,T0),back,T0)),['Gale Warning']);
  assert.deepEqual(names(keepWarnings(answer(T0-30,false,T0),back,T0)),[]);
});

test('a Shore or Spearfishing trip shows the coastal land warning and never reads a missing check as clear',async()=>{
  const styleGuide=await load('conditions');
  const {outlook,windowStart}=await load('day');
  const {trip,panel}=await withBulletins();
  const [places,guide]=await Promise.all(['places','guide'].map(data));
  const place=places.ports.find(p=>p.id==='monterey'),area=places.areas.find(a=>a.region===place.region);
  const day='2026-12-24',slot=7,start=windowStart(day,slot),now=start-50*3600;
  const flood={name:'Coastal Flood Warning',from:start-19*3600,until:start+56*3600,expires:now+3600};
  const point={windAt:now,seaAt:now,hours:[0,1,2].map(i=>[start+3600*i,4,6,90,2,9,2,9,9000]),coast:[0,1,2].map(i=>[start+3600*i,4,6,0])};
  const clear=area.zones.map(zone=>({zone,checked:now,events:[]}));
  const land=(events,checked=now)=>[{zone:'CAZ530',name:'Southern Monterey Bay and Big Sur Coast',checked,events}];
  const read=(mode,shore)=>{
    const pack={id:place.region,saved:now,points:{[place.point]:point},buoys:[],zones:clear,shore,
      county:[{zone:'CAC053',checked:now,events:[]}]};
    const ctx={places,place,area,guide,day,slot,now,pack,styleGuide,target:'reef-fish',mode,view:'trip'};
    return {...ctx,r:outlook(ctx)};
  };
  const sheet=ctx=>String(panel('warnings',ctx));
  for(const mode of ['Shore','Spearfishing']){
    const warned=read(mode,land([flood]));
    assert.deepEqual(warned.r.warnings.map(w=>[w.name,w.zone,w.stale]),[['Coastal Flood Warning','CAZ530',false]]);
    assert.equal(warned.r.checked,true);
    assert.equal(warned.r.comfortScore,mode==='Shore'?null:1);
    assert.match(warned.r.reason,/Coastal Flood Warning/);
    assert.match(String(trip(warned)),/Coastal Flood Warning/);
    assert.match(sheet(warned),/CAZ530 · Southern Monterey Bay and Big Sur Coast/);
    assert.doesNotMatch(sheet(warned),/No listed alert overlaps/);
    const quiet=read(mode,land([]));
    assert.equal(quiet.r.checked,true);
    assert.match(sheet(quiet),/No listed alert overlaps.*Coastal land zones included/s);
    // A failed request, an old check and a pack saved before this edition.
    for(const shore of [land([],null),land([],now-7*3600),[],undefined]){
      const unknown=read(mode,shore);
      assert.equal(unknown.r.checked,false);
      assert.doesNotMatch(sheet(unknown),/No listed alert overlaps/);
      assert.match(sheet(unknown),/need a fresh check/);
      if(mode==='Shore'){
        assert.equal(unknown.r.comfortScore,null);
        assert.match(unknown.r.reason,/^Coastal flood and surf alerts were not checked/);
        assert.match(String(trip(unknown)),/Coastal flood and surf alerts were not checked/);
      }else assert.ok(unknown.r.comfortScore<=3);
    }
    if(mode==='Shore'){
      // A marine check that failed alone still leaves the shore score.
      const ctx=read(mode,land([]));
      ctx.pack.zones=clear.map(z=>({...z,checked:null}));
      const seas=outlook(ctx);
      assert.equal(seas.checked,false);
      assert.ok(seas.comfortScore>0);
    }
    const held=read(mode,land([flood],null));
    assert.equal(held.r.warnings[0].stale,true);
    assert.equal(held.r.checked,false);
  }
  // The notice gets the warning icon. An offshore notice alone does not on shore.
  const why=ctx=>String(trip(ctx)).match(/<button class="why ([a-z]*)"/)[1];
  assert.equal(why(read('Shore',land([flood]))),'warn');
  assert.equal(why(read('Shore',land([]))),'');
  // A shared picture says the notice once, and keeps an offshore notice beside the shore reading.
  const {copy}=await load('share-image');
  const {useSpanish}=await load('ui');
  const said=ctx=>copy(ctx).message;
  assert.equal(said(read('Shore',land([flood]))).split('Coastal Flood Warning').length,2);
  const both=read('Shore',land([]));
  both.pack.zones=clear.map(z=>({...z,events:[{...flood,name:'Gale Warning'}]}));
  both.r=outlook(both);
  assert.match(said(both),/Gale Warning.*Wind up to/);
  try{
    useSpanish(await load('spanish'));
    assert.match(read('Shore',land([],null)).r.reason,/^No se han consultado las alertas/);
  }finally{useSpanish(undefined);}
  const boat=read('Boat',land([flood]));
  assert.deepEqual(boat.r.warnings.map(w=>w.name),['Coastal Flood Warning']);
  assert.equal(boat.r.checked,true);
  assert.match(sheet(boat),/CAZ530.*Coastal Flood Warning/s);
});

test('the backup forecast adds to the land notices in the tab and never clears or checks them',async()=>{
  const body=(await printed()).match(/async function recovery\(place[\s\S]*?\n\}\n/)[0];
  const place={region:'monterey-point-sur',point:'p'},now=1_800_000_000;
  const event=(name,until=now+9000)=>({name,from:now,until,expires:until});
  const list=(zone,events,checked=null)=>({zone,name:zone,checked,events});
  const run=async(prior,shore)=>{
    const back={recovery:true,id:place.region,saved:now,points:{p:{}},zones:[list('PZZ565',[])],shore};
    const c={places:{areas:[{region:place.region,zones:['PZZ565']}]},
      pack:prior && {id:place.region,zones:[list('PZZ565',[event('Gale Warning')],now)],...prior}};
    const recovery=Function('c','load','nowSec','guestOnly','navigator','within',body+'return recovery;')(c,async()=>back,()=>now,true,{onLine:true},()=>{});
    const pack=await recovery(place,new AbortController().signal);
    assert.ok([...pack.zones,...pack.shore].every(z=>z.checked===null));
    return pack.shore.map(z=>[z.zone,z.events.map(e=>e.name)]);
  };
  const flood=event('Coastal Flood Warning'),surf=event('High Surf Warning'),ended=event('Wind Advisory',now-1);
  const clear={shore:[list('CAZ530',[],now)]};
  // A clear list already in the tab cannot hide a new notice.
  assert.deepEqual(await run(clear,[list('CAZ530',[flood])]),[['CAZ530',['Coastal Flood Warning']]]);
  assert.deepEqual(await run({shore:[list('CAZ530',[surf,flood,ended],now)]},[list('CAZ530',[flood])]),
    [['CAZ530',['Coastal Flood Warning','High Surf Warning']]]);
  // Either side may lack the zone or the whole list.
  for(const shore of [undefined,[],null])assert.deepEqual(await run({shore:[list('CAZ530',[flood],now)]},shore),[['CAZ530',['Coastal Flood Warning']]]);
  assert.deepEqual(await run({},[list('CAZ530',[flood])]),[['CAZ530',['Coastal Flood Warning']]]);
  assert.deepEqual(await run(null,[list('CAZ530',[flood])]),[['CAZ530',['Coastal Flood Warning']]]);
  assert.deepEqual(await run(null,undefined),[]);
});

// The two cases below drive the site's own copy of the worker with a simulated clock.
test('the offline copy waits for a slow line, and stops for a silent or endless one',async()=>{
  const forecast=JSON.stringify({id:'sound',saved:100,buoys:[],zones:[],points:{a:{hours:[]}}});
  const files={'/data/sound.json':forecast,'/maps/sound.json':'{"m":1}','/maps/sound.webp':'art',
    '/maps/sound.habitat.json':'{"h":1}','/depth/sound.json':'x'.repeat(30)};
  const survey='/depth/sound.json',digest=body=>createHash('sha256').update(body).digest();
  const sums=Object.fromEntries(Object.entries(files).filter(([path])=>path!=='/data/sound.json')
    .map(([path,body])=>[path,digest(body).toString('base64')]));
  const script=edition.sw.replace(/^const charts = .*$/m,()=>'const charts = '+JSON.stringify(sums)+';');
  assert.notEqual(script,edition.sw);
  const settle=async()=>{for(let i=0;i<40;i++)await new Promise(resolve=>setImmediate(resolve));};
  // The small files arrive at once. The survey arrives in <pieces>, one every <gap> ms.
  // <page> is what an open page sends over its port, as [ms, message] pairs.
  const arrived=new Date('2026-12-27T09:00:00Z');
  async function save({gap,pieces=5,damage=false,page,full=false,showDate=false}){
    let clocks=[],now=0,reads=0;
    const later=(run,ms)=>{const clock={at:now+ms,run};clocks.push(clock);return clock;};
    const drop=clock=>{clocks=clocks.filter(c=>c!==clock);};
    const stored=new Map(),sent=[],on={};
    const cache={match:async path=>stored.get(path)?.clone(),put:async(path,r)=>{if(full && path==='/data/sound.json')throw Error('Quota');stored.set(path,r);}};
    const fetch=async(path,{signal})=>{
      signal.throwIfAborted();
      if(path===survey)reads++;
      const text=damage && path===survey?'y'.repeat(30):files[path],n=path===survey?pieces:1;
      const parts=Array.from({length:n},(_,i)=>text.slice(i*text.length/n,(i+1)*text.length/n));
      return new Response(new ReadableStream({start(out){
        signal.addEventListener('abort',()=>out.error(signal.reason));
        parts.forEach((part,i)=>later(()=>{
          if(signal.aborted)return;
          out.enqueue(new TextEncoder().encode(part));
          if(i===parts.length-1)out.close();
        },path===survey?gap*(i+1):0));
      }}),{headers:{'Content-Type':path.endsWith('.webp')?'image/webp':'application/json'}});
    };
    const signals={timeout:ms=>{const c=new AbortController();later(()=>c.abort(),ms);return c.signal;}};
    const subtle={digest:async(_,data)=>new Uint8Array(digest(new Uint8Array(data))).buffer};
    runInNewContext(script,{Response,Headers,URL,Blob,AbortController,AbortSignal:signals,crypto:{subtle},btoa,fetch,
      Date:class extends Date {constructor(...args){super(...(args.length?args:[arrived.getTime()]));}},
      setTimeout:later,clearTimeout:drop,caches:{open:async()=>cache},
      self:{addEventListener(type,run){on[type]=run;},navigator:{},location:{origin:'https://sc.test'}}});
    const port={addEventListener(type,run){if(type==='close')port.closed=run;}};
    on.message({data:{region:'sound',saved:100,attempt:7},source:{postMessage:m=>sent.push(m)},waitUntil(){},ports:page?[port]:[]});
    for(const [at,data] of page||[])later(()=>data==='gone'?port.closed():port.onmessage({data}),at);
    await settle();
    while(!sent.length && clocks.length){
      const next=clocks.reduce((a,b)=>b.at<a.at?b:a);
      drop(next);now=next.at;next.run();
      await settle();
    }
    const kept=stored.get(survey);
    return {ready:sent[0]?.ready,at:now,survey:kept && await kept.text(),files:stored.size,reads,
      ...showDate && {date:kept?.headers.get('Date')}};
  }
  const whole={ready:true,survey:files[survey],files:5};
  // 45 seconds for one survey, never silent for ten.
  assert.deepEqual(await save({gap:9000}),{...whole,at:45000,reads:1});
  // Ten silent seconds or two minutes end it. Nothing partial is kept and the small files stay.
  const lost={ready:false,survey:undefined,files:4};
  assert.deepEqual(await save({gap:10001}),{...lost,at:10000,reads:1});
  assert.deepEqual(await save({gap:9000,pieces:30}),{...lost,at:120000,reads:1});
  assert.deepEqual(await save({gap:9000,damage:true}),{...lost,at:45000,reads:1},'a slow file still has to match');
  assert.deepEqual(await save({gap:10,full:true}),{...whole,ready:false,files:4,at:50,reads:1},'a forecast only in memory is not saved');
  // A first visit's page may already be reading the survey. Take its bytes without a second read.
  const bytes=text=>new TextEncoder().encode(text).buffer;
  assert.deepEqual(await save({gap:10,page:[[9000,true],[18000,true],[18001,bytes(files[survey])]],showDate:true}),
    {...whole,at:18001,reads:0,date:arrived.toUTCString()});
  // Never trust the page. Another file, a failed read or a closed page means one ordinary read.
  for(const last of [bytes('y'.repeat(30)),null,'gone'])
    assert.deepEqual(await save({gap:10,page:[[5000,true],[6000,last]]}),{...whole,at:6050,reads:1});
  assert.deepEqual(await save({gap:10,page:[[4000,true]]}),{...lost,at:14000,reads:0},'a silent page');
});

// J239: a release can go out after a worker's own file was read. The launch page the worker then asked for named the next
// release's files, which it did not have, so the saved trip opened blank without a signal.
test('a worker keeps the launch page of its own release, and stores it only beside every file it names',async t=>{
  const {frontDoor}=await import('../release/rebuild-a/server/worker/front-door.mjs'),origin='https://skippercast.com';
  const ASSETS={fetch:async()=>new Response('Guide',{headers:{'Content-Type':'text/html; charset=utf-8'}})};
  const fill=async(key,entry)=>frontDoor({},edition,entry).fetch(new Request(origin+scope+key,{headers:{'Sec-Fetch-Mode':'same-origin',Accept:'*/*'}}),{ASSETS});
  const start=(store,lost)=>{
    const events={},asked=[];
    const cache={match:async key=>store.get(key)?.clone(),put:async(key,response)=>{store.set(key,response.clone());},
      // All or nothing, as in a browser. The next release already answers for the launch page.
      addAll:async requests=>{
        const paths=requests.map(req=>new URL(req.url).pathname);
        asked.push(...paths);
        const got=await Promise.all(paths.map(async path=>{
          if(path===lost)throw TypeError('Failed to fetch');
          return [path,path===scope?new Response('The next release'):await fill(path.slice(scope.length),'candidate')];
        }));
        for(const [path,response] of got)store.set(path,response);
      }};
    const self={location:{origin},registration:{scope:origin+scope},addEventListener:(k,f)=>{events[k]=f;}};
    runInNewContext(edition.sw,{self,caches:{open:async()=>cache},URL,Request,Headers,Response,AbortSignal,fetch:async()=>new Response('The next release')});
    return {events,asked};
  };
  const install=async(store,lost)=>{
    const {events,asked}=start(store,lost);
    let task;
    events.install({waitUntil:p=>{task=p;}});
    await task;
    return asked;
  };
  const store=new Map(),asked=await install(store),page=store.get(scope),text=await page.clone().text();
  assert.ok(!asked.includes(scope) && asked.includes(scope+file('app')));
  // It is the page the site gives a worker of this release, with the same headers.
  const served=await fill('','candidate');
  assert.equal(text,await served.text());
  for(const entry of ['candidate','bridge'])assert.deepEqual([...page.headers],[...(await fill('',entry)).headers],entry);
  assert.match(page.headers.get('Content-Security-Policy'),/script-src 'self'/);
  const named=[...text.matchAll(/(?:href|src)="([^"]+)"/g)].map(([,url])=>url).filter(url=>url.startsWith(scope));
  assert.ok(named.includes(scope+file('app')));
  for(const url of named)assert.ok(store.has(url),url);
  // A file lost on the way fails the whole install. A saved copy in the same cache stays as it was.
  const saved=new Map([[scope,new Response('Saved earlier')]]);
  await assert.rejects(install(saved,scope+file('views')),/Failed to fetch/);
  assert.deepEqual([...saved.keys()],[scope]);
  assert.equal(await saved.get(scope).text(),'Saved earlier');
  // If a phone drops the page later, a request for it brings the site's current one. That is shown and not stored.
  store.delete(scope);
  let answer;
  start(store).events.fetch({request:{url:origin+scope,method:'GET',mode:'same-origin',headers:new Headers()},respondWith:p=>{answer=p;},waitUntil(){}});
  assert.equal(await (await answer).text(),'The next release');
  assert.ok(!store.has(scope));
  // The build stops when the page and the file list disagree, or when the page is packed twice.
  const trial=await mkdtemp(join(tmpdir(),'guest-launch-'));
  t.after(()=>rm(trial,{recursive:true,force:true}));
  await mkdir(join(trial,'server'));
  const pack=async release=>{await writeFile(join(trial,'server/edition.mjs'),'export default '+JSON.stringify(release)+';\n');return packLaunch(trial);};
  await assert.rejects(pack(edition),/Recheck the guest install/);
  for(const name of ['app.0123456789abcdef.js',file('seabed')])
    await assert.rejects(pack({...edition,html:edition.html.replaceAll(file('app'),name)}),{message:'The launch page needs a file that is not saved: '+name});
});

test('an offline rules reader is optional during install but must be the current overlay', async t=>{
  const trial=await mkdtemp(join(tmpdir(),'guest-rules-'));
  t.after(()=>rm(trial,{recursive:true,force:true}));
  const entry=join(trial,'server/edition.mjs');
  await mkdir(join(trial,'server'));
  const pack=async release=>{
    await writeFile(entry,'export default '+JSON.stringify(release)+';\n');
    await packLaunch(trial);
    return JSON.parse((await read(entry)).match(/^export default (.*);$/m)[1]);
  };
  const reader=file('trip-pack'), next='trip-pack.0123456789abcdef.js';
  const absent=unpacked.sw.replace(",'/"+reader+"'",'');
  assert.notEqual(absent,unpacked.sw);
  for (const release of [
    {...unpacked,sw:absent},
    {...unpacked,sw:absent+"\n// '/"+reader+"'\n"},
    {...unpacked,staticFiles:unpacked.staticFiles.filter(f=>f!==reader)},
    {...unpacked,staticFiles:[...unpacked.staticFiles,next]},
  ]) await assert.rejects(pack(release),{message:'Recheck the offline rules reader'});

  const update=await pack({...unpacked,staticFiles:[...unpacked.staticFiles,next],
    sw:unpacked.sw.replace('const overlays=new Set([',()=>"const overlays=new Set(['/"+next+"',")});
  const origin='https://sc.test', held=['sc-trip-rules-v1:morro-bay:1'];
  async function install(sw, names, reply) {
    let start, pending;
    const store=new Map(), requested=[];
    const self={location:{origin},registration:{scope:origin+scope},navigator:{},
      addEventListener:(event,fn)=>{if(event==='install') start=fn;}};
    const cache={match:async key=>store.get(key)?.clone(),put:async(key,response)=>{store.set(key,response.clone());},
      addAll:async requests=>{for(const req of requests)store.set(new URL(req.url).pathname,new Response('page'));}};
    const caches={open:async()=>cache,keys:async()=>{if(names===null)throw Error('No storage');return names;}};
    runInNewContext(sw,{self,caches,Request,Response,Headers,URL,AbortSignal,
      fetch:async key=>{requested.push(key);return reply();}});
    start({waitUntil:job=>{pending=job;}});
    await pending;
    assert.ok(store.has(scope),'Optional reader failure must not block the launch page');
    return {store,requested};
  }
  const script=()=>new Response('export {};',{headers:{'Content-Type':'text/javascript'}});
  const {store,requested}=await install(update.sw,held,script);
  assert.deepEqual(requested,[scope+next]);
  assert.ok(store.has(scope+next) && !store.has(scope+reader));
  for (const names of [[],null]) assert.deepEqual((await install(edition.sw,names,script)).requested,[]);
  for (const reply of [()=>{throw TypeError('Offline');},()=>new Response('busy',{status:503}),()=>new Response('<html>')]) {
    const result=await install(edition.sw,held,reply);
    assert.deepEqual(result.requested,[scope+reader]);
    assert.ok(!result.store.has(scope+reader));
  }
});

test('a returning launch reads its own forecast once, and a later warning still survives it',async()=>{
  const origin='https://sc.test',directory=await read(new URL('client'+scope+'data/places.json',kit));
  const settle=async()=>{for(let i=0;i<8;i++)await new Promise(resolve=>setImmediate(resolve));};
  const visit=async(coasts,query,held=answer(T0-600,false))=>{
    const events={},store=new Map(),reads=[],kept=[],net={next:null};
    for(const id of coasts)store.set(scope+'data/'+id+'.json',Response.json({...held,id}));
    store.set(scope+'data/places.json',new Response(directory,{headers:{'Content-Type':'application/json'}}));
    const self={location:{origin},registration:{scope:origin+scope},navigator:{},addEventListener:(k,f)=>{events[k]=f;}};
    // The directory and the forecasts are in separate caches.
    const caches={open:async name=>{
      const mine=key=>/-regions-v1-/.test(name)===(key!==scope+'data/places.json');
      return {match:async key=>mine(key)?store.get(key)?.clone():undefined,put:async(key,r)=>{store.set(key,r.clone());},
        keys:async()=>[...store.keys()].filter(mine).map(key=>({url:origin+key}))};
    }};
    const fetch=async req=>{
      if(typeof req!=='string')return new Promise(()=>{});
      reads.push(req.slice(scope.length));
      if(net.held)return new Promise(done=>{if(req.includes('/data/'))net.held.push(pack=>done(Response.json(pack)));});
      if(!net.next)throw Error('Disconnected');
      return Response.json({...net.next,id:req.match(/([a-z-]+)\.json$/)[1]});
    };
    runInNewContext(edition.sw,{self,caches,URL,Headers,Response,AbortSignal,AbortController,Blob,fetch,clearTimeout(){},Date:class extends Date{static now(){return T0*1000;}},
      setTimeout:(run,ms)=>kept.push({run,ms})});
    const launch=async()=>{
      events.fetch({request:{url:origin+scope+query,method:'GET',mode:'navigate'},waitUntil(){},respondWith(){}});
      await settle();
    };
    const forecast=async()=>{
      let reply;
      events.fetch({request:{url:origin+scope+'data/morro-bay.json',method:'GET',mode:'cors',cache:'no-cache'},waitUntil(){},respondWith:p=>{reply=p;}});
      await settle();
      for(const k of kept.splice(0))if(k.ms===9000)k.run();
      const r=await reply;
      return {held:r.headers.has('X-SC-Saved'),names:names(await r.json())};
    };
    const tell=async(page={})=>{
      events.message({data:{region:'morro-bay',saved:page.saved,zones:page.zones},source:{postMessage(){}},waitUntil(){}});
      await settle();
    };
    return {launch,forecast,tell,reads,kept,net};
  };
  // The page arrives after the forecast and shares the finished live read, warnings included.
  for(const [coasts,query] of [[['morro-bay'],''],[['morro-bay','san-diego'],'?place=morro-bay'],[['morro-bay'],'?place=port-san-luis']]){
    const v=await visit(coasts,query);
    v.net.next=answer(T0-60,true);
    await v.launch();
    assert.deepEqual(v.reads,['data/morro-bay.json'],query);
    const brief=v.kept.filter(k=>k.ms===3000);
    assert.deepEqual(await v.forecast(),{held:false,names:['Gale Warning']});
    assert.equal(v.reads.length,1);
    // Only briefly. A later check is a new read, and an earlier clear cannot remove the warning.
    for(const k of brief)k.run();
    v.net.next=answer(T0-600,false);
    assert.deepEqual(await v.forecast(),{held:false,names:['Gale Warning']});
    assert.equal(v.reads.length,2);
  }
  // No guess when the next coast is unclear or was never saved.
  for(const [coasts,query] of [[['morro-bay','san-diego'],''],[['morro-bay'],'?place=san-diego'],
    [['morro-bay'],'?place=unknown'],[['morro-bay'],'?plan=x'],[[],'']]){
    const v=await visit(coasts,query);
    await v.launch();
    assert.deepEqual(v.reads,[],coasts+query);
  }
  // A failed early read is not shared. The page still tries for itself.
  const v=await visit(['morro-bay'],'',answer(T0-60,true));
  await v.launch();
  assert.deepEqual(await v.forecast(),{held:true,names:['Gale Warning']});
  assert.equal(v.reads.length,2);

  // A first visit can still wait for its forecast while a save stores one and the next launch reads a clear one.
  // A warning that then comes with that first answer, or from an open page, ends the sharing of the clear.
  const clear=answer(T0-600,false),warned=[T0-7200,T0-3600,T0-9000].map(saved=>answer(T0-60,true,saved));
  for(const [by,pack] of [...warned.map(pack=>['answer',pack]),['page',warned[0]]])for(const online of [true,false]){
    const v=await visit([],''),held=v.net.held=[],first=v.forecast(),when=[by,pack.saved-T0,online].join(' ');
    await settle();await v.tell();held[1](clear);await settle();
    await v.launch();held[2](clear);await settle();
    if(by==='page')await v.tell(pack);
    else {held[0](pack);assert.deepEqual((await first).names,['Gale Warning'],when);}
    Object.assign(v.net,{held:null,next:online?clear:null});
    // Live only from a new read, unless its weather is older. Without one, the stored copy says so.
    assert.deepEqual(await v.forecast(),{held:!online || pack.saved>clear.saved,names:['Gale Warning']},when);
  }
  // The other order: the launch's own clear arrives last and takes the warning along.
  for(const pack of warned){
    const v=await visit([],''),held=v.net.held=[],first=v.forecast();
    await settle();await v.tell();held[1](clear);await settle();
    await v.launch();held[0](pack);await first;held[2](clear);await settle();
    Object.assign(v.net,{held:null,next:clear});
    assert.deepEqual((await v.forecast()).names,['Gale Warning']);
  }
});

test('each page names only scripts of this release, and those its first screen needs',async()=>{
  const {frontDoor}=await import('../release/rebuild-a/server/worker/front-door.mjs');
  const door=frontDoor({},edition,'candidate'),{limitsFor}=await load('map');
  const page=async query=>(await door.fetch(new Request('https://skippercast.com'+scope+query,{headers:{'Sec-Fetch-Mode':'navigate',Accept:'text/html'}}),{})).text();
  const named=html=>[...html.matchAll(/<(?:script|link)\b[^>]*?(?:href|src)="([^"]+\.js)"/g)].map(([,url])=>url);
  const files=ids=>ids.map(id=>scope+file(id)),coasts=['chart-frame','chart-frame-north','chart-frame-central'];
  const used=new Set();
  for(const lang of ['','&lang=es'])for(const place of [...edition.directory.ports,...edition.directory.areas])for(const view of ['trip','port','map']){
    const html=await page('?place='+place.id+'&view='+view+lang),urls=named(html);
    for(const url of urls)assert.ok(url.startsWith(scope) && edition.staticFiles.includes(url.slice(scope.length)),url);
    // The addresses the early script reads are the ones the app would read.
    const reads=html.match(/data-reads="([^"]+)"/)?.[1].split(' ');
    assert.deepEqual(reads,[scope+'data/'+place.region+'.json',scope+'data/guide.json'],place.id);
    const direct=view==='trip';
    assert.equal(urls.filter(url=>url===scope+file('reads')).length,direct?0:2);
    assert.equal(html.includes('<script data-reads="'),direct);
    assert.equal(html.includes(edition.tripReader.code),direct);
    assert.ok(urls.includes(scope+file('day')),'a linked place shows the planner at once');
    const obstacles=urls.filter(url=>files(coasts).includes(url));
    if(view!=='map' || !place.center){assert.deepEqual(obstacles,[]);continue;}
    for(const url of files(['map','spots','depth','itinerary','plotter']))assert.ok(urls.includes(url),url);
    // The map picks its own file by the top of the chart. The hint must agree.
    const {frame}=JSON.parse(await read(new URL('client'+scope+'maps/'+place.region+'.json',kit)));
    const hint=await import(pathToFileURL(join(root,obstacles[0].slice(scope.length))));
    assert.equal(obstacles.length,1);
    assert.deepEqual((await limitsFor(frame)).vesselAreas,hint.vesselAreas,place.id);
    used.add(obstacles[0]);
  }
  assert.equal(used.size,3);
  const home=await page(''),urls=named(home);
  assert.ok(urls.includes(scope+file('picker')) && !urls.includes(scope+file('day')) && !home.includes('data-reads'));
  // app.js asks for every planner file that the page of the list leaves out.
  const app=await printed();
  for(const [,url] of edition.html.matchAll(/href="([^"]+\.js)" fetchpriority="low"/g))
    assert.ok(app.includes('import("./'+url.slice(scope.length)+'")'),url);
});
