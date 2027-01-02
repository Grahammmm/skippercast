import {decodeCard,details,outlook} from './card-info.mjs';
import {drawCard} from './card-layout.mjs';

const site='https://skippercast.com';
const attr=s=>s.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');

// Name a script that only this screen needs first, ahead of the planner's own
// files. The port list opens without the planner, and on a slow line those files
// hold it back, so its page leaves them to app.js. A release renames changed files
// and appends each new name to its list. Take the last one, and the full path: the
// saved page also answers at /ports/.
function named(html,root,files,ids,list){
  const links=ids.map(id=>files.findLast(f=>f.startsWith(id+'.') && f.endsWith('.js'))).filter(Boolean)
    .map(f=>'<link rel="modulepreload" href="'+root+f+'" fetchpriority="low">\n').join('');
  return html.replace(/(?:<link rel="modulepreload" [^>]*fetchpriority="low">\s*)+/,planner=>list?links:links+planner);
}

// Start the forecast and guide together. A dated trip can show its forecast
// while the guide is still arriving. Other views keep both module tags for
// Safari and Chrome, which wait on different files before running a module.
function reads(html,root,files,region,code){
  const [script,guide]=[/^reads\.([a-f0-9]+\.)?js$/,/^data\/guide\.([a-f0-9]+\.)?json$/].map(r=>files.findLast(f=>r.test(f)));
  if(!script || !guide)return html;
  const data=' data-reads="'+root+'data/'+region+'.json '+root+guide+'"';
  // Only the two public paths vary. The text of the script is fixed at build time.
  if(code)return html.replace('<script type="module"',app=>'<script'+data+'>'+code+'</script>\n'+app);
  const src=' src="'+root+script+'"';
  return html.replace('<script type="module"',app=>'<script type="module" async fetchpriority="high"'+src+
    data+'></script>\n<script type="module"'+src+'></script>\n'+app);
}

// Initial HTML, including visits without JavaScript. Only known public
// places and views participate in the language links. Leave robots alone.
export function guestDocument(html,url,directory,base=site+url.pathname,files=[],tripReader){
  const p=url.searchParams,es=p.getAll('lang').length===1 && p.get('lang')==='es';
  const clean=new URLSearchParams(),view=p.get('view');
  const place=[...directory.areas,...directory.ports||[]].find(a=>a.id===p.get('place'));
  if(place && view!=='places'){
    clean.set('place',place.id);
    if(view==='map'||view==='port')clean.set('view',view);
    if(view==='map')clean.set('layer',p.get('layer')==='base'?'base':'species');
  }
  const enURL=attr(base+(clean.size?'?'+clean:''));
  clean.set('lang','en');
  const english=attr(base+'?'+clean);
  clean.set('lang','es');
  const esURL=attr(base+'?'+clean);
  const explicit=p.getAll('lang').length===1 && p.get('lang')==='en';
  const canonical=es?esURL:explicit?english:enURL;
  const links='<link rel="canonical" href="'+canonical+'">\n'+
    '<link rel="alternate" hreflang="en" href="'+english+'">\n'+
    '<link rel="alternate" hreflang="es" href="'+esURL+'">\n';
  const page=html.replace('</head>',()=>links+'</head>');
  // app.js finds the port list only after it has loaded and run. In Spanish it
  // asks early by itself, once it has checked the saved port.
  const list=!place || view==='places';
  const first=view==='places' || !place && !es ? ['picker'] : [];
  if(place && view==='map'){
    first.push('map','spots','depth');
    // A guest's boat chart also waits for the planner, five scripts deep. The
    // plain chart, a pier link and a coast without a harbor never open it.
    if(place.center && p.get('layer')!=='base' && !/^pier$/i.test(p.get('mode')) && html.includes('data-guest-only')){
      // Then the mapped obstacles of its own coast. The map picks that file by the
      // top of the chart, limitsFor() in public/map.js. No harbor is near a border.
      const lat=place.center[1];
      first.push('itinerary','course','planned-stops','transit','plotter','current',
        'chart-frame'+(lat>38.6?'-north':lat>34.65?'-central':''));
    }
  }
  let opening=named(page,url.pathname,files,first,list);
  if(place && view!=='places'){
    // The home list leaves out view for Trip. A copied card still has to pass the preview's checks.
    const trip=view==='trip' || view===null && (!p.has('card') || decodeCard(url,directory)?.view==='trip');
    opening=reads(opening,url.pathname,files,place.region,trip && tripReader?.code);
  }
  if(!es)return opening;
  return opening.replace('<html lang="en"','<html lang="es"')
    .replaceAll('SkipperCast · Fishing forecasts, tides and maps','SkipperCast · Pesca en California')
    .replaceAll('Compare fishing days, check wind, waves and tides, and explore seafloor maps before you go.',
      'Compara horarios de pesca en California, consulta el pronóstico marino y explora el fondo del mar.')
    .replaceAll('The SkipperCast hook beside a buoy on a coastal chart. Plan your next fishing day.',
      'El anzuelo de SkipperCast junto a una boya en la carta de la costa.')
    .replace('property="og:locale" content="en_US"','property="og:locale" content="es_US"')
    .replace('property="og:url" content="https://skippercast.com/"',()=> 'property="og:url" content="'+esURL+'"')
    .replace('Skip to content','Saltar al contenido')
    .replace('Opening your coast…','Cargando la costa…')
    .replace('Browse California port guides','Consultar las guías de puertos de California en inglés')
    .replace('or enable JavaScript for the interactive planner.','o activa JavaScript para planear tu salida.')
    .replace('<title>SkipperCast · California</title>','<title>SkipperCast · Pesca en California</title>')
    .replace('Compare California fishing windows, check marine forecasts and explore the seafloor.',
      'Compara horarios de pesca en California, consulta el pronóstico marino y explora el fondo del mar.');
}

