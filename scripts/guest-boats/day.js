// The operator owns sales and availability. Quotes and chosen access
// questions are deliberately absent from URLs, storage and requests.
const byId=id=>document.getElementById(id);
const all=selector=>[...document.querySelectorAll(selector)];
// The booking bar can wrap at large text sizes. Reserve its actual height
// for keyboard focus as well as the last link on the page.
const action=document.querySelector('.action');
if(action && typeof ResizeObserver!=='undefined'){
  new ResizeObserver(()=>document.documentElement.style.setProperty(
    '--bar-space',(action.offsetHeight+12)+'px')).observe(action);
}

const announce=message=>{
  byId('status').textContent=message;
  clearTimeout(announce.timer);
  announce.timer=setTimeout(()=>{byId('status').textContent='';},3200);
};

async function copy(text,manual){
  const visit=args;
  try{
    await navigator.clipboard.writeText(text);
    if(visit===args)announce(manual?'Questions copied':'Link copied');
  }catch{
    if(visit!==args)return;
    const box=manual||document.createElement('textarea');
    if(!manual){
      box.id='link-copy';
      box.setAttribute('aria-label','Boat link to copy');
      byId('share').after(box);
      box.addEventListener('blur',()=>box.remove(),{once:true});
    }
    box.hidden=false;
    box.value=text;
    box.focus();
    box.select();
    announce('Select Copy to keep this text');
  }
}

