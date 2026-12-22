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

// index.mjs serves the marked block again, in a small script before the
// first link. A tap that beats this module then follows the same rules.
// Use only the address and the link itself here, never the rest of the page.
// links:start
// A local comparison carries the forecast. A boat-only share stays
// separate unless the visitor chooses to include that forecast.
const returnTrip=state=>{
  const from=state.get('from');
  if(state.getAll('from').length===1 &&
     /^[a-z-]{1,48}:(Boat|Shore|Charter|Spearfishing):20\d\d-\d\d-\d\d:(7|10|13):[a-z-]{1,48}$/.test(from))return from;
};
// The whole group can compare boats. Each vessel keeps its own example, ride
// time and trip length. The other boats' choices wait in the address, such
// as kept=patriot.1.75.0 with 0 for none. Never copy raw input.
const linkChoices=state=>{
  const group=new URLSearchParams(),boats=new Map(),vessel=/^[a-z][a-z0-9-]{1,47}$/;
  for(const key of ['adults','rod','rods','tackle','kits']){
    const v=state.get(key);
    if(/^[1-9]\d?$/.test(v))group.set(key,v);
  }
  const keep=(id,day,ride,limit)=>{
    const own=new URLSearchParams();
    if(/^0?[12]$/.test(day))own.set('day',day);
    if(['30','45','60','75','90','120'].includes(ride))own.set('ride',ride);
    if(id==='bent-rod' && ['4','5'].includes(limit))own.set('limit',limit);
    if(vessel.test(id) && own.size)boats.set(id,own);
  };
  // Up to twelve other boats have choices. Ignore the rest of a longer list.
  for(const item of state.getAll('kept').slice(-12))keep(...item.split('.'));
  const page=location.pathname.split('/').at(-1);
  const id=/^(all|near-.+)$/.test(page)?state.get('resume')||'':page;
  boats.delete(id);
  keep(id,state.get('day'),state.get('ride'),state.get('limit'));
  const from=returnTrip(state),[port,...trip]=from?.split(':')||[];
  const own=id=>new URLSearchParams([...group,...boats.get(id)||[]]);
  const pack=(id,resume)=>{
    const next=own(id);
    if(from)next.set('from',from);
    if(resume)next.set('resume',id);
    for(const [other,choice] of boats)if(other!==id)
      next.append('kept',[other,...['day','ride','limit'].map(key=>choice.get(key)||0)].join('.'));
    return next;
  };
  // A boat without its own choices leads back to the last one that has them.
  const last=[...boats.keys()].at(-1)||vessel.test(id) && group.size && id;
  const directory=pack(last,last),returning=last?'!resume='+last+'&'+own(last):'';
  // Point one link at the group. A boat card also returns its choices.
  const follow=a=>{
    const url=new URL(a.href),place=a.dataset.port;
    if(url.origin!==location.origin)return;
    let next=directory,hash;
    if(!url.pathname.startsWith(new URL('.',location.href).pathname)){
      if(url.searchParams.get('view')!=='port')return;
      hash=(url.searchParams.get('place')===port?'seeDay:port:'+trip.join(':'):'boats')+returning;
    }else{
      if(place){
        next=pack(url.pathname.split('/').at(-1));
        if(from && port!==place){
          const [mode,day,time,fish]=trip;
          next.set('from',[place,mode,day,time,a.dataset.targets.split(' ').includes(fish)?fish:'reef-fish'].join(':'));
        }
      }
      hash=next.toString();
    }
    a.setAttribute('href',a.getAttribute('href').split('#')[0]+(hash?'#'+hash:''));
    return place && next;
  };
  return {directory,follow,kept:pack(page).getAll('kept')};
};
// Cover a new tab or a copied address as well as an ordinary visit.
for(const type of ['pointerdown','click','contextmenu'])addEventListener(type,event=>{
  const a=event.target.closest?.('a[href]');
  if(a)linkChoices(new URLSearchParams(location.hash.slice(1))).follow(a);
},true);
// links:end
const forecast=document.querySelector('a[href*="view=port"]');
let args,from,kept;
function readTrip(){
  args=new URLSearchParams(location.hash.slice(1));
  from=returnTrip(args);
  kept=linkChoices(args).kept;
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
// Gear terms belong to one trip on one boat. Without listed terms, say what
// is missing. Never carry them over from the last boat. The count is what the
// party asked for, not what the boat provides.
function gearNote(rods,kits,terms=' · price unknown · excluded · ask if available'){
  const items=[rods && rods+(rods===1?' rod':' rods'),kits && kits+(kits===1?' tackle kit':' tackle kits')].filter(Boolean);
  return items.length?items.join(', ')+terms:'';
}
// The listed trips on a boat. The address holds the position of the chosen one.
const listed=el=>JSON.parse(el.dataset.trips||el.dataset.examples||'[]');
function groupFare(el,group){
  const count=Number(group.get('adults'))||2,[rods,kits]=requested(group,count);
  const {gear}=el.dataset;
  const max=group.get('limit')||el.dataset.max;
  const examples=listed(el);
  const picked=examples[integer('day',2,group)]||examples[0];
  const trip=el.dataset.trips && picked,sample=!trip && picked;
  const cents=sample?.[3]||el.dataset.cents;
  const label=el.previousElementSibling;
  if(trip)label.textContent=trip[0];
  if(sample){
    const price=money.format(cents/100);
    const fare=sample===examples[0]?price.replace(/\.00$/,''):price;
    label.textContent='Dec '+sample[0]+', 2026 · '+sample[2]/60+' hours · '+fare+' per adult';
  }
  const rentals=gear==='1'?rods*1500+kits*1000:0;
  const party=count+(count===1?' adult':' adults');
  const note=count>Number(max)?'Up to '+max+' adults':Number(cents)?
    money.format((count*Number(cents)+rentals)/100)+' for '+party+(rentals?' with gear':''):
    'Ask for a quote for '+party;
  el.textContent=[note,gear==='0' && gearNote(rods,kits,trip?.[1])].filter(Boolean).join(' · ');
  el.hidden=false;
}
function compare(state){
  const {directory,follow}=linkChoices(state);
  for(const a of all('a[href]')){
    const next=follow(a);
    if(next)groupFare(a.querySelector('[data-gear]'),next);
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
  const count=integer('adults',99,state)||2;
  if(count!==2)shown.set('adults',count);
  const [rods,kits]=requested(state,count);
  if(rods)shown.set('rods',rods);
  if(kits)shown.set('kits',kits);
  for(const a of all('a.card[data-place]')){
    const own=new URLSearchParams(a.hash.slice(1)),limit=own.get('limit')||0;
    const day=integer('day',listed(a.querySelector('[data-gear]')).length-1,own);
    if(!a.hidden && (day || limit))shown.append('kept',[a.pathname.split('/').at(-1),day,0,limit].join('.'));
  }
  const area=state.has('area')?[['area',state.get('area')]]:[];
  link.hash=new URLSearchParams([...area,...linkChoices(shown).directory]).toString();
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
  // One boat lists gear by trip instead of dated sailings.
  const trips=all('[data-trip]'),terms=trips.length?listed(byId('trip')):[];
  const program=byId('program'),extra=byId('extras');
  const combined=byId('share-trip'),drop=byId('drop');
  byId('share').append(' boat');
  const ride=byId('ride');
  let sizes,choice,typed;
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
    const offer=offers[choice]?.dataset, plan=terms[choice], count=party.valueAsNumber;
    if(program){
      party.max=program.value;
      byId('group-note').textContent='Estimate limit · '+party.max+' adults. Confirm your group size with the operator.';
    }
    const max=Number(party.max);
    const valid=party.validity.valid && Number.isInteger(count) && count>=1 && count<=max;
    byId('less').disabled=valid && count<=1;
    byId('more').disabled=count>=max;
    if(!valid)byId('edit').open=true;
    for(const list of [offers,trips])list.forEach((item,i)=>item.setAttribute('aria-pressed',String(i===choice)));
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
      byId('sample').textContent='Dec '+offer.day+', 2026';
      byId('each').textContent=money.format(Number(offer.cents)/100)+' per adult';
    }
    if(plan){
      byId('trip').textContent=plan[0];
      byId('terms').textContent=plan[2];
    }
    if(choice)state.set('day',String(choice));
    const group=Number.isInteger(count) && count>0 && count<=99?count:0;
    if(group && count!==2)state.set('adults',String(count));
    const rods=rental(rod,'rods',group,state),kits=rental(tackle,'kits',group,state);
    let unpriced=false;
    if(drop){
      const [askedRods,askedKits]=requested(args,group);
      for(const [flag,key,qty] of [['rod','rods',askedRods],['tackle','kits',askedKits]]){
        if(qty && args.get(flag)==='1')state.set(flag,'1');
        else if(qty)state.set(key,String(qty));
      }
      const note=byId('unpriced');
      note.textContent=gearNote(askedRods,askedKits,plan?.[1]);
      note.hidden=drop.hidden=!note.textContent;
      unpriced=note.textContent.includes('excluded');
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
    // Only boats with listed rental prices can have gear in this sum. Show an
    // operator's quote the way the visitor entered it.
    const each=money.format(total/(100*count))+' each',perAdult=unit?.value==='adult' && count>1;
    split.textContent=split.hidden?'':(offer?'':'You entered ')+
      (perAdult?money.format(cost/100)+' × '+count+' adults':money.format(subtotal/100))+' + '+
      money.format((total-subtotal)/100)+(rod?' in extras':' in other costs')+(offer?' · '+each+' on average':'');
    byId('total').textContent=!valid?(count>max?'Up to '+max+' adults':'Check adults'):
      !extra.validity.valid?'Check extras':cost?money.format(total/100):price?.value?'Check fare':'Ask for fare';
    if(!offer){
      const adults=count+(count===1?' adult':' adults');
      // Say what the largest figure leaves out in its own heading.
      byId('estimate').textContent=!ready?(valid?'Estimate for '+adults:'Estimate your cost'):
        unpriced?'Total before rentals':(count===1?'Total · ':'Group total · ')+adults;
      byId('each').textContent=!ready?'Use an operator quote':unpriced?adults+' · '+each:each+' on average';
      // The menu below can sit behind the booking bar. Keep its answer beside
      // the price.
      byId('basis').textContent=unit.value==='adult'?'for each adult':'for your group';
    }
    const hash=state.toString();
    publicLink=location.origin+location.pathname+(hash?'#'+hash:'');
    if(from)state.set('from',from);
    const trip=state.toString();
    combined.onclick=()=>share(location.origin+location.pathname+'#'+trip);
    // Only this visit needs the sailings chosen on other boats.
    for(const item of kept)state.append('kept',item);
    compare(state);
    const local=state.toString();
    if(location.hash.slice(1)!==local)history.replaceState(null,'',location.pathname+(local?'#'+local:''));
  }
  offers.forEach((item,i)=>item.onclick=()=>{choice=i;update();});
  // An operator's quote is for one trip. Hold each trip's amounts apart, so
  // a rental cost for the full day cannot join a half day with gear included.
  trips.forEach((item,i)=>item.onclick=()=>{
    const fields=[price,unit,extra];
    typed[choice]=fields.map(el=>el.value);
    choice=i;
    const own=typed[i]||['',unit.options[0].value,''];
    fields.forEach((el,n)=>{el.value=own[n];});
    update();
  });
  for(const [id,delta] of [['less',-1],['more',1]]){
    byId(id).onclick=()=>{
      party.value=String(Math.max(1,Math.min(99,Math.round(party.valueAsNumber||1)+delta)));
      update();
    };
  }
  // A longer summary moves the form down, and Safari only scrolls to the text
  // inside a field. Keep the whole field in use above the booking bar, with
  // room for its focus outline.
  all('.quote input, .quote select, #ride').forEach(el=>{
    el.style.scrollMarginBottom='6px';
    el.onfocus=()=>el.scrollIntoView({block:'nearest'});
    el.oninput=()=>{update();el.onfocus();};
  });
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
    typed=[];
    if(price)price.value='';
    for(const menu of [program,unit,ride]){
      if(menu)menu.value=(menu.querySelector('option[selected]')||menu.options[0]).value;
    }
    byId('edit').open=!offers.length;
    all('#questions input').forEach(item=>item.checked=false);
    byId('questions').onchange();
    combined.hidden=true;
    combined.textContent='Share boat and forecast';
    if(from && new URL(forecast.href).searchParams.get('place')===from.split(':')[0]){
      const [,mode,date,slot]=from.split(':');
      combined.textContent='Share boat and '+mode+' forecast · '+date.slice(5).replace('-','/')+' · '+clock(Number(slot)*60)+' PT';
      combined.hidden=false;
    }
    if(program && ['4','5','6'].includes(args.get('limit')))program.value=args.get('limit');
    sizes={rods:integer('rods',99),kits:integer('kits',99)};
    // Rebuild quantities even if the party size stayed the same.
    byId('rods')?.replaceChildren();
    byId('kits')?.replaceChildren();
    choice=integer('day',(offers.length||trips.length)-1);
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
