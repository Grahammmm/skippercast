// Link placeholders in replies (docs/plans/text-advisor/06-angler-answers.md
// § Links in replies, WH-1). The model never writes a URL: it writes
// {{link:port:morro-bay}} and this module turns the first valid placeholder
// into a real ADVISOR_PUBLIC_BASE URL carrying ?s=txt (so site visits are
// attributed to the advisor), drops every other placeholder, and drops any
// unknown one. The pages behind /ports, /species and /boats are server/advisor/pages/
// (TA-W1). Texting can run while most of them are closed (AGE-6621), so a link is made
// only to a page that answers now: settings.openPages.
import {homePorts as ports} from './data/catalog.ts';
import {regionConfig} from './data/regions.ts';
import {ALL_SPECIES_KEYS, canonicalSpecies} from './vision/species.ts';
import {ANSWER_SPECIES} from '../species-answers.ts';
import type {AdvisorSettings, OpenPages} from './types.ts';

const PORTS = new Map(ports.ports.map(p => [p.id, p] as const));
/** Every home-port id (catalog/home-ports.json). */
export const PORT_IDS: ReadonlySet<string> = new Set(PORTS.keys());
/** The region a home port belongs to, or null. */
export const portRegion = (port: string | null | undefined): string | null => (port && PORTS.get(port)?.region) || null;
// The ports whose pages passed the page check and the fact check (AGE-8471). A map region that turns active releases its
// map, not its port pages: a port joins this list only when its own page has passed.
const LAUNCH_PORTS = new Set(['morro-bay', 'port-san-luis', 'monterey', 'santa-cruz', 'pillar-point', 'bodega-bay']);
export const launchablePort = (id: string): boolean =>
  LAUNCH_PORTS.has(id) && ['active', 'preview'].includes(regionConfig(portRegion(id))?.status ?? '');
/** The port's display name, or null. */
export const portName = (port: string | null | undefined): string | null => (port && PORTS.get(port)?.name) || null;
/** The coastal forecast point a boat leaving the port crosses first (catalog/home-ports.json forecast_point), or null. */
export const portForecastPoint = (port: string | null | undefined): string | null => (port && PORTS.get(port)?.forecast_point) || null;
/** The port's [latitude, longitude] (catalog/home-ports.json match), or null. */
export const portPlace = (port: string | null | undefined): readonly [number, number] | null => {
  const m = port ? PORTS.get(port)?.match : undefined;
  return m && m.length === 2 ? [m[0]!, m[1]!] : null;
};

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;   // 02 § advisor_boats.slug: ASCII, max 40
export const PLACEHOLDER = /\{\{\s*link:([a-z0-9:_-]{1,80})\s*\}\}/gi;
// A placeholder with its lead-in (", or see", "see:", ":"), so a dropped link takes its lead-in with it.
const WITH_LEAD = /((?:,?[ \t]*(?:or see|see)\b)?[ \t]*:?[ \t]*)\{\{\s*link:([a-z0-9:_-]{1,80})\s*\}\}/gi;
export const SOURCE = 'txt';

// TA-S6: the visit source a reply's links carry: 'txt' for the advisor's replies, 'ig' for an Instagram comment's.
const VISIT_SOURCE = /^[a-z]{2,8}$/;
// TA-S6: a /text deep-link source (routes/advisor.ts textBody keeps it as the first message's `[via <source>]`).
const TEXT_SOURCE = /^[a-z0-9_-]{1,16}$/;

/** CDFW's own list of the ocean rules by area: where a rules link goes when we have no page for that fish. */
export const CDFW_RULES = 'https://wildlife.ca.gov/Fishing/Ocean';

/** The address of a fish's page, or null while it has none that answers. The eight answer pages have their own slugs (halibut is california-halibut). */
function speciesPath(key: string, pages: OpenPages): string | null {
  if (pages === 'all') return `/species/${key}`;
  const slug = ANSWER_SPECIES.find(s => s.keys.includes(key))?.slug;
  return slug ? `/species/${slug}` : null;
}

