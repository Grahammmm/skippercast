// Both private editions keep the conversation in this page's memory.
import {html,icon,nice,fishName} from '../../public/ui.js';
import {clock,dateKey,hourLabel,shortDay,outlook} from '../../public/day.js';
import {reply} from './questions.js';
import {conversation,resolveOption,noGo} from './model.mjs';
import {chatGuard,cleanQuestion} from './guard.js';
import {coastGuard} from '../../worker/chat-policy.mjs';

const quick=(key,title)=>html`<button type="button" data-buddy="${key}">${title}</button>`;
const start='Want me to plan your fishing day? I can also check your selected time, the tide or the bottom.';
// In English and in Spanish. A typed question is for the AI.
const typed=['I can’t answer typed questions without AI. Use This trip for the forecast or Tide times below. Check the fishing rules with CDFW.',
  'No puedo responder preguntas escritas sin la IA. Usa los botones This trip para el pronóstico o Tide times para las mareas. Consulta las reglas de pesca con CDFW.'];
const sources=html`<div class="buddy-references"><a target="_blank" rel="noreferrer" href="https://www.weather.gov/marine/forecast">NWS marine forecast</a>
  <a target="_blank" rel="noreferrer" href="https://wildlife.ca.gov/Fishing/Ocean/Regulations/Sport-Fishing">CDFW ocean rules</a></div>`;
// For a message that lost its AI answer to the call for help.
const calm=['If everyone is fine, ask again in a few words, like “wind tomorrow morning”. I can’t tell you whether to go.',
  'Si todos están bien, pregunta otra vez en pocas palabras, por ejemplo “viento mañana”. No puedo decirte si salir.'];
const emergency=/\b(emergency|overboard|distress|sinking|rescue|mayday|call for help|call the coast guard)\b/i;

const call911=html`<a href="tel:911">911</a>`;
const callCoastGuard=html`<a href="${'tel:+1'+coastGuard.replace(/\D/g,'')}">${coastGuard}</a>`;
const emergencyCopy=[
  html`Emergency: call ${call911}. On the water: VHF channel 16. Coast Guard, 24 hours: ${callCoastGuard}.`,
  html`Emergencia: llama al ${call911}. En el mar: canal 16 de VHF. Guardia Costera, 24 horas: ${callCoastGuard}.`
];

// Use the normal map editor. It decides whether a shortlist and reserve
// are possible. A different navigation cancels the handoff.
function build(api,choices,destination,coast){
  if(destination==='coast'){
    const {spot,mode,setup}=coast.trip;
    const fields=['#coast',spot.id,mode,choices.day,choices.slot,choices.target];
    if(setup && mode==='Kayak')fields.push(setup);
    location.hash=fields.join(':');
    return;
  }
  const {root,state:c,handle}=api;
  handle('view:trip');
  handle('day:'+choices.day);
  handle('slot:'+choices.slot);
  handle('setTarget:'+choices.target);
  if(destination==='port')return handle('view:port');
  let timer;
  const clear=()=>{
    end.disconnect();clearTimeout(timer);
    document.removeEventListener('pointerdown',clear,true);
    document.removeEventListener('keydown',clear,true);
    window.removeEventListener('popstate',clear);
  };
  const place=c.place.id;
  const end=new MutationObserver(()=>{
    if(c.place?.id!==place || c.view!=='map' || c.slot!==choices.slot ||
      c.day!==choices.day || c.target!==choices.target)return clear();
    if(destination==='spots'){
      if(!c.pick || !root.querySelector('#chart[data-tiles]'))return;
      clear();return handle('pin:list');
    }
    const fields=document.querySelector('#sheet[open] .boat-editor');
    if(!fields)return;
    clear();
    for(const key of ['launch','back','speed']){
      const input=fields.querySelector('[name='+key+']');
      if(!input || ![...input.options].some(opt=>opt.value===String(choices[key])))return;
    }
    for(const key of ['launch','back','speed'])fields.querySelector('[name='+key+']').value=choices[key];
    fields.querySelector('[name=speed]').dispatchEvent(new Event('change',{bubbles:true}));
    fields.querySelector('[data-trace]')?.click();
  });
  end.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['data-tiles','open']});
  timer=setTimeout(clear,12000);
  document.addEventListener('pointerdown',clear,true);
  document.addEventListener('keydown',clear,true);
  window.addEventListener('popstate',clear);
  handle(destination==='plan'?'dayPlan':'view:map');
}

