// USD millionths. Standard, uncached pricing for the pinned snapshots.
// https://developers.openai.com/api/docs/models/gpt-5.4-mini
// https://developers.openai.com/api/docs/models/gpt-5.4
export const models={text:'gpt-5.4-mini-2026-03-17',photo:'gpt-5.4-2026-03-05'};
export const maxOutput=512;
export const caps={daily:10000000,december:100000000};
const start=Date.UTC(2026,11,1),end=Date.UTC(2026,11,31,23);
const day=86400000;
const natural=n=>Number.isSafeInteger(n) && n>=0;
const iso=now=>new Date(now).toISOString();
const key=now=>'budget:'+iso(now).slice(0,10);

// December uses the credit the owner approved. Every later UTC month needs
// its own amount in the Worker settings, for example "2027-01:100" for $100.
// A missing, mistyped, expired or larger amount funds nothing, so an old
// approval can never renew itself.
const ceiling=500;
export function funding(now,approved){
  if(now>=start && now+60000<end)return caps.december;
  const [,month,dollars]=typeof approved==='string' && approved.match(/^(\d{4}-\d\d):([1-9]\d{0,2})$/) || [];
  return now>=end && month===iso(now).slice(0,7) && month===iso(now+60000).slice(0,7) &&
    month!=='2026-12' && Number(dollars)<=ceiling?Number(dollars)*1000000:0;
}
// Includes framing, instructions, schema and a bounded high-detail image.
// A missing receipt keeps the full reservation charged to the cap.
const maximum=photo=>photo?60000:20000;

export function charge(photo,usage){
  if(!usage || !natural(usage.input_tokens) || !usage.input_tokens ||
    !natural(usage.output_tokens) || usage.output_tokens>maxOutput)return null;
  const {input_tokens:i,output_tokens:o}=usage;
  const cost=Math.ceil(photo?i*2.5+o*15:i*.75+o*4.5);
  return cost<=maximum(photo)?cost:null;
}

export function budget(room,now,approved){
  const id=key(now);
  const book=room.read(id)??{day:id.slice(7),messages:0,photos:0,limited:0,capped:0,
    grossMicros:0,freeMicros:0,reservedMicros:0};
  const month=book.day.slice(0,7),purse=month==='2026-12'?'december':'spend:'+month;
  const monthCap=funding(now,approved);
  const period=room.read(purse)??0;
  const net=book.grossMicros-book.freeMicros+book.reservedMicros;
  const save=delta=>{
    room.write(id,book,now+31*day);
    room.write(purse,period+delta);
  };
  return {
    report:()=>({...book,ceilingMicros:net,capMicros:caps.daily,month,monthMicros:period,monthCapMicros:monthCap}),
    limited(){book.limited++;save(0);},
    reserve(photo){
      if(book.unpriced)return {status:503};
      const amount=maximum(photo);
      // Keep the entire bounded external exchange inside the same funding
      // day and an approved month, even after a process restart.
      if(!monthCap || key(now+60000)!==id ||
        net+amount>caps.daily || period+amount>monthCap){
        book.capped++;save(0);return {status:402};
      }
      const receipt=crypto.randomUUID();
      room.write('hold:'+receipt,{id,amount,photo},now+120000);
      book.messages++;
      if(photo)book.photos++;
      book.reservedMicros+=amount;
      save(amount);
      return {status:204,receipt};
    },
    settle({receipt,usage,unused,unexpected}){
      const hold=room.read('hold:'+receipt);
      if(!hold || hold.id!==id)return {status:409};
      const actual=unused===true?0:charge(hold.photo,usage);
      // An explicit pricing or size mismatch invalidates this day's
      // assumptions. Keep the reservation and block every tier. Missing
      // usage alone keeps its hold without manufacturing a charge.
      if(unexpected || actual===null && natural(usage?.input_tokens) && natural(usage?.output_tokens)){
        room.sql('DELETE FROM state WHERE id=?','hold:'+receipt);
        book.unpriced=(book.unpriced??0)+1;
        save(0);
        return {status:409};
      }
      if(actual===null)return {status:409};
      room.sql('DELETE FROM state WHERE id=?','hold:'+receipt);
      book.grossMicros+=actual;
      book.reservedMicros-=hold.amount;
      save(actual-hold.amount);
      return {status:204};
    },
    // Only a trusted service binding may confirm complimentary usage. This
    // figure is cumulative for this Chat project and UTC date. Never deduct
    // an organization-wide balance, a projected grant or an outstanding hold.
    credit({date,freeMicros}){
      if(date!==book.day || !natural(freeMicros) || freeMicros<book.freeMicros ||
        freeMicros>book.grossMicros)return {status:409};
      const delta=book.freeMicros-freeMicros;
      book.freeMicros=freeMicros;save(delta);
      return {status:204};
    }
  };
}