/**
 * The site path (with ?s=<source> and any fragment) for one placeholder body ("port:morro-bay"), or null when it is unknown or invalid,
 * or its page is closed (`pages`). A closed port page gives the map of its region, and a closed rules page CDFW's own (a full address).
 * TA-S6 adds `text:<source>` (the /text deep link, `/text?s=<source>`: "continue by text" in an Instagram DM is `text:igdm`)
 * and `chat` (the web chat, which takes photos).
 */
export function linkPath(spec: string, source: string = SOURCE, pages: OpenPages = 'all'): string | null {
  const [kind, value, ...rest] = spec.toLowerCase().split(':');
  if (rest.length) return null;
  const q = `?s=${VISIT_SOURCE.test(source) ? source : SOURCE}`;
  switch (kind) {
    case 'home': return value === undefined ? `/${q}` : null;
    case 'port':
      if (!value || !PORT_IDS.has(value)) return null;
      return pages === 'all' || (pages === 'launch' && launchablePort(value)) ? `/ports/${value}${q}` : linkPath(`map:${value}`, source, pages);
    case 'text': return value && TEXT_SOURCE.test(value) ? `/text?s=${value}` : null;
    case 'chat': return value === undefined ? `/chat.html${q}` : null;
    case 'species': {
      const key = value && canonicalSpecies(value), path = key && ALL_SPECIES_KEYS.has(key) ? speciesPath(key, pages) : null;
      return path && path + q;
    }
    case 'boat': return value && SLUG.test(value) ? `/boats/${value}${q}` : null;
    case 'rules': {
      if (value === undefined) return CDFW_RULES;
      const key = canonicalSpecies(value), path = speciesPath(key, pages);
      return !ALL_SPECIES_KEYS.has(key) ? null : path ? `${path}${q}#rules` : CDFW_RULES;
    }
    // A port's region, or a region by its own id (most have no home port: get_rules' protected areas, AGE-3342).
    case 'map': { const region = value ? portRegion(value) ?? (regionConfig(value) ? value : null) : null; return region ? `/?region=${region}&${q.slice(1)}` : null; }
    default: return null;
  }
}

/** The placeholder a tool offers for a fish's page, or null while that page is closed: a link dropped later leaves its "More" behind. */
export const speciesLink = (key: string, settings?: Pick<AdvisorSettings, 'openPages'>): string | null =>
  linkPath(`species:${key}`, SOURCE, settings?.openPages) ? `{{link:species:${key}}}` : null;

export interface ResolvedLinks {text: string; links: string[]}

/**
 * Replace placeholders in `text`: the first valid one becomes `publicBase + path`
 * (at most `max`, default one link per reply, 04), every other placeholder is
 * removed, and the spacing around a removed one is tidied. `source` is the
 * pages' visit source (default 'txt'; TA-S6: 'ig' in a comment's reply).
 */
export function resolveLinks(text: string, settings: Pick<AdvisorSettings, 'publicBase' | 'openPages'>, max = 1, source: string = SOURCE): ResolvedLinks {
  const links: string[] = [];
  // Runs of spaces and tabs become one space before the placeholders are read (the tidy step below does the same
  // to the result): the lead-in pattern re-read a long run from each of its positions, cubic in the run's length.
  const out = String(text ?? '').replace(/[ \t]{2,}/g, ' ').replace(WITH_LEAD, (_whole, lead: string, spec: string) => {
    const path = linkPath(spec, source, settings.openPages);
    if (!path || links.length >= max) return '';
    const url = path.startsWith('/') ? settings.publicBase.replace(/\/+$/, '') + path : path;
    links.push(url);
    return lead + url;
  });
  const tidy = out.replace(/[ \t]+([.,;!?])/g, '$1').replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+$/gm, '').trim();
  return {text: tidy, links};
}