function recap(c,r){
  const score=Number.isFinite(r.fishing?.score)?'Fishing '+r.fishing.score+'/10':'Fishing score unavailable';
  const comfort=r.comfortScore??r.estimate?.score;
  const rating=Number.isFinite(comfort)?(r.comfortScore==null?'Estimated comfort ':'Comfort ')+comfort+'/10':'Comfort unavailable';
  const warning=r.warnings?.length?[...new Set(r.warnings.map(w=>w.name))].join(' · ')+'. ':!r.checked?'Check marine alerts. ':'';
  if(r.chatHidden)return [shortDay(r.start)+' · '+hourLabel(r.slot)+' PT',
    'Check the planner for current scores.',warning+r.reason].join('\n');
  return [shortDay(r.start)+' · '+hourLabel(r.slot)+' PT',score+' · '+rating,warning+r.reason].join('\n');
}

export function startBuddy(api){
  const {root,handle}=api;
  let c=api.state;
  function current(){
    if(c?.coastalPlan)c=api.coastContext(c.coastalPlan);
    else if(c)api.current();
  }
  const read=choices=>c.coastalPlan?api.coastContext(c.coastalPlan,choices).r:outlook({...c,...choices});
  let open=false,draft=null,thread=[],key='',entry='',screen,tab,aiMode='off',image,talk=[];
  let spanishContact=false;
  const contactInSpanish=()=>spanishContact ||
    [navigator.language,document.documentElement.lang].some(lang=>/^es(?:-|$)/i.test(lang));
  function syncContact(){
    const contact=screen.querySelector('.buddy-emergency'),es=contactInSpanish(),lang=es?'es':'en';
    if(contact.lang===lang)return;
    contact.lang=lang;
    contact.innerHTML=String(emergencyCopy[Number(es)]);
  }
  const viewport=window.visualViewport;
  function sizeRoom(){
    if(open)screen.style.setProperty('--buddy-viewport',viewport?.scale===1?viewport.height+'px':'');
  }
  viewport?.addEventListener('resize',sizeRoom);
  const guard=api.guard??chatGuard();
  let present=false,seen=false,serial=0,pending=false,offered,waiting;
  // Ends a wait for the server. A photo stays attached, also one that the
  // browser is still preparing. Only `giveUp` drops it.
  // `photos` goes up with every choice and whenever a photo is given up. Only
  // the newest choice may still be attached when the browser has prepared it.
  let photos=0;
  const halt=()=>{serial++;pending=false;screen?.removeAttribute('aria-busy');};
  const giveUp=()=>{photos++;image=undefined;};
  const cancel=()=>{halt();giveUp();};
  const add=(who,text,answer)=>{thread=[...thread.slice(-15),{who,text,answer}];};
  const say=text=>add('reply',noGo(text));
  // The call for help without an answer below it.
  const warn=({question,line})=>{if(question)add('me',question);say(line+(aiMode==='on'?'\n'+calm[Number(!!api.spanish?.(question))]:''));};
  // Names on this page are ordinary words here: ports, beaches and fish.
  const names=()=>[...c.places.ports,...c.places.areas,c.place,...c.coastalPlan?[c.coastalPlan.trip.spot]:[]].map(p=>p.name)
    .concat(c.guide.species.map(s=>s.name));
  const reset=()=>{cancel();thread=[];talk=[];draft=null;entry='';aiMode='off';spanishContact=false;say(start);};
  const close=()=>{
    cancel();
    open=false;
    screen?.remove();
    screen?.replaceChildren();
    root.removeAttribute('data-buddy-open');
    root.querySelector('.shell')?.removeAttribute('data-buddy-open');
    for(const b of root.querySelectorAll('.tabs [data-do]'))b.setAttribute('aria-current',b.dataset.do==='view:'+c.view?'page':'false');
    tab?.setAttribute('aria-current','false');
    root.querySelector('.buddy-nav [data-back]')?.setAttribute('aria-current','page');
  };
  function disable(){
    const watching=open;
    close();reset();tab?.remove();present=false;
    root.querySelector('.buddy-nav')?.remove();
    if(watching)root.querySelector('.tabs [aria-current="page"]')?.focus({preventScroll:true});
  }
  async function run(action){
    if(pending)return false;
    const turn=++serial,room=screen;
    pending=true;
    room.setAttribute('aria-busy','true');
    const outcome=await action();
    // A closed AI endpoint can mean either a return to rules or a full
    // shutdown. Keep the old input inactive until we know which one.
    if(outcome?.stopped && turn===serial)await refresh();
    if(turn!==serial)return false;
    room.removeAttribute('aria-busy');
    pending=false;
    if(outcome===false){disable();return false;}
    if(!open || room!==screen || !room.isConnected)return false;
    return outcome;
  }
  async function ready(lead=''){
    const outcome=await run(()=>guard.action());
    if(!outcome)return false;
    if(outcome!==true){
      if(thread.at(-1)?.text!==lead+outcome)say(lead+outcome);
      panel();return false;
    }
    return true;
  }
  function draw(content){
    screen.innerHTML=String(html`<p class="buddy-emergency"></p>${content}`);
    syncContact();
  }
  function panel(focus=false){
    current();
    if(!c){
      draw(html`<div class="buddy-title"><h1>Fishing Friend</h1></div>
        <div class="buddy-log"><p class="bubble">Choose a place and fishing style first. I’ll use the forecast for that trip.</p>
        <div class="buddy-actions">${quick('places','Choose a place')}</div></div>`);
      screen.onclick=e=>{if(e.target.closest('[data-buddy=places]'))close();};
      return;
    }
    const ask=draft && conversation(c,draft);
    offered=api.ai?.ready();
    const ai=!ask && aiMode==='on';
    // `talk` holds what was asked and answered with AI on, and nothing else. It
    // goes along with the next question, so leaving AI forgets it.
    if(!ai){giveUp();talk=[];}
    const notice=!ask && aiMode==='notice';
    const maximum=ai?500:240;
    const controls=ask?.options?.map((o,i)=>quick('pick:'+i,o.label));
    const description=ask?.destination==='coast'?'Review '+c.mode.toLowerCase()+' plan':
      ask?.destination==='plan'?'Draw my route':ask?.destination==='port'?'Compare boats':'Find a spot';
    const next=ask?.destination && read(draft);
    draw(html`
      <header class="buddy-title">
        <span>${icon('chat',24)}</span>
        <div><h1>Fishing Friend</h1><small>${ai?'AI answers · Anthropic':api.guard?'Plan a California fishing trip':'Free private preview · SMS off'}</small></div>
        ${quick('reset','Clear')}
      </header>
      <button class="buddy-context" data-buddy="trip">${c.mode} · ${fishName(c.r.card)} · ${shortDay(c.r.start)}, ${hourLabel(c.slot)} PT ${icon('next',15)}</button>
      <div class="buddy-log" role="log" aria-label="Conversation">
        ${thread.length===1 && !ask && html`<img class="buddy-coast" src="${new URL('./art/coasts/small/'+(c.coastalPlan?c.area.id:c.place.id)+'.webp',import.meta.url).pathname}" width="616" height="160" alt="">`}
        ${thread.map(m=>m.answer?.kind==='typed'?html`<article class="buddy-answer"><p class="bubble">${m.text}</p>${sources}</article>`:m.answer?api.ai.render(m.answer):html`<p class="bubble ${m.who}">${m.text}</p>`)}
        ${ask && html`<p class="bubble">${ask.text}</p>`}
        ${next && html`<p class="bubble forecast">${recap(c,next)}</p>`}
        ${notice?api.ai.notice():html`<div class="buddy-actions">
          ${ask?html`${controls}${ask.destination && quick('make',description)}${quick('restart','Start over')}`:
            html`${quick('plan','Plan my day')}${quick('rate','This trip')}${quick('tide','Tide times')}${c.mode!=='Kayak' && quick('reef','Habitat')}${!api.guard && quick('sms','Texting')}
              ${ai?html`${!image && quick('photo','Add fish photo')}${quick('local','Turn AI off')}`:api.ai?.ready() && quick('ai','Ask with AI')}`}
        </div>`}
      </div>
      <form class="buddy-input">
        ${ai && html`<input type="file" aria-label="Choose one fish photo" accept="image/jpeg,image/png,image/webp" hidden>`}
        ${image && html`<section class="buddy-preview">
          <img alt="Photo ready for identification" src="data:image/jpeg;base64,${image.jpeg}">
          <span>Location metadata removed. Keep people and private details out of the picture.</span>
          ${quick('remove','Remove')}</section>`}
        <div><input type="text" aria-label="Ask Fishing Friend" maxlength="${maximum}" autocomplete="off"
          placeholder="${image?'Optional fish question':ai?'Ask AI about this trip':ask?.options?'Type or choose a reply':'Use the buttons above'}" value="${entry}">
          <button type="submit" aria-label="${image?'Identify fish':'Ask'}">${image?'Identify fish':icon('next',22)}</button></div>
        <small>${ai?'Your question goes to Anthropic. AI can be wrong. No safety or navigation advice.':
          'AI off · No messages saved or sent · No safety or navigation advice'} ·
          ${api.guard && !ai?'A device cookie limits spam · ':''}
          <a href="https://skippercast.com/privacy" target="_blank" rel="noreferrer">Privacy</a></small>
      </form>`);
    const input=screen.querySelector('input[type=text]');
    const file=screen.querySelector('input[type=file]');
    if(file)file.onchange=async()=>{
      const selected=file.files[0];
      file.value='';
      if(!selected || pending)return;
      giveUp();
      const turn=photos,last=thread.at(-1);let chosen;
      const finished=await run(async()=>({chosen:chosen=await api.ai.prepare(selected)}));
      // An emergency or a redraw doesn't stop the browser. Its photo still
      // counts, unless the visitor chose another one or gave it up.
      if(!finished && (turn!==photos || aiMode!=='on'))return;
      image=chosen;
      // Not below a call for help that came meanwhile.
      if(!image && thread.at(-1)===last)say('Try a clear JPEG, PNG or WebP under 12 MB. Nothing was sent.');
      if(open && !pending)panel();
    };
    const terms=screen.querySelector('[name=terms]');
    if(terms)terms.onchange=()=>{screen.querySelector('[data-buddy=agree]').disabled=!terms.checked;};
    input.disabled=notice;
    input.required=!image;
    screen.querySelector('[type=submit]').disabled=notice;
    input.oninput=()=>{entry=input.value;};
    screen.querySelector('form').onsubmit=async e=>{
      e.preventDefault();e.stopPropagation();
      if(notice)return;
      const submitted=input.value;
      if(submitted.trim()){
        spanishContact=!!api.spanish?.(submitted);
        syncContact();
      }
      const question=image && !submitted.trim()?contactInSpanish()?'¿Qué pez es este?':'What fish is this?':cleanQuestion(submitted,maximum);
      const urgent=api.urgent?.(submitted,names()) || api.urgent?.(question,names());
      if(urgent || !api.urgent && (emergency.test(submitted) || emergency.test(question))){
        halt();entry='';draft=null;say(urgent || 'I can’t call for help. Contact local emergency services or the Coast Guard immediately. Call 911 or use VHF channel 16 on the water.');
        panel();return;
      }
      // A message Chat doesn't clearly understand gets the call for help
      // above any answer, a limit or a failed connection.
      const picked=resolveOption(ask,question);
      // A photo sent without words has nothing to weigh.
      const line=picked || !submitted.trim()?null:api.danger?.(submitted,names());
      // One message at a time, and the next stays in the box. But a message
      // that may mean danger never waits behind an earlier question. It gets
      // the line at once, and a photo stays attached for another try.
      if(pending){
        if(!line || waiting?.submitted===submitted)return;
        halt();
        entry='';draft=null;warn({question,line});
        panel(true);return;
      }
      waiting=picked?undefined:{submitted,question,line};
      const lead=line?line+'\n':'';
      // Somebody in trouble must not be asked "Which day?" below the call.
      if(lead)draft=null;
      const alarm=!!lead && api.alarming(submitted),es=Number(!!api.spanish?.(submitted));
      // Removing a tag or pasted comment can silently change the question.
      // Ask for a plain version before sending anything to AI.
      if(!question || ai && submitted.normalize('NFKC').includes('<')){
        entry='';say(lead+'Use plain text up to '+maximum+' characters. Leave out links and HTML.');panel(true);return;
      }
      if(/^(clear|forget|stop)$/i.test(question)){reset();panel();return;}
      if(ai){
        const attached=image;
        const result=await run(()=>api.ai.ask(c,question,attached,talk));
        if(!result)return;
        if(image===attached)image=undefined;
        if(input.value===submitted)entry='';
        if(result.answer){
          const answer={...result.answer,text:lead+result.answer.text};
          add('me',question);add('reply',answer.text,answer);
          if(answer.kind==='ai')talk=[...talk,{role:'user',text:question},{role:'assistant',text:result.answer.text}].slice(-6);
        }else{
          aiMode='off';say(lead+result.note);
        }
        if(open && screen.isConnected)panel();
        return;
      }
      if(!await ready(lead))return;
      if(input.value===submitted)entry='';
      if(picked)return choose(ask,picked);
      add('me',question);
      if(ask && draft)say('Please choose one of the replies below. I haven’t changed your trip.');
      // Somebody in trouble needs the call and nothing below it.
      else if(alarm)say(line);
      else{const text=lead+typed[es];add('reply',text,{kind:'typed',text});}
      panel(true);
    };
    screen.onclick=async e=>{
      const action=e.target.closest('[data-buddy]')?.dataset.buddy;
      if(!action)return;
      if(action==='trip'){close();if(!c.coastalPlan)handle('view:trip');return;}
      if(action==='reset' || action==='restart'){reset();panel();return;}
      if(pending)return;
      waiting=undefined;
      if(action==='photo' && file && !pending){
        const wait=api.ai.photoWait();
        if(wait){say(wait);panel();return;}
        file.click();return;
      }
      if(action==='remove' && !pending){image=undefined;panel();return;}
      if(!pending && !ask && api.ai && ['ai','agree','local'].includes(action)){
        if(action==='local')aiMode='off';
        else if(action==='ai' && api.ai.ready())aiMode=api.ai.agreed()?'on':'notice';
        else if(action==='agree' && notice && api.ai.ready() && terms.checked){
          const result=await run(()=>api.ai.agree());
          if(!result)return;
          aiMode=result.on?'on':'off';say(result.note);
        }
        else return;
        entry='';panel(aiMode==='on');return;
      }
      if(!await ready())return;
      if(action==='plan')return plan();
      else if(action==='make' && ask?.destination){
        current();
        if(conversation(c,draft).destination!==ask.destination)return panel();
        const choices=draft;add('me',description);say(ask.text);draft=null;close();
        build(api,choices,ask.destination,c.coastalPlan);return;
      }else if(action.startsWith('pick:'))return choose(ask,ask.options[Number(action.split(':')[1])]);
      else if(action==='rate'){add('me','This trip');say(recap(c,c.r));}
      else if(action==='sms'){add('me','Can I text you?');sms();}
      else{const question=action==='tide'?'Tide times':'Habitat';add('me',question);say(facts(question));}
      panel();
    };
    const log=screen.querySelector('[role=log]');
    const top=notice?log.querySelector('.buddy-notice'):
      thread.length>1 && thread.at(-1).who==='reply' && [...log.querySelectorAll('.buddy-answer,.bubble.reply')].at(-1);
    // Start a long answer at its first line, where the call for help, the
    // identification and the confidence are. The AI notice does the same.
    // Scrolling straight to the last action can
    // hide either one on a phone.
    log.scrollTop=top?top.getBoundingClientRect().top-log.getBoundingClientRect().top-8:log.scrollHeight;
    if(focus)input.focus({preventScroll:true});
  }
  // The guest's own reference helper, for the two buttons. No network access.
  function facts(question){
    current();
    try{return c.coastalPlan?reply(question,c):stationed(passed(reply(question,c),question,c));}
    catch{return 'I can’t check that here. Try This trip or open the map.';}
  }
  // Many ports share a tide station of another name.
  function stationed(text){
    const name=c.pack?.tides?.name?.replace(/^NOAA | reference tide predictions$/g,'');
    return name && typeof text==='string' && text.startsWith(name+' · ') && !c.place.name.includes(name.split(',')[0]) && !name.includes(nice(c.place))?'Tides for '+nice(c.place)+' come from the '+name+' station. '+text.slice(name.length+3):text;
  }
  // The helper lists only tides still ahead. Late in the day "no matching
  // high tide" sounds as if there was none.
  function passed(text,question,c){
    const kind=text.match(/^No matching (high|low|tide)/)?.[1];
    if(!kind || c.day!==dateKey(c.now))return text;
    const gone=(read({day:c.day,slot:c.slot}).turns??[]).filter(([t,type])=>t<c.now && (kind==='tide' || type===(kind==='high'?'H':'L')));
    if(!gone.length)return text;
    return c.pack.tides.name.replace(/^NOAA | reference tide predictions$/g,'')+' · '+shortDay(gone[0][0])+' PT · '+gone.map(([t,type,h])=>(type==='H'?'high ':'low ')+h+' ft at '+clock(t)).join(', ')+
      '. '+(gone.length>1?'Each ':'This ')+(kind==='tide'?'':kind+' ')+'tide listed here has passed. Ask about tomorrow for the next one.';
  }
  function sms(){say('Text me here for free. Phone texts aren’t enabled, so I won’t ask for a number or send a message.');}
  function plan(){
    aiMode='off';draft={};add('me','Plan my day');panel();
  }
  function choose(previous,answer){
    current();
    const prompt=conversation(c,draft);
    const valid=prompt.field===previous.field && prompt.options?.some(o=>o.value===answer.value);
    if(valid){
      add('me',answer.label);draft[prompt.field]=answer.value;
    }else say('That choice has changed. Please choose again.');
    panel();
  }
  const mount=()=>{
    if(!present)return;
    const welcome=api.guard && root.querySelector('main.welcome');
    let nav=root.querySelector('nav.tabs');
    if(!nav && welcome){
      nav=document.createElement('nav');
      nav.setAttribute('aria-label','Main');
      nav.className='tabs buddy-nav';
      nav.innerHTML=String(html`<button type="button" data-back aria-current="page">${icon('home',23)}Trip</button>`);
      nav.querySelector('button').onclick=close;
      root.append(nav);
    }
    if(!nav){if(open)close();return;}
    const plan=welcome && root.querySelector('#water-plan')?.chat;
    if(!welcome && (!api.state.place || !api.state.r))return;
    if(tab && nav.contains(tab) && (!welcome || (c?.coastalPlan??null)===(plan??null)))return;
    c=welcome?(plan?api.coastContext(plan):null):api.state;
    const scope=c?[c.coastalPlan?.trip.spot.id,c.place.id,c.mode,c.target,c.day,c.slot].join(':'):'places';
    tab?.remove();screen?.remove();
    // A redraw ends the wait for the server. An ordinary question stays in
    // the box, but nobody in danger may lose the call for help that way.
    const lost=pending && open && waiting?.line?waiting:null;
    const unseen=pending && open && !!image;
    if(pending)halt();
    if(scope!==key){key=scope;reset();}
    if(lost && c){if(entry===lost.submitted)entry='';warn(lost);}
    else if(unseen && image)say('I didn’t finish looking at your photo. It’s still attached, so you can try again.');
    tab=document.createElement('button');
    tab.type='button';tab.innerHTML=String(html`${icon('chat',23)}Chat`);
    tab.setAttribute('aria-current','false');tab.id='buddy-tab';nav.append(tab);
    screen=document.createElement('section');
    screen.className='buddy-room';screen.setAttribute('aria-label','Chat');
    tab.onclick=()=>{
      open=true;
      (nav.closest('.shell')??root).setAttribute('data-buddy-open','');
      window.scrollTo(0,0);
      nav.before(screen);
      sizeRoom();
      for(const b of nav.children)b.setAttribute('aria-current',b===tab?'page':'false');
      panel();
    };
    if(open)tab.onclick();
  };
  root.addEventListener('click',e=>{
    if(open && e.target.closest('.tabs [data-do],.top [data-do]'))close();
  },true);
  window.addEventListener('popstate',close);
  new MutationObserver(mount).observe(root,{childList:true,subtree:!!api.guard});
  let check=0;
  async function refresh(){
    const token=++check;
    const visible=await guard.available();
    if(token!==check || visible===undefined)return;
    if(visible===present){
      if(open && visible && !pending && c && offered!==api.ai?.ready()){
        if(!api.ai.ready()){aiMode='off';entry='';}
        panel();
      }
      return;
    }
    if(!visible)disable();
    else{seen=present=true;mount();}
  }
  window.addEventListener('pageshow',refresh);
  window.addEventListener('focus',refresh);
  // Someone can stay on an open conversation without another tap or focus.
  setInterval(()=>{if((open || api.guard && seen && !present) && !document.hidden)void refresh();},60000);
  if(api.guard){
    // A guest may remain on Trip through a pause, or first arrive while
    // Chat is stopped. Check idle visible pages every five minutes,
    // with no question or action charge. The server refuses at once anyway.
    // The free Cloudflare plan stops the whole site at a daily count.
    // Leave the loopback preview unchanged.
    setInterval(()=>{if(!open && (present || !seen) && !document.hidden)void refresh();},300000);
    document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh();});
  }
  void refresh();
}
