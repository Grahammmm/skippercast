// Both private editions keep the conversation in this page's memory.
import {html,icon,nice,fishName} from '../../public/ui.js';
import {dayStamp,hourLabel,shortDay,slots,windowStart,outlook} from '../../public/day.js';
import {reply,requestedWindow} from './questions.js';
import {conversation,resolveOption,departure,englishDays,askedWindow,otherPlace} from './model.mjs';
import {chatGuard,cleanQuestion,scopeReply} from './guard.js';

const quick=(key,title)=>html`<button type="button" data-buddy="${key}">${title}</button>`;
const start='Want me to plan your fishing day? I can also check your selected time, the tide or the bottom.';
const emergency=/\b(emergency|overboard|distress|sinking|rescue|mayday|call for help|call the coast guard)\b/i;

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
  const warning=r.warnings?.length?r.warnings.map(w=>w.name).join(' · ')+'. ':!r.checked?'Check marine alerts. ':'';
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
  let open=false,draft=null,thread=[],key='',entry='',screen,tab,aiMode='off',image,share;
  const guard=api.guard??chatGuard();
  let present=false,seen=false,serial=0,pending=false,offered;
  const cancel=()=>{serial++;pending=false;image=share=undefined;screen?.removeAttribute('aria-busy');};
  const add=(who,text,answer)=>{thread=[...thread.slice(-15),{who,text,answer}];};
  const say=text=>add('reply',text);
  const reset=()=>{cancel();thread=[];draft=null;entry='';aiMode='off';say(start);};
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
  async function ready(){
    const outcome=await run(()=>guard.action());
    if(!outcome)return false;
    if(outcome!==true){
      if(thread.at(-1)?.text!==outcome)say(outcome);
      panel();return false;
    }
    return true;
  }
  function panel(focus=false){
    current();
    screen.classList.toggle('buddy-confirm',!!share?.editing);
    if(share?.editing){
      screen.innerHTML=String(api.ai.permission(share.jpeg,share.grant));
      const form=screen.querySelector('form');
      form.querySelector('h2').focus({preventScroll:true});
      screen.scrollTop=0;
      screen.onclick=e=>{
        if(!pending && e.target.closest('[data-buddy=no]')){share=undefined;panel();}
      };
      form.onsubmit=async e=>{
        e.preventDefault();e.stopPropagation();
        if(pending)return;
        // Leaving the form can't recall a photo already on its way. Keep
        // its removal number in the conversation for the next visit.
        const sent=api.ai.confirm(form,share);
        const shown=await run(()=>sent),result=await sent;
        if(result.retry)return;
        if(shown)share=undefined;
        say(result.note);
        if(open && screen.isConnected && !pending)panel();
      };
      return;
    }
    if(!c){
      screen.innerHTML=String(html`<div class="buddy-title"><h1>Fishing Friend</h1></div>
        <div class="buddy-log"><p class="bubble">Choose a place and fishing style first. I’ll use the forecast for that trip.</p>
        <div class="buddy-actions">${quick('places','Choose a place')}</div></div>`);
      screen.onclick=e=>{if(e.target.closest('[data-buddy=places]'))close();};
      return;
    }
    const ask=draft && conversation(c,draft);
    offered=api.ai?.ready();
    const ai=!ask && aiMode==='on';
    if(!ai)image=share=undefined;
    const notice=!ask && aiMode==='notice';
    const maximum=ai?500:240;
    const controls=ask?.options?.map((o,i)=>quick('pick:'+i,o.label));
    const description=ask?.destination==='coast'?'Review '+c.mode.toLowerCase()+' plan':
      ask?.destination==='plan'?'Draw my route':ask?.destination==='port'?'Compare boats':'Find a spot';
    const next=ask?.destination && read(draft);
    screen.innerHTML=String(html`
      <header class="buddy-title">
        <span>${icon('chat',24)}</span>
        <div><h1>Fishing Friend</h1><small>${ai?'AI answers · OpenAI':api.guard?'Plan a California fishing trip':'Free private preview · SMS off'}</small></div>
        ${quick('reset','Clear')}
      </header>
      <button class="buddy-context" data-buddy="trip">${c.mode} · ${fishName(c.r.card)} · ${shortDay(c.r.start)}, ${hourLabel(c.slot)} PT ${icon('next',15)}</button>
      <div class="buddy-log" role="log" aria-label="Conversation">
        ${thread.length===1 && !ask && html`<img class="buddy-coast" src="${new URL('./art/coasts/small/'+(c.coastalPlan?c.area.id:c.place.id)+'.webp',import.meta.url).pathname}" width="616" height="160" alt="">`}
        ${thread.map(m=>m.answer?api.ai.render(m.answer):html`<p class="bubble ${m.who}">${m.text}</p>`)}
        ${share && api.ai.invite()}
        ${ask && html`<p class="bubble">${ask.text}</p>`}
        ${next && html`<p class="bubble forecast">${recap(c,next)}</p>`}
        ${notice?api.ai.notice():html`<div class="buddy-actions">
          ${ask?html`${controls}${ask.destination && quick('make',description)}${quick('restart','Start over')}`:
            html`${quick('plan','Plan my day')}${quick('rate','This trip')}${quick('tide','Tide times')}${c.mode!=='Kayak' && quick('reef','Habitat')}${!api.guard && quick('sms','Texting')}
              ${ai?html`${!image && quick('photo','Add fish photo')}${quick('local','Use rules')}`:api.ai?.ready() && quick('ai','Ask with AI')}`}
        </div>`}
      </div>
      <form class="buddy-input">
        ${ai && html`<input type="file" aria-label="Choose one fish photo" accept="image/jpeg,image/png,image/webp" hidden>`}
        ${image && html`<section class="buddy-preview">
          <img alt="Photo ready for identification" src="data:image/jpeg;base64,${image.jpeg}">
          <span>Location metadata removed. Keep people and private details out of the picture.</span>
          ${quick('remove','Remove')}</section>`}
        ${image && api.ai.check(c)}
        <div><input type="text" aria-label="Ask Fishing Friend" maxlength="${maximum}" autocomplete="off"
          placeholder="${image?'Optional fish question':ai?'Ask AI about this trip':ask?.options?'Type or choose a reply':'Ask about '+nice(c.place)}" value="${entry}">
          <button type="submit" aria-label="${image?'Identify fish':'Ask'}">${image?'Identify fish':icon('next',22)}</button></div>
        <b>In danger? Call 911 or VHF channel 16.</b><br>
        <small>${ai?'OpenAI may keep and train on what you send. AI can be wrong. No safety or navigation advice.':
          'Rules only · No messages saved or sent · No safety or navigation advice'} ·
          ${api.guard && !ai?'A device cookie limits spam · ':''}
          <a href="https://skippercast.com/privacy" target="_blank" rel="noreferrer">Privacy</a></small>
      </form>`);
    const input=screen.querySelector('input[type=text]');
    const file=screen.querySelector('input[type=file]');
    if(file)file.onchange=async()=>{
      const selected=file.files[0];
      file.value='';
      if(!selected || pending)return;
      const result=await run(async()=>({image:await api.ai.prepare(selected)}));
      if(!result)return;
      image=result.image;
      if(!image)say('Try a clear JPEG, PNG or WebP under 12 MB. Nothing was sent.');
      panel();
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
      const question=image && !submitted.trim()?'What fish is this?':cleanQuestion(submitted,maximum);
      const urgent=api.urgent?.(submitted);
      if(urgent || emergency.test(input.value) || emergency.test(question)){
        cancel();entry='';draft=null;say(urgent || 'I can’t call for help. Contact local emergency services or the Coast Guard immediately. Call 911 or use VHF channel 16 on the water.');
        panel();return;
      }
      // Removing a tag or pasted comment can silently change the question.
      // Ask for a plain version before sending anything to AI.
      if(!question || ai && submitted.normalize('NFKC').includes('<')){
        entry='';say('Use plain text up to '+maximum+' characters. Leave out links and HTML.');panel(true);return;
      }
      if(/^(clear|forget|stop)$/i.test(question)){reset();panel();return;}
      // One refusal for both modes, before AI. The Worker only knows the
      // selected trip, so it can't tell when a guest means another port or
      // time. A photo waiting to be sent stays on this page.
      const caution=api.caution?.(question);
      if(caution){
        if(!await ready())return;
        if(input.value===submitted)entry='';
        share=undefined;
        const text=goOrNot(caution,question);
        add('me',question);add('reply',text,{kind:'safety',text});
        panel(true);return;
      }
      if(ai){
        const attached=image;
        // A caption can look like the default ID question after a URL
        // is stripped. Only a genuinely blank field is photo-only.
        const verified=!submitted.trim() && !!screen.querySelector('[name=eligible]:checked');
        const result=await run(()=>api.ai.ask(c,question,attached,verified));
        if(!result)return;
        image=undefined;
        share=result.share;
        if(input.value===submitted)entry='';
        if(result.answer){
          add('me',question);add('reply',result.answer.text,result.answer);
        }else{
          aiMode='off';say(result.note);
        }
        if(open && screen.isConnected)panel();
        return;
      }
      if(!await ready())return;
      if(input.value===submitted)entry='';
      const refusal=scopeReply(question);
      if(refusal){say(refusal);panel(true);return;}
      const answer=resolveOption(ask,question);
      if(answer)return choose(ask,answer);
      if(/\b(plan|design)\b/i.test(question))return plan();
      add('me',question);
      if(/\b(sms|phone|texting)\b/i.test(question))sms();
      else if(ask)say('Please choose one of the replies below. I haven’t changed your trip.');
      else if(/^(this trip|outlook|comfort|score|weather|conditions)\??$/i.test(question))say(recap(c,c.r));
      else explain(question);
      panel(true);
    };
    screen.onclick=async e=>{
      const action=e.target.closest('[data-buddy]')?.dataset.buddy;
      if(!action)return;
      if(action==='trip'){close();if(!c.coastalPlan)handle('view:trip');return;}
      if(action==='reset' || action==='restart'){reset();panel();return;}
      if(pending)return;
      if(action==='yes' && share){share.editing=true;panel();return;}
      if(action==='no' && share){share=undefined;say('Of course. No photo was saved for sharing.');panel();return;}
      if(share){share=undefined;screen.querySelector('.buddy-invitation')?.remove();}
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
      else{const question=action==='tide'?'Tide times':'Habitat';add('me',question);explain(question);}
      panel();
    };
    const log=screen.querySelector('[role=log]');
    const top=notice?log.querySelector('.buddy-notice'):
      thread.at(-1)?.answer && !draft && [...log.querySelectorAll('.buddy-answer')].at(-1);
    // Start a long answer at the identification and confidence, and the AI
    // notice at its first line. Scrolling straight to the last action can
    // hide either one on a phone.
    log.scrollTop=top?top.getBoundingClientRect().top-log.getBoundingClientRect().top-8:log.scrollHeight;
    if(focus)input.focus({preventScroll:true});
  }
  function explain(question){
    // The existing deterministic reference helper has no network access.
    current();
    try{
      if(c.coastalPlan){
        const coastScore=choices=>recap(c,read(choices))+
          (c.mode==='Kayak'?'\nCheck your launch and return in the kayak planner.':'');
        return say(reply(question,{...c,coastScore}));
      }
      if(/\b(best|compare|which time|when to fish)\b/i.test(question)){
        const choice=requestedWindow(question,c);
        if(!choice)return say('Choose a day in the next week. For example, try “Best time tomorrow”.');
        const date=shortDay(dayStamp(choice.day));
        const future=slots.filter(slot=>windowStart(choice.day,slot)>=c.now &&
          (!choice.timed || slot===choice.slot) && (!choice.morning || slot<12) && (!choice.afternoon || slot>=12));
        if(!future.length)return say(date+' · No later departure in that window. Pick another day.');
        const rows=future.map(slot=>read({day:choice.day,slot}));
        const rated=rows.filter(r=>Number.isFinite(r.fishing?.score) && Number.isFinite(r.comfortScore))
          .sort((a,b)=>b.fishing.score-a.fishing.score || b.comfortScore-a.comfortScore);
        const label=nice(c.place)+' · '+c.mode+' · '+fishName(c.r.card)+'. ';
        const preface=!rated.length?'I can’t rank these times. Here’s the first remaining departure.':
          rated.length===1?'Only one rated window remains.':'Highest fishing score among remaining rated departures.';
        return say(label+preface+'\n'+recap(c,rated[0] || rows[0]));
      }
      say(reply(question,c));
    }
    catch{say('I can’t check that here. Try This trip or open the map.');}
  }
  function goOrNot(refusal,question){
    current();
    try{
      // The helper knows every port and ramp. Never answer for another
      // port or an unlisted time with the readings on this screen.
      const dated=englishDays(question),other=reply(dated,c),choice=askedWindow(dated,requestedWindow(dated,c),c.now);
      if(/^Switch to /.test(other))return refusal+'\n'+other;
      const away=otherPlace(question,c);
      if(away)return refusal+'\nSwitch to '+away.name+' in Places first. I only have '+nice(c.place)+' open.';
      if(!choice)return refusal+'\nAsk about 7 am, 10 am or 1 pm on a day in the next week to see its forecast.';
      const ramp=other.match(/ PT\. (.+ Check the operator for current hours.*)$/)?.[1];
      return departure(refusal,{place:nice(c.place),mode:c.mode},read({day:choice.day,slot:choice.slot}))+(ramp?'\n'+ramp:'');
    }catch{return refusal;}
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
    if(pending)cancel();
    if(scope!==key){key=scope;reset();}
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
        if(!api.ai.ready()){aiMode='off';entry='';share=undefined;}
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
  setInterval(()=>{if((open || api.guard && seen && !present) && !document.hidden)void refresh();},15000);
  if(api.guard){
    // A guest may remain on Trip through a pause, or first arrive while
    // Chat is stopped. Check idle visible pages once a minute, with no
    // question or action charge. Leave the loopback preview unchanged.
    setInterval(()=>{if(!open && (present || !seen) && !document.hidden)void refresh();},60000);
    document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh();});
  }
  void refresh();
}
