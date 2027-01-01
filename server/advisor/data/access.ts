// Only served guides can contribute guide wording, even where the same facility is in a public catalog.
import {PLACE_PATHS, placeAt, placeSource, publicPlacePage} from '../../places.ts';
import {PORT_PLAN_COPY} from '../../../web/advisor/port-plan-copy.ts';
import {homePorts, launchCatalog, portAccessCatalog} from './catalog.ts';

interface Source {name: string; url: string; checked: string}
interface Fact {label: string; text: string; source: Source}
interface Launch {
  id: string; name: string; kind: string; source: Source; aliases: string[];
  facts: Fact[];
}
interface PortReference {
  launch: {name: string; kind: string; url: string};
  parking?: {kind: string; url?: string};
}
const references: Partial<Record<string, PortReference>> = portAccessCatalog.ports;
const labelKey = (s: string) => s.trim().toLowerCase().replace(/[-\s]+/g, ' ');
const portSource = (url: string): Source => ({
  name: new URL(url).hostname.replace(/^www\./, ''), url, checked: portAccessCatalog.reviewed_at,
});
// The directories use different names. Join only known same-facility pairs, never by nearby port or word overlap.
const portLaunchIds = new Map([
  ['morro-bay', 'morro-bay-public-launch'], ['bodega-bay', 'westside-regional-park'],
  ['pillar-point', 'pillar-point-launch-ramp'], ['ventura', 'ventura-harbor-ramp'],
]);
const accessLabels = new Set(['Address', 'Parking', 'Launch fee', 'Trailer parking', 'Trailer parking day pass',
  'Trailer spaces', 'Phone', 'Ranger station', 'Harbor Patrol', 'Run by', 'Hours', 'Park hours', 'Normal ramp hours', 'Normal access']);

export function accessLaunches(query: {port: string} | {name: string}, now: number, language: 'en' | 'es') {
  const launches = new Map<string, Launch>();
  const port = 'port' in query ? query.port : null;
  for (const p of launchCatalog.launch_points) {
    const matches = homePorts.ports.filter(h => h.region === p.region && h.forecast_point === p.forecast_point);
    const owner = matches.length === 1 ? matches[0]!.id : null;
    if (port && owner !== port) continue;
    const dbw = launchCatalog.sources[p.source as keyof typeof launchCatalog.sources];
    if (!dbw) continue;
    const source = {name: dbw.name, url: `${dbw.url}f/${p.source_id}`, checked: dbw.retrieved};
    const facts = ([['Operator', p.operator], ['Phone', p.phone], ['Trailer spaces', p.trailer_parking], ['Address', p.address]] as const)
      .flatMap(([label, value]) => value == null ? [] : [{label, text: String(value), source}]);
    launches.set(p.id, {id: p.id, name: p.name, kind: p.kind, source, aliases: [], facts});
  }
  for (const path of PLACE_PATHS) {
    const guide = publicPlacePage(path.slice('/places/'.length));
    if (!guide || !['ramp', 'hoist', 'beach-launch'].includes(guide.kind)) continue;
    // Some guides link to a nearby coastal forecast, not the harbor from which the boat leaves.
    const owner = guide.bay || guide.point_id || guide.id === 'channel-islands-harbor-ramp' ? null : guide.port;
    if (port && owner !== port) continue;
    const p = placeAt(guide, now);
    const facts = p.facts.filter(([label]) => accessLabels.has(label) || (label === 'Fee' && p.id === 'samoa-boat-ramp'))
      .map(([label, text, key]) => ({label, text, source: placeSource(key)}));
    // These served answers carry fee terms that are not in the guide's facts table.
    if (p.id === 'channel-islands-harbor-ramp' || p.id === 'oyster-point-ramp' || p.id === 'pillar-point-launch-ramp') {
      facts.push({label: 'Dated fee details', text: p.answer, source: placeSource(p.answerSource)});
    }
    const existing = p.launch ? launches.get(p.launch) : undefined;
    if (existing) {
      existing.aliases.push(p.id, p.name);
      existing.facts.push(...facts);
    } else {
      launches.set(p.id, {id: p.id, name: p.name, kind: p.kind, source: placeSource(p.answerSource), aliases: [], facts});
    }
  }
  const copy = PORT_PLAN_COPY[language];
  const parkingCopy: Record<string, string> = copy.parking;
  for (const [id, ref] of Object.entries(references)) {
    if (!ref || (port && id !== port)) continue;
    const {launch, parking} = ref;
    const source = portSource(launch.url);
    const bound = portLaunchIds.get(id);
    const existing = bound ? launches.get(bound) : undefined;
    const item = existing ?? {id: `${id}-${launch.kind}`, name: launch.name, kind: launch.kind, source, aliases: [], facts: []};
    if (existing) {
      item.aliases.push(launch.name);
      item.facts.push({label: 'Port-page launch listing', text: launch.name, source});
    } else launches.set(item.id, item);
    // This particular parking note is about the beach, not the sport hoist or the ramp.
    const parkingPlace = id === 'port-san-luis' && parking?.kind === 'beach' ? launches.get('olde-port-beach') : item;
    if (parking && parkingPlace && parkingCopy[parking.kind]) {
      parkingPlace.facts.push({label: 'Port-page parking and fees', text: parkingCopy[parking.kind]!, source: portSource(parking.url ?? launch.url)});
    }
  }
  const rows = [...launches.values()];
  const selected = 'name' in query ? rows.filter(p => [p.id, p.name, ...p.aliases].some(n => labelKey(n) === labelKey(query.name))) : rows;
  if ('name' in query && selected.length !== 1) return null;
  return selected.map(({id, name, kind, source, facts}) => ({id, name, kind, source, facts}));
}

export function accessLicense(pier: string | undefined, now: number) {
  const cdfw = placeSource('cdfw-license'), pierRule = placeSource('cdfw-pier-rule');
  const matches = pier === undefined ? [] : PLACE_PATHS.flatMap(path => {
    const guide = publicPlacePage(path.slice('/places/'.length));
    if (guide?.kind !== 'pier' || ![guide.id, guide.name].some(n => labelKey(n) === labelKey(pier))) return [];
    return [placeAt(guide, now)];
  });
  const guide = matches.length === 1 ? matches[0] : undefined;
  return {
    license: {text: 'A California sport fishing license is required from age 16, subject to the public-pier exception.', source: cdfw},
    ...(pier === undefined || guide ? {public_pier_rule: {text: 'No license is required on parts of a qualifying public pier that are open for fishing. Size, bag and gear rules still apply.', source: pierRule}} : {}),
    ...(pier !== undefined ? {named_pier: guide ? {name: guide.name, guide: `/places/${guide.id}`,
      text: 'The public guide says the license exception applies only on public pier sections open for fishing. Confirm which sections are open with the operator.', source: pierRule}
      : {text: 'Unknown: we have no served guide confirming a license exemption at that named pier. Check with CDFW; the pier list alone does not confirm an exemption.', source: pierRule}} : {}),
    ocean_enhancement: {text: 'The Ocean Enhancement Validation is required to fish in ocean waters south of Point Arguello with an annual sport fishing license. It is not required with a one-day or two-day sport fishing license.', source: cdfw},
    license_price: {text: 'Unknown: we have no checked license price. Check current prices with CDFW.', source: cdfw},
  };
}
