// GET /admin/scorecard (K-18): where visitors and members came from, on one page for a phone, without a script. For an admin's sign-in and nobody else: everybody
// else gets the answer of a page that doesn't exist. It doesn't depend on the Text Advisor or the fleet, and opens nothing of theirs (middleware/admin.ts).
// POST /admin/scorecard takes the two numbers of a day that the Worker can't know: money spent and hours worked. An empty field means that nobody knows.
// Each part is read by itself. What can't be read says so, and never stands as 0.
import {Hono} from 'hono';
import type {Context} from 'hono';
import {html,raw} from '../advisor/pages/render.ts';
import type {Html} from '../advisor/pages/render.ts';
import {dayOf} from '../coverage.ts';
import {adminSignedIn} from '../middleware/admin.ts';
import {rateLimit} from '../middleware/rate-limit.ts';
import {onSale} from '../plans.ts';
import {byHand,members,none,type,visitors} from '../scorecard.ts';
import type {ByHand,Four,Members,Sum,Visitors} from '../scorecard.ts';
import {countOn,labelsOf} from '../visits.ts';
import {CODES} from '../../web/visit-codes.ts';
import type {Phone,VisitPage,Way} from '../../web/visit-codes.ts';
import {answer,fromThisSite,styles} from './trip-page.ts';
import type {AppEnv} from '../env.ts';

export const scorecard=new Hono<AppEnv>();
type C=Context<AppEnv>;
const PATH='/admin/scorecard';
const PAGE:Record<VisitPage,string>={home:'Home page',port:'Port page',opener:'Opener page',offer:'Offer page'},PHONE:Record<Phone,string>={iphone:'iPhone',android:'Android',other:'Other'},WAY:Record<Way,string>={boat:'Own boat',kayak:'Kayak',shore:'From shore',other:'Dive or charter'};
const UNREAD=html`<p role="alert"><strong>This part could not be read. Its numbers are not zero, they are unknown.</strong></p>`;
/** Under this many a share says nothing, so the page shows the numbers alone. */
const ENOUGH=20;

const RIGHT='text-align:right;padding:.3rem 0 .3rem .5rem',LEFT='text-align:left;padding:.3rem 0;font-weight:inherit';
const table=(name:string,rows:[label:string,cells:(string|number)[]][]):Html=>html`<table style="width:100%;border-collapse:collapse;margin:0 0 1.5rem">
<caption style="text-align:left;font-weight:700;padding:.3rem 0">${name}</caption>
<thead><tr><td></td>${['Today','Yesterday','7 days','All'].map(head=>html`<th scope="col" style="${RIGHT}">${head}</th>`)}</tr></thead>
<tbody>${rows.map(([label,cells])=>html`<tr style="border-top:1px solid"><th scope="row" style="${LEFT}">${label}</th>${cells.map(cell=>html`<td style="${RIGHT}">${String(cell)}</td>`)}</tr>`)}</tbody></table>`;

