// Which message of a watched trip goes when, and by which way. Pure: it decides from what it is given, and sends, stores and reads nothing. No clock either.
// What two states call for is messageFor's answer (trip-message.ts); this file adds the hours, the ways, the caps and what a missed message brings.
import {dateInZone, localHour, windowInstants, withheld} from './alert-policy.ts';
import type {Assessment} from './alert-policy.ts';
import {halted, messageFor, tripMessage} from './trip-message.ts';
import {promises} from './trip-call.ts';
import type {Found, MessageKind, Moment, TripMessage, TripState} from './trip-message.ts';
import {morningDay, nextDay} from '../web/trip-form.ts';

export const CHANNELS=['push','email','text'] as const;
export type Channel=typeof CHANNELS[number];
/** `open`: handed over, no answer yet. `held`: a text that waits for 5 am. */
export type Outcome='accepted'|'failed'|'open'|'held';
/** One try at one message. A second try is a second row with the same key. */
export interface Sent {trip:string; key:string; kind:MessageKind; /** Epoch ms. */ at:number; /** Empty: its check decided not to send it. */ channels:Partial<Record<Channel,Outcome>>; /** Of the text. */ segments:number; /** What it was built from. */ found:Found;
  /** Epoch ms: a check began to send it then and has not written the answers. It is at it, or it stopped, and perhaps before anything went. */ sending?:number|null}
export interface Member {/** The ways he has switched on. */ channels:readonly Channel[]; /** Null: this trip has no morning message. */ morningHour:number|null; /** Bad news by text at any hour. */ anyHour:boolean; plan:'paying'|'first free trip'|'exempt'|'free'}
export type Remedy='renewal 30 days later'|'free trip given again';
export interface Check {
  id:string; /** His cover has ended: the key of the message that says so. Nothing else is decided then. */ ended?:string; /** No message that was due in this time, epoch ms, was owed: his cover had ended, and the trip was not watched. */ gap?:{from:number;to:number}|null; /** He paid until then, epoch ms, and not since: what was missed before it is owed as to a member. */ paidUntil?:number;
  /** When these dates, hours and limits were saved, epoch ms. */ savedAt:number; cancelled:boolean;
  /** Launch and end, epoch ms: tripSpan in trips.ts. */ span:{launch:number;end:number};
  /** What is known now. On the water `trip.from` is set. */ state:TripState;
  /** Everything sent to this member: for this trip since it was saved, for his other trips this month. */ sent:readonly Sent[];
  member:Member; /** Now, epoch ms. */ at:number;
  /** The safety stop (trip-safety.ts), and what he was told last if that said "within" or "close" (toldNow in trip-members.ts). `state` is then `withheld` already. `id` null: it can't be read, so he is told nothing of it. */
  stop?:{id:string|null;ended:boolean;promised:Assessment|null}|null;
  /** What we do about a missed message, in the words of the terms. */ promises:Record<Remedy,string>}
export type Left='not switched on'|'went already'|'tried already'|'outside texting hours'|'the trip ends before texts start'|'three texts today'|'60 segments this month'|'saved after 6 pm'|'goes by push and email';
export interface Due {/** The same decision made twice has the same key. */ key:string; kind:MessageKind; channels:Channel[]; left:Partial<Record<Channel,Left>>;
  /** A text that is held back: when it is looked at again, epoch ms. */ textAt:number|null; message:TripMessage; /** What to keep of it, where that is not what this check found. */ found?:Found}
export interface Missed {/** The key of its apology. */ key:string; which:'evening'|'morning'; remedy:Remedy|null}
export interface Decision {messages:Due[]; /** Each is given until its apology is among `sent`. */ missed:Missed[];
  /** Of a watch that was stopped, or cover that ended: it has arrived and no text of it waits, each of his ways is used up, or its time is over. After this there is no other try. */ last?:true}

