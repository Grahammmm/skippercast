import {decodeCard,details,outlook} from './card-info.mjs';
import {drawCard} from './card-layout.mjs';

const site='https://skippercast.com';
const attr=s=>s.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');

export function shareHTML(url,edition){
  const trip=decodeCard(url,edition.directory);
  if(!trip)return edition.html;
  const {title,description}=details(trip);
  const {html,scope}=edition;
  const path=site+scope,src=path+'share.png'+url.search;
  const card={title,description,image:src,'image:alt':description};
  const og={type:'website',site_name:'SkipperCast',locale:'en_US',url:path+url.search,...card,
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