const some=(sums:Four|undefined):boolean=>!!sums?.[3];
function visitorTables({code,page,phone,way,unsaid}:Visitors,labels:Record<string,string>):Html{
  const rows=<K extends string>(names:Record<K,string>,map:Map<K,Four>):[string,Four][]=>(Object.keys(names) as K[]).map(key=>[names[key],map.get(key)??none()]);
  const came=CODES.filter(key=>some(code.get(key)));
  return html`${came.length?table('Visitors by link',came.map(key=>[labels[key]!,code.get(key)!])):html`<p>No visitor has been counted yet.</p>`}
${came.length?html`${table('Visitors by first page',rows(PAGE,page))}${table('Visitors by phone',rows(PHONE,phone))}${table('How visitors go',[...rows(WAY,way),['Not said',unsaid]])}
<p class="small">How they go is counted on the day they say it, which can be later than the day they came.</p>`:''}`;
}
/** Of the visitors whose link we know, how many are members now. */
function share({code}:Visitors,paid:Members):string{
  const known=CODES.filter(key=>key!=='other'),total=(map:ReadonlyMap<string|null,Four>)=>known.reduce((n,key)=>n+(map.get(key)?.[3]??0),0),came=total(code),bought=total(paid.code);
  return `Since the start, ${bought} of ${came} visitors by a known link are members now${came>=ENOUGH&&bought<=came?` (${Math.round(bought/came*100)}%)`:''}.`;
}
const memberTable=({code}:Members,labels:Record<string,string>):Html=>{
  const rows=[...CODES,null].filter(key=>some(code.get(key)));
  return rows.length?table('Members by link',rows.map(key=>[key===null?'Bought before the count':labels[key]!,code.get(key)!])):html``;
};
const typed=(sums:Sum[],show:(n:number)=>string):string[]=>sums.map(({total,missing,days})=>missing>=days?'missing':missing?`${show(total)} + ${missing} missing`:show(total));
const money=(cents:number):string=>'$'+(cents%100?(cents/100).toFixed(2):cents/100),hours=(minutes:number):string=>`${Math.round(minutes/6)/10} h`;
const longDay=(day:string):string=>new Intl.DateTimeFormat('en-US',{weekday:'short',month:'short',day:'numeric',timeZone:'UTC'}).format(Date.parse(day+'T12:00:00Z'));

function form(day:string,{week}:ByHand,today:string):Html{
  const known=week.find(one=>one.day===day);
  return html`<h2 id="type">Type in a day</h2>
<form method="post" action="${PATH}">
<p><label for="day">Day</label><br><input id="day" name="day" type="date" max="${today}" value="${day}" required></p>
<p><label for="spend">Money spent, in dollars</label><br><input id="spend" name="spend" inputmode="decimal" autocomplete="off" value="${known?.spend_cents==null?'':String(known.spend_cents/100)}"></p>
<p><label for="hours">Hours you worked</label><br><input id="hours" name="hours" inputmode="decimal" autocomplete="off" value="${known?.minutes==null?'':String(Math.round(known.minutes/.6)/100)}"></p>
<p class="small">Leave a field empty if you don't know. Type 0 if it was nothing. Saving takes the place of what stood there for that day.</p>
<p><button type="submit">Save this day</button></p></form>
<h2>The last seven days</h2>
<ul>${week.map(one=>html`<li><a href="${PATH}?day=${one.day}#type">${longDay(one.day)}</a>: ${one.spend_cents===null?'spend missing':money(one.spend_cents)}, ${one.minutes===null?'hours missing':hours(one.minutes)}</li>`)}</ul>`;
}