const HOUR=3600000,PACIFIC='America/Los_Angeles';
export const WATCH_MS=72*HOUR;
/** News that reached nobody is tried again after this long; so is what had no answer. */
export const AGAIN_MS=HOUR/2;
export const TEXTS_A_DAY=3,SEGMENTS_A_MONTH=60;
/** A text costs money, so one message is texted no more often than this. Push and email go on while the news is true. */
const TEXT_TRIES=3;
/** And no more often than this, whether or not a check wrote down what became of it: one that is cut off each time after sending would text him all night. */
const TEXTS_IN_ALL=6;
/** A way that has answered `open` this often for one message isn't used for it again: a sender that never says more would else bring him the same message every half hour. It doesn't count as arrived. */
const OPEN_TRIES=3;
const EVENING=18,TEXTS_FROM=5,TEXTS_UNTIL=21;

interface Slot {kind:'evening'|'morning'; start:number; /** The first moment that is too late. */ end:number}
/** The two fixed messages. A morning hour that the clocks skip is the hour after it; one that would not be before launch is the hour before launch. */
function slotsOf({span,state,member}:Check,warningsOnly=state.warningsOnly):{evening:Slot;morning:Slot|null}{
  const {trip,zone}=state,before=nextDay(trip.date,-1),first=(date:string,hour:number)=>windowInstants(date,zone,hour,23)[0]!*1000;
  const six=first(before,EVENING),hour=warningsOnly?null:member.morningHour,day=hour===null?null:morningDay(hour,trip.start_hour);
  const chosen=day===null?null:first(day==='launch day'?trip.date:before,hour!),start=chosen!==null&&chosen>=span.launch?span.launch-HOUR:chosen;
  return {evening:{kind:'evening',start:six,end:six+HOUR},morning:start===null?null:{kind:'morning',start,end:Math.min(start+HOUR,span.launch)}};
}
/** No cap holds these back. "We can check again" is no bad news, so it isn't texted at night, but after "could not check" it is what he has to know. */
const uncapped=(call:{kind:MessageKind;always:boolean}):boolean=>call.always||call.kind==='resumed';
/** Texts go out at this moment, also to someone who gets none at night. */
export const texting=(at:number):boolean=>{const hour=localHour(at/1000,PACIFIC);return hour>=TEXTS_FROM&&hour<TEXTS_UNTIL;};
/** The next 5 am, Pacific. */
export function nextTexts(at:number):number{
  const today=dateInZone(at,PACIFIC);
  return [today,nextDay(today)].flatMap(day=>windowInstants(day,PACIFIC,TEXTS_FROM,TEXTS_FROM)).map(t=>t*1000).find(t=>t>at)!;
}

