// Only reviewed names and public choices are printed. Do not accept a
// rating, warning, catch, person, note or destination from a link.
import {targets,ramps,totals,pacific} from './card-data.mjs';

const hour=3600,months='Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const weekdays='Sun Mon Tue Wed Thu Fri Sat'.split(' ');
const clock=n=>(n%12||12)+(n<12?' am':' pm');
let local;
export function decodeCard(url,directory){
  const p=url.searchParams,key=p.get('card');
  if(!key || key.length>110 || url.search.length>300 || url.search!=='?'+p || p.size!==new Set(p.keys()).size ||
    [...p.keys()].some(k=>!['place','view','layer','plan','card'].includes(k)))return;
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
  const when=weekdays[dt.getUTCDay()]+', '+months[dt.getUTCMonth()]+' '+dt.getUTCDate()+', '+dt.getUTCFullYear();
  let back=slot+3,order,ramp,speed,mark;
  if(p.has('plan')){
    const code=p.get('plan');
    if(!map || base || !bottom || mode!=='Boat' || !/^v1-[1-9]\d{0,3}-(9|1\d)-(8|12|18)-[ABC]{1,3}(-[a-z0-9]{8}){1,3}$/.test(code))return;
    const [,id,hour,kt,letters,...ids]=code.split('-');
    const launch=ramps.find(([port,n])=>port===place.id && n===Number(id));
    if(!launch || Number(hour)<slot+2 || new Set(ids).size!==ids.length ||
      new Set(letters).size!==letters.length || [...letters].some(l=>'ABC'.indexOf(l)>=ids.length))return;
    back=Number(hour);order=letters;ramp=launch[2];speed=Number(kt);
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
  let wall=pacific.findLast(([since])=>since<=day)?.[1];
  if(wall==null){
    local??=new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',hour:'2-digit',hourCycle:'h23'});
    wall=Number(local.format(dt));
  }
  const at=dt.getTime()/1000+(slot-wall)*hour;
  const date=when+' · '+clock(slot)+' – '+clock(back)+' PT';
  const fish=base?'Seafloor':choice[1];
  const name=place.name.split(/ · | \/ /)[0];
  return {place,area,view,mode,target,map,base,fish,name,at,date,back,slot,duration:back-slot,order,ramp,speed,mark};
}

export function details(input){
  const {view,fish,mode,name,date,order,ramp,speed,mark,base,place}=input;
  const fleet=view==='port' && totals.find(([id])=>id===place.id);
  const badge=mark?'SPOT '+mark:order?'BOAT PLAN':view==='port'?'PORT GUIDE':view==='map'?'COAST MAP':mode.toUpperCase();
  const label=mark?'Spot '+mark:order?'Boat plan':view==='port'?'Port highlights':view==='map'?'Coast map':mode+' trip';
  let subject=base?'Seafloor and survey detail':mode+' fishing outlook';
  let detail='Compare windows and check current conditions.';
  if(order){
    subject=ramp;detail=speed+' kt · Round trip · Not for navigation';
  }else if(fleet){
    subject='≈'+String(fleet[3]).replace(/\B(?=(\d{3})+(?!\d))/g,',')+' fish kept on charters in '+fleet[2];
    detail='CDFW · '+fleet[1]+' area fleet';
  }else if(view==='map'){
    if(mark)subject='Spot '+mark+' · '+fish;
    else if(!base)subject=mode+' · '+fish;
    detail=mode==='Shore'?'Check local access, surf and current restrictions.':
      'Review the map and current restrictions. Not for navigation.';
  }else if(view==='port')subject='Port conditions and access';
  const title=name+' · '+label+' | SkipperCast';
  const preview=order?'From '+ramp+' · '+order.split('').join(' → '):subject;
  const description=[date,fish,preview,detail].join(' · ');
  return {place:name,badge,fish,date,order,subject,detail,title,description};
}

const recent=(at,now,h)=>Number.isFinite(at) && at<=now && now-at<=h*hour;
const number=(n,max)=>Number.isFinite(n) && n>=0 && n<=max;

// Use the selected public reference only. Never rate or clear the route.
// Shore inputs deliberately exclude offshore seas and marine advisories.
export function outlook(input,pack,now,verified=pack){
  const {area,place,mode,at,duration}=input;
  const shore=mode==='Shore',end=at+duration*hour;
  // A plan promises to check the return hour too. Standard forecast cards
  // describe just the three hourly intervals starting at the chosen time.
  const included=t=>input.order?t<=end:t<end;
  const unknown={note:shore?'Check wind, surf and local access':'Check weather and marine alerts'};
  if(now>=end)return {note:'Past departure · Choose a new time',alert:true};
  if(now>at)return {note:'Already started · Check the latest conditions',alert:true};
  const valid=p=>p?.id===area.region && Number.isFinite(p.saved) && p.saved<=now;
  const alerts=[];
  let expired=false;
  if(!shore && valid(verified))for(const z of verified.zones||[]){
    if(!area.zones.includes(z.zone))continue;
    for(const e of z.events||[]){
      if(!(Number.isFinite(e.from) && Number.isFinite(e.until) && included(e.from) && e.until>at && e.from<e.until))continue;
      const live=recent(z.checked,now,6) && z.checked<=verified.saved && Number.isFinite(e.expires) && e.expires>now;
      if(!live){expired=true;continue;}
      const name=['Small Craft Advisory','Gale Watch','Gale Warning','Storm Watch','Storm Warning',
        'Hazardous Seas Warning','Hazardous Seas Watch'].includes(e.name)?e.name:'Marine alert';
      alerts.push({from:e.from,name});
    }
  }
  if(alerts.length){
    const names=[...new Set(alerts.sort((a,b)=>a.from-b.from).map(e=>e.name))];
    const note=names.join(' · ')+(expired?' · Recheck alerts':names.length===1?' · Recheck before leaving':'');
    return {alert:true,note:note.length>58?'Multiple marine alerts · Recheck all hours':note};
  }
  if(expired)return {alert:true,note:'Recheck the last marine alert'};
  if(!valid(pack) || !recent(pack.saved,now,18))return unknown;
  const p=pack.points?.[place.point];
  const near=mode==='Spearfishing' || shore;
  if(!p || !recent(p.windAt,now,18) || p.windAt>pack.saved ||
    !near && (!recent(p.seaAt,now,18) || p.seaAt>pack.saved))return unknown;
  let wind=0,sea=0;
  for(let t=at;included(t);t+=hour){
    const coast=near && p.coast?.filter(r=>r[0]===t);
    const found=coast?.length?coast:p.hours?.filter(r=>r[0]===t);
    if(found?.length!==1 || !number(found[0][1],250) || !number(found[0][2],250) ||
      !near && !number(found[0][4],160))return unknown;
    wind=Math.max(wind,found[0][1]);
    if(!near)sea=Math.max(sea,found[0][4]);
  }
  return {note:'Wind to '+Math.ceil(wind)+' kt · '+(near?(shore?'Check surf':'Check entry and visibility'):
    'Seas to '+(Math.ceil(sea*10)/10)+' ft · Check alerts')};
}
