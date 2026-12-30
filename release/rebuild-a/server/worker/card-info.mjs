// Only reviewed names and public choices are printed. Do not accept a
// rating, warning, catch, person, note or destination from a link.
import {targets,ramps,totals,pacific} from './card-data.mjs';
import {landZones} from './regions.mjs';
import {metrics} from './card-type.mjs';

const hour=3600,months='Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const weekdays='Sun Mon Tue Wed Thu Fri Sat'.split(' ');
const clock=n=>(n%12||12)+(n<12?' am':' pm');
// The isolated social-card worker has no client imports. Machine-drafted
// labels must agree with the reviewed guest glossary (see share-card tests).
const spanish={
  'Boat':'Lancha', 'Shore':'Orilla',
  'Charter':'Barco de pesca', 'Spearfishing':'Pesca submarina',
  'Seafloor':'Fondo marino', 'Reef fish':'Peces de arrecife',
  'Rockfish':'Rocote', 'Lingcod':'Bacalao largo',
  'California halibut':'Lenguado de California', 'White seabass':'Lubina blanca',
  'Calico bass':'Cabrilla de algas', 'Surfperch':'Perca de superficie',
  'Striped bass':'Lubina rayada', 'California yellowtail':'Jurel (yellowtail)',
  'Dungeness crab':'Cangrejo Dungeness', 'California spiny lobster':'Langosta espinosa de California',
  'The dated guide lists a health closure. Check CDFW notices.':'La guía fechada indica un cierre sanitario. Consulta al CDFW.',
  'Cabezon':'Cabezón', 'Kelp greenling':'Greenling de algas',
  'Pacific bluefin tuna':'Atún aleta azul del Pacífico', 'Pacific bonito':'Bonito del Pacífico',
  'Port San Luis · hoist':'Port San Luis · grúa', 'Shelter Cove · tractor':'Shelter Cove · rampa con tractor',
  'North':'Norte', 'Central':'Centro',
  'South':'Sur', 'Small Craft Advisory':'Advertencia para embarcaciones pequeñas',
  'Gale Watch':'Vigilancia de galerna', 'Gale Warning':'Aviso de galerna',
  'Storm Watch':'Vigilancia de tormenta', 'Storm Warning':'Aviso de tormenta',
  'Hazardous Seas Warning':'Aviso de mares peligrosos', 'Hazardous Seas Watch':'Vigilancia de mares peligrosos',
  'Marine alert':'Alerta marina', 'Coastal alert':'Alerta costera',
  'Coastal Flood Advisory':'Advertencia de inundación costera', 'Coastal Flood Watch':'Vigilancia de inundación costera',
  'Coastal Flood Warning':'Aviso de inundación costera', 'High Surf Advisory':'Advertencia de oleaje alto',
  'High Surf Watch':'Vigilancia de oleaje alto', 'High Surf Warning':'Aviso de oleaje alto',
  'Marine Weather Statement':'Comunicado meteorológico marítimo',
};
const localName=(es,key)=>es && Object.hasOwn(spanish,key)?spanish[key]:key;
let local;
export function decodeCard(url,directory){
  const p=url.searchParams,key=p.get('card');
  if(!key || key.length>110 || url.search.length>300 || url.search!=='?'+p || p.size!==new Set(p.keys()).size ||
    p.has('lang') && !['es','en'].includes(p.get('lang')) ||
    [...p.keys()].some(k=>!['place','view','layer','plan','card','lang'].includes(k)))return;
  const es=p.get('lang')==='es';
  const place=[...directory.areas,...directory.ports].find(s=>s.id===p.get('place'));
  const area=place && directory.areas.find(a=>a.region===place.region);
  if(!area)return;
  const [mode,day,start,target,frame,extra]=key.split('.');
  const view=p.get('view')??'trip',map=view==='map',base=p.get('layer')==='base';
  if(extra!==undefined || !/^(Boat|Shore|Spearfishing|Charter)$/.test(mode) ||
    !/^(trip|port|map)$/.test(view) || (map?!['base','species'].includes(p.get('layer')):p.has('layer')) ||
    !/^20\d\d-\d\d-\d\d$/.test(day) || !/^(7|10|13)$/.test(start))return;
  const choice=targets.find(([id,,groups])=>id===target && groups.includes(place.group));
  if(!choice)return;
  const ground=choice[3],bottom=ground==='rock' || ground==='soft';
  const dt=new Date(day+'T20:00:00Z');
  if(!Number.isFinite(dt.getTime()) || dt.toISOString().slice(0,10)!==day)return;
  const slot=Number(start);
  const when=es?dt.toLocaleDateString('es-US',{weekday:'short',day:'numeric',month:'short',year:'numeric',timeZone:'UTC'}):
    weekdays[dt.getUTCDay()]+', '+months[dt.getUTCMonth()]+' '+dt.getUTCDate()+', '+dt.getUTCFullYear();
  let back=slot+3,order,ramp,speed,mark;
  if(p.has('plan')){
    const code=p.get('plan');
    if(!map || base || !bottom || mode!=='Boat' || !/^v1-[1-9]\d{0,3}-(9|1\d)-(8|12|18)-[ABC]{1,3}(-[a-z0-9]{8}){1,3}$/.test(code))return;
    const [,id,hour,kt,letters,...ids]=code.split('-');
    const launch=ramps.find(([port,n])=>port===place.id && n===Number(id));
    if(!launch || Number(hour)<slot+2 || new Set(ids).size!==ids.length ||
      new Set(letters).size!==letters.length || [...letters].some(l=>'ABC'.indexOf(l)>=ids.length))return;
    back=Number(hour);order=letters;ramp=localName(es,launch[2]);speed=Number(kt);
  }
  if(frame!==undefined){
    if(!map)return;
    const [,letter,angle]=/^s1-([ABCPS1-9])-\d{1,7}-\d{1,7}-(x|\d{1,4})$/.exec(frame)||[];
    if(letter){
      const valid=mode==='Shore'?/[PS]/.test(letter):mode==='Spearfishing'?/[1-9]/.test(letter):
        (ground==='open' || mode==='Boat' && bottom) && /[ABC]/.test(letter);
      if(!valid || base || Number(angle)>=3600 || (angle!=='x' && !(mode==='Boat' && bottom)) ||
        (order && !order.includes(letter)))return;
      mark=letter;
    }else if(order || !/^m1-\d{1,7}-\d{1,7}-[1-9]\d{1,6}$/.test(frame))return;
  }
  // Only daylight hours after either Pacific clock transition are selectable.
  const offset=pacific.findLast(([since])=>typeof since==='string' && since<=day)?.[1];
  let wall=typeof offset==='number'?offset:undefined;
  if(wall==null){
    local??=new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',hour:'2-digit',hourCycle:'h23'});
    wall=Number(local.format(dt));
  }
  const at=dt.getTime()/1000+(slot-wall)*hour;
  const time=n=>es?n+':00':clock(n);
  const date=when+' · '+time(slot)+' – '+time(back)+' PT';
  const fish=localName(es,base?'Seafloor':choice[1]);
  const name=place.name.split(/ · | \/ /)[0];
  return {place,area,view,mode,target,map,base,fish,name,at,date,back,slot,duration:back-slot,order,ramp,speed,mark,es};
}

