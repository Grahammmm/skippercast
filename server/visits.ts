// The visitor count (K-18): daily totals in D1 and nothing about a single visit. No id, address, browser text or time of day is stored; a row is a day (Pacific),
// a code, a page family and a kind of phone, with a number that goes up. How people go is a total of its own (visit_way), so nothing ties the answer to the arrival.
//
// It counts only with VISIT_COUNT="true", which is set once the privacy notice that names it is live. Without it no page is marked, no request is made and no
// row is written. With it a visit counts while something is on sale (onSale, plans.ts), from somebody who isn't signed in and sends no opt-out.
// The browser's part is web/visit.ts, the list of codes web/visit-codes.ts, the page that shows the totals server/scorecard.ts.
import {onSale} from './plans.ts';
import {dayOf} from './coverage.ts';
import {ClientError} from './errors.ts';
import {db} from './http.ts';
import {CODES,codeOf,PAGES,PHONES,WAYS} from '../web/visit-codes.ts';
import type {Code} from '../web/visit-codes.ts';
import type {Env} from './env.ts';

/** The setting. */
export const countOn=(env:Env):boolean=>env.VISIT_COUNT?.trim()==='true';
/** The browser asks not to be counted; it says so with every request too. The same values as web/opted-out.ts. */
export const optedOutBy=(request:Request):boolean=>['1','yes'].includes(request.headers.get('DNT')??'')||request.headers.get('Sec-GPC')==='1';
/** Whether a visit counts now. The database is asked last. */
export const counting=async(env:Env,request:Request,now:number):Promise<boolean>=>countOn(env)&&!optedOutBy(request)&&await onSale(env,now)!==null;

const one=<T extends string>(list:readonly T[],value:unknown):T=>{if(!(list as readonly unknown[]).includes(value))throw new ClientError('invalid visit');return value as T;};
const exactly=(input:Record<string,unknown>,keys:string):boolean=>Object.keys(input).sort().join()===keys;
/** Counts what the browser says: an arrival {code,page,phone}, or the way he goes {code,way}. An unknown code is `other`; anything else that is wrong is refused. */
export async function count(env:Env,input:Record<string,unknown>,now:number):Promise<void>{
  const day=dayOf(now),code=codeOf(input.code);
  if(exactly(input,'code,way')){
    await db(env).prepare('INSERT INTO visit_way(day,code,way,visits) VALUES(?,?,?,1) ON CONFLICT(day,code,way) DO UPDATE SET visits=visits+1').bind(day,code,one(WAYS,input.way)).run();
    return;
  }
  if(!exactly(input,'code,page,phone'))throw new ClientError('invalid visit');
  await db(env).prepare('INSERT INTO visit_total(day,code,page,phone,visits) VALUES(?,?,?,?,1) ON CONFLICT(day,code,page,phone) DO UPDATE SET visits=visits+1').bind(day,code,one(PAGES,input.page),one(PHONES,input.phone)).run();
}
/** An order of this buyer keeps the link he first came by: not while nothing is counted, because the notice isn't live then, and not under an opt-out. */
export const keepsCode=(env:Env,request:Request):boolean=>countOn(env)&&!optedOutBy(request);
export const orderCode=(env:Env,request:Request,text:unknown):Code|null=>keepsCode(env,request)?codeOf(text):null;

const NAMES:Partial<Record<Code,string>>={txt:'Our texts',ig:'Instagram',fb:'Facebook',qr:'Printed QR code',club:'The club',ramp:'The ramp',search:'Search',other:'Other'};
/** Every code with its label: VISIT_LABELS, JSON {"code":"label"}, over neutral ones. A setting that can't be read changes nothing. */
export function labelsOf(env:Env):Record<Code,string>{
  const all=Object.fromEntries(CODES.map(code=>[code,NAMES[code]??`${code[0]==='f'?'Forum':'Counter'} ${code.slice(1)}`])) as Record<Code,string>;
  if(!env.VISIT_LABELS?.trim())return all;
  try{
    const set=JSON.parse(env.VISIT_LABELS) as Record<string,unknown>;
    for(const code of CODES){const label=set[code];if(typeof label==='string'&&label.trim())all[code]=label.trim().slice(0,60);}
  }catch{console.error(JSON.stringify({event:'visit_labels_unreadable'}));}
  return all;
}
