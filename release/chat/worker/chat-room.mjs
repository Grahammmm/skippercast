// One SQLite Durable Object for the whole site. Only the Worker binding can
// reach it. No raw address, cookie, question, trip or photo enters this API.
import {budget,funding} from './chat-budget.mjs';
const minute=60000,hour=60*minute,day=24*hour;
const limits={fresh:[10,30,100],returning:[30,120,600],owner:[90,600,3000]};
const aiLimits={fresh:[3,10,30],returning:[40,40,150],owner:[300,300]};
const photos={fresh:3,returning:10,owner:50};
// Tokens a day for the danger reader. Cloudflare gives every account 10,000
// free neurons a day, 2.89 million tokens of this model at 3,455 neurons a
// million. Stay below, so the reader never costs anything on any plan.
// https://developers.cloudflare.com/workers-ai/platform/pricing/
const readerTokens=2500000;
const date=t=>new Date(t).toISOString().slice(0,10);
const seconds=(at,now)=>Math.ceil(Math.max(0,at-now)/1000);

export class ChatRoom {
  constructor(ctx){
    this.storage=ctx.storage;
    this.sql=(query,...values)=>[...ctx.storage.sql.exec(query,...values)];
    this.sql('CREATE TABLE IF NOT EXISTS state (id TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER)');
    this.sql('CREATE INDEX IF NOT EXISTS expiry ON state(expires)');
  }
  read(id){
    const [row]=this.sql('SELECT value FROM state WHERE id=?',id);
    return row && JSON.parse(row.value);
  }
  write(id,value,expires=null){
    this.sql('INSERT OR REPLACE INTO state VALUES (?,?,?)',id,JSON.stringify(value),expires);
  }
  async cleanup(now){
    this.sql('DELETE FROM state WHERE expires<=?',now);
    const [{next}]=this.sql('SELECT MIN(expires) AS next FROM state');
    if(next!=null)await this.storage.setAlarm(next);
  }
  alarm(){return this.cleanup(Date.now());}

  async fetch(request){
    const input=await request.json();
    const now=Date.now();
    const result=this.storage.transactionSync(()=>{
      this.sql('DELETE FROM state WHERE expires<=?',now);
      return this.dispatch(input,now);
    });
    // An idle bucket expires too. Never extend an earlier alarm by adding
    // a later event. The next alarm also rechecks for a moved deadline.
    const [{next}]=this.sql('SELECT MIN(expires) AS next FROM state');
    if(next!=null && (await this.storage.getAlarm()??Infinity)>next)await this.storage.setAlarm(next);
    return Response.json(result);
  }