export function details(input){
  const {view,fish,mode,name,date,order,ramp,speed,mark,base,place}=input;
  // The public guide marks exactly these entrances. A test compares every port.
  const bar=view==='trip' && mode==='Boat' && ['morro-bay','humboldt-bay','noyo-harbor'].includes(place.id);
  const fleet=view==='port' && totals.find(([id])=>id===place.id);
  // The badge names the spot and the date row already names the species.
  const guide=mark && !order && input.target==='dungeness' && localName(input.es,
    'The dated guide lists a health closure. Check CDFW notices.');
  const summary=(label,preview,detail)=>[date,fish,guide?label:preview,guide?guide+' '+detail:detail].join(' · ');
  if(input.es){
    const style=localName(true,mode);
    const label=mark?'Punto '+mark:order?'Ruta en lancha':view==='port'?'Datos del puerto':view==='map'?'Mapa de la costa':'Salida · '+style;
    const badge=mark?'PUNTO '+mark:order?'RUTA':view==='port'?'PUERTO':view==='map'?'MAPA':style.toUpperCase();
    let subject=base?'Fondo marino y batimetría':'Pronóstico de pesca · '+style;
    let detail=bar?'Comprueba las condiciones de la barra del puerto antes de cruzarla.':'Compara horarios y revisa las condiciones actuales.';
    if(order){
      subject=ramp;detail=speed+' kt · Ida y vuelta · No usar para navegar';
    }else if(fleet){
      subject='≈'+Number(fleet[3]).toLocaleString('es-US')+' peces retenidos en barcos de pesca en '+fleet[2];
      detail='CDFW · Flota de la zona de '+localName(true,fleet[1]);
    }else if(view==='map'){
      if(mark)subject=guide || 'Punto '+mark+' · '+fish;
      else if(!base)subject=style+' · '+fish;
      detail=mode==='Shore'?'Revisa el acceso, el oleaje y las restricciones vigentes.':
        'Revisa el mapa y las restricciones vigentes. No usar para navegar.';
    }else if(view==='port')subject='Condiciones y acceso al puerto';
    const preview=order?'Desde '+ramp+' · '+order.split('').join(' → '):subject;
    return {place:name,badge,fish,date,order,subject,detail,title:name+' · '+label+' | SkipperCast',
      description:summary(label,preview,detail)};
  }
  const badge=mark?'SPOT '+mark:order?'BOAT PLAN':view==='port'?'PORT GUIDE':view==='map'?'COAST MAP':mode.toUpperCase();
  const label=mark?'Spot '+mark:order?'Boat plan':view==='port'?'Port highlights':view==='map'?'Coast map':mode+' trip';
  let subject=base?'Seafloor and survey detail':mode+' fishing outlook';
  let detail=bar?'Check the harbor bar before crossing.':'Compare windows and check current conditions.';
  if(order){
    subject=ramp;detail=speed+' kt · Round trip · Not for navigation';
  }else if(fleet){
    subject='≈'+String(fleet[3]).replace(/\B(?=(\d{3})+(?!\d))/g,',')+' fish kept on charters in '+fleet[2];
    detail='CDFW · '+fleet[1]+' area fleet';
  }else if(view==='map'){
    if(mark)subject=guide || 'Spot '+mark+' · '+fish;
    else if(!base)subject=mode+' · '+fish;
    detail=mode==='Shore'?'Check local access, surf and current restrictions.':
      'Review the map and current restrictions. Not for navigation.';
  }else if(view==='port')subject='Port conditions and access';
  const title=name+' · '+label+' | SkipperCast';
  const preview=order?'From '+ramp+' · '+order.split('').join(' → '):subject;
  const description=summary(label,preview,detail);
  return {place:name,badge,fish,date,order,subject,detail,title,description};
}