export function tripSchedule(check:Check):Decision{
  const {id,savedAt,cancelled,span,state,sent,member,at,promises:remedies,stop=null}=check,{launch,end}=span,messages:Due[]=[],missed:Missed[]=[],decision:Decision={messages,missed};
  const has=(c:Channel)=>member.channels.includes(c),base=`${id}:${savedAt}`;
  if(!member.channels.length||!cancelled&&check.ended===undefined&&at<launch-WATCH_MS)return decision;

  const rows=sent.filter(r=>r.trip===id&&r.at>=savedAt).sort((a,b)=>a.at-b.at),of=(key:string)=>rows.filter(r=>r.key===key);
  /** It arrived, or may still: without an answer that counts for half an hour. An apology that was handed over is never risked twice; one whose check stopped may never have gone. */
  const reached=(r:Sent,c:Channel)=>r.channels[c]==='accepted'||r.channels[c]==='open'&&(r.kind==='missed'&&!r.sending||at-r.at<AGAIN_MS);
  const arrived=(r:Sent)=>CHANNELS.some(c=>reached(r,c)),tried=(r:Sent)=>CHANNELS.some(c=>r.channels[c]&&r.channels[c]!=='held');
  const tells=(r:Sent)=>!['missed','stopped','ended'].includes(r.kind);
  /** These two go by a key of their own until each way has them, beside whatever else is said. */
  const apart=(r:Sent)=>r.kind==='withdrawn'||r.kind==='ended';
  /** While the stop stands nothing is compared with a "within" or "close" from before: that one is taken back in its own message. */
  const as=(found:Found|null)=>stop&&found?{...found,assessment:withheld(found.assessment)}:found;
  /** What the last message said that arrived. */
  const told=(list:Sent[])=>list.filter(r=>tells(r)&&arrived(r)).at(-1)?.found??null;
  /** The ways that take over from a text that failed: once, and not where it went already. */
  const instead=(list:Sent[]):Channel[]=>{
    const failed=list.findLastIndex(r=>r.channels.text==='failed');
    return failed<0?[]:(['push','email'] as const).filter(c=>has(c)&&!of(list[failed]!.key).some(r=>reached(r,c))&&!list.slice(failed+1).some(r=>r.channels[c]&&(r.key===list[failed]!.key||reached(r,c))));
  };
  /** This way has had all its tries at this message. Only answers count: a check that stopped before them may never have called a sender. */
  const usedUp=(key:string,c:Channel)=>{
    const answers=of(key).filter(r=>r.channels[c]&&r.channels[c]!=='held'&&!(r.channels[c]==='open'&&r.sending)).map(r=>r.channels[c]);
    return answers.filter(a=>a==='open').length>=OPEN_TRIES||c==='text'&&(answers.length>=TEXT_TRIES||of(key).filter(r=>r.channels.text&&r.channels.text!=='held').length>=TEXTS_IN_ALL);
  };
  /** The ways one message may take now, those that are used up among them: add leaves them out. */
  const ways=(key:string):Channel[]=>{
    const tries=of(key),last=tries.filter(tried).at(-1);
    if(!tries.some(arrived)&&(!last||at-last.at>=AGAIN_MS))return CHANNELS.filter(has);
    // Its text waits for the hour, whatever else has arrived.
    const waits=tries.findLast(r=>r.channels.text)?.channels.text==='held';
    return [...instead(tries),...waits?['text' as const]:[]];
  };

  /**
   * The same for a call that is taken back: each way by itself, until it has accepted. One that failed, or has not answered, is tried again after half an hour,
   * whatever the others did and whatever else has been said since.
   */
  const each=(key:string):Channel[]=>CHANNELS.filter(c=>{
    const his=of(key).filter(r=>r.channels[c]),last=his.at(-1);
    return has(c)&&!his.some(r=>r.channels[c]==='accepted')&&(!last||last.channels[c]==='held'||at-last.at>=AGAIN_MS);
  });

  // Two checks of one member at the same moment, for two trips, don't see each other's: one text more, about a cent, and only when two runs for one person overlap.
  const counted=sent.filter(r=>r.channels.text==='accepted'||r.channels.text==='open'),today=dateInZone(at,PACIFIC);
  let texts=counted.filter(r=>r.trip===id&&dateInZone(r.at,PACIFIC)===today).length,segments=counted.filter(r=>dateInZone(r.at,PACIFIC).slice(0,7)===today.slice(0,7)).reduce((n,r)=>n+r.segments,0);
  const day=texting(at);

  interface Ask {key:string; kind:MessageKind; by:Channel[]; /** No cap holds it back. */ always?:boolean; /** Its text may go at any hour. */ anyHour?:boolean; said?:Found|null; /** What his last text was built from, when a later one is still held. */ textSaid?:Found|null; missed?:{which:'evening'|'morning';remedy:string|null}; found?:Found; /** Push and email only, where he has one of them. */ quiet?:Left}
  function add(ask:Ask):Due|null{
    const {key,kind,by,said=null,textSaid=said,quiet}=ask,left:Due['left']={},channels:Channel[]=[],options={noOvernight:!(has('text')&&member.anyHour),...ask.missed?{missed:ask.missed}:{},...kind==='ended'&&member.plan==='paying'?{refund:true}:{}};
    const full=tripMessage(kind,state,{...options,said}),message=textSaid===said?full:{...tripMessage(kind,state,{...options,said:textSaid}),full:full.full};
    let textAt:number|null=null;
    for(const c of CHANNELS){
      if(!has(c))left[c]='not switched on';
      else if(!by.includes(c)||usedUp(key,c))left[c]=of(key).some(r=>reached(r,c))?'went already':'tried already';
      else if(c!=='text')channels.push(c);
      else if(quiet&&(has('push')||has('email')))left.text=quiet;
      else if(!day&&!ask.anyHour){const five=nextTexts(at);if(five<=end){textAt=five;left.text='outside texting hours';}else left.text='the trip ends before texts start';}
      else if(!ask.always&&texts>=TEXTS_A_DAY)left.text='three texts today';
      else if(!ask.always&&segments+message.segments>SEGMENTS_A_MONTH)left.text='60 segments this month';
      else{channels.push(c);texts++;segments+=message.segments;}
    }
    // Nothing goes now, and that its text waits has been said.
    if(!channels.length&&(textAt===null||of(key).some(r=>r.channels.text==='held')))return null;
    const due={key,kind,channels,left,textAt,message,...ask.found?{found:ask.found}:{}};messages.push(due);return due;
  }

  if(cancelled){
    const key=base+':stopped',quiet=(['push','email'] as const).filter(has),his:readonly Channel[]=quiet.length?quiet:['text'];
    const due=at<=end?add({key,kind:'stopped',by:ways(key),quiet:'goes by push and email'}):null,next=(due?at:of(key).at(-1)?.at??at)+AGAIN_MS;
    if(next>end||his.every(c=>usedUp(key,c)))decision.last=true;
    return decision;
  }

  if(check.ended!==undefined){
    // Bad news: by every way, no cap, a text at night if he ticked that, else at 5 am while the trip isn't over.
    const key=check.ended,by=at<=end?ways(key):[];
    if(by.length)add({key,kind:'ended',by,always:true,anyHour:member.anyHour});
    const waits=of(key).findLast(r=>r.channels.text)?.channels.text==='held';
    if(!messages.length&&(at>end||of(key).some(r=>Object.values(r.channels).includes('accepted'))&&!waits||member.channels.every(c=>usedUp(key,c))))decision.last=true;
    return decision;
  }

  // ---- what was missed ----
  const {evening,morning}=slotsOf(check),slots=[evening,...morning?[morning]:[]];
  // A trip that carries warnings only now has no morning message, but one that was missed while he paid is owed all the same.
  const paidMorning=state.warningsOnly?slotsOf(check,false).morning:null,owedSlots=paidMorning&&paidMorning.end<=(check.paidUntil??0)?[...slots,paidMorning]:slots;
  /** A slot that had begun when the trip was saved can't be missed. */
  const {gap}=check,wasOwed=(slot:Slot)=>!gap||slot.start>=gap.to||slot.end<=gap.from;
  const lost=owedSlots.filter(slot=>savedAt<=slot.start&&at>=slot.end&&wasOwed(slot)&&!rows.some(r=>r.kind===slot.kind&&r.at<slot.end&&arrived(r)));
  for(const [i,{kind:which,end:tooLate}] of lost.entries()){
    const key=`${base}:missed:${which}`,by=ways(key);
    // One free trip is given again once, however much of it was missed.
    const remedy=tooLate<=(check.paidUntil??0)?'renewal 30 days later':state.warningsOnly?null:member.plan==='paying'?'renewal 30 days later':member.plan==='first free trip'&&i===0?'free trip given again':null;
    if(!of(key).length)missed.push({key,which,remedy});
    if(by.length)add({key,kind:'missed',by,missed:{which,remedy:remedy&&remedies[remedy]}});
  }
  if(at>end)return decision;

  // ---- a "within" or "close" that is taken back ----
  if(stop&&stop.id!==null){
    const last=told(rows),kind=stop.ended?'ended':'withdrawn',key=`${base}:${kind}:${stop.id}`;
    // One without an answer may have arrived, however long ago it went.
    const said=[last,rows.filter(r=>tells(r)&&CHANNELS.some(c=>r.channels[c]==='accepted'||r.channels[c]==='open')).at(-1)?.found].find(f=>f&&!f.warningsOnly&&promises(f.assessment.call)),given=said?.assessment??stop.promised;
    // Who waits for "we can check again" is told too when that will never come.
    if(given||of(key).length||stop.ended&&last&&!last.warningsOnly&&halted(last)){
      // It is built on what surely arrived: a warning without an answer must stay new.
      const by=each(key),sure=rows.filter(r=>tells(r)&&CHANNELS.some(c=>r.channels[c]==='accepted')).at(-1)?.found,from:Found=sure??(given?{assessment:given as Found['assessment'],notices:[],alertsRead:true}:last!);
      // It says nothing of what this check found, so whatever is new stays new.
      if(by.length)add({key,kind,by,always:true,anyHour:member.anyHour,found:{...from,assessment:{...withheld(from.assessment),checked_at:state.assessment.checked_at},...stop.ended?{warningsOnly:true}:{}}});
    }
  }

  // ---- what the trip itself calls for ----
  const endKey=state.warningsOnly?undefined:rows.findLast(r=>r.kind==='ended'&&arrived(r))?.key,live=endKey===undefined?rows:rows.slice(rows.findIndex(r=>r.key===endKey&&arrived(r))+1),calls=endKey===undefined?base:`${base}:after:${endKey}`;
  const said=as(told(live)),out=at>=launch,moment:Moment=out?'out':at<evening.start?'early':'before';
  /** Texts held since the last one that arrived, and not tried by text since: his texts know only what was said before them. */
  const texted=rows.findLastIndex(r=>tells(r)&&reached(r,'text')),waiting=rows.filter((r,i)=>i>texted&&tells(r)&&!apart(r)&&r.channels.text==='held'&&!rows.slice(i+1).some(later=>later.key===r.key&&later.channels.text&&later.channels.text!=='held'));
  const textSaid=waiting.length?as(told(rows.slice(0,rows.indexOf(waiting[0]!)))):said;
  // A fixed message is due from its hour until it arrives, the next one takes its place, or the trip begins. A trip saved within the hour still gets its morning message; after 6 pm it gets its first result instead of the evening one.
  const slot=out?undefined:slots.filter(s=>at>=s.start&&(savedAt<=s.start||s.kind==='morning'&&at<s.end)).at(-1),fixed=slot&&!rows.some(r=>r.kind===slot.kind&&arrived(r))?slot:null;
  const call=messageFor(said,state,fixed?.kind??moment);
  let fresh:Due|null=null;
  if(call){
    // Against a try that didn't arrive messageFor says too whether this is other news: only then it has tries of its own, and a key that names the try it follows.
    const last=live.findLast(r=>tells(r)&&tried(r)),lost=last&&!arrived(last)?last:null,same=lost?.kind===call.kind&&!messageFor(lost.found,state,moment)?lost.key:null;
    const name=fixed?`${calls}:${fixed.kind}`:`${calls}:${call.kind}${said?':'+said.assessment.checked_at:''}`,key=same??name+(lost?':after:'+lost.at:''),bad=fixed?messageFor(textSaid,state,'before')?.always===true:call.always,by=ways(key);
    if(by.length)fresh=add({key,kind:call.kind,by,said,textSaid,always:uncapped(call),anyHour:bad&&member.anyHour||fixed?.kind==='morning'&&at<fixed.end,
      ...call.kind==='first'&&!call.always&&savedAt>evening.start?{quiet:'saved after 6 pm'}:{}});
  }

  // ---- what is still owed ----
  /** A message from before, if it is still true: against what was said before it. On the water a result that got worse ashore is still owed. */
  const owed=(row:Sent,before:Found|null)=>row.kind==='evening'||row.kind==='morning'?out?null:{kind:row.kind,always:true}:messageFor(before,state,moment)??(out?messageFor(before,state,'before'):null);
  if(waiting.length&&!fresh?.channels.includes('text')){
    const row=waiting.at(-1)!,still=owed(row,textSaid);
    if(still)add({key:row.key,kind:still.kind,by:['text'],said:textSaid,always:uncapped(still),anyHour:still.always&&member.anyHour&&row.kind!=='evening'&&row.kind!=='morning'});
  }
  const news=live.filter(r=>tells(r)&&!apart(r)),failed=news.findLastIndex(r=>r.channels.text==='failed'),by=instead(news);
  if(!fresh&&by.length){
    const row=news[failed]!,before=as(told(rows.slice(0,rows.indexOf(row)))),still=owed(row,before);
    if(still)add({key:row.key,kind:still.kind,by,said:before});
  }
  return decision;
}
