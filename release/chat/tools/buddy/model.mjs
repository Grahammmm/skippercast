// Local conversation only. Resolve choices against the current guest
// directory every time, including on the final tap after the date changes.
import {dateKey,dayStamp,hourLabel,shift,shortDay,slots,weekday,windowStart} from '../../public/day.js';
import {launches} from '../../public/itinerary.js';
import {targetOptions} from '../../public/places.js';

const field=(field,text,options)=>({field,text,options});
const option=(value,label,also=[])=>({value,label,also});
const name=t=>t.name.split(' (')[0];
const normal=s=>s.trim().toLowerCase().replace(/[.,]/g,'').replace(/\s+/g,' ');

export function coastalRating({state,showScore,hideScore},offline){
  const visible=showScore && !hideScore && !offline && state.recent && state.checked &&
    !state.warnings.some(w=>w.stale);
  return visible?state:{...state,chatHidden:true,fishing:{...state.fishing,score:null},
    comfort:null,comfortScore:null,estimate:null};
}

// "Check the advisory before leaving" and "a poor time until you check"
// sound like a yes once that is done.
export const noGo=text=>text.replace(/ (?:before (?:leaving|traveling|going(?: to the shore| out)?)|until you check for updates)\b/g,'');

export function resolveOption(prompt,text){
  const input=normal(text);
  return prompt?.options?.find(o=>[o.label,...o.also].some(s=>normal(s)===input));
}

export function conversation(ctx,draft){
  const {now,mode,place}=ctx;
  const {day,slot,target,launch,back,speed}=draft;
  const days=Array.from({length:7},(_,i)=>shift(dateKey(now),i));
  const future=d=>slots.filter(s=>windowStart(d,s)>=now);
  if(!days.includes(day) || !future(day).length){
    const choices=days.filter(d=>future(d).length).map(d=>{
      const t=dayStamp(d),index=days.indexOf(d);
      const when=index===0?'Today':index===1?'Tomorrow':weekday(t);
      return option(d,when+' · '+shortDay(t),[d,when,weekday(t),shortDay(t)]);
    });
    return field('day','Which day? I’ll only offer departures still ahead.',choices);
  }
  if(!future(day).includes(slot))return field('slot','When would you like to start? All times are Pacific.',
    future(day).map(h=>option(h,hourLabel(h),[hourLabel(h).replace(' ','')])));
  const available=targetOptions(ctx.guide.species,place);
  const chosen=available.find(t=>t.id===target);
  if(!chosen){
    const priority=t=>t.id===ctx.target?0:1;
    return field('target','What are you fishing for?',available.toSorted((a,b)=>priority(a)-priority(b)).map(t=>option(t.id,name(t))));
  }
  const common=shortDay(dayStamp(day))+' at '+hourLabel(slot)+' PT · '+name(chosen);
  if(ctx.coastalPlan)return {destination:'coast',text:common+'. '+(mode==='Kayak'?
    'Check the launch, wind and return conditions in the kayak planner.':'Review this spot and the latest conditions in the planner.')};
  if(mode==='Charter')return {destination:'port',text:common+'. Compare the fleet and confirm times with the operator.'};
  const ramps=launches(place.id);
  if(mode!=='Boat' || !['rock','soft'].includes(chosen.habitat?.group) || !ramps.length)
    return {destination:'spots',text:common+'. I’ll open the map to compare the available spots.'};
  const ramp=ramps.find(r=>r.id===launch);
  if(!ramp)return field('launch','Where will you launch?',ramps.map(r=>option(r.id,r.name)));
  if(!Number.isInteger(back) || back<slot+2 || back>19)return field('back','When do you want to be back? I’ll keep 30 minutes in reserve.',
    Array.from({length:18-slot},(_,i)=>i+slot+2).map(h=>option(h,hourLabel(h),[hourLabel(h).replace(' ','')])));
  if(![8,12,18].includes(speed))return field('speed','What cruising speed should I plan for?',[8,12,18].map(n=>option(n,n+' kt',[String(n),n+' knots'])));
  return {destination:'plan',text:common+' · '+ramp.name+' · '+speed+' kt · back by '+hourLabel(back)+' PT. The route is a planning sketch, not for navigation.'};
}