// The alert names a picture may print, most serious first: the order of packages/coast/src/alert-order.ts.
const serious=['Tsunami Warning','Hurricane Force Wind Warning','Special Marine Warning','Storm Warning','Tsunami Advisory',
  'Tsunami Watch','Gale Warning','Hazardous Seas Warning','Coastal Flood Warning','High Surf Warning',
  'Small Craft Advisory','Coastal Flood Advisory','High Surf Advisory','Hurricane Force Wind Watch','Storm Watch','Gale Watch',
  'Hazardous Seas Watch','High Wind Watch','Coastal Flood Watch','High Surf Watch','Beach Hazards Statement','Marine Weather Statement'];
// Another name is shown only as "Marine alert" or "Coastal alert". It may be the worst one, so only a Tsunami Warning leads it.
const rank=name=>name==='Tsunami Warning'?-2:serious.indexOf(name);

// Break an alert list between names. Type is 32 px and a full line may shrink to 30 px, never less.
// A longer list fills up to three lines from the last, which shares its row with skippercast.com.
const fits=(s,px)=>Array.from(s,c=>metrics[32][c][5]).reduce((a,b)=>a+b,0)*30/32<=px;
function wrap(parts){
  const line=parts.join(' · '),lines=[];
  if(fits(line,745))return line;
  for(let i=parts.length;i--;){
    // The last line never takes the whole list: the lead then has a line of its own.
    const longer=parts[i]+' · '+lines[0],room=lines.length>1?1090:i?780:0;
    if(lines.length && fits(longer,room))lines[0]=longer;
    else lines.unshift(parts[i]);
  }
  return lines.length<4 && lines.join('\n');
}

const recent=(at,now,h)=>Number.isFinite(at) && at<=now && now-at<=h*hour;
const number=(n,max)=>Number.isFinite(n) && n>=0 && n<=max;