// The text alternative and the picture use the same public, read-only
// warning selection. A failed cache read still needs the recheck advice.
async function pictureOutlook(trip,now,snapshot){
  const data=await snapshot(trip).catch(()=>null);
  try{return outlook(trip,data?.weather,now,data?.verified);}
  catch{
    // A malformed weather row must not take down the page or hide a separate bulletin.
    try{return outlook(trip,undefined,now,data?.verified);}
    catch{return outlook(trip,undefined,now);}
  }
}

export async function shareHTML(url,edition,now,snapshot){
  const trip=decodeCard(url,edition.directory);
  if(!trip)return edition.html;
  const {title,description,place}=details(trip);
  const {html,scope}=edition;
  const path=site+scope,src=path+'share.png'+url.search;
  // Preview readers identify the card by the public link, across editions and query order.
  const permalink=new URL(site);
  permalink.search=url.search;
  permalink.searchParams.sort();
  let alt=description;
  if(trip.view==='trip'){
    const {note,current}=await pictureOutlook(trip,now,snapshot);
    alt=[place,description,note.replaceAll('\n',' '),current?.join(' ')].filter(Boolean).join(' · ');
  }
  const card={title,description,image:src,'image:alt':alt};
  const og={type:'website',site_name:'SkipperCast',locale:trip.es?'es_US':'en_US',url:permalink.href,...card,
    'image:type':'image/png','image:width':'1200','image:height':'630'};
  const tags=(key,values)=>Object.entries(values).map(([name,value])=>
    '<meta '+(key==='og'?'property':'name')+'="'+key+':'+name+'" content="'+attr(value)+'">').join('\n');
  // Only a checked Trip can skip the sharing module. Bind the jump to the exact
  // query so another card in this tab must do its own checks. A fragment is
  // never sent to the server. The guest checks it before using this jump.
  const jump=trip.view==='trip' && /^[a-z-]{1,25}$/.test(trip.target) ?
    '<meta name="skippercast-trip" id="'+attr(url.search)+'" content="#seeDay:trip:'+
      attr(url.searchParams.get('card').replaceAll('.',':'))+'">\n':'';
  const header=jump+'<title>'+attr(title)+'</title>\n<meta name="description" content="'+attr(description)+'">\n'+
    tags('og',og)+'\n'+tags('twitter',{card:'summary_large_image',...card});
  return html.replace(/<meta (?:property="og:|name="twitter:|name="description")[^>]*>\s*/g,'')
    .replace(/<title>[^<]*<\/title>/,()=>header);
}

export async function renderPicture(url,edition,assets,now,snapshot){
  const trip=decodeCard(url,edition.directory);
  if(!trip)return;
  const image=site+edition.scope+'art/cards/'+trip.place.id+'.png';
  const [header,summary]=await Promise.all([
    assets.fetch(new Request(image,{credentials:'omit',redirect:'manual'})),
    pictureOutlook(trip,now,snapshot)
  ]);
  if(header.status!==200)throw Error('Missing card art');
  const art=new Uint8Array(await header.arrayBuffer());
  return drawCard(art,{...details(trip),...summary});
}
