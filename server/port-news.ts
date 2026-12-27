// "Tell me when this covers [port]" (K-11): an address, a port and the time, for the ports whose region is not active yet. It is off and stores nothing until
// the free limits count (server/cover.ts) and this deployment has a sender (server/email.ts), which comes only with the new privacy notice. It counts once its link was confirmed; the same link, in every
// letter, takes it off again. So the link's token is stored as it is: a later letter has to carry it, and all it can do is confirm or remove this one row.
import ports from '../catalog/home-ports.json' with {type:'json'};
import {budget,db,hash} from './http.ts';
import {RateLimited} from './errors.ts';
import {ADDRESS_LIMIT,LINK_SECONDS,LINK_TOKEN} from './email-sign-in.ts';
import {html} from './advisor/pages/render.ts';
import {NEWS_COPY} from './port-news-copy.ts';
import {PLAN_COPY} from './plan-copy.ts';
import {regionById} from './config.ts';
import type {EmailMessage} from './email.ts';
import type {Env} from './env.ts';

/** In the place of a port: "write to me when a place is free" ("Full for now", K-12). The same list, letter, link and switch. */
export const SEAT='a-free-place';
/** An address that nobody confirmed goes after a week. */
export const CONFIRM_DAYS=7;
const DAY=86400000,iso=(ms:number)=>new Date(ms).toISOString();
export interface PortNews {id:string;email:string;port:string;asked_at:string;confirmed_at:string|null}

/** The name of a port that isn't covered yet, or null. */
export const uncovered=(id:unknown):string|null=>{const port=ports.ports.find(one=>one.id===id);return port&&regionById(port.region)?.status!=='active'?port.name:null;};

/** Stores the wish and returns its letter; null past the address's limit. Asked again for the same port, it is the same row and the same link. */
export async function askNews(env:Env,email:string,port:string,origin:string,language:'en'|'es',now:number):Promise<EmailMessage|null>{
  try{await budget(env,'port-news-to:'+email,ADDRESS_LIMIT,LINK_SECONDS);}catch(error){if(error instanceof RateLimited)return null;throw error;}
  const token=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
  const row=await db(env).prepare('INSERT INTO port_news(id,email,port,asked_at) VALUES(?,?,?,?) ON CONFLICT(email,port) DO UPDATE SET asked_at=excluded.asked_at RETURNING id').bind(token,email,port,iso(now)).first<{id:string}>();
  const copy=NEWS_COPY[language].mail,name=uncovered(port)??port,url=`${origin}/port-news/${row!.id}${language==='es'?'?lang=es':''}`;
  // Asked again it is the same link, but a letter of its own.
  return {key:`${await hash(row!.id)}:${now}`,kind:'port-news',to:email,subject:copy.subject(name),text:`${copy.text(name)}\n\n${url}\n\n${copy.ignore(CONFIRM_DAYS)}\n${copy.remove}\n`,
    html:html`<!doctype html><html lang="${language}"><body><p>${copy.text(name)}</p><p><a href="${url}">${copy.button}</a></p><p>${copy.ignore(CONFIRM_DAYS)}</p><p>${copy.remove}</p></body></html>`.value};
}
const GOOD='(confirmed_at IS NOT NULL OR asked_at>?)';
/** `waits`: it can still be confirmed. One that is too old for that is here until the next prune, and its owner may remove it himself. */
export const readNews=async(env:Env,token:string,now:number):Promise<PortNews&{waits:number}|null>=>
  LINK_TOKEN.test(token)?db(env).prepare('SELECT *,confirmed_at IS NULL AND asked_at>? AS waits FROM port_news WHERE id=?').bind(iso(now-CONFIRM_DAYS*DAY),token).first<PortNews&{waits:number}>():null;
/** True once it counts; a second tap changes nothing. */
export async function confirmNews(env:Env,token:string,now:number):Promise<boolean>{
  if(!LINK_TOKEN.test(token))return false;
  return (await db(env).prepare('UPDATE port_news SET confirmed_at=COALESCE(confirmed_at,?) WHERE id=? AND '+GOOD).bind(iso(now),token,iso(now-CONFIRM_DAYS*DAY)).run()).meta.changes>0;
}
export async function removeNews(env:Env,token:string):Promise<void>{if(LINK_TOKEN.test(token))await db(env).prepare('DELETE FROM port_news WHERE id=?').bind(token).run();}
export const pruneNews=(d:D1Database,now:number):D1PreparedStatement=>d.prepare('DELETE FROM port_news WHERE confirmed_at IS NULL AND asked_at<=?').bind(iso(now-CONFIRM_DAYS*DAY));

const OF='port_news WHERE email IN (SELECT email FROM account_email WHERE user_id=?)';
export const exportNews=async(d:D1Database,account:string)=>(await d.prepare('SELECT email,port,asked_at,confirmed_at FROM '+OF).bind(account).all()).results;
/** With the account that has the address. Before the address itself goes (forgetEmail). */
export const forgetNews=(d:D1Database,account:string):D1PreparedStatement=>d.prepare('DELETE FROM '+OF).bind(account);
