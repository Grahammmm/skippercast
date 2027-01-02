import {dateKey,shift,slots} from '../public/day.js';

const tripKeys=['place','day','slot','mode','target'];
const modes=['Boat','Kayak','Shore','Spearfishing','Charter'];
export function selection(trip,directory,now){
  if(!trip || Object.keys(trip).length!==tripKeys.length || !tripKeys.every(key=>Object.hasOwn(trip,key)))return;
  const {place:id,day,slot,mode,target}=trip;
  const place=[...directory.areas,...directory.ports].find(p=>p.id===id);
  if(!place || !modes.includes(mode) || !slots.includes(slot) ||
    !directory.targets.some(s=>s.id===target && s.region_groups.includes(place.group)))return;
  if(!Array.from({length:7},(_,i)=>shift(dateKey(now),i)).includes(day))return;
  const area=directory.areas.find(a=>a.region===place.region);
  if(!area)return;
  return {place,area,day,slot,mode,target};
}
