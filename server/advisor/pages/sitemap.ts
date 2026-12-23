// GET /sitemap-advisor.xml (08 § Public pages; TA-W1): the port pages of the
// active regions, every species page, the two lists of them and the verified boats' pages, each in
// English with its Spanish alternate, generated from D1 on request (the route
// caches it for an hour). Served while the advisor or PUBLIC_PAGES_ENABLED is on (pagesGate);
// robots.txt names it under the same switch. Only pages that answer 200 are listed.
import {SPECIES_PAGE_KEYS} from './species.ts';
import {IN_SEASON_PATH, SEASONS} from './season-status.ts';
import {activePortIds} from './port.ts';
import {escapeHtml} from './render.ts';
import {PLACE_PATHS, PLACES_UPDATED} from '../../places.ts';
import {publicVesselSql} from '../../fleet/display.ts';
import {writtenYesSql} from './data.ts';
import {REPORTS, WEEKLY} from '../../weekly-report.ts';

/** The newest day a season status was read: when those pages last changed. */
const READ = SEASONS.rows.flatMap(r => r.spans.map(s => s.read)).sort().at(-1)!;

export const SITEMAP_MAX_AGE = 3600;      // 08: cached 1 h
export const SITEMAP_PATH = '/sitemap-advisor.xml';

// Fixed fragment, chosen by the boolean option only: a vessel linked to a verified advisor boat.
const VERIFIED_LINK_EXCLUSION = "AND NOT EXISTS (SELECT 1 FROM advisor_boats b WHERE b.fleet_vessel_id=v.id AND b.status='verified')";

/**
 * The sitemap's page paths: active ports, species, verified boats (newest report date as
 * lastmod; only with `advisor`, because /boats/* answers 404 for advisor boats while the advisor is off) and, with `fleet` (FLEET_ENABLED, CF-33), the registry profiles that may be
 * indexed. Both kinds only with the owner's written yes on record, as the page itself (data.ts writtenYesSql). With `advisor` on, a vessel a verified advisor boat links to is left out (that
 * boat's page is the main one and the registry page is noindex); with it off the boat's page
 * answers 404 and the registry page is indexable, so the linked vessel is listed.
 * `places` (PUBLIC_PAGES_ENABLED only) adds the English-only place pages.
 * `weekly` (PUBLIC_PAGES_ENABLED only) adds the weekly report and its archive, which are English only.
 */
export async function sitemapEntries(db: D1Database, {fleet = false, advisor = true, places = false, weekly = false}: {fleet?: boolean; advisor?: boolean; places?: boolean; weekly?: boolean} = {}): Promise<{path: string; lastmod: string | null; english?: boolean}[]> {
  const boats = !advisor ? [] : (await db.prepare(`SELECT b.slug, (SELECT MAX(r.report_date) FROM advisor_reports r WHERE r.boat_id=b.id AND r.status='published') AS lastmod
      FROM advisor_boats b WHERE b.status='verified' AND EXISTS (SELECT 1 FROM fleet_vessels v JOIN fleet_operators o ON o.id=v.operator_id
        WHERE v.id=b.fleet_vessel_id AND ${publicVesselSql('v')} AND ${writtenYesSql()}) ORDER BY b.slug LIMIT 5000`).all<{slug: string; lastmod: string | null}>()).results;
  const vessels = fleet ? (await db.prepare(`SELECT v.slug, substr(v.updated_at,1,10) AS lastmod FROM fleet_vessels v JOIN fleet_operators o ON o.id=v.operator_id
      WHERE ${publicVesselSql('v')} AND ${writtenYesSql()}
        ${advisor ? VERIFIED_LINK_EXCLUSION : ''}
      ORDER BY v.slug LIMIT 5000`).all<{slug: string; lastmod: string | null}>()).results : [];
  return [
    {path: '/ports', lastmod: null},
    ...activePortIds().map(id => ({path: `/ports/${id}`, lastmod: null})),
    {path: '/species', lastmod: null},
    {path: IN_SEASON_PATH, lastmod: READ},
    ...SPECIES_PAGE_KEYS.map(key => ({path: `/species/${key}`, lastmod: Object.hasOwn(SEASONS.answers, key) ? READ : null})),
    ...(places ? PLACE_PATHS : []).map(path => ({path, lastmod: PLACES_UPDATED, english: true})),
    ...weekly ? [{path: WEEKLY, lastmod: REPORTS[0]!.generated_at.slice(0, 10), english: true}, ...REPORTS.map(r => ({path: `${WEEKLY}/${r.week}`, lastmod: r.generated_at.slice(0, 10), english: true}))] : [],
    ...boats.map(b => ({path: `/boats/${b.slug}`, lastmod: b.lastmod})),
    ...vessels.map(v => ({path: `/boats/${v.slug}`, lastmod: v.lastmod})),
  ];
}

/** The sitemap XML (sitemaps.org 0.9 with xhtml:link alternates for ?lang=es). */
export async function sitemapXml(db: D1Database, base: string, options: {fleet?: boolean; advisor?: boolean; places?: boolean; weekly?: boolean} = {}): Promise<string> {
  const entries = await sitemapEntries(db, options);
  const url = (path: string, es = false) => escapeHtml(`${base}${path}${es ? '?lang=es' : ''}`);
  const items = entries.map(e => `  <url>\n    <loc>${url(e.path)}</loc>\n${e.lastmod && /^\d{4}-\d{2}-\d{2}$/.test(e.lastmod) ? `    <lastmod>${e.lastmod}</lastmod>\n` : ''}`
    + (e.english ? '' : `    <xhtml:link rel="alternate" hreflang="en" href="${url(e.path)}"/>\n    <xhtml:link rel="alternate" hreflang="es" href="${url(e.path, true)}"/>\n`)
    // Port and species pages answer the bare address in the visitor's language (their head says the same).
    + `${/^\/(?:ports|species)(?:\/|$)/.test(e.path) ? `    <xhtml:link rel="alternate" hreflang="x-default" href="${url(e.path)}"/>\n` : ''}  </url>\n`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${items}</urlset>\n`;
}

/** The static site's sitemap (dist/sitemap.xml), named alongside the advisor's. */
export const SITE_SITEMAP_PATH = '/sitemap.xml';

/** robots.txt while the advisor or the public pages are on: everything allowed (as dist/robots.txt) and both sitemaps. */
export const robotsTxt = (base: string): string => `User-agent: *\nAllow: /\n\nSitemap: ${base}${SITE_SITEMAP_PATH}\nSitemap: ${base}${SITEMAP_PATH}\n`;
