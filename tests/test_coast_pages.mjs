import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
globalThis.REGIONS={};
globalThis.DEPLOYMENT={allowed_origins:['https://skippercast.com']};
const {coastFeeds:registerFeeds,serveCoastData}=await import('../server/coast-data.ts');
// #3871: the checked-in register refuses the report feed while landing-reports is internal-only; these page tests
// judge the configured-report path, so they read a register with that one row cleared.
const catalogSources=JSON.parse(readFileSync(new URL('../catalog/sources.json',import.meta.url),'utf8')).sources;
const cleared=catalogSources.map(s=>s.id==='landing-reports'?{...s,review_status:'approved',rights:{...s.rights,commercial_use:'allowed'}}:s);
const coastFeeds=(value,sources=cleared)=>registerFeeds(value,sources);
const {serveCoastPage,readableSelection}=await import('../server/coast-pages.ts');
const regions=Object.fromEntries(['morro-bay','cambria-san-simeon'].map(id=>[id,JSON.parse(readFileSync(new URL('../regions/'+id+'/region.json',import.meta.url)))]));
const template=readFileSync(new URL('../dist/coast-readable.html',import.meta.url),'utf8');
const now=new Date('2026-10-07T12:00:00Z'),at=now.toISOString();
const report={schemaVersion:1,countyId:'slo',generatedAt:'2026-10-07T11:50:00Z',forecasts:[{id:'central',sourceId:'nws',hours:[{at,windKnots:8,gustKnots:12,waveFt:3,wavePeriodS:12}]}],observations:[{stationId:'46028',observedAt:'2026-10-07T10:30:00Z',waterTempF:56,waveFt:4,wavePeriodS:10,url:'https://www.ndbc.noaa.gov/'}],sources:[{id:'nws',label:'NWS $& <script>',kind:'forecast',outcome:'ok',issuedAt:'2026-10-07T10:00:00Z',fetchedAt:'2026-10-07T11:50:00Z',url:'javascript:alert(1)'}],tides:[],tideEvents:[],alerts:[],catches:[],nearshore:[{areaId:'central',name:'Original CDIP',availability:'available',freshness:'current',issuedAt:'2026-10-07T10:00:00Z',fetchedAt:'2026-10-07T11:50:00Z',validThrough:'2026-10-07T15:00:00Z',temporalResolutionMinutes:180,hours:[{at,waveFt:2,periodS:11},{at:'2026-10-07T15:00:00Z',waveFt:3,periodS:12}]}]};
const request=(path='/report',init)=>new Request('https://skippercast.com'+path,init);
const options=(data=report)=>({template,regions,now,fetcher:async()=>new Response(JSON.stringify(data),{headers:{'Content-Type':'application/json'}})});
const selection=query=>readableSelection(new URL(request('/report'+query).url),regions,now);

// There is exactly one inert data block. Any other script, including a second
// script injected through source text or a shared selection, still fails.
function withoutPageData(html){
 const block=/<script type="application\/ld\+json">([^<]+)<\/script>/;
 const data=JSON.parse(html.match(block)[1]);
 assert.equal(data['@type'],'WebPage');
 return html.replace(block,'');
}

