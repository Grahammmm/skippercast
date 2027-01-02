// USD millionths. The engine names what to hold back for a question and, when it
// can, what the answer really cost.
export const caps={daily:10000000};
const day=86400000;
const natural=n=>Number.isSafeInteger(n) && n>=0;
const iso=now=>new Date(now).toISOString();
const key=now=>'budget:'+iso(now).slice(0,10);

// Every UTC month needs its own approved amount in the Worker settings, for
// example "2027-01:100" for $100. A missing, mistyped, expired or larger amount
// funds nothing, so an old approval can never renew itself.
const ceiling=500;
export function funding(now,approved){
  const [,month,dollars]=typeof approved==='string' && approved.match(/^(\d{4}-\d\d):([1-9]\d{0,2})$/) || [];
  return month===iso(now).slice(0,7) && month===iso(now+60000).slice(0,7) && Number(dollars)<=ceiling?Number(dollars)*1000000:0;
}

export function budget(room,now,approved){
  const id=key(now);
  const book=room.read(id)??{day:id.slice(7),messages:0,photos:0,limited:0,capped:0,grossMicros:0,reservedMicros:0};
  const month=book.day.slice(0,7),purse='spend:'+month;
  const monthCap=funding(now,approved);
  const period=room.read(purse)??0;
  const net=book.grossMicros+book.reservedMicros;
  const save=delta=>{
    room.write(id,book,now+31*day);
    room.write(purse,period+delta);
  };
  return {
    report:()=>({...book,ceilingMicros:net,capMicros:caps.daily,month,monthMicros:period,monthCapMicros:monthCap}),
    limited(){book.limited++;save(0);},
    reserve(amount,photo){
      if(!natural(amount) || !amount)return {status:503};
      // Keep the entire bounded external exchange inside the same funding
      // day and an approved month, even after a process restart.
      if(!monthCap || key(now+60000)!==id ||
        net+amount>caps.daily || period+amount>monthCap){
        book.capped++;save(0);return {status:402};
      }
      const receipt=crypto.randomUUID();
      room.write('hold:'+receipt,{id,amount},now+120000);
      book.messages++;
      if(photo)book.photos++;
      book.reservedMicros+=amount;
      save(amount);
      return {status:204,receipt};
    },
    // The real cost takes the place of the hold, also when it is higher. Without
    // a known cost the whole hold stays booked.
    settle({receipt,costMicros}){
      const hold=room.read('hold:'+receipt);
      if(!hold || hold.id!==id || !natural(costMicros))return {status:409};
      room.sql('DELETE FROM state WHERE id=?','hold:'+receipt);
      book.grossMicros+=costMicros;
      book.reservedMicros-=hold.amount;
      save(costMicros-hold.amount);
      return {status:204};
    }
  };
}
