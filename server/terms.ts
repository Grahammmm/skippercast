// The terms tick of an account (K-09, PRODUCT 10.2): asked before a trip is saved and before "within" or "close" shows. The words and
// their version are web/trip-page-terms.ts; a new version asks again. A trip saved earlier is watched all the same: a missing tick takes
// only the "within" out of a message, never a warning, "could not check" or "above limits".
import {createMiddleware} from 'hono/factory';
import {db,json} from './http.ts';
import {TRIP_TERMS} from '../web/trip-page-terms.ts';
import type {AppEnv,Env} from './env.ts';

/** SQL: the account whose id is in the column `account` has ticked the version bound. */
export const TICKED=(account:string):string=>`EXISTS (SELECT 1 FROM terms_acceptance a WHERE a.account=${account} AND a.version=?)`;

export async function termsAccepted(env:Env,account:string):Promise<boolean>{
  return Boolean(await db(env).prepare('SELECT 1 AS x FROM terms_acceptance WHERE account=? AND version=?').bind(account,TRIP_TERMS.version).first());
}
/** Stores the tick with the box's words as they were shown. A second tick of the same version keeps the first. Nothing for an account that is gone. */
export async function acceptTerms(env:Env,account:string,language:'en'|'es'):Promise<void>{
  await db(env).prepare('INSERT INTO terms_acceptance(id,account,version,words,language,accepted_at) SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM users WHERE id=?) ON CONFLICT(account,version) DO NOTHING')
    .bind(crypto.randomUUID(),account,TRIP_TERMS.version,TRIP_TERMS[language].box,language,new Date().toISOString(),account).run();
}
/** The account closes: its ticks stay as proof under a random id that leads nowhere (PRODUCT 13.1). */
export const closeTerms=(d:D1Database,account:string):D1PreparedStatement=>
  d.prepare('UPDATE terms_acceptance SET account=?,closed_at=? WHERE account=?').bind('closed-'+crypto.randomUUID(),new Date().toISOString(),account);
/** Ticks of accounts that closed four years ago or longer. */
export function pruneTerms(d:D1Database,now:number):D1PreparedStatement{
  const cutoff=new Date(now);cutoff.setUTCFullYear(cutoff.getUTCFullYear()-4);
  return d.prepare('DELETE FROM terms_acceptance WHERE closed_at<?').bind(cutoff.toISOString());
}

/** On every route that saves a trip, after the session. 428: something has to be done first. */
export const requireTerms=createMiddleware<AppEnv>(async(c,next)=>{
  if(!await termsAccepted(c.env,c.var.owner))return json({error:'Accept the terms before saving a trip.',terms_needed:TRIP_TERMS.version},428);
  await next();
});

/** A trip message (server/alert-policy.ts alertMessage) for someone who hasn't ticked: the same, without a "within". When the messages change, change it here. */
export const untilTicked=(message:string):string=>message.replace(/^No longer within saved limits/,'Now above saved limits')
  .replace(/^within limits(?=\. )/m,'Tick the terms in SkipperCast to see how this trip compares with your limits')
  .replace('Within your numerical preferences; this does','This does');
/** The stored assessment of a trip for the app, without a result: digest.ts names the status `terms`. */
export function assessmentUntilTicked(stored:string|null):string|null{
  try{
    const {call:_call,...assessment}=JSON.parse(stored??'null');
    return JSON.stringify(assessment.status==='within limits'?{...assessment,status:'terms'}:assessment);
  }catch{return null;}
}
