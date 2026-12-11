// Shared export contract. Rendering and hardware instructions do not decide what is safe to serialize.
import {tripFeatures, featuresGPX, geometryTrack, xml, exportEvidenceLabel} from './gpx.js';
import {formatCoordinates} from './coordinates.js';
import {PLANNING_MARGIN_M} from './geo-screen.js';
import {CONTOUR_TIERS} from '../web/map/nearshore-style.gen.ts';

export const DEFAULT_LAYERS={waypoints:true,outlines:false,alignments:false,exclusions:false};
// Research coordinates require deliberate consent for this export session.
export const isMeasuredTarget=t=>t?.canonical_habitat===true;
export const exportTargets=(targets,allowResearch=false)=>targets.filter(t=>isMeasuredTarget(t)||allowResearch===true);
export {exportEvidenceLabel};
export function exportPresetTargets({scope,targets,visible=[],contains=()=>true,allowResearch=false}) {
  if(scope==='none')return [];
  if(scope==='filtered'&&allowResearch!==true)throw Error('Filtered research references require explicit opt-in.');
  const candidates=scope==='region'?targets:scope==='filtered'?visible:[...targets.filter(isMeasuredTarget),...visible.filter(t=>!isMeasuredTarget(t))];
  return [...new Map(exportTargets(candidates,allowResearch).filter(t=>scope!=='map'||contains(t)).map(t=>[t.id,t])).values()];
}
export const draftKey=region=>`skippercast.export.v1.${region}`;
export const USER_WAYPOINT_CATEGORIES=Object.freeze(['reef','wreck','bait','hazard','other']);
// Only these user-authored fields survive storage; never accept habitat qualification or linked geometry.
export function userWaypoints(value) {
  if(!Array.isArray(value)||value.length>100)return [];
  const seen=new Set();
  return value.flatMap(t=>{
    if(!t||typeof t.id!=='string'||!/^user:[a-zA-Z0-9-]{1,80}$/.test(t.id)||seen.has(t.id)
      ||typeof t.name!=='string'||!t.name.trim()||t.name.length>80||!USER_WAYPOINT_CATEGORIES.includes(t.category)
      ||!Number.isFinite(t.latitude)||Math.abs(t.latitude)>90||!Number.isFinite(t.longitude)||Math.abs(t.longitude)>180)return [];
    seen.add(t.id);
    return [{id:t.id,name:t.name.trim(),category:t.category,latitude:t.latitude,longitude:t.longitude}];
  });
}
export const userWaypointTarget=t=>({...t,label:t.name,user_waypoint:true,area_ids:[]});
const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
export function readDraft(raw,atlas,today) {
  let value;try{value=JSON.parse(raw);}catch{}
  const ids=new Set(atlas.targets.map(t=>t.id));
  const waypoints=userWaypoints(value?.userWaypoints).filter(t=>!ids.has(t.id));
  for(const t of waypoints)ids.add(t.id);
  const plan=value?.rankedPlan;
  const rankedPlan=plan&&/^[a-f0-9]{64}$/.test(plan.sha256||'')&&['reef','lingcod','rockfish'].includes(plan.species)
    &&Array.isArray(plan.priorities)&&plan.priorities.length<=50&&plan.priorities.every(p=>p&&typeof p==='object'&&!Array.isArray(p)&&typeof p.id==='string'&&p.id.length<=160&&Number.isInteger(p.rank)&&p.rank>=1&&p.rank<=50)
    &&new Set(plan.priorities.map(p=>p.id)).size===plan.priorities.length&&new Set(plan.priorities.map(p=>p.rank)).size===plan.priorities.length ? plan:null;
  for(const p of rankedPlan?.priorities||[])ids.add(p.id);
  return {ids:[...new Set(Array.isArray(value?.ids)?value.ids:[])].filter(id=>ids.has(id)),rankedPlan,
    ...(waypoints.length?{userWaypoints:waypoints}:{}),
    name:typeof value?.name==='string'?value.name.slice(0,80):'My fishing day',
    date:validDate(value?.date)?value.date:today,
    avoidScope:value?.avoidScope==='region'?'region':'map',
    layers:Object.fromEntries(Object.entries(DEFAULT_LAYERS).map(([k,v])=>[k,typeof value?.layers?.[k]==='boolean'?value.layers[k]:v]))};
}
const pairs=g=>g?.coordinates?.flat(Infinity) || [];
function extent(geometry){
  const values=pairs(geometry),xs=[],ys=[];
  for(let i=0;i<values.length;i+=2){xs.push(values[i]);ys.push(values[i+1]);}
  return [Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)];
}
const overlap=(a,b)=>a[0]<=b[2]&&a[2]>=b[0]&&a[1]<=b[3]&&a[3]>=b[1];
const validPoint=t=>Number.isFinite(t.latitude)&&Math.abs(t.latitude)<=90&&Number.isFinite(t.longitude)&&Math.abs(t.longitude)<=180;
// Published index depth contours (U4): one track per (source, depth). Fails closed for the whole export.
const omittedText=list=>list.filter(o=>o.review_status!=='approved').map(o=>`${o.source_id} (${o.review_status})`).join(', ');
const V2_INDEX_FT=[60,150,300],V2_NATIVE_ZOOM=14;
function contourTracks(c,region,bounds,now) {
  const bad=r=>Error(`Depth contours cannot be exported: ${r}. Turn off depth contour tracks or reload the region.`);
  const p=c?.provenance,fs=c?.features,str=v=>typeof v==='string'&&v.trim()!=='',expires=p?.review_expires;
  if(c?.type!=='FeatureCollection'||!Array.isArray(fs))throw bad('not a published contour file');
  if(p?.set==='m-v1')throw bad('metre contour tracks are not supported');
  const v2=p?.set==='ft-v2',v3=p?.set==='ft-v3',index=p?.index_depths_ft;
  const rules=v3&&typeof p.contours==='string'&&Object.hasOwn(CONTOUR_TIERS,p.contours)?CONTOUR_TIERS[p.contours]:null;
  if(!p||p.region_id!==region.id||p.units!=='ft'||(v3 ? !rules||p.shelf_limit_ft!==300 : v2
    ? Object.hasOwn(p,'interval_ft')||p.shelf_limit_ft!==300||!Array.isArray(index)||index.length!==V2_INDEX_FT.length||!V2_INDEX_FT.every((d,i)=>index[i]===d)
    : Object.hasOwn(p,'set')||p.interval_ft!==30))throw bad('wrong region, units or interval');
  if([c,p,...fs,...fs.map(f=>f?.properties)].some(o=>o&&typeof o==='object'
    &&(Object.hasOwn(o,'publicationHeld')||Object.hasOwn(o,'publication_held'))))throw bad('held or research material');
  if(typeof expires!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(expires)||now.toISOString().slice(0,10)>expires)throw bad('source review expired or undated');
  const sources=p.sources,omitted=p.sources_omitted;
  if(!Array.isArray(sources)||!sources.length||sources.some(s=>!str(s?.source_id)||!str(s.name)||!str(s.survey_date)||!str(s.vertical_datum)))throw bad('sources incomplete');
  if(!Array.isArray(omitted)||omitted.some(o=>!str(o?.source_id)||!str(o.review_status)))throw bad('omitted surveys not listed');
  const tracks=[],unlisted=omittedText(omitted);
  const wrongSource='a contour does not match its listed source',wrongDepth='a contour depth is not a multiple of 30 ft';
  const finest=new Map(),bounded=new Set(),runs=new Set(),grouped=new Map();
  const basis=v2||v3?'an estimated display contour from the reviewed survey grid':'a display contour from averaged survey blocks';
  for(const f of fs){
    const props=f?.properties;
    if(props?.kind!=='contour')continue;
    const {source_id,survey_date,vertical_datum,depth_ft,minzoom}=props;
    if(v2&&props.index!==V2_INDEX_FT.includes(depth_ft))throw bad(wrongDepth);
    if(rules){
      const tier=rules.tiers.find(t=>t.name===props.tier),cell=props.native_cell_m;
      if(!tier||minzoom!==tier.min_zoom||!Number.isInteger(depth_ft)||depth_ft<=0||depth_ft>300
        ||typeof cell!=='number'||!(cell>0&&cell<=tier.max_cell_m)||props.estimated!==true)throw bad('invalid contour tier');
      const isIndex='index_ft' in tier?tier.index_ft.includes(depth_ft):depth_ft%tier.index_every_ft===0;
      if(props.index!==isIndex||(!isIndex&&depth_ft%tier.minor_ft!==0))throw bad('invalid contour level');
      const next=rules.tiers.find(t=>t.name!==rules.pier&&t.min_zoom>minzoom&&cell<=t.max_cell_m);
      if(tier.name===rules.pier){if(cell>1||Object.hasOwn(props,'maxzoom'))throw bad('invalid pier contour');continue;}
      if(props.maxzoom!==next?.min_zoom)throw bad('invalid contour zoom range');
    }
    if(props.index!==true)continue;
    const s=sources.find(s=>s.source_id===source_id);
    if(!s||s.survey_date!==survey_date||s.vertical_datum!==vertical_datum)throw bad(wrongSource);
    if(v2){
      // Pair before filtering by coverage: a superseded run is never a fallback.
      const key=JSON.stringify([source_id,depth_ft]);
      if(Object.hasOwn(props,'maxzoom')){bounded.add(key);continue;}
      // Native and coarse fallback are complementary; provenance classes may split each tier.
      const native=Number.isInteger(minzoom)&&minzoom>=V2_NATIVE_ZOOM;
      const run=JSON.stringify([key,native,props.provenance??'measured']);
      if(runs.has(run))throw bad(wrongSource);
      runs.add(run);
      finest.set(key,Boolean(finest.get(key))||native);
    }else if(v3){
      if(Object.hasOwn(props,'maxzoom'))continue;
    }else if(!Number.isInteger(depth_ft)||depth_ft<=0||depth_ft%30)throw bad(wrongDepth);
    const g=f.geometry,lines=g?.type==='LineString'?[g.coordinates]:g?.type==='MultiLineString'?g.coordinates:null;
    if(!Array.isArray(lines))throw Error('Invalid export geometry');
    const kept=lines.filter(l=>{const e=extent({coordinates:l});if(e.some(Number.isNaN))throw Error('Invalid export geometry');return overlap(e,bounds);});
    if(kept.length){
      const key=JSON.stringify([source_id,depth_ft]),existing=(v2||v3)&&grouped.get(key);
      if(existing)existing.geometry.coordinates.push(...kept);
      else{
        const track={name:`${depth_ft} ft contour · ${source_id}`,source:s.name,survey_date,vertical_datum,geometry:{type:'MultiLineString',coordinates:kept},
          desc:`${s.name}. Surveyed ${survey_date}. Depth below the survey's ${vertical_datum}; ${basis}, not a sounding or chart depth. Lines stop where the reviewed survey grid stops.${unlisted?` Bound surveys not drawn: ${unlisted}`:''} NOT FOR NAVIGATION.`};
        tracks.push(track);if(v2||v3)grouped.set(key,track);
      }
    }
  }
  for(const key of bounded)if(!finest.get(key))throw bad(wrongSource);
  return {tracks,omitted};
}
// SC1322-08: a fresh named hit says which protected area; a stale or unnamed check keeps the generic refusal (null).
function namedRefusal(screen,f,area) {
  const inspection=screen.inspect?.({geometries:[f.geometry]});
  const names=inspection?.fresh&&inspection.status==='excluded'?[...new Set(inspection.names||[])].filter(n=>typeof n==='string'&&n):[];
  if(!names.length)return null;
  const shown=names.slice(0,3).join(', ')+(names.length>3?` and ${names.length-3} more`:'');
  return `${area?'Reef outline':'Alignment'}${typeof f.id==='string'&&f.id?` ${f.id}`:''}: Inside or within ${PLANNING_MARGIN_M} m of ${shown}. Turn off that layer or choose a different spot.`;
}
export function buildExport({atlas,screen,ids,layers=DEFAULT_LAYERS,region,title='SkipperCast fishing day',bounds,now=new Date(),allowResearch=false,userWaypoints:rawWaypoints=/** @type {unknown[]} */ ([]),contours=/** @type {{collection:any}|undefined} */ (undefined)}) {
  if(!screen?.ready())throw Error('Protected-area checks are unavailable or older than 36 hours. Return to the map and refresh before exporting.');
  const waypoints=userWaypoints(rawWaypoints);
  if(!Array.isArray(rawWaypoints)||waypoints.length!==rawWaypoints.length||waypoints.some(t=>atlas.targets.some(a=>a.id===t.id)))throw Error('Invalid user waypoints. Review your saved points.');
  const userIds=new Set(waypoints.map(t=>t.id));
  // An atlas flag must never opt a research target out of its consent gate.
  atlas={...atlas,targets:[...atlas.targets.map(t=>t.user_waypoint?{...t,user_waypoint:false}:t),...waypoints.map(userWaypointTarget)]};
  const features=ids.length?tripFeatures(atlas,ids,layers):{selected:[],waypoints:[],areas:[],drifts:[]};
  if(features.selected.some(t=>t.canonical_habitat) && (atlas.publication?.status!=='ready'
      || !Number.isFinite(Date.parse(atlas.publication.expires_at)) || Date.parse(atlas.publication.expires_at)<=now.getTime()))
    throw Error('Ranked reef screening expired. Reload Best available before exporting.');
  if(features.selected.some(t=>!validPoint(t)||!screen.pointAllowed(t)))throw Error('A selected spot fails the current protected-area check. Review your selection on the map.');
  // SC-LAUNCH-1: every selected reef's areas are screened whole, whichever layers are on; a measured reef also needs them.
  if(features.selected.some(t=>(t.canonical_habitat&&!t.area_ids?.length)||(t.area_ids||[]).some(id=>{
    const a=atlas.areas?.find(a=>a.id===id);return !a||!screen.geometryAllowed(a.geometry);
  })))throw Error('A selected reef fails the current whole-boundary check. Choose a different spot.');
  const refused=[...features.areas,...features.drifts].find(f=>!screen.geometryAllowed(f.geometry));
  if(refused)throw Error(namedRefusal(screen,refused,features.areas.includes(refused))||'A selected outline or alignment intersects a protected area, or cannot be checked. Turn off that layer or choose a different spot.');
  const snapshot=screen.exportExclusions?.();
  if(layers.exclusions)for(const f of snapshot?.features||[])geometryTrack('Boundary validation','',f.geometry);
  // Avoid outlines use the current map extent, unless the user explicitly requests this whole region.
  const exportBounds=bounds||region.mpa.bounds;
  const exclusions=layers.exclusions?(snapshot?.features||[]).filter(f=>overlap(extent(f.geometry),exportBounds)):[];
  if(layers.exclusions&&!snapshot)throw Error('Current protected-area outlines are unavailable. Refresh before exporting.');
  if(!features.waypoints.length&&!features.areas.length&&!features.drifts.length&&!exclusions.length)throw Error('Select at least one spot and an included layer, or protected-area outlines within the chosen coverage.');
  const picked=contours?.collection?contourTracks(contours.collection,region,exportBounds,now):{tracks:[],omitted:[]};
  const geometry=[...features.areas,...features.drifts,...exclusions,...picked.tracks].map(f=>f.geometry);
  const vertices=geometry.map(g=>pairs(g).length/2);
  const counts={waypoints:features.waypoints.length,outlines:features.areas.length,alignments:features.drifts.length,exclusions:exclusions.length,tracks:geometry.length,trackPoints:vertices.reduce((n,x)=>n+x,0),largestTrack:Math.max(0,...vertices),...(contours?{contours:picked.tracks.length}:{})};
  if(features.selected.some(t=>!isMeasuredTarget(t)&&!userIds.has(t.id))&&allowResearch!==true)throw Error('Research coordinates need explicit opt-in. Enable Research-coordinate export or select measured reefs.');
  const stamp=now.toISOString();
  const gpx=featuresGPX(atlas,features,title,{exclusions,checkedAt:snapshot?.checked_at,createdAt:stamp,contours:picked.tracks});
  return {gpx,counts,features,allowResearch:allowResearch===true,exclusions,created_at:stamp,boundary_checked_at:snapshot?.checked_at||null,region_id:region.id,source_validation_date:atlas.source_validation_date||null,layers:{...layers},avoid_bounds:exportBounds,...(contours?{contours:picked.tracks,contours_omitted:picked.omitted}:{})};
}
const safeLink=value=>{try{const u=new URL(value);return ['https:','http:'].includes(u.protocol)?xml(u.href):'';}catch{return '';}};
// A blocked plan can carry a boundary-context report, never fishing coordinates.
// Run the authoritative export first: only a named point hit gets this fallback.
export function protectedPlanHits(screen,targets,areas=[]) {
  if(!screen?.ready())return [];
  return targets.flatMap(t=>{
    const reef=(t.area_ids||[]).flatMap(id=>areas.filter(a=>a.id===id).map(a=>a.geometry));
    const inspection=screen.inspect?.(reef.length?{...t,geometries:[{type:'Point',coordinates:[t.longitude,t.latitude]},...reef]}:t);
    return inspection?.fresh && inspection.status==='excluded' && inspection.matches?.length
      ? [{id:t.id,label:t.label,inside:inspection.matches.every(m=>m.inside===true),reef:reef.length>0,matches:inspection.matches}]:[];
  });
}
// The planner and the boundary-context report say 'Inside' only when the spot's point lies in every named boundary.
export const protectedHitReading=h=>`${h.inside?'Inside a protected-area boundary':
  `${h.reef?'This spot or its reef area is inside':'Inside'} or within ${PLANNING_MARGIN_M} m of a protected-area boundary`}; excluded as a fishing target by SkipperCast.`;
