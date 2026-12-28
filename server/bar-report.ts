// The Coast Guard's report on the Morro Bay entrance: read our entry, keep what is in force, say it in one line. Pure: server/bar-report-read.ts
// fetches and stores. A report is what the station saw at its time, not a forecast. docs/conditions-model.md says the rules in words.

/** One report: its own time (epoch ms) and the Coast Guard's own words. */
export interface BarReport {at:number; status:string; restrictions:string|null}
/** One read of the file. A null report: the file came, but our entry is missing or can't be read. */
export interface BarRead {report:BarReport|null}
export interface BarState {/** The newest report read. */ report:BarReport|null; /** The report whose restriction is in force. */ restriction:BarReport|null;
  /** The last file had no entry of ours that could be read. */ missing:boolean; /** When our entry was last read, epoch ms. */ readAt:number;
  /** Of the restriction in force, epoch ms: the time of the first report that made it, however often it was reported again since, and when we first read it. */ since?:number|null; seen?:number|null;
  /** The restrictions before it that ended in the last two days, oldest first. */ past?:PastRestriction[]}
/** `report`: the last one that named it. `until`: the time of the report that lifted it or put another in its place, epoch ms. */
export interface PastRestriction {report:BarReport; since:number; seen:number|null; until:number}

const ZONE='America/Los_Angeles',HOUR=3600000,FILE_OUT_HOURS=24,PAST_HOURS=48;

