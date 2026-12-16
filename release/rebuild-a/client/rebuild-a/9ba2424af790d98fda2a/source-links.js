// Shared, read-only source links. The guest edition omits the conversation engine.
export function originalMap(place){
  if(place.legacyRegion)return '/map?region='+place.legacyRegion+'&port='+place.id;
  return place.id==='area-'+place.region?'/map?region='+place.region:'/map';
}

export function ruleText(rules) {
  if(!rules.length)return 'Saved notices are limited. Verify openings and protected areas with CDFW.';
  const notes=rules.map(r=>r.expired?'An older notice may have expired.':
    r.id==='central-groundfish-season-2026'?'Check Central Area groundfish restrictions.':
    'Check shore and nearshore gear restrictions.');
  if(rules.some(r=>r.crosses))notes.push('Rules vary across this area.');
  return [...new Set(notes)].join(' ')+' Confirm the species and exact spot.';
}

export function ruleURL(target,day,mode){
  const species=target==='corbina'?'california-corbina':target;
  return '/rebuild-a/9ba2424af790d98fda2a/rules?'+new URLSearchParams({species,date:day,mode:mode==='Pier'?'pier':mode==='Shore'?'shore':'boat'});
}

export function tideReference({area,place,pack}) {
  const ref=pack?.tides || pack?.tideGap;
  if(!ref || area.region!==place.region || pack.id!==place.region || typeof ref.name!=='string' ||
    typeof ref.station!=='string' || !/^\d{7}$/.test(ref.station))return null;
  const name=ref.name.replace(/^NOAA | reference tide predictions$/g,'');
  return {name,station:ref.station,
    url:'https://tidesandcurrents.noaa.gov/noaatidepredictions.html?id='+ref.station};
}
