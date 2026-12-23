// The incident hold (K-10, PRODUCT 13.1: nothing about a trip is deleted after an incident). While one stands on a trip or an account, the cleanup, a trip's
// deletion and an account's deletion remove no record of it (server/records.ts). Set and lifted by an admin, with a reason; who and when stay with it.
// The answers name the trip or the open account the admin named, never what is kept of it.
import {ClientError} from './errors.ts';
import {db} from './http.ts';
import type {Env} from './env.ts';

interface HoldRow {id:string;trip_id:string|null;account:string|null;reason:string;set_by:string;set_at:string;lifted_by:string|null;lifted_at:string|null;lift_reason:string|null}
export type HoldView=HoldRow&{account_closed:boolean};
/** The random id of a closed account stays here: beside the reason, it could lead from the person to the records. */
const view=(row:HoldRow):HoldView=>{const closed=row.account?.startsWith('closed-')??false;return {...row,account:closed?null:row.account,account_closed:closed};};
const text=(value:unknown,what:string,max:number):string=>{const v=typeof value==='string'?value.trim():'';if(!v||v.length>max)throw new ClientError(`${what} required, at most ${max} characters`);return v;};

export const listHolds=async(env:Env):Promise<HoldView[]>=>(await db(env).prepare('SELECT * FROM incident_holds ORDER BY lifted_at IS NOT NULL,set_at DESC,id LIMIT 200').all<HoldRow>()).results.map(view);

/** `trip`: its id, also when the account is closed, or the link of its page. `account`: its id or its email address. Null: there is no such trip or account. */
export async function placeHold(env:Env,input:Record<string,unknown>,by:string):Promise<HoldView|null>{
  const reason=text(input.reason,'reason',500),id=crypto.randomUUID(),at=new Date().toISOString();
  if((input.trip===undefined)===(input.account===undefined))throw new ClientError('send a trip or an account');
  const what=input.trip===undefined?text(input.account,'account',254):text(input.trip,'trip',300),page=/\/t\/([A-Za-z0-9_-]{16})(?:[/?#]|$)/.exec(what)?.[1]??what;
  const row=input.trip===undefined
    ?await db(env).prepare('INSERT INTO incident_holds(id,account,reason,set_by,set_at) SELECT ?,id,?,?,? FROM users WHERE id=? OR id=(SELECT user_id FROM account_email WHERE email=?) LIMIT 1 RETURNING *').bind(id,reason,by,at,what,what.toLowerCase()).first<HoldRow>()
    :await db(env).prepare('INSERT INTO incident_holds(id,trip_id,reason,set_by,set_at) SELECT ?,trip,?,?,? FROM (SELECT id AS trip FROM trips WHERE id=? OR page_id=? UNION SELECT trip_id FROM kept_records WHERE trip_id=?) LIMIT 1 RETURNING *').bind(id,reason,by,at,what,page,what).first<HoldRow>();
  return row&&view(row);
}
/** Null: no such hold, or it is lifted already. */
export async function liftHold(env:Env,id:string,input:Record<string,unknown>,by:string):Promise<HoldView|null>{
  const row=await db(env).prepare('UPDATE incident_holds SET lifted_by=?,lifted_at=?,lift_reason=? WHERE id=? AND lifted_at IS NULL RETURNING *').bind(by,new Date().toISOString(),text(input.reason,'reason',500),id).first<HoldRow>();
  return row&&view(row);
}
