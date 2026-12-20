import {decodeCard,details,outlook} from './card-info.mjs';
import {drawCard} from './card-layout.mjs';

const site='https://skippercast.com';
const attr=s=>s.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');

// Initial HTML, including visits without JavaScript. Only known public
// places and views participate in the language links. Leave robots alone.
export function guestDocument(html,url,directory,base=site+url.pathname){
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
  if(!es)return page;
  return page.replace('<html lang="en"','<html lang="es"')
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

export function shareHTML(url,edition){
  const trip=decodeCard(url,edition.directory);
  if(!trip)return edition.html;
  const {title,description}=details(trip);
  const {html,scope}=edition;
  const path=site+scope,src=path+'share.png'+url.search;
  const card={title,description,image:src,'image:alt':description};
  const og={type:'website',site_name:'SkipperCast',locale:trip.es?'es_US':'en_US',url:path+url.search,...card,
    'image:type':'image/png','image:width':'1200','image:height':'630'};
  const tags=(key,values)=>Object.entries(values).map(([name,value])=>
    '<meta '+(key==='og'?'property':'name')+'="'+key+':'+name+'" content="'+attr(value)+'">').join('\n');
  const header='<title>'+attr(title)+'</title>\n<meta name="description" content="'+attr(description)+'">\n'+
    tags('og',og)+'\n'+tags('twitter',{card:'summary_large_image',...card});
  return html.replace(/<meta (?:property="og:|name="twitter:|name="description")[^>]*>\s*/g,'')
    .replace(/<title>[^<]*<\/title>/,()=>header);
}

export async function renderPicture(url,edition,assets,now,snapshot){
  const trip=decodeCard(url,edition.directory);
  if(!trip)return;
  const image=site+edition.scope+'art/cards/'+trip.place.id+'.png';
  const [header,data]=await Promise.all([
    assets.fetch(new Request(image,{credentials:'omit',redirect:'manual'})),
    snapshot(trip).catch(()=>null)
  ]);
  if(header.status!==200)throw Error('Missing card art');
  const art=new Uint8Array(await header.arrayBuffer());
  return drawCard(art,{...details(trip),...outlook(trip,data?.weather,now,data?.verified)});
}
