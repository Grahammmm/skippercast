// Sign-in by email link (K-09, PRODUCT 10.1). A link carries 256 random bits; only their sha256 is stored, for 15 minutes, and one tap uses
// it up. Asking for a link never looks at accounts, so neither the answer nor its time can tell whether an address has one: that is
// read only when the link is used, by someone who has the mailbox. An address is stored with an account once its link was used.
import {AuthError,newUserId} from './auth.ts';
import {budget,db,hash} from './http.ts';
import {RateLimited} from './errors.ts';
import {LINK_COPY} from '../web/email-link-copy.ts';
import {html} from './advisor/pages/render.ts';
import type {EmailMessage} from './email.ts';
import type {Env} from './env.ts';

export const LINK_SECONDS=900;
/** Links one caller may ask for, and letters one address gets, in 15 minutes. Not by the day: then a stranger could use up somebody's letters for a day, and the counter would keep a hash of the address as long. */
export const CALLER_LIMIT=10,ADDRESS_LIMIT=3;
/** Hex, 64 characters: Cloudflare's own logs recognise it as an id and leave it out of addresses. */
export const LINK_TOKEN=/^[0-9a-f]{64}$/;
const seconds=()=>Math.floor(Date.now()/1000);
const iso=()=>new Date().toISOString();

/** The address as it is stored: ASCII, lower case. Checked before lowering: some letters outside ASCII turn into one inside it. */
export function cleanEmail(value:unknown):string{
  const email=typeof value==='string'?value.trim():'';
  if(email.length>254||!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(email))throw new AuthError('enter a valid email address');
  return email.toLowerCase();
}
/** "p…@example.com": enough to know one's own address by. */
export const maskEmail=(email:string):string=>email[0]+'…'+email.slice(email.lastIndexOf('@'));

/** True when this address may get another letter. A refusal is not told: it would show that somebody asked for this address before. Links that add it to an account count apart: its owner can't use a stranger's, so they mustn't use up his. */
async function mayWrite(env:Env,email:string,add:boolean):Promise<boolean>{
  try{await budget(env,(add?'email-add:':'email-to:')+email,ADDRESS_LIMIT,LINK_SECONDS);return true;}catch(error){if(error instanceof RateLimited)return false;throw error;}
}
/** Makes and stores a link and returns its letter; null past the address's limit, after the same work. `account`: add the address to it, instead of signing in. */
export async function makeLink(env:Env,email:string,account:string|null,origin:string,language:'en'|'es'):Promise<EmailMessage|null>{
  const token=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join(''),free=await mayWrite(env,email,account!==null);
  const stored=await db(env).prepare('INSERT INTO email_links(id,email,user_id,expires_at) SELECT ?,?,?,? WHERE ?=1 AND (? IS NULL OR EXISTS (SELECT 1 FROM users WHERE id=?))').bind(await hash(token),email,account,seconds()+LINK_SECONDS,free?1:0,account,account).run();
  // Past the limit, or the account was deleted meanwhile: then its address isn't stored again.
  if(!stored.meta.changes)return null;
  const mail=LINK_COPY[language].mail,url=`${origin}/sign-in/${token}${language==='es'?'?lang=es':''}`;
  const [subject,text,button]=account?[mail.addSubject,mail.addText,mail.addButton]:[mail.subject,mail.text,mail.button];
  return {key:await hash(token),kind:'sign-in',to:email,subject,text:`${text}\n\n${url}\n\n${mail.life}\n${mail.ignore}\n`,
    html:html`<!doctype html><html lang="${language}"><body><p>${text}</p><p><a href="${url}">${button}</a></p><p>${mail.life}</p><p>${mail.ignore}</p></body></html>`.value};
}

export interface OpenLink {email:string;user_id:string|null}
/** The link while it is good. Reads only. */
export async function openLink(env:Env,token:string):Promise<OpenLink|null>{
  return LINK_TOKEN.test(token)?db(env).prepare('SELECT email,user_id FROM email_links WHERE id=? AND expires_at>?').bind(await hash(token),seconds()).first<OpenLink>():null;
}
/** Uses the link up. Of two taps at once, one gets it. */
async function takeLink(env:Env,token:string):Promise<OpenLink|null>{
  return db(env).prepare('DELETE FROM email_links WHERE id=? AND expires_at>? RETURNING email,user_id').bind(await hash(token),seconds()).first<OpenLink>();
}
/** The account of the link's address, made now if it has none. Null: the link is no longer good. One transaction, so of two taps at once one gets it, and the address can't change hands in between. The address's other links stay good for their 15 minutes: they are in the same mailbox, and past the limit no new one comes. */
export async function signInByLink(env:Env,token:string):Promise<string|null>{
  const d=db(env),fresh=newUserId(),at=iso(),good='FROM email_links WHERE id=? AND expires_at>? AND user_id IS NULL',link=[await hash(token),seconds()] as const;
  const [,,found]=await d.batch<{user_id:string}>([d.prepare('INSERT INTO account_email(user_id,email,verified_at) SELECT ?,email,? '+good+' ON CONFLICT(email) DO NOTHING').bind(fresh,at,...link),
    d.prepare('INSERT INTO users(id,created_at,display_name) SELECT ?,?,NULL WHERE EXISTS (SELECT 1 FROM account_email WHERE user_id=?)').bind(fresh,at,fresh),
    d.prepare('SELECT user_id FROM account_email WHERE email=(SELECT email '+good+')').bind(...link),
    d.prepare('DELETE '+good).bind(...link)]);
  return found!.results[0]?.user_id??null;
}
/** Adds the link's address to `account`, in place of the one it had. False: the link is no longer good, or another account has the address. Two accounts are never joined. */
export async function addByLink(env:Env,token:string,account:string):Promise<boolean>{
  const link=await takeLink(env,token);
  if(!link||link.user_id!==account)return false;
  const d=db(env),[added]=await d.batch([d.prepare('INSERT INTO account_email(user_id,email,verified_at) SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM users WHERE id=?) AND NOT EXISTS (SELECT 1 FROM account_email WHERE email=? AND user_id<>?) ON CONFLICT(user_id) DO UPDATE SET email=excluded.email,verified_at=excluded.verified_at')
    .bind(account,link.email,iso(),account,link.email,account),
    // Links from before must not open the account that has the address now.
    d.prepare('DELETE FROM email_links WHERE email=? AND EXISTS (SELECT 1 FROM account_email WHERE user_id=? AND email=?)').bind(link.email,account,link.email)]);
  return added!.meta.changes>0;
}

export async function accountEmail(env:Env,account:string):Promise<string|null>{
  return (await db(env).prepare('SELECT email FROM account_email WHERE user_id=?').bind(account).first<{email:string}>())?.email??null;
}
/** The links of an account: the ones that add an address to it, and the ones that sign in with its address. */
const LINKS_OF='email_links WHERE user_id=? OR email IN (SELECT email FROM account_email WHERE user_id=?)';
export async function exportEmail(d:D1Database,account:string){
  return {email:await d.prepare('SELECT email,verified_at FROM account_email WHERE user_id=?').bind(account).first(),
    email_links:(await d.prepare('SELECT email,expires_at FROM '+LINKS_OF).bind(account,account).all()).results};
}
/** The address and every open link, in this order. */
export const forgetEmail=(d:D1Database,account:string):D1PreparedStatement[]=>
  [d.prepare('DELETE FROM '+LINKS_OF).bind(account,account),d.prepare('DELETE FROM account_email WHERE user_id=?').bind(account)];