// A local comparison carries the forecast. A boat-only share stays
// separate unless the visitor chooses to include that forecast.
function returnTrip(){
  const from=args.get('from');
  if(args.getAll('from').length!==1 ||
     !/^[a-z-]{1,48}:(Boat|Shore|Charter|Spearfishing):20\d\d-\d\d-\d\d:(7|10|13):[a-z-]{1,48}$/.test(from))return;
  const [port,...choice]=from.split(':');
  const folder=new URL('.',location.href).pathname;
  for(const a of all('a[href]')){
    const url=new URL(a.href);
    if(url.origin!==location.origin)continue;
    if(url.pathname.startsWith(folder))a.hash='from='+from;
    else if(url.searchParams.get('view')==='port' && url.searchParams.get('place')===port)
      a.hash='seeDay:port:'+choice.join(':');
  }
  return from;
}
const forecast=document.querySelector('a[href*="view=port"]');
const landing=forecast?.getAttribute('href');
let args,from,returnTo;
function readTrip(){
  args=new URLSearchParams(location.hash.slice(1));
  if(forecast)forecast.setAttribute('href',landing);
  from=returnTrip();
  returnTo=forecast?.getAttribute('href');
}
const integer=(key,max,state=args)=>{
  const text=state.get(key);
  return /^\d{1,2}$/.test(text)&&Number(text)<=max?Number(text):0;
};
const money=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'});
function requested(state,count){
  const qty=(flag,key)=>state.get(flag)==='1'?count:Math.min(integer(key,99,state),count);
  return [qty('rod','rods'),qty('tackle','kits')];
}
function missing(rods,kits){
  const items=[rods && rods+(rods===1?' rod':' rods'),kits && kits+(kits===1?' tackle kit':' tackle kits')].filter(Boolean);
  return items.length?items.join(', ')+' · price unknown · excluded':'';
}
// The examples are fixed December 2026 dates. Once the day is over in
// California, say so. Links carry an example's position, so keep the order.
const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Los_Angeles',dateStyle:'short'}).format();
const past=day=>'2026-12-'+String(day).padStart(2,'0')<today;
function groupFare(el,group){
  const count=Number(group.get('adults'))||2,[rods,kits]=requested(group,count);
  const {gear}=el.dataset;
  const max=group.get('limit')||el.dataset.max;
  const examples=JSON.parse(el.dataset.examples||'[]');
  const sample=examples[integer('day',2,group)]||examples[0];
  const cents=sample?.[3]||el.dataset.cents;
  const label=el.previousElementSibling;
  if(sample){
    const price=money.format(cents/100);
    const fare=sample===examples[0]?price.replace(/\.00$/,''):price;
    const trip=sample[2]/60+' hours · '+fare+' per adult';
    label.textContent=past(sample[0])?trip+' · Past fare, Dec '+sample[0]+', 2026':'Dec '+sample[0]+', 2026 · '+trip;
  }
  const rentals=gear==='1'?rods*1500+kits*1000:0;
  const party=count+(count===1?' adult':' adults');
  const note=count>Number(max)?'Up to '+max+' adults':Number(cents)?
    money.format((count*Number(cents)+rentals)/100)+' for '+party+(rentals?' with gear':''):
    'Ask for a quote for '+party;
  el.textContent=[note,gear==='0' && missing(rods,kits)].filter(Boolean).join(' · ');
  el.hidden=false;
}
// The whole group can compare boats. Only the original vessel can
// resume its example, ride time and trip length. Never copy raw input.
function compare(state){
  const group=new URLSearchParams();
  for(const key of ['adults','rod','rods','tackle','kits']){
    const v=state.get(key);
    if(/^[1-9]\d?$/.test(v))group.set(key,v);
  }
  const id=byId('party')?location.pathname.split('/').at(-1):state.get('resume');
  const same=new URLSearchParams(group);
  if(integer('day',2,state))same.set('day',state.get('day'));
  if(['30','45','60','75','90','120'].includes(state.get('ride')))same.set('ride',state.get('ride'));
  if(id==='bent-rod' && ['4','5'].includes(state.get('limit')))same.set('limit',state.get('limit'));
  const resume=id && /^[a-z][a-z0-9-]{1,47}$/.test(id) && same.size;
  if(forecast)forecast.setAttribute('href',returnTo+(resume?'!resume='+id+'&'+same:''));
  if(from){
    group.set('from',from);
    same.set('from',from);
  }
  const directory=new URLSearchParams(resume?same:group);
  if(resume)directory.set('resume',id);
  for(const a of all('a[href]')){
    const url=new URL(a.href);
    if(url.origin!==location.origin || !url.pathname.startsWith(new URL('.',location.href).pathname))continue;
    const card=a.querySelector('[data-gear]');
    const match=resume && url.pathname.split('/').at(-1)===id;
    const next=new URLSearchParams(card?(match?same:group):directory);
    if(card){
      groupFare(card,next);
      if(from){
        const [port,mode,day,time,fish]=from.split(':');
        if(port!==a.dataset.port){
          const target=a.dataset.targets.split(' ').includes(fish)?fish:'reef-fish';
          next.set('from',[a.dataset.port,mode,day,time,target].join(':'));
        }
      }
    }
    a.hash=next.toString();
  }
  return directory;
}
let publicLink=location.origin+location.pathname;
const filter=byId('port-filter');
// Share just the comparison on screen. Keep local travel and forecast
// details off the public directory link. Never include an unknown boat.
function directoryLink(state){
  const link=new URL(location.pathname,location.origin);
  const shown=new URLSearchParams();
  if(state.has('area'))shown.set('area',state.get('area'));
  const count=integer('adults',99,state)||2;
  if(count!==2)shown.set('adults',count);
  const [rods,kits]=requested(state,count);
  if(rods)shown.set('rods',rods);
  if(kits)shown.set('kits',kits);
  const id=state.get('resume');
  const card=id && all('a.card[data-place]').find(a=>!a.hidden && new URL(a.href).pathname.split('/').at(-1)===id);
  if(card){
    const day=integer('day',2,state);
    const sample=JSON.parse(card.querySelector('[data-gear]').dataset.examples||'[]')[day];
    const limit=id==='bent-rod' && state.get('limit');
    if(day && sample)shown.set('day',day);
    if(limit)shown.set('limit',limit);
    if(day && sample || limit)shown.set('resume',id);
  }
  link.hash=shown.toString();
  return link.href;
}
function directory(){
  const place=filter?.querySelector('select');
  const update=()=>{
    const state=compare(args);
    if(place){
      all('[data-place]').forEach(a=>a.hidden=!!place.value && a.dataset.place!==place.value);
      if(place.value)state.set('area',place.value);
      history.replaceState(null,'',location.pathname+(state.size?'#'+state:''));
    }
    publicLink=directoryLink(state);
  };
  if(place){
    filter.hidden=false;
    place.value=[...place.options].some(o=>o.value===args.get('area'))?args.get('area'):'';
    place.onchange=update;
  }
  update();
}
async function share(url){
  const visit=args;
  if(navigator.share){
    try{await navigator.share({title:document.title,url});return;}
    catch(error){if(error.name==='AbortError')return;}
  }
  if(visit===args)await copy(url);
}
byId('share').onclick=()=>share(publicLink);