async function page(c:C,problem='',status=200):Promise<Response>{
  const now=Date.now(),today=dayOf(now),env=c.env,labels=labelsOf(env),asked=c.req.query('day')??'';
  const read=async<T>(what:string,ask:()=>Promise<T>):Promise<T|null>=>{try{return await ask();}catch{console.error(JSON.stringify({event:'scorecard_unread',part:what}));return null;}};
  const [sale,came,paid,hand]=await Promise.all([read('sale',async()=>({on:await onSale(env,now)!==null})),read('visitors',()=>visitors(env,now)),read('members',()=>members(env,now)),read('typed',()=>byHand(env,now))]);
  const state=!countOn(env)?'Not counting. The setting is off.':!sale?'Whether something is on sale could not be read, so we don\'t know if visitors are counted now.':sale.on?'Counting visitors.':'Nothing on sale yet, so no visitors are counted.';
  const unknown=['?','?','?','?'],top:[string,(string|number)[]][]=[['Visitors',came?.all??unknown],['Members',paid?.all??unknown],['Free first trips finished',paid?.trips.finished??unknown],['… then paid',paid?.trips.paid??unknown],['… then another trip',paid?.trips.repeated??unknown],
    ['Money spent',hand?typed(hand.spend,money):unknown],['Your hours',hand?typed(hand.minutes,hours):unknown]];
  return answer(html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="robots" content="noindex,nofollow">
<title>Scorecard · SkipperCast</title>
${raw(await styles(c))}
</head>
<body class="coast-readable trip-page">
<a class="skip-link" href="#main">Skip to content</a>
<header><a class="brand" href="/">SkipperCast</a></header>
<main id="main">
<h1>Scorecard</h1>
${problem?html`<p role="alert"><strong>${problem}</strong></p>`:''}
<p><strong>${state}</strong></p>
${table(`As of ${new Intl.DateTimeFormat('en-US',{dateStyle:'medium',timeStyle:'short',timeZone:'America/Los_Angeles'}).format(now)}`,top)}
${came&&paid&&some(came.all)?html`<p>${share(came,paid)}</p>`:''}
${paid?html`<p>Accounts from before 2027: ${paid.before2027}. They are free through 2027 and never count as members.</p>${paid.trips.gone?html`<p>Free first trips we can't tell about, because the trip is no longer stored: ${paid.trips.gone}.</p>`:''}`:''}
<h2>Visitors</h2>
${came?visitorTables(came,labels):UNREAD}
<h2>Members</h2>
${paid?html`${memberTable(paid,labels)}<p class="small">A member is somebody whose plan covers him now, shown on the day he paid. After a refund he is out at once.</p>`:UNREAD}
${hand?form(/^\d{4}-\d{2}-\d{2}$/.test(asked)&&hand.week.some(one=>one.day===asked)?asked:today,hand,today):html`<h2>Money and hours</h2>${UNREAD}`}
<h2>What is counted</h2>
<p class="small">A visitor is one browser's first arrival while something is on sale: by a link of ours, or from a search that led past the home page. Days are Pacific. Nobody who is signed in is counted, and nobody whose browser sends Do Not Track or Global Privacy Control, keeps nothing, or is too old to be counted only once. So the true number is higher. A person with two browsers counts twice.</p>
</main>
</body>
</html>
`.value,status,'en');
}

// Whoever isn't an admin goes on to the answer that any unknown address has.
scorecard.use(PATH,rateLimit('PUBLIC_LIMITER','scorecard'),async(c,next)=>{
  if(await adminSignedIn(c))c.set('sealed',true);   // forms to ourselves only, no referrer; and the two routes below answer
  await next();
});
scorecard.get(PATH,(c,next)=>c.get('sealed')?page(c):next());
/** A number of the form with two decimals at most; null for an empty field, undefined for anything else. */
const typedNumber=(value:unknown,max:number):number|null|undefined=>{
  const text=String(value??'').trim().replace(/^\$/,'');
  return text===''?null:/^\d{1,6}(\.\d{1,2})?$/.test(text)&&Number(text)<=max?Number(text):undefined;
};
scorecard.post(PATH,async(c,next)=>{
  if(!c.get('sealed'))return next();
  if(!fromThisSite(c.req.raw,c.var.extraOrigins))return page(c,'That didn\'t come from this page. Nothing was saved.',403);
  const input:Record<string,unknown>=Number(c.req.header('content-length')??0)<=1024?await c.req.parseBody().catch(()=>({})):{};
  const day=String(input.day??''),spend=typedNumber(input.spend,100000),worked=typedNumber(input.hours,24),real=/^20\d{2}-\d{2}-\d{2}$/.test(day)&&!Number.isNaN(Date.parse(day+'T12:00:00Z'))&&new Date(day+'T12:00:00Z').toISOString().slice(0,10)===day;
  if(!real||day>dayOf(Date.now())||day<'2026-12-01')return page(c,'Choose a day up to today. Nothing was saved.',400);
  if(spend===undefined||worked===undefined)return page(c,'Type plain numbers, such as 12.50 for the money and 1.5 for the hours, 24 at most. Nothing was saved.',400);
  try{await type(c.env,{day,spend_cents:spend===null?null:Math.round(spend*100),minutes:worked===null?null:Math.round(worked*60)});}catch{return page(c,'It could not be saved. Try again.',503);}
  return new Response(null,{status:303,headers:{Location:PATH,'Cache-Control':'private, no-store'}});
});
