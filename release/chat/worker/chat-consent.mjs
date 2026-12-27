// Proof of permission for a submitted catch, in its own Durable Object so it
// outlives a takedown and a restore of the photo inbox. A No or an unanswered
// invitation never gets here. No photo, fingerprint, device or address does.
const kinds=['posted','withdrawn','declined'];
// Any four years contain one leap day.
export const retain=1461*86400000;
export const dayOf=t=>new Date(t).toISOString().slice(0,10);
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
    // Counts saves of the opt-out day, so a form can prove it shows the latest.
    this.sql('CREATE TABLE IF NOT EXISTS agreements (id TEXT PRIMARY KEY, at INTEGER NOT NULL, version TEXT NOT NULL, terms TEXT NOT NULL, optout TEXT, edits INTEGER NOT NULL DEFAULT 0)');
  }
  // Four years after the last post, or after the submission if never posted.
  // Agreements stay. How long to keep them is the owner's decision.
  clean(now){
    this.sql('DELETE FROM records AS r WHERE '+last+'<=?',now-retain);
    this.sql('DELETE FROM events WHERE id NOT IN (SELECT id FROM records)');
  }
  async schedule(){
    const [{next}]=this.sql('SELECT MIN('+last+')+? AS next FROM records r',retain);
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
  dispatch({op,id,at,version,terms,sent,edits,events,ids},now){
    if(op==='agree'){
      this.sql('INSERT INTO agreements (id,at,version,terms) VALUES (?,?,?,?)',id,at,version,terms);
      return {status:201};
    }
    // The Terms count from the day the guest sent it, not the day we read
    // it. A second entry corrects the first. A guest's calendar can be a
    // day behind UTC.
    if(op==='optout'){
      const [agreement]=this.sql('SELECT at,optout,edits FROM agreements WHERE id=?',id);
      if(!agreement)return {status:404};
      if(!Number.isFinite(Date.parse(sent)) || dayOf(Date.parse(sent))!==sent || sent<dayOf(agreement.at-86400000) || sent>dayOf(now))
        return {status:400};
      // A late retry, or a form opened before the last save, changes nothing.
      // The day alone can't show that: it may have been changed and changed back.
      if(edits!==agreement.edits)return {status:sent===agreement.optout?204:409};
      this.sql('UPDATE agreements SET optout=?,edits=edits+1 WHERE id=?',sent,id);
      return {status:204};
    }
    if(op==='view'){
      const [agreement]=this.sql('SELECT * FROM agreements WHERE id=?',id);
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
