// A separate, private Durable Object. Only a successful final confirmation
// reaches save(). An ID, refusal or unanswered invitation creates no row.
import {photoBytes} from './chat-jpeg.mjs';
import {wording,validCredit} from './chat-permission.mjs';
import {call} from './chat-consent.mjs';

const reference=value=>typeof value==='string' && /^[a-f0-9-]{36}$/.test(value);
export const lifetime=10*60000;
// An unposted photo deletes itself after 90 days and its consent record stays
// four years, as G decided on 2026-12-20 (legal question O-12). G or Mike
// records a post by hand.
export const keep=90*86400000;
const retry=5*60000;
const tidy=({posted,...row})=>posted?{...row,posted}:row;

export class ChatInbox {
  constructor(ctx,env){
    this.env=env;
    this.storage=ctx.storage;
    this.sql=(q,...args)=>[...ctx.storage.sql.exec(q,...args)];
    this.sql('CREATE TABLE IF NOT EXISTS submissions (id TEXT PRIMARY KEY, created INTEGER NOT NULL, version TEXT NOT NULL, credit TEXT NOT NULL, photo TEXT NOT NULL)');
    // A spent random form ID blocks replay after a takedown. Never put
    // a photo, fingerprint, credit or device identifier in this table.
    this.sql('CREATE TABLE IF NOT EXISTS used (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
    this.sql('CREATE TABLE IF NOT EXISTS posted (id TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    this.sql('CREATE TABLE IF NOT EXISTS control (id INTEGER PRIMARY KEY, pauses INTEGER NOT NULL)');
    // Written with the photo change it describes, deleted once the separate
    // consent store confirms it. Until then a restore could still lose it.
    this.sql('CREATE TABLE IF NOT EXISTS outbox (body TEXT PRIMARY KEY)');
  }
  queue({id,created,version,credit},kind,at){
    this.sql('INSERT OR IGNORE INTO outbox VALUES (?)',JSON.stringify({id,created,version,credit,...kind && {kind,at}}));
  }
  // The consent store decides what may still be here. After a restore this
  // inbox can hold a photo that was taken down, or forget that one was
  // posted. A photo saved by an older version has no record yet.
  apply(sent,ids,known){
    for(const {body} of sent)this.sql('DELETE FROM outbox WHERE body=?',body);
    for(const {id,posted,removed} of known){
      if(posted)this.sql('INSERT INTO posted VALUES (?,?) ON CONFLICT(id) DO UPDATE SET at=MAX(at,excluded.at)',id,posted);
      if(removed)this.erase(id);
    }
    const found=new Set(known.map(r=>r.id));
    for(const id of ids)if(!found.has(id))this.record(id);
  }
  record(id){
    const [row]=this.sql('SELECT s.id,created,version,credit,at AS posted FROM submissions s LEFT JOIN posted p ON p.id=s.id WHERE s.id=?',id);
    if(row)this.queue(row,row.posted && 'posted',row.posted);
    return row;
  }
  erase(id){
    this.sql('DELETE FROM posted WHERE id=?',id);
    this.sql('DELETE FROM submissions WHERE id=?',id);
  }
  // True only when every record is stored and, for a full pass, every
  // photo held here has been checked. The second round sends new records.
  async sync(full){
    try{
      for(let round=0;round<2;round++){
        const sent=this.sql('SELECT body FROM outbox');
        if(!full && !sent.length)return true;
        const ids=full?this.sql('SELECT id FROM submissions').map(r=>r.id):[];
        const {known}=await call(this.env.CHAT_CONSENT,{op:'sync',events:sent.map(r=>JSON.parse(r.body)),ids});
        this.storage.transactionSync(()=>this.apply(sent,ids,known));
        if(known.length===ids.length)return true;
      }
    }catch{ /* Keep the queue. The alarm tries again. */ }
    return false;
  }
  async schedule(){
    const [{next}]=this.sql('SELECT MIN(at) AS next FROM (SELECT expires AS at FROM used UNION ALL ' +
      'SELECT created+? FROM submissions WHERE id NOT IN (SELECT id FROM posted))',keep);
    const now=Date.now(),waiting=this.sql('SELECT 1 FROM outbox LIMIT 1').length?now+retry:Infinity;
    // Anything already due is waiting for the consent store. Don't spin.
    const at=Math.min(next==null?Infinity:next<=now?now+retry:next,waiting);
    if((await this.storage.getAlarm()??Infinity)>at)await this.storage.setAlarm(at);
  }
  // Call only after a full sync. Deletion can't be undone, and only the
  // consent store still knows about a post that a restore forgot.
  clean(now){
    this.sql('DELETE FROM submissions WHERE created<=? AND id NOT IN (SELECT id FROM posted)',now-keep);
  }
  async alarm(){
    this.sql('DELETE FROM used WHERE expires<=?',Date.now());
    if(await this.sync(true))this.clean(Date.now());
    await this.schedule();
  }
  async fetch(req){
    const input=await req.json();
    const review=['list','view','posted'].includes(input.op);
    const checked=!review || await this.sync(true);
    const result=checked?this.storage.transactionSync(()=>{
      const now=Date.now();
      if(review)this.clean(now);
      return this.dispatch(input,now);
    }):{status:503};
    // 204 promises that no restore of this inbox can undo a takedown or a
    // post. 202 means it is done here, but the consent store doesn't have it.
    if(['save','posted','remove'].includes(input.op) && !await this.sync() && result.status===204)result.status=202;
    // On every contact, so a photo saved by an older version gets a date too.
    await this.schedule();
    return Response.json(result,{headers:{'Cache-Control':'no-store'}});
  }
  dispatch(item,now){
    const {op,id,pauseCount}=item;
    if(op==='pause'){
      if(!Number.isSafeInteger(pauseCount) || pauseCount<1)return {status:400};
      // A late message from an older pause cannot reopen intake.
      this.sql('INSERT INTO control VALUES (1,?) ON CONFLICT(id) DO UPDATE SET pauses=MAX(pauses,excluded.pauses)',pauseCount);
      return {status:204};
    }
    if(op==='list'){
      const before=item.before??Number.MAX_SAFE_INTEGER;
      if(!Number.isSafeInteger(before) || before<1)return {status:400};
      // A sequence independent of the timestamp supports multiple forms
      // confirmed during the same millisecond. A cursor contains no photo.
      const results=this.sql('SELECT s.rowid AS cursor,s.id,created,version,credit,at AS posted FROM submissions s LEFT JOIN posted p ON p.id=s.id WHERE s.rowid<? ORDER BY s.rowid DESC LIMIT 11',before);
      return {status:200,items:results.slice(0,10).map(tidy),next:results.length>10?results[9].cursor:null};
    }
    if(!reference(id))return {status:400};
    if(op==='save'){
      // Verify the last observed pause in the same transaction as the
      // insert. Only a fresh status check after resume sees the new count.
      const last=this.sql('SELECT pauses FROM control WHERE id=1')[0]?.pauses??0;
      if(!Number.isSafeInteger(pauseCount) || pauseCount<last)return {status:404};
      const {expires,version,credit,photo}=item;
      if(!Number.isSafeInteger(expires) || expires<=now || expires>now+lifetime ||
        version!==wording.version || !validCredit(credit) || item.own!==true || item.adult!==true ||
        item.agreed!==true || !photo || photoBytes(photo)!==photo)return {status:400};
      if(this.sql('SELECT id FROM used WHERE id=?',id).length ||
        this.sql('SELECT id FROM submissions WHERE id=?',id).length)return {status:409};
      this.sql('INSERT INTO used VALUES (?,?)',id,expires);
      // The version denotes all three affirmative confirmations.
      this.sql('INSERT INTO submissions VALUES (?,?,?,?,?)',id,now,version,credit,photo);
      this.queue({id,created:now,version,credit});
      return {status:201,id};
    }
    if(op==='view'){
      const [entry]=this.sql('SELECT s.id,created,version,credit,photo,at AS posted FROM submissions s LEFT JOIN posted p ON p.id=s.id WHERE s.id=?',id);
      return entry?{status:200,entry:tidy(entry)}:{status:404};
    }
    if(op==='posted'){
      const row=this.record(id);
      if(!row)return {status:404};
      // A second tap is not a second post. The record keeps every date.
      if(row.posted && now-row.posted<86400000)return {status:204};
      this.sql('INSERT OR REPLACE INTO posted VALUES (?,?)',id,now);
      this.queue(row,'posted',now);
      return {status:204};
    }
    if(op==='remove'){
      if(!['withdrawn','declined'].includes(item.kind))return {status:400};
      const row=this.record(id);
      if(!row)return {status:404};
      this.queue(row,item.kind,now);
      this.erase(id);
      return {status:204};
    }
    return {status:404};
  }
}
