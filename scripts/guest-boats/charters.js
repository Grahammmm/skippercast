// General charter pages keep the visitor's own outing in the address and
// share only a plain link to the guide. They name no boat and store nothing.
const share=document.getElementById('share'),status=document.getElementById('status');
const folder=new URL('.',location.href).pathname;
const links=[...document.querySelectorAll('a[href]')].filter(a=>a.origin===location.origin).map(a=>[a,a.getAttribute('href')]);

// Earlier boat links put a party and chosen boats after the outing. No page
// reads them now. Take them out of this entry and leave the rest as written.
const stale=new Set(['adults','rod','rods','tackle','kits','day','ride','limit','resume','kept']);
function tidy(){
  const parts=location.hash.slice(1).split('&');
  const rest=parts.filter(part=>!stale.has(new URLSearchParams(part).keys().next().value));
  if(rest.length<parts.length)
    history.replaceState(history.state,'',location.pathname+location.search+(rest.length?'#'+rest.join('&'):''));
}

// A departure is shared from Trip, never from here. Point there only while the
// one in this address is still to come, at this port and for a fish it has.
// Trip accepts seven days on the California calendar.
const invite=document.getElementById('trip');
const pacific=new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'});
let trip;
function offerTrip(){
  if(!invite)return;
  const [,port,when='',fish]=trip||[],[mode,day,hour]=when.split(':');
  const now=Object.fromEntries(pacific.formatToParts(new Date()).map(p=>[p.type,p.value]));
  const today=Date.parse([now.year,now.month,now.day].join('-'));
  const ahead=Array.from({length:7},(_,i)=>new Date(today+i*864e5).toISOString().slice(0,10)).indexOf(day);
  const open=port===invite.dataset.port && invite.dataset.targets.split(' ').includes(fish) && (ahead>0 || ahead===0 && +hour>+now.hour);
  if(open)document.getElementById('trip-when').textContent=[
    new Date(day).toLocaleDateString('en-US',{timeZone:'UTC',weekday:'short',month:'short',day:'numeric'}),
    (hour%12||12)+(hour<12?' am':' pm')+' PT',mode].join(' · ');
  invite.hidden=!open;
}

// Each link returns to its original address before a new outing applies.
function openLink(){
  tidy();
  const from=new URLSearchParams(location.hash.slice(1)).getAll('from');
  trip=from.length===1 && from[0].match(/^([a-z-]{1,48}):((?:Boat|Shore|Charter|Spearfishing):20\d\d-\d\d-\d\d:(?:7|10|13)):([a-z-]{1,48})$/);
  for(const [a,href] of links){
    a.setAttribute('href',href);
    if(!trip)continue;
    const [,port,when,fish]=trip,url=new URL(a.href);
    if(url.pathname.startsWith(folder)){
      // Another port may not have this fish. Reef fish are everywhere.
      const next=a.dataset.port||port;
      const target=next===port || a.dataset.targets.split(' ').includes(fish)?fish:'reef-fish';
      a.hash='from='+[next,when,target].join(':');
    }else if(url.searchParams.get('place')===port)
      a.hash='seeDay:'+(url.searchParams.get('view')||'trip')+':'+when+':'+fish;
  }
  offerTrip();
}

const announce=message=>{
  status.textContent=message;
  clearTimeout(announce.timer);
  announce.timer=setTimeout(()=>{status.textContent='';},3200);
};
share.onclick=async()=>{
  const url=location.origin+location.pathname;
  if(navigator.share){
    try{await navigator.share({title:document.title,url});return;}
    catch(error){if(error.name==='AbortError')return;}
  }
  try{
    await navigator.clipboard.writeText(url);
    announce('Guide link copied. No trip or date included.');
  }catch{
    document.getElementById('link-copy')?.remove();
    const box=document.createElement('textarea');
    box.id='link-copy';
    box.setAttribute('aria-label','Guide link to copy');
    box.value=url;
    share.after(box);
    box.addEventListener('blur',()=>box.remove(),{once:true});
    box.focus();
    box.select();
    announce('Select Copy to keep this text');
  }
};
openLink();
share.hidden=false;
addEventListener('hashchange',openLink);
// A page left open, or reopened with Back, can outlast its departure.
addEventListener('pageshow',offerTrip);
document.addEventListener('visibilitychange',offerTrip);
setInterval(offerTrip,60000);
