// The operator owns sales and availability. Quotes and chosen access
// questions are deliberately absent from URLs, storage and requests.
const byId=id=>document.getElementById(id);
const all=selector=>[...document.querySelectorAll(selector)];
const announce=message=>{
  byId('status').textContent=message;
  clearTimeout(announce.timer);
  announce.timer=setTimeout(()=>{byId('status').textContent='';},3200);
};

async function copy(text,manual){
  try{
    await navigator.clipboard.writeText(text);
    announce(manual?'Questions copied':'Link copied');
  }catch{
    const box=manual||document.createElement('textarea');
    if(!manual){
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

// Same-port returns keep the visitor's public trip selection through
// the directory and local edits. The boat share is independent of it.
const args=new URLSearchParams(location.hash.slice(1));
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
const from=returnTrip();
let publicLink=location.origin+location.pathname;
byId('share').hidden=false;
byId('share').onclick=async()=>{
  const url=publicLink;
  if(navigator.share){
    try{await navigator.share({title:document.title,url});return;}
    catch(error){if(error.name==='AbortError')return;}
  }
  await copy(url);
};

const money=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'});
const clock=m=>(Math.floor(m/60)%12||12)+(m%60?':'+String(m%60).padStart(2,'0'):'')+(m<720?' am':' pm');
function planner(){
  const party=byId('party'),rod=byId('rod'),tackle=byId('tackle'),price=byId('price'),unit=byId('unit');
  const offers=all('[data-day]');
  const integer=(key,max)=>{
    const text=args.get(key);
    return /^\d{1,2}$/.test(text)&&Number(text)<=max?Number(text):0;
  };
  let choice=integer('day',offers.length-1);
  party.value=String(integer('adults',99)||2);
  if(rod)rod.checked=args.get('rod')==='1';
  if(tackle)tackle.checked=args.get('tackle')==='1';
  const ride=byId('ride');
  if(ride && [...ride.options].some(o=>o.value===args.get('ride')))ride.value=args.get('ride');
  function update(){
    const offer=offers[choice]?.dataset, count=party.valueAsNumber;
    const valid=party.validity.valid && Number.isInteger(count) && count>=1 && count<=99;
    byId('less').disabled=valid && count<=1;
    byId('more').disabled=valid && count>=99;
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
      byId('sample').textContent='Dec '+offer.day+', 2026';
      byId('each').textContent=money.format(Number(offer.cents)/100)+' per adult';
      if(choice)state.set('day',String(choice));
    }
    if(valid && count!==2)state.set('adults',String(count));
    if(rod?.checked)state.set('rod','1');
    if(tackle?.checked)state.set('tackle','1');
    const cost=offer?Number(offer.cents):price.validity.valid && price.valueAsNumber>0 && price.valueAsNumber<=1000000
      ?Math.round(price.valueAsNumber*100):0;
    const subtotal=cost*(unit?.value==='boat'?1:count);
    const extras=count*((rod?.checked?1500:0)+(tackle?.checked?1000:0));
    byId('total').textContent=!valid?'Check adults':cost?money.format((subtotal+extras)/100):'Ask for fare';
    const hash=state.toString();
    publicLink=location.origin+location.pathname+(hash?'#'+hash:'');
    if(from)state.set('from',from);
    const local=state.toString();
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
  update();
}
if(byId('party'))planner();