const clock=m=>(Math.floor(m/60)%12||12)+(m%60?':'+String(m%60).padStart(2,'0'):'')+(m<720?' am':' pm');
function planner(){
  const party=byId('party'),rod=byId('rod'),tackle=byId('tackle'),price=byId('price'),unit=byId('unit');
  const offers=all('[data-day]');
  for(const offer of offers)if(past(offer.dataset.day))offer.querySelector('small').textContent+=' · past';
  const program=byId('program'),extra=byId('extras');
  const combined=byId('share-trip'),drop=byId('drop');
  byId('share').append(' boat');
  const ride=byId('ride');
  let sizes,choice;
  if(drop)drop.onclick=()=>{
    for(const key of ['rod','rods','tackle','kits'])args.delete(key);
    update();
  };
  function rental(check,key,count,state){
    if(!check)return 0;
    const item=byId(key);
    item.parentElement.hidden=!check.checked || count<2;
    if(!check.checked || count<1)return 0;
    if(!item.options.length || item.options.length!==count){
      item.replaceChildren(new Option('All '+count,'0'));
      for(let i=1;i<count;i++)item.add(new Option(String(i),String(i)));
      if(sizes[key]>=count)sizes[key]=0;
      item.value=String(sizes[key]);
    }
    sizes[key]=Number(item.value);
    if(sizes[key])state.set(key,String(sizes[key]));
    else state.set(check.id,'1');
    return sizes[key] || count;
  }
  function update(){
    const offer=offers[choice]?.dataset, count=party.valueAsNumber;
    if(program){
      party.max=program.value;
      byId('group-note').textContent='Estimate limit · '+party.max+' adults. Confirm your group size with the operator.';
    }
    const max=Number(party.max);
    const valid=party.validity.valid && Number.isInteger(count) && count>=1 && count<=max;
    byId('less').disabled=valid && count<=1;
    byId('more').disabled=count>=max;
    if(!valid)byId('edit').open=true;
    offers.forEach((item,i)=>item.setAttribute('aria-pressed',String(i===choice)));
    const state=new URLSearchParams();
    if(offer){
      const start=Number(offer.start),duration=Number(offer.duration);
      byId('start').textContent=clock(start);
      byId('end').textContent=clock(start+duration);
      byId('window').textContent=clock(start)+' – '+clock(start+duration)+' PT';
      byId('estimate').textContent=valid?'Estimate for '+count+(count===1?' adult':' adults'):'Estimate';
      if(ride.value!=='0'){
        const left=duration-Number(ride.value)*2;
        byId('remaining').textContent='About '+(left/60)+' hours left after both rides, before moves between spots.';
        state.set('ride',ride.value);
      }else byId('remaining').textContent='Ask the crew for an estimate. Allow extra time for moving between spots.';
      byId('duration').textContent=duration/60+' hours on the water';
      byId('length').textContent=duration/60+' hours';
      byId('sample').textContent='Dec '+offer.day+', 2026'+(past(offer.day)?' (past)':'');
      byId('each').textContent=money.format(Number(offer.cents)/100)+' per adult';
      if(choice)state.set('day',String(choice));
    }
    const group=Number.isInteger(count) && count>0 && count<=99?count:0;
    if(group && count!==2)state.set('adults',String(count));
    const rods=rental(rod,'rods',group,state),kits=rental(tackle,'kits',group,state);
    if(drop){
      const [askedRods,askedKits]=requested(args,group);
      for(const [flag,key,qty] of [['rod','rods',askedRods],['tackle','kits',askedKits]]){
        if(qty && args.get(flag)==='1')state.set(flag,'1');
        else if(qty)state.set(key,String(qty));
      }
      const note=byId('unpriced');
      note.textContent=missing(askedRods,askedKits);
      note.hidden=drop.hidden=!note.textContent;
    }
    if(program && program.value!=='6')state.set('limit',program.value);
    const cost=offer?Number(offer.cents):price.validity.valid && price.valueAsNumber>0 && price.valueAsNumber<=1000000
      ?Math.round(price.valueAsNumber*100):0;
    const subtotal=cost*(unit?.value==='boat'?1:count);
    const total=subtotal+rods*1500+kits*1000+Math.round((extra.valueAsNumber||0)*100);
    const ready=valid && cost && extra.validity.valid;
    byId('share').disabled=combined.disabled=!valid;
    const split=byId('split');
    split.hidden=!ready || total===subtotal;
    split.textContent=split.hidden?'':money.format(subtotal/100)+' + '+money.format((total-subtotal)/100)+
      ' in extras · '+money.format(total/(100*count))+' each on average';
    byId('total').textContent=!valid?(count>max?'Up to '+max+' adults':'Check adults'):
      !extra.validity.valid?'Check extras':cost?money.format(total/100):price?.value?'Check fare':'Ask for fare';
    if(!offer){
      byId('estimate').textContent=valid?'Estimate for '+count+(count===1?' adult':' adults'):'Estimate your cost';
      byId('each').textContent=ready?(split.hidden?money.format(total/(100*count))+' each on average':
        unit.value==='adult'?'Per-person quote':'Group quote'):'Use an operator quote';
    }
    compare(state);
    const hash=state.toString();
    publicLink=location.origin+location.pathname+(hash?'#'+hash:'');
    if(from)state.set('from',from);
    const local=state.toString();
    combined.onclick=()=>share(location.origin+location.pathname+'#'+local);
    if(location.hash.slice(1)!==local)history.replaceState(null,'',location.pathname+(local?'#'+local:''));
  }
  offers.forEach((item,i)=>item.onclick=()=>{choice=i;update();});
  for(const [id,delta] of [['less',-1],['more',1]]){
    byId(id).onclick=()=>{
      party.value=String(Math.max(1,Math.min(99,Math.round(party.valueAsNumber||1)+delta)));
      update();
    };
  }
  all('.quote input, .quote select, #ride').forEach(el=>el.oninput=update);
  const selected=()=>all('#questions input:checked').map(el=>el.parentNode.textContent.trim());
  byId('questions').onchange=()=>{
    byId('manual').hidden=true;
    byId('manual').value='';
    byId('copy').disabled=!selected().length;
  };
  byId('copy').onclick=()=>copy(selected().join('\n'),byId('manual'));

  // A link to another example on this boat keeps the same document.
  // Treat the incoming choices like a fresh visit, including on Back.
  return ()=>{
    extra.value='';
    if(price)price.value='';
    for(const menu of [program,unit,ride]){
      if(menu)menu.value=(menu.querySelector('option[selected]')||menu.options[0]).value;
    }
    byId('edit').open=!offers.length;
    all('#questions input').forEach(item=>item.checked=false);
    byId('questions').onchange();
    combined.hidden=true;
    combined.textContent='Share boat and forecast';
    if(from && document.querySelector('a.row[href*="#seeDay:port:"]')){
      const [,mode,date,slot]=from.split(':');
      combined.textContent='Share boat and '+mode+' forecast · '+date.slice(5).replace('-','/')+' · '+clock(Number(slot)*60)+' PT';
      combined.hidden=false;
    }
    if(program && ['4','5','6'].includes(args.get('limit')))program.value=args.get('limit');
    sizes={rods:integer('rods',99),kits:integer('kits',99)};
    // Rebuild quantities even if the party size stayed the same.
    byId('rods')?.replaceChildren();
    byId('kits')?.replaceChildren();
    choice=integer('day',offers.length-1);
    party.value=String(integer('adults',99)||2);
    if(rod)rod.checked=args.get('rod')==='1' || sizes.rods>0;
    if(tackle)tackle.checked=args.get('tackle')==='1' || sizes.kits>0;
    if(ride && [...ride.options].some(o=>o.value===args.get('ride')))ride.value=args.get('ride');
    update();
  };
}
const show=byId('party')?planner():directory;
function openLink(){
  readTrip();
  byId('status').textContent='';
  // Let a focused copy box remove itself on blur before removing
  // any unfocused fallback left by the previous link.
  byId('link-copy')?.blur();
  byId('link-copy')?.remove();
  show();
}
// Only the browser sees the choices in a shared link. Keep prices,
// controls and times out of the first paint until those choices apply.
openLink();
for(const el of all('[data-pending]'))el.hidden=true;
for(const el of all('[data-ready],#share'))el.hidden=false;
addEventListener('hashchange',openLink);
