// Proof of permission for a submitted catch, in its own Durable Object so it
// outlives a takedown and a restore of the photo inbox. A No or an unanswered
// invitation never gets here. No photo, fingerprint, device or address does.
const kinds=['posted','withdrawn','declined'];
// Any four years contain one leap day.
export const retain=1461*86400000;
// An agreement opens AI on one browser for a year, then it is asked again.
export const term=365*86400000;
const last="MAX(created,COALESCE((SELECT MAX(at) FROM events e WHERE e.id=r.id AND kind='posted'),0))";

export async function call(store,body){
  const res=await store.get(store.idFromName('private')).fetch('https://internal.invalid/private',{
    method:'POST',body:JSON.stringify(body),signal:AbortSignal.timeout(2500)});
  if(!res.ok)throw Error('Private store unavailable');
  return res.json();
}

export class ChatConsent {
  constructor(ctx){
    this.storage=ctx.storage;
    this.sql=(q,...args)=>[...ctx.storage.sql.exec(q,...args)];
    // The wording version denotes every confirmation on that form.
    this.sql('CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, created INTEGER NOT NULL, version TEXT NOT NULL, credit TEXT NOT NULL)');
    this.sql('CREATE TABLE IF NOT EXISTS events (id TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (id,kind,at))');
    this.sql('CREATE TABLE IF NOT EXISTS agreements (id TEXT PRIMARY KEY, at INTEGER NOT NULL, version TEXT NOT NULL, terms TEXT NOT NULL, optout INTEGER)');
  }
  // Four years after the last post, or after the submission if never posted.
  // For an agreement, four years after the last day it could be used.
  clean(now){
    this.sql('DELETE FROM records AS r WHERE '+last+'<=?',now-retain);
    this.sql('DELETE FROM events WHERE id NOT IN (SELECT id FROM records)');
    this.sql('DELETE FROM agreements WHERE at<=?',now-term-retain);
  }
  async schedule(){
    const [{next}]=this.sql('SELECT MIN(due) AS next FROM (SELECT '+last+'+? AS due FROM records r ' +
      'UNION ALL SELECT at+? FROM agreements)',retain,term+retain);
    if(next!=null && (await this.storage.getAlarm()??Infinity)>next)await this.storage.setAlarm(next);
  }
  async alarm(){
    this.clean(Date.now());
    await this.schedule();
  }
  async fetch(req){
    const input=await req.json();
    const result=this.storage.transactionSync(()=>{
      const now=Date.now();
      this.clean(now);
      return this.dispatch(input,now);
    });
    await this.schedule();
    return Response.json(result,{headers:{'Cache-Control':'no-store'}});
  }
  dispatch({op,id,at,version,terms,events,ids},now){
    if(op==='agree'){
      this.sql('INSERT INTO agreements VALUES (?,?,?,?,NULL)',id,at,version,terms);
      return {status:201};
    }
    if(op==='optout')return {status:this.sql('UPDATE agreements SET optout=COALESCE(optout,?) WHERE id=? RETURNING id',now,id).length?204:404};
    if(op==='view'){
      const [agreement]=this.sql('SELECT *,at+? AS until FROM agreements WHERE id=?',term+retain,id);
      if(agreement)return {status:200,agreement};
      const [record]=this.sql('SELECT *,'+last+'+? AS until FROM records r WHERE id=?',retain,id);
      return record?{status:200,record,events:this.sql('SELECT kind,at FROM events WHERE id=? ORDER BY at,kind',id)}:{status:404};
    }
    if(op!=='sync')return {status:404};
    // Every message repeats the whole record, so a retry or an event that
    // arrives first still leaves a complete one. The first copy wins.
    for(const {id,created,version,credit,kind,at} of events){
      this.sql('INSERT OR IGNORE INTO records VALUES (?,?,?,?)',id,created,version,credit);
      if(kinds.includes(kind))this.sql('INSERT OR IGNORE INTO events VALUES (?,?,?)',id,kind,at);
    }
    const known=this.sql("SELECT id,(SELECT MAX(at) FROM events e WHERE e.id=r.id AND kind='posted') AS posted," +
      "EXISTS(SELECT 1 FROM events e WHERE e.id=r.id AND kind<>'posted') AS removed " +
      'FROM records r WHERE id IN (SELECT value FROM json_each(?))',JSON.stringify(ids));
    return {status:200,known};
  }
}