// A regional notice can apply now without being a warning for the selected
// hours or fishing style. Only use the same read-only snapshot as the trip.
function alsoNow({area,mode,at,es},pack,now,note){
  const coast=landZones.get(area.region)||[], names=new Set();
  // The same warning can end before departure in just one of two zones.
  // Skip names already printed for the trip, including on a wrapped line.
  const shown=new Set(note.split(/ · |\n/));
  let recheck=false;
  for(const z of [...pack.zones||[],...pack.shore||[]]){
    const land=coast.includes(z.zone);
    if(!land && !area.zones.includes(z.zone))continue;
    const selected=land?mode==='Shore'||mode==='Spearfishing':mode!=='Shore';
    for(const e of z.events||[]){
      if(!Number.isFinite(e.from)||!Number.isFinite(e.until)||e.from>now||e.until<=now||selected && e.until>at)continue;
      if(!recent(z.checked,now,1/6)||z.checked>pack.saved||!Number.isFinite(e.expires)||e.expires<=now){recheck=true;continue;}
      const known=serious.includes(e.name) && (land || !/^(Coastal Flood|High Surf|High Wind|Beach Hazards) /.test(e.name));
      const name=known && (!es||Object.hasOwn(spanish,e.name))?e.name:land?'Coastal alert':'Marine alert';
      if(!shown.has(localName(es,name)))names.add(name);
    }
  }
  if(!names.size && !recheck)return;
  const stamp=new Intl.DateTimeFormat(es?'es-US':'en-US',{timeZone:'America/Los_Angeles',
    month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(now*1000).replace(/\s+/g,' ');
  const heading=(es?'Ahora · ':'Now · ')+stamp+' PT';
  const list=[...names].sort((a,b)=>rank(a)-rank(b)).map(n=>localName(es,n));
  // Use the existing footer layout below the trip. Keep the most serious
  // names, flag stale checks, and say when the full list is longer.
  for(let n=list.length;n>=0;n--){
    const parts=[heading,...list.slice(0,n)];
    if(n<list.length)parts.push(es?'Más alertas':'More alerts');
    if(recheck)parts.push(es?'Revisa las alertas':'Recheck alerts');
    const text=wrap(parts);
    if(text)return text.split('\n');
  }
}

export function outlook(input,pack,now,verified=pack){
  const result=tripOutlook(input,pack,now,verified);
  if(input.view==='trip' && now<=input.at && verified?.id===input.area.region &&
     Number.isFinite(verified.saved) && verified.saved<=now){
    const current=alsoNow(input,verified,now,result.note);
    if(current)result.current=current;
  }
  return result;
}

// Use the selected public reference only. Never rate or clear the route.
// Shore inputs exclude offshore seas and marine advisories. Shore and
// spearfishing trips read the coastal land zones.
function tripOutlook(input,pack,now,verified){
  const {area,place,mode,at,duration,es}=input;
  const shore=mode==='Shore',end=at+duration*hour;
  // A Boat warning can begin at the return instant without adding a weather
  // sample. Only the ordered plan reads the return-hour weather as before.
  const samples=t=>input.order?t<=end:t<end;
  const unknown={note:es?(shore?'Revisa el viento, el oleaje y el acceso local':'Revisa el tiempo y las alertas marinas'):shore?'Check wind, surf and local access':'Check weather and marine alerts'};
  if(now>=end)return {note:es?'Salida pasada · Elige otra hora':'Past departure · Choose a new time',alert:true};
  if(now>at)return {note:es?'Ya empezó · Revisa las condiciones actuales':'Already started · Check the latest conditions',alert:true};
  const valid=p=>p?.id===area.region && Number.isFinite(p.saved) && p.saved<=now;
  const alerts=[];
  let expired=false;
  const land=shore || mode==='Spearfishing'?landZones.get(area.region)||[]:[];
  const codes=[...shore?[]:area.zones,...land];
  // Boat previews can add a verified surf warning without requiring a land-zone check.
  const boatLand=mode==='Boat' && input.view==='trip'?landZones.get(area.region)||[]:[];
  const fresh=z=>recent(z.checked,now,6) && z.checked<=verified.saved;
  if(valid(verified))for(const z of [...verified.zones||[],...verified.shore||[]]){
    const surfOnly=boatLand.includes(z.zone);
    if(!surfOnly && !codes.includes(z.zone))continue;
    for(const e of z.events||[]){
      if(surfOnly && e.name!=='High Surf Warning')continue;
      const startsInTime=e.from<end || mode==='Boat' && e.from===end;
      if(!(Number.isFinite(e.from) && Number.isFinite(e.until) && startsInTime && e.until>at && e.from<e.until))continue;
      const live=fresh(z) && Number.isFinite(e.expires) && e.expires>now;
      if(!live){if(!surfOnly)expired=true;continue;}
      // Coastal names belong to trips that read land zones. In Spanish, a name missing from the table above stays general.
      const named=serious.includes(e.name) && (surfOnly || land.length || !/^(Coastal Flood|High Surf|High Wind|Beach Hazards) /.test(e.name)) && (!es || Object.hasOwn(spanish,e.name));
      alerts.push({from:e.from,name:named?e.name:land.includes(z.zone)?'Coastal alert':'Marine alert'});
    }
  }
  if(alerts.length){
    const names=[...new Set(alerts.sort((a,b)=>rank(a.name)-rank(b.name) || a.from-b.from).map(e=>e.name))];
    // On a Boat trip a zone without a current check can hold another alert, however many names are listed.
    const rows=[...verified.zones||[],...verified.shore||[]];
    const partial=mode==='Boat' && codes.some(code=>!rows.some(z=>z.zone===code && fresh(z) && Array.isArray(z.events)));
    const recheck=expired || partial && names.length>1;
    // Like the Trip, list a name in effect earlier and the same name starting at return in another zone separately.
    const labels=[...new Set(alerts.map(e=>localName(es,e.name)+(e.from===end?(es?' al regreso':' at return'):'')))];
    if(es){
      // The return warning and the preceding advisory can need separate rows.
      if(alerts.some(e=>e.from===end)){
        const cue=recheck?['Revisa las alertas']:names.length===1?['Vuelve a revisar antes de salir']:[];
        const note=wrap([...labels,...cue]);
        if(note)return {alert:true,note};
      }
      const note=names.map(name=>localName(true,name)).join(' · ')+
        (recheck?' · Revisa las alertas':names.length===1?' · Vuelve a revisar antes de salir':'');
      return {alert:true,note:note.length>85?shore?'Varias alertas costeras · Revisa todas las horas':'Varias alertas marinas · Revisa todas las horas':note};
    }
    // No room for every name: keep the most serious and say there are more. The trip lists them all.
    // An expired bulletin or an incomplete check always leaves a recheck cue. It gets shorter before a name gives way, but never goes.
    const cues=recheck?[['Recheck alerts'],['Recheck']]:[names.length===1?['Recheck before leaving']:[]];
    for(let n=labels.length;n;n--){
      const more=n<labels.length?['More alerts']:[];
      for(const cue of cues){
        const note=wrap([...labels.slice(0,n),...more,...cue]);
        if(note)return {alert:true,note};
      }
    }
  }
  if(expired)return {alert:true,note:es?shore?'Vuelve a revisar la última alerta costera':'Vuelve a revisar la última alerta marina':
    shore?'Recheck the last coastal alert':'Recheck the last marine alert'};
  if(!valid(pack) || !recent(pack.saved,now,18))return unknown;
  const p=pack.points?.[place.point];
  const near=mode==='Spearfishing' || shore;
  if(!p || !recent(p.windAt,now,18) || p.windAt>pack.saved ||
    !near && (!recent(p.seaAt,now,18) || p.seaAt>pack.saved))return unknown;
  let wind=0,sea=0;
  for(let t=at;samples(t);t+=hour){
    const coast=near && p.coast?.filter(r=>r[0]===t);
    const found=coast?.length?coast:p.hours?.filter(r=>r[0]===t);
    // Coast rows are already aligned. In a point file the gust is dated
    // at the end of the hour. A planned return keeps its arriving gust.
    const gust=t===end?p.hours?.filter(r=>r[0]===end):coast?.length?found:p.hours?.filter(r=>r[0]===t+hour);
    if(found?.length!==1 || !number(found[0][1],250) || gust?.length!==1 || !number(gust[0][2],250) ||
      !near && !number(found[0][4],160))return unknown;
    wind=Math.max(wind,found[0][1]);
    if(!near)sea=Math.max(sea,found[0][4]);
  }
  if(es)return {note:'Viento de hasta '+Math.ceil(wind)+' kt · '+(near?(shore?'Revisa el oleaje':'Revisa la entrada y la visibilidad'):
    'Olas de hasta '+(Math.ceil(sea*10)/10)+' ft · Revisa las alertas')};
  return {note:'Wind to '+Math.ceil(wind)+' kt · '+(near?(shore?'Check surf':'Check entry and visibility'):
    'Seas to '+(Math.ceil(sea*10)/10)+' ft · Check alerts')};
}