test('default readable report labels the county example and selected hour without exposing internal copy',async()=>{
 const response=await serveCoastPage(request(),options()),html=await response.text();
 assert.equal(response.status,200);assert.match(html,/San Luis Obispo County example: Morro Bay &amp; Point Estero/);
 assert.match(html,/Selected hour: <time datetime="2026-10-07T12:00:00\.000Z">[^<]*5:00 AM PDT<\/time><\/p>/);
 assert.doesNotMatch(html,/no shared map geography|The shared workspace supplies/);
 assert.match(html,/Wind \/ gust/);assert.match(html,/8 \/ 12 kt/);assert.doesNotMatch(withoutPageData(html),/<script|<select|type=["']range|<canvas/i);assert.match(html,/2026-10-07T11:50:00Z/);assert.match(html,/2026-10-07T10:30:00Z/);
});
test('readable and information pages carry a canonical, description and share metadata',async()=>{
 for(const path of ['/report','/about','/methodology']){
  const response=await serveCoastPage(request(path),options()),html=await response.text();
  assert.equal(response.status,200,path);
  assert.ok(html.includes(`<link rel="canonical" href="https://skippercast.com${path}">`),path);
  assert.match(html,/<meta name="description" content="[^"]+">/,path);
  assert.ok(html.includes('<meta property="og:type" content="website">'),path);
  assert.ok(html.includes(`<meta property="og:url" content="https://skippercast.com${path}">`),path);
  assert.ok(html.includes('<meta property="og:title" content="'),path);
  assert.ok(html.includes('<meta property="og:description" content="'),path);
  assert.ok(html.includes('<meta name="twitter:card" content="summary_large_image">'),path);
  assert.ok(html.includes('<meta name="twitter:image" content="https://skippercast.com/skippercast-preview.jpg">'),path);
 }
});
test('the readable report names the county it covers, not all of Central California (SCB-08)',async()=>{
 for(const query of ['','?region=monterey-point-sur']){
  const html=await(await serveCoastPage(request('/report'+query),options())).text();
  assert.match(html,/<title>San Luis Obispo County coastal report · SkipperCast<\/title>/,query);
  assert.match(html,/<meta property="og:title" content="San Luis Obispo County coastal report · SkipperCast">/,query);
  assert.match(html,/<meta name="description" content="[^"]*San Luis Obispo County[^"]*Morro Bay and Cambria/,query);
  assert.doesNotMatch(html,/Central California/,query);
 }
 assert.match(template,/<title>San Luis Obispo County coastal report · SkipperCast<\/title>/);
});
test('the readable report H1 and opening sentence name the county and the Central Coast (SC-AUDIT-11)',async()=>{
 const gap=options({...report,observations:[null]});
 for(const [label,opts,status] of [['report',options(),200],['gap',gap,503]]){
  const response=await serveCoastPage(request('/report'),opts),html=await response.text();
  assert.equal(response.status,status,label);
  assert.match(html,/<h1>San Luis Obispo County coastal report<\/h1><p class="lede">This report covers San Luis Obispo County on the Central Coast \(Morro Bay and Cambria–San Simeon\) only\. Nothing here covers the rest of California\.<\/p>/,label);
  assert.equal((html.match(/<h1>/g)||[]).length,1,label);
 }
});
test('original Fish aliases preserve profile, target, geographic binding and exact hour',()=>{
 const result=selection('?area=north&mode=spear&species=gopher&hour=2026-10-07T12:00:00Z');
 assert.equal(result.context.regionId,'cambria-san-simeon');assert.equal(result.context.profile,'spear');assert.equal(result.context.target,'gopher');assert.equal(result.context.at.toISOString(),at);assert.match(result.workspace,/region=cambria-san-simeon/);
 for(const place of ['morro','avila','cambria'])assert.ok(selection('?place='+place).context,place);
 assert.equal(selection('?region=morro-bay&place=cambria').context.regionId,'morro-bay');
});
test('missing, unknown, explicit empty, mismatched, ambiguous and unsupported geography never falls back',()=>{
 for(const query of ['?region=','?region=monterey-point-sur','?region=constructor','?place=constructor','?area=constructor','?region=morro-bay&region=cambria-san-simeon','?coast=central','?habitat=123','?region=morro-bay&area=avila&view=35.4,-120.9,10','?region=morro-bay&view=36,-120,10'])assert.equal(selection(query).context,null,query);
 assert.equal(selection('?region=morro-bay&hour=2026-10-07T12:30Z').context,null);
 assert.equal(selection('?region=morro-bay&day=2026-10-11').context,null);
 assert.equal(selection('?region=morro-bay&profile=unknown').context,null);
});
test('shared target/time remain exact while later-day, stale and missing forecasts show gaps',async()=>{
 for(const [query,data] of [['?region=morro-bay&target=unlisted&hour=2026-10-11T12:00Z',report],['?region=morro-bay&hour=2026-10-07T13:00Z',report],['', {...report,sources:report.sources.map(x=>({...x,fetchedAt:'2026-10-07T08:00:00Z'}))}]]){
  const html=await(await serveCoastPage(request('/report'+query),options(data))).text();assert.match(html,/No fresh, supported local NWS/);assert.doesNotMatch(html,/8 \/ 12 kt/);
  if(query.includes('unlisted')){assert.match(html,/target unlisted/);assert.match(html,/2026-10-11T12:00:00.000Z/);}
 }
});
test('the readable report labels the selected hour and says plainly when a source publishes no issue time or sample date',async()=>{
 const beach=sampledAt=>({areaId:'central',name:'Beach',status:'Rain Advisory',...(sampledAt?{sampledAt}:{}),fetchedAt:'2026-10-07T11:50:00Z',url:'https://example.com/'});
 const text=async data=>await(await serveCoastPage(request('/report'),options(data))).text();
 const missing=await text({...report,sources:[{...report.sources[0],issuedAt:undefined}],waterQuality:[beach()]});
 assert.match(missing,/<p>Selected hour: <time datetime="2026-10-07T12:00:00\.000Z">Oct 7, 2026, 5:00 AM PDT<\/time><\/p>/);
 assert.doesNotMatch(missing,/Selected UTC hour/);
 assert.match(missing,/forecast · ok\. Issue time not published by the source; retrieved <time datetime="2026-10-07T11:50:00Z">/);
 assert.match(missing,/Rain Advisory · sample date not published · retrieved <time datetime="2026-10-07T11:50:00Z">/);
 assert.doesNotMatch(missing,/Issued Unknown time|sample Unknown time/);
 const present=await text({...report,waterQuality:[beach('2026-10-07T09:00:00Z')]});
 assert.match(present,/forecast · ok\. Issued <time datetime="2026-10-07T10:00:00Z">Oct 7, 2026, 3:00 AM PDT<\/time>; retrieved <time datetime="2026-10-07T11:50:00Z">Oct 7, 2026, 4:50 AM PDT<\/time>\./);
 assert.match(present,/Rain Advisory · sample <time datetime="2026-10-07T09:00:00Z">Oct 7, 2026, 2:00 AM PDT<\/time> · retrieved <time datetime="2026-10-07T11:50:00Z">/);
 assert.doesNotMatch(present,/not published/);
});
test('nearshore original sampling remains visible only within supported first/last range',async()=>{
 for(const [hour,present] of [['11',false],['13',true],['16',false]]){
  const html=await(await serveCoastPage(request('/report?hour=2026-10-07T'+hour+':00Z'),options())).text();
  assert.equal(html.includes('Sampling interval 180 minutes'),present,hour);
  // A rendered model section must carry linked credit even if no sample covers that hour.
  assert.match(html,/<a href="https:\/\/cdip\.ucsd\.edu\/">CDIP, Scripps Institution of Oceanography<\/a>/);
  if(present)assert.match(html,/Original model sample <time datetime="2026-10-07T12:00:00.000Z"/);
 }
});
test('public report request strips client identity, range, query and origin',async()=>{
 let seen;const result=await serveCoastPage(request('/report?hour=2026-10-07T12:00Z&token=private',{headers:{Cookie:'session=private',Authorization:'Bearer private',Range:'bytes=2-4',Origin:'https://foreign.test'}}),{...options(),fetcher:async req=>{seen=req;return new Response(JSON.stringify(report),{headers:{'Content-Type':'application/json'}});}});
 assert.equal(result.status,200);assert.equal(seen.url,'https://fish-report.g4651.workers.dev/api/report');assert.equal(seen.method,'GET');assert.equal(seen.redirect,'manual');assert.deepEqual([...seen.headers],[]);assert.doesNotMatch(await result.text(),/token=private/);
});
test('RSS retains assembly and observation dates across reads and deduplicates original observations',async()=>{
 const data={...report,observations:[...report.observations,...report.observations]};
 const a=await(await serveCoastPage(request('/feed.xml'),options(data))).text();
 const b=await(await serveCoastPage(request('/feed.xml'),{...options(data),now:new Date('2026-10-10T12:00:00Z')})).text();
 assert.equal(a,b);assert.match(a,/<lastBuildDate>Wed, 07 Oct 2026 11:50:00 GMT/);assert.match(a,/<pubDate>Wed, 07 Oct 2026 10:30:00 GMT/);assert.equal((a.match(/<item>/g)||[]).length,2);assert.doesNotMatch(a,/10 Oct/);
});
// Contract: the report item's guid is one per Pacific report date, so a reader does not add an item per assembly; bug: guid carried generatedAt.
// Contract: a missing water reading is worded 'water not reported', never 'Water — F'; zero and known readings keep 'Water <n> F'.
test('RSS report guid is one per Pacific date and a missing water reading is worded plainly',async()=>{
 const feed=async(data,path='/feed.xml')=>(await serveCoastPage(request(path),options(data))).text();
 const guid=xml=>xml.match(/<guid isPermaLink="false">(slo:report:[^<]*)<\/guid>/)[1];
 const pub=xml=>xml.match(/<item><title>SLO report[^]*?<pubDate>([^<]*)<\/pubDate>/)[1];
 const at=iso=>feed({...report,generatedAt:iso});
 const early=await at('2026-10-07T20:00:00Z'),late=await at('2026-10-08T05:00:00Z'),next=await at('2026-10-08T07:00:00Z');
 assert.equal(guid(early),'slo:report:2026-10-07');assert.equal(guid(late),'slo:report:2026-10-07');assert.equal(guid(next),'slo:report:2026-10-08');
 assert.notEqual(pub(early),pub(late));assert.equal(pub(late),'Thu, 08 Oct 2026 05:00:00 GMT');
 assert.match(early,/<title>SLO report · 2026-10-07<\/title>/);
 const water=async waterTempF=>feed({...report,observations:[{...report.observations[0],waterTempF}]});
 for(const missing of [undefined,null,NaN]){const xml=await water(missing);assert.match(xml,/water not reported; waves 4\.0 ft/);assert.doesNotMatch(xml,/Water —|—/);}
 assert.match(await water(56),/Water 56\.0 F; waves/);assert.match(await water(0),/Water 0\.0 F; waves/);assert.doesNotMatch(await water(0),/water not reported/);
});
test('escaped markup, unsafe source links and replacement tokens remain inert',async()=>{
 const html=await(await serveCoastPage(request('/report?target=%3Cscript%3E'),options())).text();
 assert.match(html,/NWS \$&amp; &lt;script&gt;/);assert.match(html,/target &lt;script&gt;/);assert.doesNotMatch(withoutPageData(html),/javascript:|<script/i);assert.doesNotMatch(html,/<!--COAST_REPORT-->/);
});
test('failed snapshots stay explicit gaps without fabricated original clocks',async()=>{
 for(const data of [{...report,countyId:'other'},{...report,generatedAt:'invalid'},{...report,forecasts:null}]){
  const response=await serveCoastPage(request(),options(data));assert.equal(response.status,503);const html=await response.text();assert.match(html,/unavailable|could not be read/);assert.doesNotMatch(html,/Report assembled/);
 }
});
test('the cost answer explains free guest use and saving spots with a free account',async()=>{
 const body=await (await serveCoastPage(request('/about'),options())).text();
 assert.match(body,/<h2 id="cost">How much does SkipperCast cost\?<\/h2><p>The map and forecasts are free without an account\. With a free account, you can <a href="\/map#account">sign in<\/a> and save fishing spots at no extra cost\.<\/p>/);
});
test('GET/HEAD routes are bounded and missing template fails closed; existing privacy is not replaced',async()=>{
 const head=await serveCoastPage(request('/report',{method:'HEAD'}),options());assert.equal(head.status,200);assert.equal(await head.text(),'');assert.equal(head.headers.get('Cache-Control'),'no-store');
 const post=await serveCoastPage(request('/report',{method:'POST'}),options());assert.equal(post.status,405);assert.equal(post.headers.get('Allow'),'GET, HEAD');
 assert.equal((await serveCoastPage(request('/privacy'),options())).status,404);
 for(const shell of [undefined,template+'<!--COAST_REPORT-->'])assert.equal((await serveCoastPage(request(),{...options(),template:shell})).status,503);
 for(const path of ['/methodology','/about']){const response=await serveCoastPage(request(path),{...options(),fetcher:async()=>{throw Error('Must not fetch');}});assert.equal(response.status,200);assert.doesNotMatch(withoutPageData(await response.text()),/<script/i);}
});
test('unreadable observation record fails closed for both text and RSS',async()=>{
 for(const path of ['/report','/feed.xml'])assert.equal((await serveCoastPage(request(path),options({...report,observations:[null]}))).status,503);
});
test('router uses generated shell and strips request identity from asset fetch without shadowing privacy',async()=>{
 Object.assign(globalThis.REGIONS,regions);globalThis.SHELLS={'/coast-readable.html':'/coast-readable.deadbeef.html'};
 const {coastPages}=await import('../server/routes/coast-pages.ts');let seen;
 const response=await coastPages.fetch(request('/methodology?token=private',{method:'HEAD',headers:{Cookie:'private',Authorization:'Bearer private'}}),{ASSETS:{fetch:async req=>{seen=req;return new Response(template);}}});
 assert.equal(response.status,200);assert.equal(await response.text(),'');assert.equal(seen.url,'https://skippercast.com/coast-readable.deadbeef');assert.equal(seen.method,'GET');assert.deepEqual([...seen.headers],[]);
 assert.equal((await coastPages.fetch(request('/privacy'),{})).status,404);
 assert.equal((await coastPages.fetch(request('/report'),{})).status,503);
});
test('readable and information navigation preserves public selection without identity query fields',async()=>{
 const html=await(await serveCoastPage(request('/methodology?region=morro-bay&hour=2026-10-11T12:00Z&profile=shore&target=gopher&token=private'),options())).text();
 assert.match(html,/href="\/report\?region=morro-bay&amp;target=gopher&amp;hour=2026-10-11T12%3A00Z&amp;profile=shore"/);
 assert.match(html,/#forecast">Open this selection/);assert.doesNotMatch(html,/token=private/);
});
test('a reference hour or profile survives the picker without promising a map fragment',async()=>{
 const {shellFor,V2_SHELLS}=await import('../server/routes/assets.ts');
 const {portURL}=await import('../web/ports.ts');
 const hour='2026-10-07T13:00Z';
 for(const path of ['/report','/methodology','/about']){
  for(const query of ['hour='+hour,'profile=shore','hour='+hour+'&profile=shore','hour=partial','day=2026-10-07&layers=wind','base=relief','ui=v2']){
   const from=path+'?'+query+'&utm_source=trial';
   const html=await(await serveCoastPage(request(from),options())).text();
   const destination=html.match(/<a href="([^"]+)">Choose a map region<\/a> \(requires JavaScript\)/)?.[1];
   assert.ok(destination,from);
   const link=new URL(destination.replaceAll('&amp;','&'),'https://skippercast.com');
   assert.equal(shellFor(link.pathname,link.searchParams),V2_SHELLS.landing);
   assert.equal(link.hash,'');
   assert.deepEqual([...link.searchParams],[...new URLSearchParams(query)]);
   assert.doesNotMatch(html,/#forecast|Open (?:this|the preserved) selection|utm_source/);
   const picked=new URL(portURL(link.href,{id:'morro-bay',region:'morro-bay'}));
   assert.equal(shellFor(picked.pathname,picked.searchParams),V2_SHELLS.app);
   for(const [key,value] of link.searchParams)assert.equal(picked.searchParams.get(key),value);
  }
 }
});
test('without a selection the map link names the region picker, with a selection it retains the area and hour',async()=>{
 for(const path of ['/about','/methodology','/report','/about?utm_source=trial']){
  const html=await(await serveCoastPage(request(path),options())).text();
  assert.match(html,/<a href="\/">Choose a map region<\/a> \(requires JavaScript\)/,path);
  assert.doesNotMatch(html,/#forecast|Open this selection|utm_source/,path);
 }
 for(const area of ['central','south']){
  const html=await(await serveCoastPage(request('/report?area='+area+'&hour=2026-10-07T13:00Z'),options())).text();
  const destination=html.match(/<a href="([^"]+)">Open this selection in the shared workspace<\/a> \(requires JavaScript\)/)?.[1];
  assert.ok(destination,area);
  const link=new URL(destination.replaceAll('&amp;','&'),'https://skippercast.com');
  assert.equal(link.searchParams.get('region'),'morro-bay');
  assert.equal(link.searchParams.get('area'),area);
  assert.equal(link.searchParams.get('hour'),'2026-10-07T13:00Z');
  assert.equal(link.hash,'#forecast');
 }
});
test('legacy area aliases must agree with the reviewed binding at explicit map position',async()=>{
 const points={north:'35.6,-121.1,10',central:'35.4,-120.9,10',south:'35.15,-120.75,10'};
 for(const [bound,point] of Object.entries(points))for(const area of Object.keys(points)){
  const query='?region=morro-bay&area='+area+'&view='+point;
  const result=selection(query);
  if(area===bound){assert.ok(result.context,query);continue;}
  assert.equal(result.context,null,query);assert.match(result.reason,/disagrees/);
  const html=await(await serveCoastPage(request('/report'+query),{...options(),fetcher:async()=>{throw Error('Conflicting area must not fetch');}})).text();
  assert.match(html,/supplied legacy report area disagrees/);assert.doesNotMatch(html,/Report assembled/);
 }
});

test('Fish privacy path serves the complete existing notice under either UI switch',async()=>{
 const {shellFor}=await import('../server/routes/assets.ts');
 assert.equal(shellFor('/privacy',new URLSearchParams()),'/privacy.html');
 assert.match(readFileSync(new URL('../dist/privacy.html',import.meta.url),'utf8'),/Privacy|privacy/);
});

test('admitted overview source selection opens readable report and returns to the same overview',()=>{
 const url=new URL('https://skippercast.com/report?coast=central&view=35.36,-120.94,12&target=cabezon-shallow-reef&hour=2026-10-07T12:00Z&profile=spear&habitat=original&region=morro-bay');
 const selected=readableSelection(url,regions,now);assert.ok(selected.context,selected.reason);assert.equal(selected.context.regionId,'morro-bay');assert.equal(selected.context.at.toISOString(),'2026-10-07T12:00:00.000Z');assert.equal(new URL(selected.workspace,url).searchParams.get('coast'),'central');assert.equal(new URL(selected.workspace,url).searchParams.get('habitat'),'original');
 const gap=selection('?coast=central&view=35.36,-120.94,12');assert.equal(gap.context,null);
});


test('actual readable workspace return preserves supported, unknown and empty current choices only as public state',()=>{for(const current of ['wcofs','hfr-6','constructor','']){const outbound=new URL('https://skippercast.com/report?coast=central&view=35.36,-120.94,12&private=excluded');outbound.searchParams.set('current',current);const selected=readableSelection(outbound,regions,now),returned=new URL(selected.workspace,outbound);assert.equal(returned.searchParams.get('current'),current);assert.equal(returned.searchParams.has('private'),false);}});

// FE-86: the readable and information pages in the v2 visual system. The page
// text is the text recorded on main before the restyle (the fixture is main's
// template), node for node, except for the added navigation links.
const textNodes=html=>html.replace(/<!--[\s\S]*?-->/g,'').split(/<[^>]*>/).filter(text=>text.trim());
const before=readFileSync(new URL('./fixtures/coast-readable/main-before-fe86.html',import.meta.url),'utf8');
test('FE-86 restyle keeps every text node of the readable and information pages byte-identical',async()=>{
 for(const path of ['/report','/report?region=','/report?region=morro-bay&hour=2026-10-07T13:00Z','/methodology','/about']){
  const render=async shell=>textNodes(await(await serveCoastPage(request(path),{...options(),template:shell})).text());
  const old=await render(before),current=await render(template),at=old.indexOf('About');
  const rss=old.indexOf('RSS');
  assert.ok(old.length>12&&at>0&&rss>at,path);
  assert.deepEqual(current,[...old.slice(0,at+1),'How it’s built',...old.slice(at+1,rss+1),'Coverage map','Cost and accounts',...old.slice(rss+1)],path);
 }
});
test('FE-86 template links web/tokens.css and its sheet reads only token names',()=>{
 assert.deepEqual([...template.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(m=>m[1]),['../web/tokens.css','coast-readable.css']);
 assert.match(template,/<meta name="color-scheme" content="dark">/);
 const tokens=readFileSync(new URL('../web/tokens.css',import.meta.url),'utf8'),defined=new Set([...tokens.matchAll(/(--[\w-]+)\s*:/g)].map(m=>m[1]));
 const css=readFileSync(new URL('../dist/coast-readable.css',import.meta.url),'utf8').replace(/\/\*[\s\S]*?\*\//g,'');
 const used=[...css.matchAll(/var\((--[\w-]+)\)/g)].map(m=>m[1]);assert.ok(used.length>20);
 for(const name of used)assert.ok(defined.has(name),`${name} is a web/tokens.css name`);
 assert.doesNotMatch(css,/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(|\b(?:white|black)\b/i,'no colour literals');
 assert.doesNotMatch(css,/font-family:(?!\s*var\(--font-mono\))/,'faces come from the font tokens');
 assert.doesNotMatch(css,/system-ui|sans-serif/);
});
test('FE-86 methodology and about link to the sources page; the pages need nothing beyond the unchanged CSP',async()=>{
 const {CSP}=await import('../server/security-headers.ts');
 for(const path of ['/methodology','/about','/report']){
  const response=await serveCoastPage(request(path),options()),html=await response.text();
  assert.match(html,/<a href="\/sources">How it’s built<\/a>/,path);
  assert.equal(response.headers.get('Content-Security-Policy'),CSP,path);
 }
 assert.doesNotMatch(template,/<style|<script|\sstyle=|https?:\/\//i,'no inline style or script and no other origin');
});


test('readable and RSS use the same approved configured report as the coast API',async()=>{
 const clock=new Date(),generatedAt=clock.toISOString(),observedAt=new Date(clock.getTime()-60000).toISOString();
 const own={...structuredClone(report),generatedAt,catchStatus:'unavailable',visibility:{},observations:[{stationId:'configured<&',observedAt,waterTempF:61}],sources:[]};
 const bytes=new TextEncoder().encode(JSON.stringify(own)),keys=[];
 const store={get:async key=>{keys.push(key);return key==='conditions/regions/morro-bay/coast-report.json'?{size:bytes.length,body:new Response(bytes).body,arrayBuffer:async()=>bytes.buffer}:null;},head:async()=>null};
 const feeds=coastFeeds('report');assert.ok(feeds.has('report'));
 const seen=[];const fetcher=async req=>{seen.push(req);return new Response('unavailable',{status:503});};
 const configured={...options(),now:clock,store,feeds,fetcher};
 const api=await serveCoastData(request('/api/coast/report'),fetcher,store,feeds);assert.equal(api.status,200);
 const expected=await api.json();assert.equal(expected.generatedAt,generatedAt);assert.equal(expected.observations[0].stationId,'configured<&');
 for(const path of ['/report','/feed.xml']){
  const init={headers:{Cookie:'private=synthetic',Authorization:'Bearer synthetic',Referer:'https://private.example/'}};
  const response=await serveCoastPage(request(path,init),configured),body=await response.text();
  assert.equal(response.status,200);assert.match(body,/configured&lt;&amp;/);assert.ok(body.includes(path==='/report'?generatedAt:new Date(generatedAt).toUTCString()));
  assert.ok(body.includes(path==='/report'?observedAt:new Date(observedAt).toUTCString()));assert.doesNotMatch(body,/46028|private=synthetic|Bearer synthetic/);
  const head=await serveCoastPage(request(path,{method:'HEAD'}),configured);assert.equal(head.status,200);assert.equal(await head.text(),'');
 }
 assert.ok(keys.includes('conditions/regions/morro-bay/coast-report.json'));
 for(const req of seen)for(const header of ['Cookie','Authorization','Referer','Origin'])assert.equal(req.headers.get(header),null);
});

test('unusable configured report and unavailable bridge cannot fabricate a readable report or RSS',async()=>{
 const generatedAt=new Date().toISOString();
 const invalid={...report,generatedAt,countyId:'other',catchStatus:'unavailable',visibility:{}};
 for(const mode of ['missing','failed','invalid','expired']){
  const data=mode==='expired'?{...invalid,countyId:'slo',generatedAt:'2000-01-01T00:00:00Z'}:invalid;
  const bytes=new TextEncoder().encode(JSON.stringify(data));
  const store={get:async()=>{if(mode==='failed')throw new Error('synthetic store failure');return mode==='missing'?null:{size:bytes.length,body:new Response(bytes).body,arrayBuffer:async()=>bytes.buffer};},head:async()=>null};
  for(const path of ['/report','/feed.xml']){
   const response=await serveCoastPage(request(path),{...options(),store,feeds:coastFeeds('report'),fetcher:async()=>new Response('unavailable',{status:503})});
   assert.equal(response.status,503,mode+' '+path);const body=await response.text();assert.match(body,/unavailable/i);assert.doesNotMatch(body,/<lastBuildDate>|Report assembled|46028/);
  }
 }
});
test('FE-61 legal pages: licence summaries keep a 44 px target and dark panels do not print (#703 review)',()=>{
 const css=readFileSync(new URL('../dist/coast-readable.css',import.meta.url),'utf8').replace(/\/\*[\s\S]*?\*\//g,'');
 const rule=(text,selector)=>text.match(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\s*\\{([^}]*)\\}'))?.[1]??'';
 const summary=rule(css,'.coast-readable summary');
 assert.match(summary,/min-height:\s*var\(--touch-min\)/,'the summary is at least the touch minimum');
 assert.doesNotMatch(summary,/display\s*:/,'it stays a list item, keeping the disclosure marker');
 const print=css.slice(css.indexOf('@media print'));
 const reset=rule(print,'.coast-readable .legal-draft, .coast-readable details pre');
 assert.match(reset,/background:\s*none/);assert.match(reset,/color:\s*inherit/,'ink on paper in print');
});


// SCB2222-02: the readable report lists alerts by the hazard (onset ?? effective .. ends ?? expires) and says when it ends.
// Contract: both the selected-hour list and the retrieval-time snapshot list read the hazard bounds and the article names them.
// Bug caught: a High Surf Advisory whose message expired before the hour vanishing from a report whose hazard runs days longer.
const hazardAlert=(event,over)=>({id:event,event,headline:event,description:'synthetic',effective:'2026-10-07T10:00:00Z',expires:'2026-10-09T00:00:00Z',url:'https://api.weather.gov/alerts/'+event.replace(/ /g,'-'),...over});
const hazardReport=(alerts,fetchedAt)=>({...report,alerts,sources:[...report.sources,{id:'nws-alerts',label:'NWS alerts',kind:'forecast',outcome:'ok',fetchedAt,url:'https://api.weather.gov/alerts/active'}]});
const hazardPage=async(alerts,fetchedAt)=>(await serveCoastPage(request('/report'),options(hazardReport(alerts,fetchedAt)))).text();
// AGE-3645: the active coastal feed can omit both hazard fields even when a bulletin
// gives a later end in its headline. Never infer that time by parsing the headline.
test('readable report distinguishes a missing end from an ended hazard on the return trip',async()=>{
 const expires='2026-10-07T15:00:00Z',ends='2026-10-08T22:00:00Z';
 const notice=hazardAlert('Small Craft Advisory',{expires,areaIds:['central','south'],
  headline:'Hazardous seas until Thursday afternoon <local> & offshore'});
 const other=hazardAlert('Wind Advisory',{areaIds:['central'],ends:'2026-10-08T19:00:00Z'});
 const get=async (hour,area,rows,clock='2026-10-07T11:55:00Z')=>{
  const response=await serveCoastPage(request('/report?area='+area+'&hour='+hour),options(hazardReport(rows,clock)));
  assert.equal(response.status,200);
  return response.text();
 };
 for(const area of ['central','south']){
  const html=await get('2026-10-08T21:00Z',area,[notice,other]);
  assert.doesNotMatch(html,/No active marine alerts|<local>|Wind Advisory/);
  assert.match(html,/Hazard end time unconfirmed/);
  assert.match(html,/Small Craft Advisory/);
  assert.match(html,/Hazardous seas until Thursday afternoon &lt;local&gt; &amp; offshore/);
  assert.ok(html.includes(notice.url)&&html.includes('https://www.weather.gov/marine/loxmz'));
  assert.ok(html.includes('datetime="'+expires+'"')&&!html.includes('datetime="'+ends+'"'));
  assert.match(html,/checked <time datetime="2026-10-07T11:55:00Z">/);
 }
 const overlap=await get('2026-10-08T16:00Z','central',[other,notice]);
 assert.match(overlap,/<h3>Wind Advisory<\/h3>/);
 assert.match(overlap,/Hazard end time unconfirmed/);
 assert.ok(overlap.includes(notice.url));
 const exact=await get('2026-10-07T15:00Z','central',[notice]);
 assert.doesNotMatch(exact,/No active marine alerts/);
 assert.match(exact,/Hazard end time unconfirmed/);
 for(const row of [{...notice,ends},{...notice,areaIds:['north']},{...notice,onset:'2026-10-09T07:00:00Z'}]){
  const clear=await get('2026-10-08T22:00Z','central',[row]);
  assert.match(clear,/No active marine alerts were reported/);
  assert.ok(!clear.includes(notice.url));
 }
 const stale=await get('2026-10-08T21:00Z','central',[notice],'2026-10-07T08:00:00Z');
 assert.match(stale,/Marine alert source unavailable/);
 assert.ok(!stale.includes(notice.url));
});
const HAZARDS=[
 hazardAlert('High Surf Advisory',{expires:'2026-10-07T11:00:00Z',onset:'2026-10-07T11:30:00Z',ends:'2026-10-09T00:00:00Z'}),
 hazardAlert('Coastal Flood Watch',{onset:'2026-10-07T18:00:00Z',ends:'2026-10-08T00:00:00Z'}),
 hazardAlert('Gale Warning',{ends:'2026-10-07T11:00:00Z'}),
 hazardAlert('Dense Fog Advisory',{effective:'2026-10-08T00:00:00Z',onset:null,ends:null,unreadableHazardTime:['onset']}),
 hazardAlert('Small Craft Advisory',{expires:'2026-10-07T13:00:00Z',ends:null}),
];
for(const [name,fetchedAt] of [['selected hour','2026-10-07T11:50:00Z'],['retrieval-time snapshot','2026-10-07T12:20:00Z']])test('SCB2222-02: the '+name+' list uses the hazard start and end and the article names the hazard end',async()=>{
 const html=await hazardPage(HAZARDS,fetchedAt);
 assert.match(html,name==='selected hour'?/<h2>Marine alerts for the selected hour<\/h2>/:/<h2>Marine alerts active at retrieval, /);
 assert.match(html,/<h3>High Surf Advisory<\/h3>[^]*?Hazard starts <time datetime="2026-10-07T11:30:00Z">[^]*?; hazard ends <time datetime="2026-10-09T00:00:00Z">/,'the message expired at 11:00; the hazard runs on to Oct 9');
 assert.ok(!html.includes('Coastal Flood Watch'),'the onset is hours after the selected time');
 assert.ok(!html.includes('<h3>Gale Warning</h3>'),'the hazard ended at 11:00 although the message is still live');
 assert.match(html,/<h3>Dense Fog Advisory<\/h3><p>Source: [^]*?Hazard starts Unknown time\. This bulletin expires <time/,'an unreadable onset applies; the issue time is not the start');
 assert.match(html,/<h3>Small Craft Advisory<\/h3><p>Source: [^]*?Bulletin issued <time datetime="2026-10-07T10:00:00Z">[^]*?This bulletin expires <time datetime="2026-10-07T13:00:00Z">[^<]*<\/time>; the hazard can last longer/,'NWS gave no onset or end: only the bulletin expires');
});
// AGE-5688 (D08): the shape the live report served on 2026-12-22: a multi-day alert, no onset or ends field, and a message that expires first.
test('a snapshot without hazard times says its bulletin expires, never that the alert does',async()=>{
 const flood=hazardAlert('Coastal Flood Advisory',{effective:'2026-10-07T03:14:00Z',expires:'2026-10-07T17:30:00Z',areaIds:['north','central'],
  headline:'Coastal Flood Advisory issued October 6 at 8:14PM PDT until October 11 at 12:00PM PDT by NWS Los Angeles/Oxnard CA'});
 for(const fetchedAt of ['2026-10-07T11:50:00Z','2026-10-07T12:20:00Z']){
  const html=await hazardPage([flood],fetchedAt),article=/<article><h3>Coastal Flood Advisory[^]*?<\/article>/.exec(html)[0];
  assert.match(article,/Bulletin issued <time datetime="2026-10-07T03:14:00Z">[^<]*<\/time>\. This bulletin expires <time datetime="2026-10-07T17:30:00Z">[^<]*<\/time>; the hazard can last longer\./);
  assert.match(article,/until October 11 at 12:00PM PDT/);
  assert.doesNotMatch(article,/Effective|; expires|hazard ends/);
 }
 const own=await hazardPage([{...flood,onset:'2026-10-07T03:14:00Z',ends:'2026-10-11T19:00:00Z'}],'2026-10-07T11:50:00Z');
 assert.match(own,/hazard ends <time datetime="2026-10-11T19:00:00Z">/); assert.doesNotMatch(own,/bulletin expires/);
});
// NWS sends `ends: null` for "until further notice" (duet #517 review): the bulletin's expiry is not the end of the hazard.
test('an alert NWS gives no end for never reads as expiring, and stays listed after its bulletin expires',async()=>{
 const seas=hazardAlert('Hazardous Seas Warning',{effective:'2026-10-07T02:00:00Z',onset:'2026-10-07T03:00:00Z',expires:'2026-10-07T17:00:00Z',ends:null,
  headline:'Hazardous Seas Warning in effect until further notice'});
 const at=async(hour,row)=>(await serveCoastPage(request('/report?area=central&hour='+hour),options(hazardReport([row],'2026-10-07T11:55:00Z')))).text();
 const before=/<article><h3>Hazardous Seas Warning[^]*?<\/article>/.exec(await at('2026-10-07T16:00Z',seas))[0];
 assert.match(before,/Hazard starts <time datetime="2026-10-07T03:00:00Z">[^<]*<\/time>\. This bulletin expires <time datetime="2026-10-07T17:00:00Z">[^<]*<\/time>; the hazard can last longer\./);
 assert.doesNotMatch(before,/; expires|hazard ends/);
 for(const hour of ['2026-10-07T17:00Z','2026-10-07T18:00Z','2026-10-08T21:00Z']){
  const after=await at(hour,seas);
  assert.doesNotMatch(after,/No active marine alerts/,hour);
  assert.match(after,/Hazard end time unconfirmed[^]*<h3>Hazardous Seas Warning<\/h3><p>Hazardous Seas Warning in effect until further notice/,hour);
 }
 // An end that NWS gave and that has passed still clears the hour; one that could not be read keeps the alert active, as before.
 assert.match(await at('2026-10-07T18:00Z',{...seas,ends:'2026-10-07T17:30:00Z'}),/No active marine alerts were reported/);
 const unread=await at('2026-10-07T18:00Z',{...seas,unreadableHazardTime:['ends']});
 assert.match(unread,/<h3>Hazardous Seas Warning<\/h3><p>Source: /); assert.doesNotMatch(unread,/unconfirmed|No active/);
});

// AGE-5157 (Duet task Grahammmm/duet-hermes#564)
test('an impossible reading is a gap, a zero is a reading, and a future beach sample has no date',async()=>{
 const page=async change=>{const data=structuredClone(report);change(data);return(await(await serveCoastPage(request(),options(data))).text()).replace(/<[^>]*>/g,' ').replace(/\s+/g,' ');};
 const hour=data=>data.forecasts[0].hours[0],buoy=data=>data.observations[0];
 for(const bad of [640,-7]){
  assert.match(await page(d=>Object.assign(hour(d),{windKnots:bad,gustKnots:bad,waveFt:bad,wavePeriodS:bad})),/Wind \/ gust — \/ — kt Offshore seas \/ period — ft \/ — s/,String(bad));
  assert.match(await page(d=>Object.assign(buoy(d),{waterTempF:bad,waveFt:bad,wavePeriodS:bad})),/Water — °F Waves \/ period — ft \/ — s/,String(bad));
 }
 assert.match(await page(d=>Object.assign(hour(d),{windKnots:0,gustKnots:0,waveFt:0})),/0 \/ 0 kt Offshore seas \/ period 0\.0 ft/);
 const feed=structuredClone(report);Object.assign(feed.observations[0],{waterTempF:210,waveFt:325});
 assert.match(await(await serveCoastPage(request('/feed.xml'),options(feed))).text(),/water not reported; waves — ft/);
 const water=sampledAt=>d=>{d.waterQuality=[{id:'w',areaId:'central',name:'Test Beach',status:'Open',sampledAt,fetchedAt:at,url:'https://www.slocounty.ca.gov/'}];};
 assert.match(await page(water('2026-11-07T12:00:00Z')),/Open · sample date not published/);
 assert.match(await page(water('2026-10-05T12:00:00Z')),/Open · sample Oct 5, 2026/);
});
// Individually in-range readings can still contradict their companion in the same sample.
test('readable report keeps valid primary and independent wind and wave readings',async()=>{
 for(const [label,[windKnots,gustKnots,waveFt,wavePeriodS],[wind,height,period]] of [
  ['contradictory',[16,4,4,0],['16 / —','4.0','—']],
  ['before rounding',[16.4,16.3,0.04,0],['16 / —','0.0','—']],
  ['equal wind and gust',[16,16,4,11],['16 / 16','4.0','11']],
  ['calm',[0,0,0,0],['0 / 0','0.0','0']],
  ['missing primaries',[null,4,null,0],['— / 4','—','0']],
  ['invalid primaries',[201,4,126,0],['— / 4','—','0']],
  ['missing companions',[16,null,4,null],['16 / —','4.0','—']],
  ['valid pairs',[16,22,4,11],['16 / 22','4.0','11']],
 ]){
  const data=structuredClone(report),pair={windKnots,gustKnots,waveFt,wavePeriodS};
  Object.assign(data.forecasts[0].hours[0],pair);
  Object.assign(data.observations[0],pair);
  Object.assign(data.nearshore[0].hours[0],{waveFt,periodS:wavePeriodS});
  const response=await serveCoastPage(request(),options(data)),html=await response.text();
  assert.equal(response.status,200,label);
  assert.deepEqual([...html.matchAll(/<dt>Wind \/ gust<\/dt><dd>([^<]+)<\/dd>/g)].map(match=>match[1]),[`${wind} kt`,`${wind} kt`],label);
  for(const heading of ['Offshore seas','Waves'])assert.ok(html.includes(`<dt>${heading} / period</dt><dd>${height} ft / ${period} s</dd>`),`${label}: ${heading}`);
  assert.ok(html.includes(`<p>${height} ft · ${period} s. Original model sample <time datetime="${at}">`),`${label}: nearshore`);
 }
});
test('an unreadable alert neither hides a gale beside it nor reads as no alerts',async()=>{
 const gale={event:'Gale Warning',areaIds:['central'],effective:'2026-10-07T11:00:00Z',onset:'2026-10-07T11:00:00Z',ends:'2026-10-07T23:00:00Z',expires:'2026-10-07T23:00:00Z',url:'https://www.weather.gov/'};
 const source={id:'nws-alerts',label:'NWS marine alerts',kind:'advisory',url:'https://www.weather.gov/',outcome:'ok',issuedAt:null,fetchedAt:'2026-10-07T11:50:00Z'};
 const page=async alerts=>(await(await serveCoastPage(request(),options({...report,alerts,sources:[...report.sources.filter(s=>s.id!=='nws-alerts'),source]}))).text());
 for(const bad of [{event:42},null,{...gale,areaIds:'central'}]){
  const both=await page([bad,gale]);assert.match(both,/<h3>Gale Warning<\/h3>/);assert.match(both,/Another alert in this report could not be read/);
  const alone=await page([bad]);assert.match(alone,/Marine alert source unavailable for this report/);assert.doesNotMatch(alone,/No (?:active )?marine alerts were/);
 }
 const clean=await page([gale]);assert.match(clean,/Gale Warning/);assert.doesNotMatch(clean,/could not be read/);
});