const plain=(s:string)=>s.replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,'&').replace(/\s+/g,' ').trim().slice(0,300);
function field(block:string,tag:string):string|null{const m=new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);return m?plain(m[1]!):null;}
/** The instant of a Pacific "M/D/YYYY H:MM:SS", or null when it is not a time that exists. */
function pacificTime(text:string|null):number|null{
  const m=/^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2})$/.exec(text??'');
  if(!m)return null;
  const [mo,d,y,h,mi,s]=m.slice(1).map(Number) as [number,number,number,number,number,number],two=(n:number)=>String(n).padStart(2,'0');
  const clock=new Intl.DateTimeFormat('en-US',{timeZone:ZONE,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'});
  for(const offset of [8,7]){const t=Date.UTC(y,mo-1,d,h+offset,mi,s);if(clock.format(t)===`${two(mo)}/${two(d)}/${y}, ${two(h)}:${two(mi)}:${two(s)}`)return t;}
  return null;
}
/**
 * The Morro Bay entry of AllBars.xml. Null: this is not the file (an error page, or cut off before our entry). Only our entry is read, and each
 * entry ends where the next begins, so a broken neighbour never costs us ours. A time more than an hour ahead can't be right: kept, it would outrank every later report.
 */
export function readBars(xml:string,now:number):BarRead|null{
  const entries=xml.split('<barstatus>').slice(1);
  if(!xml.includes('<barXML>')||!entries.length)return null;
  let report:BarReport|null=null,found=false;
  for(const entry of entries){
    const [block,tail]=entry.split('</barstatus>',2);
    if(!block||!/^morro bay\b/i.test(field(block,'name')??''))continue;
    found=true;
    // A cut-off entry can end just after "No Restrictions", before the lengths that contradict it.
    if(tail===undefined||['time','status','restrictions'].some(tag=>block.indexOf('<'+tag+'>')!==block.lastIndexOf('<'+tag+'>')))continue;
    const at=pacificTime(field(block,'time')),status=field(block,'status'),restrictions=field(block,'restrictions');
    if(at===null||at>now+HOUR||!status||(restrictions===null&&/<\/?restrictions\b/.test(block)))continue;
    const next={at,status,restrictions:restrictions||null};
    if(!report||supersedes(next,report))report=next;
  }
  return found||xml.includes('</barXML>')?{report}:null;
}

/** Words that go with a length. Any other word, or a second number, and it can't be read as one. */
const LENGTH_WORDS=new Set('ft foot feet in length or less and under than below shorter smaller rec recreational upv upvs vessel vessels boat boats'.split(' '));
/** "30", "30FT", "36 FOOT.", "26 FT REC/UPV", "36 FEET IN LENGTH OR LESS WEST OF BUOY 10": feet. Null: "ALL", "closed", or nothing that reads as a length. */
function lengthIn(words:string):number|null{
  const text=words.toLowerCase().replace(/\b(?:north|south|east|west)\s+of\s+buoy\s+\w+/g,'').replace(/(\d)-(?=ft|foot|feet)/g,'$1 ');
  // Dropping an operator such as ">" or "+" could reverse which boats the restriction covers.
  if(/[^a-z0-9 .,'()/]/.test(text))return null;
  const [feet='',another]=text.match(/\d+/g)??[];
  return !another&&/^[1-9]\d{1,2}$/.test(feet)&&(text.match(/[a-z]+/g)??[]).every(t=>LENGTH_WORDS.has(t))?Number(feet):null;
}
/** The part for recreational boats: "Recreational:36 FOOT. / Uninspected Passenger Vessels:30 FOOT." is 36 for us. */
const ourWords=(r:BarReport)=>(r.restrictions??'').replace(/^\s*recreational[a-z ]*:/i,'').split(/\/?\s*uninspected[a-z ]*:/i)[0]!.trim();
/** What a report does: lift, nothing either way, or restrict boats of `feet` and shorter (null: every boat). */
export type Says='lifts'|'nothing'|{feet:number|null};
export function says(r:BarReport):Says{
  const status=r.status.toLowerCase(),words=ourWords(r),blank=/^(?:|none|n\/a|no restrictions?)\.?$/i.test(words),unknown=/^unk(?:nown)?\.?$/i.test(words);
  if(/unmanned|\bunk(?:nown)?\b/.test(status))return 'nothing';
  if(/\bclos/.test(status))return {feet:null};
  if(/\brestrict/.test(status)&&!/\bno restrict/.test(status))return {feet:lengthIn(words)};
  // Only "No Restrictions" lifts, and not when the same report still names one.
  if(!blank&&!unknown)return {feet:lengthIn(words)};
  return blank&&/^no restrictions?\.?$/.test(status)?'lifts':'nothing';
}

/** Only a later report can relax a restriction. Resolve ties the same way in one file and across successive reads. */
function supersedes(next:BarReport,current:BarReport):boolean{
  if(next.at!==current.at)return next.at>current.at;
  const extent=(r:BarReport)=>{
    const said=says(r);
    if(said==='lifts')return -1;
    if(said==='nothing')return 0;
    return said.feet??Infinity;
  };
  return extent(next)>extent(current);
}

/**
 * The state after one read. Null read: the file could not be fetched, and everything stays. A file without an entry of ours that can be read
 * moves no clock either: a renamed or dropped entry must not leave the entrance unchecked for good. An older report than the one held changes nothing.
 */
export function nextBarState(state:BarState|null,read:BarRead|null,now:number):BarState|null{
  if(!read)return state;
  const held={report:state?.report??null,restriction:state?.restriction??null},{report}=read;
  if(!report)return state&&{...state,missing:true};
  const current=held.report??held.restriction;
  if(current&&!supersedes(report,current))return {...held,missing:false,readAt:now};
  const said=says(report);
  return {report,restriction:said==='lifts'?null:said==='nothing'?held.restriction:report,missing:false,readAt:now};
}

/** `since` and `seen` of the restriction in `next`, read `now` on top of `state`, and those that are over. */
export function restrictionTimes(state:BarState|null,next:BarState,now:number):{since:number|null;seen:number|null;past?:PastRestriction[]}{
  const old=state?.restriction,is=next.restriction,same=(r:BarReport)=>r.status+'|'+(r.restrictions??'');
  const stays=Boolean(old&&is&&same(old).toLowerCase()===same(is).toLowerCase()),before=(state?.past??[]).filter(p=>now-p.until<PAST_HOURS*HOUR);
  if(old&&!stays)before.push({report:old,since:state!.since??old.at,seen:state!.seen??null,until:next.report!.at});
  const past=before.length?{past:before}:{};
  if(!is)return {since:null,seen:null,...past};
  return stays?{since:state!.since??old!.at,seen:state!.seen??null,...past}:{since:is.at,seen:now,...past};
}

/** `restricted`: a restriction is in force, for this boat when `blocks`. `none-yet-today`: the last "No Restrictions" is from an earlier day. */
export interface EntranceLine {kind:'restricted'|'no-restrictions'|'none-yet-today'|'not-checked'; text:string; /** The report the line rests on. */ report:BarReport|null;
  /** "Within" and "close" may not be said. */ blocks:boolean}
const NOT_CHECKED='Entrance: not checked, call Harbor Patrol.';
const format=(at:number,options:Intl.DateTimeFormatOptions)=>new Intl.DateTimeFormat('en-US',{timeZone:ZONE,...options}).format(at);
const dayOf=(at:number)=>format(at,{year:'numeric',month:'2-digit',day:'2-digit'});
/** "2pm", "4:41pm Mon" on a later day, "4:41pm Dec 14" from six days on. */
function when(at:number,now:number):string{
  const time=format(at,{hour:'numeric',minute:'2-digit'}).replace(':00','').replace(/\s/g,'').toLowerCase();
  return time+(dayOf(at)===dayOf(now)?'':' '+format(at,now-at<6*24*HOUR?{weekday:'short'}:{month:'short',day:'numeric'}));
}
/** The entrance line of one Morro Bay trip. `boatFt` null: no length held, so every length counts. A restriction names boats of that length or shorter. */
export function entranceLine(state:BarState|null,boatFt:number|null,now:number):EntranceLine{
  const out=!state||now-state.readAt>=FILE_OUT_HOURS*HOUR,restriction=state?.restriction??null,said=restriction&&says(restriction);
  if(restriction&&typeof said==='object'&&said){
    const {feet}=said,applies=feet===null||boatFt===null||boatFt<=feet,guard='Coast Guard '+when(restriction.at,now),words=restriction.status+' '+ourWords(restriction);
    if(applies)return {kind:'restricted',report:restriction,blocks:true,text:'ENTRANCE: '+guard+(feet!==null?` RESTRICTS boats ${feet} ft or less at Morro Bay (${boatFt===null?'no length saved for yours':'yours '+boatFt}).`
      :/\bclos/i.test(words)?' reports Morro Bay CLOSED.':/\ball\b/i.test(words)?' RESTRICTS all recreational boats at Morro Bay.':" RESTRICTS boats at Morro Bay. We can't read which, so we count yours.")};
    if(!out)return {kind:'restricted',report:restriction,blocks:false,text:`${guard} restricts boats ${feet} ft or less at Morro Bay (yours ${boatFt}).`};
  }
  const report=state?.report??null;
  if(out||state.missing||!report||says(report)!=='lifts')return {kind:'not-checked',text:NOT_CHECKED,report,blocks:out};
  return dayOf(report.at)===dayOf(now)?{kind:'no-restrictions',text:`Coast Guard ${when(report.at,now)}: no restrictions.`,report,blocks:false}
    :{kind:'none-yet-today',text:'No Coast Guard bar report yet today.',report,blocks:false};
}