// SC1407-14: the optional float plan, from the dialog's validated record only (web/float-plan.ts). English like the rest of the file; absent record: no bytes.
const floatTime=v=>v&&typeof v==='object'?`${xml(v.date)} ${xml(v.time)} ${xml(v.zone)} (UTC${xml(v.offset)})`:'';
export function floatPlanSection(plan) {
  if(!plan||typeof plan!=='object')return '';
  const rows=[['Boat',plan.boat===undefined?'':xml(plan.boat)],['People aboard',Number.isInteger(plan.people)?xml(plan.people):''],['Departure',floatTime(plan.departure)],['Be back by',floatTime(plan.backBy)]].filter(([,v])=>v);
  const overdue=typeof plan.overdue==='string'&&plan.overdue?`<dt>If overdue</dt><dd><pre>${xml(plan.overdue)}</pre></dd>`:'';
  if(!rows.length&&!overdue)return '';
  return `<section><h2>Float plan</h2><dl>${rows.map(([k,v])=>`<dt>${k}</dt><dd>${v}</dd>`).join('')}${overdue}</dl><p>Leave this float plan with someone ashore. SkipperCast never sends or files it. These times are the skipper's own, not a promise of safe passage.</p></section>`;
}
export function protectedPlanNotes(request,draft,floatPlan=/** @type {object|null} */(null)) {
  try { buildExport(request); return null; }
  catch(error) {
    if(error.message!=='A selected spot fails the current protected-area check. Review your selection on the map.')throw error;
    const waypoints=userWaypoints(request.userWaypoints||[]), userIds=new Set(waypoints.map(t=>t.id));
    const targets=[...request.atlas.targets,...waypoints.map(userWaypointTarget)].filter(t=>request.ids.includes(t.id));
    if(targets.some(t=>!validPoint(t)))throw error;
    if(targets.some(t=>!isMeasuredTarget(t)&&!userIds.has(t.id))&&request.allowResearch!==true)
      throw Error('Research coordinates need explicit opt-in. Enable Research-coordinate export or select measured reefs.');
    const hits=protectedPlanHits(request.screen,targets);
    if(!hits.length || targets.some(t=>!request.screen.pointAllowed(t)&&!hits.some(h=>h.id===t.id)))throw error;
    const checked=request.screen.exportExclusions?.()?.checked_at;
    return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${xml(draft.name)} · Boundary context</title><h1>${xml(draft.name)}</h1><p>Planned date ${xml(draft.date)}. Boundary source check ${xml(checked||'current session')}.</p><p>GPX withheld. This report contains boundary context only, not fishing waypoints or a legal clearance. Other selected items are omitted from this report. Boundaries are context; current rules are on the agency page. Recheck before departure; this file does not update offline.</p>${hits.map(h=>`<article><h2>${xml(h.id)} · ${xml(h.label)}</h2><p>${xml(protectedHitReading(h))}</p><ul>${h.matches.map(m=>`<li>${xml(m.name)} · <a href="${safeLink(m.url)}">${xml(m.agency)} boundary and rules</a></li>`).join('')}</ul></article>`).join('')}${floatPlanSection(floatPlan)}</html>`;
  }
}
export function offlineNotes(result,region,draft,coordinateFormat='dd',floatPlan=/** @type {object|null} */(null)) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${xml(draft.name)} · SkipperCast</title><style>body{font:17px/1.55 system-ui,sans-serif;max-width:760px;margin:auto;padding:24px;color:#173d47}article{border-top:1px solid #ccd9db;padding:16px 0}h1{line-height:1.2}h2{font-size:1.2em}a{color:#006c65;overflow-wrap:anywhere}dt{font-weight:bold}dd{margin:0 0 12px}pre{white-space:pre-wrap}@media print{body{padding:0}article{break-inside:avoid}}</style><h1>${xml(draft.name)}</h1><p>${xml(region.name)} · Planned date ${xml(draft.date)}</p><p>Created ${xml(result.created_at)}. Protected-area source check ${xml(result.boundary_checked_at||'current session')}.</p><p>${result.counts.waypoints} waypoints · ${result.counts.tracks} reference tracks. WGS84 coordinates. Habitat research, not verified fish presence or navigation routes.</p><p><strong>Before departure:</strong> check current regulations, closures, marine conditions and harbor access. This file stays unchanged offline. The planned date is a label, not a future clearance. Follow your official navigation chart and sounder.</p><p><a href="https://skippercast.com/?region=${xml(region.id)}#map">Reopen this region</a> · <a href="${safeLink(region.regulations_url)}">Official regional regulations</a></p>
  ${result.features.selected.map(t=>t.user_waypoint?`<article><h2>${xml(t.name)}</h2><p>${xml(formatCoordinates(t.latitude,t.longitude,coordinateFormat))}</p><p>User waypoint · ${xml(t.category)}. User-supplied label, not verified habitat, depth or navigation guidance.</p></article>`:`<article><h2>${xml(t.id)} · ${xml(t.label)}</h2><p>${xml(formatCoordinates(t.latitude,t.longitude,coordinateFormat))} · ${t.canonical_habitat?'Interior reef reference point':xml(t.center_depth_ft)+' ft center'} · ${xml(t.neighborhood_depth_ft.join('–'))} ft nearby (${xml(t.vertical_datum === 'MLLW' ? 'survey MLLW' : 'source raster; vertical datum unverified, research only')})</p><dl><dt>Structure</dt><dd>${xml(t.terrain_interpretation)}</dd><dt>Priority</dt><dd>${xml(t.habitat_grade)} · ${xml(t.habitat_score)}/100 terrain score, not catch probability.</dd><dt>Export class</dt><dd>${xml(exportEvidenceLabel(t))}</dd><dt>Evidence</dt><dd>${xml(t.evidence_status)} ${xml(t.ais_status)} Survey ${xml(t.survey_year)}.</dd><dt>Approach notes</dt><dd>${xml(t.special_note||'Locate structure and fish on your sounder; measure your actual drift before setting up.')} Fixed alignment tracks do not predict drift or provide a safe approach.</dd></dl><a href="${safeLink(t.source_url)}">Survey source</a></article>`).join('')}
  ${result.exclusions.length?`<article><h2>AVOID reference outlines</h2><ul>${result.exclusions.map(f=>`<li>${xml(f.properties.FULLNAME||f.properties.NAME)}</li>`).join('')}</ul><p>Includes whole outlines intersecting the chosen coverage. Outline tracks carry no protected-area fill or enforcement behavior on a chartplotter. They are a static reference, not a complete legal clearance.</p></article>`:''}
  ${result.contours?.length?`<article><h2>Depth contour tracks</h2><ul>${result.contours.map(c=>`<li>${xml(c.name)} · ${xml(c.source)}. Surveyed ${xml(c.survey_date)}; datum: ${xml(c.vertical_datum)}.</li>`).join('')}</ul>${omittedText(result.contours_omitted||[])?`<p>Bound surveys not drawn: ${xml(omittedText(result.contours_omitted))}</p>`:''}<p>Display contours, not soundings or chart depths; not for navigation.</p></article>`:''}<details><summary>Export record</summary><p>Atlas validation: ${xml(result.source_validation_date||"unavailable")}. Included layers: ${xml(Object.entries(result.layers).filter(([,v])=>v).map(([k])=>k).join(", "))}. AVOID selection bounds (west, south, east, north): ${xml(result.avoid_bounds.join(", "))}.</p></details><p>Forecast imagery, bathymetry tiles, live drift predictions and unqualified habitat previews are not embedded in GPX.</p>${floatPlanSection(floatPlan)}</html>`;
}