  dispatch(input,now){
    const {op,tier,device,network,turnstile,challenge}=input;
    if(op==='pause' || op==='resume'){
      this.write('paused',op==='pause');
      if(op==='resume')return {status:204};
      const pauseCount=(this.read('pauses')??0)+1;
      this.write('pauses',pauseCount);
      return {status:204,pauseCount};
    }
    const today='daily:'+date(now);
    const counts=this.read(today)??{day:date(now),actions:0,limited:0,challenges:0};
    if(op==='report'){
      // Even on a day with no AI use, say what this month's budget is.
      counts.ai=budget(this,now,input.funding).report();
      return {status:200,counts};
    }
    // A pending call can settle even if the operator has since paused.
    if(op==='settle' || op==='credit')return budget(this,now)[op](input);
    if(this.read('paused'))return {status:404};
    if(op==='status')return {status:204,pauseCount:this.read('pauses')??0,funded:funding(now,input.funding)>0};
    if(op==='invite'){
      // Simultaneous tabs can both hold an older visit cookie. This count
      // uses the existing device limit window and has no photo identifier.
      const key='invite:'+device;
      if(this.read(key))return {status:429};
      this.write(key,1,now+day);
      return {status:204};
    }
    if(op==='read' || op==='unread'){
      const reader=counts.reader??={checks:0,tokens:0,unanswered:0,stopped:0};
      const save=result=>{this.write(today,counts,now+31*day);return result;};
      if(op==='unread'){reader.unanswered++;return save({status:204});}
      if(!Object.hasOwn(limits,tier) || !Number.isSafeInteger(input.tokens) || input.tokens<1)return {status:400};
      // As many as there are answers to give, for the device and its address.
      // No wait and no challenge: a refusal leaves the word rule in charge.
      const rows=[['read:'+device,limits[tier].map((max,i)=>[[minute,hour,day][i],max])],
        ...tier==='owner'?[]:[['read-ip:'+network,[[hour,300]]]]].map(([id,windows])=>
        ({id,windows,times:(this.read(id)??[]).filter(t=>t>now-day)}));
      if(rows.some(({windows,times})=>windows.some(([ms,max])=>times.length>=max && times.at(-max)+ms>now)))return {status:429};
      if(reader.tokens+input.tokens>readerTokens){reader.stopped++;return save({status:402});}
      for(const {id,times} of rows)this.write(id,[...times,now],now+day);
      reader.checks++;reader.tokens+=input.tokens;
      return save({status:204});
    }
    const ai=op==='ai',photo=ai && input.photo===true;
    const personal=(ai?'ai:':'rules:')+device,shared=(ai?'ai-ip:':'ip:')+network;
    // Owner devices have their own allowance. The network pool applies
    // across all returning and new guests, including guests without cookies.
    const ids=tier==='owner'?[personal]:[personal,shared];
    if(photo)ids.push('photo:'+device);
    if(op==='widget' || op==='verify' || op==='passed'){
      for(const id of [...ids,'ai:'+device,'photo:'+device,...tier==='owner'?[]:['ai-ip:'+network]]){
        const key='check:'+id,held=this.read(key);
        if(op==='widget' && held && !held.done)return {status:204};
        if(!held || held.done || held.challenge!==challenge)continue;
        if(op==='verify'){
          if(held.retry>now)return {status:429};
          this.write(key,{...held,retry:now+10000},held.until);
        }else this.write(key,{...held,done:true},held.until-minute);
        return {status:204};
      }
      return {status:403};
    }
    if(!(ai || op==='rules') || !Object.hasOwn(limits,tier))return {status:400};
    const rows=ids.map(id=>{
      const span=id===shared || ai && tier==='owner' && id===personal?hour:day;
      const times=(this.read(id)??[]).filter(t=>t>now-span);
      const windows=id===shared?[[hour,ai?150:300]]:id===personal?
        (ai?aiLimits:limits)[tier].map((max,j)=>[[minute,hour,day][j],max]):[[day,photos[tier]]];
      let until=0;
      for(const [ms,max] of windows)if(times.length>=max)until=Math.max(until,times.at(-max)+ms);
      // Attach an unverified wait only to the limit that issued it.
      // A pending text check must never shorten or replace a photo check.
      const check=this.read('check:'+id);
      if(check && !check.done)until=Math.max(until,check.until);
      return {id,span,times,until,check};
    });
    const worst=rows.reduce((a,b)=>a.until>=b.until?a:b);
    let result={status:204};
    // One extra minute for unverified retries after a limit. Passing the
    // challenge clears only that minute and never raises a hard quota.
    if(worst.until>now){
      counts.limited++;
      if(ai)budget(this,now).limited();
      result={status:429,wait:seconds(worst.until,now)};
      const key='check:'+worst.id;
      if(turnstile && !worst.check){
        const check={challenge:crypto.randomUUID(),until:worst.until+minute};
        this.write(key,check,check.until);
        counts.challenges++;
        result.challenge=check.challenge;
        result.wait=seconds(check.until,now);
      }else if(turnstile && !worst.check.done)result.challenge=worst.check.challenge;
      // A full photo day need not shut off text for the same day. Keep
      // any simultaneous burst, device and shared IP waits intact.
      if(photo && worst.id==='photo:'+device){
        const textUntil=Math.max(now,...rows.filter(r=>r!==worst).map(r=>r.until));
        result.textWait=seconds(textUntil,now);
      }
    }else{
      if(ai){
        result=budget(this,now,input.funding).reserve(photo);
        if(result.status!==204)return result;
      }
      for(const {id,times,span} of rows)this.write(id,[...times,now],now+span);
      if(!ai)counts.actions++;
    }
    this.write(today,counts,now+31*day);
    return result;
  }
}
