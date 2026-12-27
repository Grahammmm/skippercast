// What the paid trip watch gets from outside: the ways a person switched on, the two ways out beside push, and Graham. K-13 brings the first, S-05 texts, S-06 email, K-20 and S-09 the last, #4971 the log of what people took back.
// Who is a member and where he agrees and pays is worked out from the rows (coverage.ts, plans.ts) unless something is plugged in here instead, as the tests do.
// On the live site nothing is, and without the settings of cover.ts and sale.ts nobody is a member: every trip gets the free alerts of trips.ts as before.
// What a trip is covered by, member or not, is decided in cover.ts from what is plugged in here.
import type {Channel,Member,Remedy} from './trip-schedule.ts';
import type {EmailSender} from './email.ts';
import type {Env} from './env.ts';
import type {TripRow} from './types.ts';

export interface TripMember {
  /** The ways he has switched on. One without a sender here, or push without a phone, counts as not switched on. */ channels:readonly Channel[];
  /** He ticked bad news by text at any hour. */ anyHour:boolean;
  /** One for all his trips, or by trip: a first free trip stands beside others that get warnings only. */ plan:Member['plan']|((trip:TripRow)=>Member['plan']);
  /** Epoch ms: member without a break since. Before it he had the free alerts, so no message of the schedule can have been missed. */ since:number;
  /** The last day his cover holds, Pacific, "YYYY-MM-DD": whoever saves a trip that ends later is told so first. Null or absent: no end is known, as with a plan that renews. */ until?:string|null;
  /** We have said that the service ends: no missed message moves his end any more. */ stops?:boolean}
/** What a sender says of one message. `open`: handed over, and a receipt will tell. `id`: the provider's own for it. */
export type Answer={status:'accepted'|'open';id:string}|{status:'failed'};
/** The sender finds the number or the address of `owner` itself: neither passes through here. `ref` is ours, new for each try, for a receipt that comes before the answer. */
export interface Outgoing {owner:string;ref:string;subject:string;body:string}
export interface Sender {send(env:Env,message:Outgoing):Promise<Answer>; /** False: this deployment has it switched off. Without it, it is on. */ on?(env:Env):boolean;
  /** Writes into the owner's messages what this sender has learnt of them since. Asked right before it is decided whether one is tried again. */ settle?(env:Env,owner:string):Promise<void>}
export interface Plugs {
  /** Null: whoever has paid cover (coverage.ts), and nobody is asked for where there are no plans. If it throws, the owner's check fails and is tried again. */ memberOf:((env:Env,owner:string,now:number)=>Promise<TripMember|null>)|null;
  /** K-13: the ways someone who doesn't pay has switched on. Null: push, and email if he has an address. */ waysOf:((env:Env,owner:string,now:number)=>Promise<Pick<TripMember,'channels'|'anyHour'>>)|null;
  /** K-13: another account with his telephone number has used up its free first trip (free_trip.began_at). Null: only the account counts. */ freeTripUsed:((env:Env,owner:string)=>Promise<boolean>)|null;
  /** Our consent page, a path of this site, and whether a seat is free. Null: plans.ts answers, and where nothing is on sale there is no offer anywhere. */ consent:{path:string;seats(env:Env):Promise<boolean>}|null;
  text:Sender|null; email:Sender|null;
  /** Tests only: takes the sign-in links and the letters for other ports in place of server/email.ts. No setting of a deployment can put anything here. */ letters:EmailSender|null;
  /** What Graham has to know or do, in plain words that name nobody; `at`: epoch ms. The same as K-20's. If it throws or takes too long it is called again. */ tellGraham:((env:Env,what:{at:number;words:string})=>Promise<void>)|null;
  /** The removal log of #4971 (server/shared/removals), outside the database, so that a restore can't undo it: a renewal that was cancelled, and our end of the service. `who` is our own order id or the moment cover ends, never a person. True: noted. Null: nobody is offered a renewal and none is charged (renewal.ts). After a restore each note goes to `stopAgain` there. */ noteStop:((env:Env,what:{who:string;at:number})=>Promise<boolean>)|null;
  /** What we do about a missed message, in the words of the terms. Null: the apology leaves it out. */ promises:Record<Remedy,string>|null;

  /** A sender that has not answered after this long counts as open, ms. */ waitMs:number}
export const plugs:Plugs={memberOf:null,waysOf:null,freeTripUsed:null,consent:null,text:null,email:null,letters:null,tellGraham:null,noteStop:null,promises:{'renewal 30 days later':'Your end or renewal date moves 30 days later.','free trip given again':'You get another free watched trip.'},waitMs:12000};
/** True once he was told. Nothing it throws is logged: it could name somebody. */
export async function tellGraham(env:Env,what:{at:number;words:string}):Promise<boolean>{
  const {tellGraham:tell,waitMs}=plugs;if(!tell)return false;
  let timer:ReturnType<typeof setTimeout>|null=null;
  try{return await Promise.race([tell(env,what).then(()=>true),new Promise<false>(late=>{timer=setTimeout(()=>late(false),waitMs);})]);}catch{return false;}finally{clearTimeout(timer);}
}
/** The sender for trip messages by email, or null where it is off. Two deployments' settings can meet in one isolate while they are being changed, so it is asked of the env of the request at hand. */
export const emailOf=(env:Env):Sender|null=>plugs.email&&(plugs.email.on?.(env)??true)?plugs.email:null;
