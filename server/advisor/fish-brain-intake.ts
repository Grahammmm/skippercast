// Fish Brain feed intake (spec fb-feed-intake-1208, AGE-2170): one normalized, dated layer per public feed the Fish Brain
// reads, with a freshness and quality check. A layer says what it measures (variables and units), where (a station or a
// grid, never a coordinate), when (issued = when the pipeline read it, valid = the time the data is for), which registry
// feed it is (TOP30-AND-GAPS-v2 D-number), its licence and its lag. A layer that is stale, failed, absent or empty is
// `unknown` with its values withheld (null) and a reason; a single missing value stays null and is listed in `unknown`,
// never read as zero. Batch 1 (swell direction and period, buoys, tides, surface currents) and batch 2 (SST and chlorophyll
// grids, GFS-Wave, GFS and ECMWF forecasts) read sources the region's daily feed already carries (D0077 nearshore model:
// the live loop's own published nearshore feed, passed in by the admin door; D0036 WCOFS surface forecast: the region's
// published habitat-dynamics layer and tiles, likewise); later batches add feeds
// to the pipeline and a row here. Pure: no fetch, no clock.
export const FISH_BRAIN_INTAKE_VERSION = 'fb-intake-v1';

export interface IntakeVariable {name: string; units: string}
export interface IntakeLayer {
  id: string; feed: string; name: string; batch: number; geometry: string; variables: IntakeVariable[];
  issued_at: string | null; valid_at: string | null; age_hours: number | null; lag_hours: number | null; max_age_hours: number;
  licence: string; state: 'current' | 'unknown'; why?: string; values: Record<string, unknown> | null; unknown?: string[];
}

type Source = {id?: string; name?: string; status?: string; checked_at?: string; data_retrieved_at?: string; last_success_at?: string;
  max_age_hours?: number; issue?: string; data?: Record<string, unknown> | null};
type Row = Record<string, unknown>;

const HOUR = 3_600_000;
const NOAA = 'NOAA public data (US Government work, no copyright in the US); attribute NOAA';
const hours = (ms: number) => Math.round(ms / HOUR * 10) / 10;
const time = (v: unknown): number | null => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null;
const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;
const rows = (v: unknown): Row[] => Array.isArray(v) ? v.filter((r): r is Row => typeof r === 'object' && r !== null) : [];

interface Kind {
  feed: string; batch: number; name: (key: string) => string; geometry: (key: string, data: Record<string, unknown>) => string;
  variables: readonly string[]; max_age_hours: number; licence: string;
  /** Per-variable units when the source does not keep them in `data.units`. */
  units?: (data: Record<string, unknown>) => Record<string, unknown>;
  /** valid time and values from the source's data; null values = no usable data in it (why: the reason, if specific). */
  read: (data: Record<string, unknown>, now: number) => {valid: number | null; values: Record<string, unknown> | null; why?: string};
}

/** The newest observation row, and per variable its value there (null when that sensor reported nothing). */
function latest(data: Record<string, unknown>, variables: readonly string[]) {
  const newest = rows(data.observations).map(r => ({r, t: time(r.time)})).filter(x => x.t !== null).sort((a, b) => b.t! - a.t!)[0];
  if (!newest) return {valid: null, values: null};
  const values = Object.fromEntries(variables.map(v => [v, typeof newest.r[v] === 'string' ? newest.r[v] : num(newest.r[v])]));
  return {valid: newest.t, values: Object.values(values).some(v => v !== null) ? values : null};
}

const BUOY_VARS = ['WVHT', 'DPD', 'APD', 'MWD', 'WDIR', 'WSPD', 'GST', 'WTMP', 'ATMP', 'PRES'] as const;
const SWELL_VARS = ['WVHT', 'SwH', 'SwP', 'SwD', 'WWH', 'WWP', 'WWD', 'MWD'] as const;

/** A grid's cells that hold the variable, summarised (mean, min, max); an empty grid is no values, never a zero field. */
function gridSummary(d: Record<string, unknown>, variable: string, prefix: string, digits: number) {
  const cells = rows(d.samples).map(r => num(r[variable])).filter((v): v is number => v !== null);
  const valid = time(d.sample_at);
  if (!cells.length) return {valid, values: null};
  const r = (x: number) => Math.round(x * 10 ** digits) / 10 ** digits;
  return {valid, values: {cells_with_data: cells.length, cells: rows(d.samples).length, [`mean_${prefix}`]: r(cells.reduce((s, v) => s + v, 0) / cells.length),
    [`min_${prefix}`]: r(Math.min(...cells)), [`max_${prefix}`]: r(Math.max(...cells))}};
}

/** Adds the front share to a grid summary: of the cells where `variable` (0/1) has data, how many are front cells (1). */
function withFronts(summary: {valid: number | null; values: Record<string, unknown> | null}, d: Record<string, unknown>, variable: string) {
  if (!summary.values) return summary;
  const flags = rows(d.samples).map(r => num(r[variable])).filter((v): v is number => v !== null);
  const fronts = flags.filter(v => v === 1).length;
  return {...summary, values: {...summary.values, front_cells: flags.length ? fronts : null,
    front_share: flags.length ? Math.round(fronts / flags.length * 1000) / 1000 : null}};
}
const CW_PFEG = 'NOAA CoastWatch ERDDAP public data, may be used and redistributed for free (US Government); attribute NOAA CoastWatch and the data producer';

/** A mooring's readings per depth with only those inside `max` hours before now; the rest are null and listed. */
function mooringNow(d: Record<string, unknown>, fields: readonly string[], max: number, now: number) {
  const stale: string[] = [];
  let valid: number | null = null;
  const depths = rows(d.depths).filter(r => num(r.depth_m) !== null).map(r => {
    const out: Record<string, unknown> = {depth_m: num(r.depth_m)};
    for (const f of fields) {
      const t = time(r[`${f}_time`]), v = num(r[f]);
      const kept = v !== null && t !== null && t <= now && now - t <= max * HOUR;
      if (v !== null && !kept) stale.push(`${f}@${num(r.depth_m)}m`);
      out[f] = kept ? v : null;
      out[`${f}_qc`] = kept && typeof r[`${f}_qc`] === 'string' ? r[`${f}_qc`] : null;
      out[`${f}_age_hours`] = kept ? hours(now - t!) : null;
      if (kept && (valid === null || t! > valid)) valid = t;
    }
    return out;
  }).filter(r => fields.some(f => r[f] !== null));
  const dated = rows(d.depths).flatMap(r => fields.map(f => time(r[`${f}_time`]))).filter((t): t is number => t !== null);
  if (!depths.length) return {valid: dated.length ? Math.max(...dated) : null, values: null, why: `no mooring reading from the last ${max} h`};
  return {valid, values: {depths_with_data: depths.length, depths, stale_readings: stale}};
}

const WAVE_VARS = ['wave_height', 'wave_period', 'wave_direction', 'swell_wave_height', 'swell_wave_period', 'swell_wave_direction'] as const;
const WIND_VARS = ['wind_speed_10m', 'wind_gusts_10m', 'wind_direction_10m'] as const;
const ECMWF = 'ECMWF open data (CC BY 4.0); attribute ECMWF';
const MODELS = [
  {model: 'ncep_gfswave016', feed: 'D0083', name: 'NOAA GFS-Wave (WAVEWATCH III) wave forecast', variables: WAVE_VARS, licence: NOAA},
  {model: 'gfs_global', feed: 'D0093', name: 'NOAA GFS wind forecast', variables: WIND_VARS, licence: NOAA},
  {model: 'ecmwf_wam', feed: 'no registry id', name: 'ECMWF WAM wave forecast', variables: WAVE_VARS, licence: ECMWF},
  {model: 'ecmwf_ifs025', feed: 'no registry id', name: 'ECMWF IFS 0.25 degree wind forecast', variables: WIND_VARS, licence: ECMWF},
] as const;
const modelUnits = (d: Record<string, unknown>) => (rows(d.points)[0]?.hourly_units ?? {}) as Record<string, unknown>;
const OCEAN_VARS = ['temperature_c', 'u_mps', 'v_mps', 'temperature_gradient_c_per_km'] as const;
const HAB_VARS = ['Temp', 'Avg_Chloro', 'pDA', 'tDA', 'dDA', 'Pseudo_nitzschia_delicatissima_group', 'Pseudo_nitzschia_seriata_group',
  'Alexandrium_spp', 'Dinophysis_spp'] as const;

/**
 * A model forecast at the current hour across its region points: valid = the model run (cycle) time, values = the mean
 * over points of each variable at the hour in effect now (directions as a circular mean). A forecast that has run out
 * (no hour covers now) has no values; a variable no point gives stays null.
 */
function modelNow(d: Record<string, unknown>, variables: readonly string[], now: number) {
  const meta = (d.meta ?? {}) as Record<string, unknown>;
  const valid = time(meta.cycle_iso) ?? time(d.sample_at);
  const at = rows(d.points).map(p => {
    const hourly = (p.hourly ?? {}) as Record<string, unknown>;
    const times = Array.isArray(hourly.time) ? hourly.time.map(t => num(t)) : [];
    const i = times.findIndex(t => t !== null && t * 1000 <= now && now < t * 1000 + HOUR);
    return i < 0 ? null : Object.fromEntries(variables.map(v => [v, Array.isArray(hourly[v]) ? num((hourly[v] as unknown[])[i]) : null]));
  }).filter((x): x is Record<string, number | null> => x !== null);
  if (!at.length) return {valid, values: null};
  const values: Record<string, unknown> = {points_with_data: at.length};
  for (const v of variables) {
    const xs = at.map(p => p[v]).filter((x): x is number => x !== null);
    if (!xs.length) { values[v] = null; continue; }
    const deg = Math.PI / 180;
    values[v] = /direction/.test(v)
      ? Math.round((Math.atan2(xs.reduce((s, x) => s + Math.sin(x * deg), 0), xs.reduce((s, x) => s + Math.cos(x * deg), 0)) / deg + 360) % 360)
      : Math.round(xs.reduce((s, x) => s + x, 0) / xs.length * 10) / 10;
  }
  const end = num(meta.data_end_time);
  if (end !== null) values.forecast_end = new Date(end * 1000).toISOString();
  return {valid, values: variables.some(v => values[v] !== null) ? values : null};
}

// The batch-1 feeds, keyed by the daily feed's source id. Registry ids: D0081 NDBC met and waves, D0095 CO-OPS tide
// predictions, D0069 HF radar surface currents (TOP30-AND-GAPS-v2 ranks 4, 7, 3).
const KINDS: {match: RegExp; kind: Kind}[] = [
  {match: /^buoy-([0-9A-Za-z]+)-swell$/, kind: {feed: 'D0081', batch: 1, name: k => `NDBC ${k.split('-')[1]} swell and wind-wave components`,
    geometry: k => `station ${k.split('-')[1]}`, variables: SWELL_VARS, max_age_hours: 6, licence: NOAA, read: d => latest(d, SWELL_VARS)}},
  {match: /^buoy-([0-9A-Za-z]+)$/, kind: {feed: 'D0081', batch: 1, name: k => `NDBC ${k.split('-')[1]} buoy observations (waves, wind, temperature)`,
    geometry: k => `station ${k.split('-')[1]}`, variables: BUOY_VARS, max_age_hours: 6, licence: NOAA, read: d => latest(d, BUOY_VARS)}},
  {match: /^tides$/, kind: {feed: 'D0095', batch: 1, name: () => 'NOAA CO-OPS tide predictions (high and low)',
    geometry: (_k, d) => `station ${typeof d.station === 'string' ? d.station : 'unnamed'}`, variables: ['height_ft'], max_age_hours: 36, licence: NOAA,
    read: (d, now) => {
      // Predictions are for future times: usable while now is inside their coverage; the next two turns are the values.
      const end = time(d.coverage_end), start = time(d.coverage_start);
      const next = rows(d.predictions).map(r => ({t: time(r.time), h: num(r.height_ft), type: r.type})).filter(p => p.t !== null && p.t >= now && p.h !== null)
        .sort((a, b) => a.t! - b.t!).slice(0, 2);
      if (start === null || end === null || now > end || !next.length) return {valid: null, values: null};
      return {valid: start, values: {datum: typeof d.datum === 'string' ? d.datum : null, coverage_end: d.coverage_end,
        next: next.map(p => ({time: new Date(p.t!).toISOString(), type: p.type === 'H' ? 'high' : p.type === 'L' ? 'low' : null, height_ft: p.h}))}};
    }}},
  {match: /^currents$/, kind: {feed: 'D0069', batch: 1, name: () => 'HF radar surface currents, hourly 6 km',
    geometry: () => 'grid 6 km (region box)', variables: ['water_u', 'water_v'], max_age_hours: 12, licence: NOAA,
    read: d => {
      // Only cells with both components count; an empty grid is unknown, never a zero current.
      const cells = rows(d.samples).map(r => [num(r.water_u), num(r.water_v)]).filter((c): c is [number, number] => c[0] !== null && c[1] !== null);
      if (!cells.length) return {valid: time(d.sample_at), values: null};
      const u = cells.reduce((s, c) => s + c[0], 0) / cells.length, v = cells.reduce((s, c) => s + c[1], 0) / cells.length;
      const r3 = (x: number) => Math.round(x * 1000) / 1000;
      return {valid: time(d.sample_at), values: {cells_with_data: cells.length, cells: rows(d.samples).length, mean_u_m_s: r3(u), mean_v_m_s: r3(v),
        mean_speed_m_s: r3(cells.reduce((s, c) => s + Math.hypot(c[0], c[1]), 0) / cells.length)}};
    }}},
  // D0094 observed water level (PR #4118 collector: kind water-level at the 7 tide stations CO-OPS observes), hourly rows.
  {match: /^water-level$/, kind: {feed: 'D0094', batch: 1, name: () => 'NOAA CO-OPS observed water level (preliminary)',
    geometry: (_k, d) => `station ${typeof d.station === 'string' ? d.station : 'unnamed'}`, variables: ['height_ft'], max_age_hours: 6, licence: NOAA,
    read: d => latest(d, ['height_ft'])}},
  // Batch 2: gridded ocean and model-forecast sources the daily feed already carries. D0007 Geo-Polar Blended SST
  // (the region's SST grid), D0056 VIIRS merged chlorophyll (on hold upstream today, so unknown), D0083 GFS-Wave and
  // D0093 GFS atmosphere; ECMWF WAM and IFS have no registry id.
  {match: /^sst$/, kind: {feed: 'D0007', batch: 2, name: () => 'NOAA Geo-Polar Blended night SST, 5 km', geometry: () => 'grid 5 km (region box)',
    variables: ['analysed_sst'], max_age_hours: 72, licence: NOAA, read: d => gridSummary(d, 'analysed_sst', 'sst', 2)}},
  {match: /^chlorophyll$/, kind: {feed: 'D0056', batch: 2, name: () => 'VIIRS merged chlorophyll, near real time', geometry: () => 'grid 4 km (region box)',
    variables: ['chlorophyll'], max_age_hours: 96, licence: NOAA, read: d => gridSummary(d, 'chlorophyll', 'chl', 3)}},
  // D0307 NOAA CoastWatch blended sea level anomaly (daily job "ssh-anomaly", ERDDAP under the owner's 2026-12-10 yes):
  // valid = the grid's day (about 2 days behind), 96 h limit from then; cells without data stay out, never 0.
  {match: /^ssh-anomaly$/, kind: {feed: 'D0307', batch: 4, name: () => 'NOAA CoastWatch sea level anomaly, daily 0.25 degree',
    geometry: () => 'grid 0.25 degree (region box)', variables: ['sla'], max_age_hours: 96,
    licence: 'NOAA CoastWatch public data (US Government work; Sentinel data courtesy of Copernicus, generated using AVISO+ products); attribute NOAA CoastWatch',
    read: d => gridSummary(d, 'sla', 'sla_m', 3)}},
  // The rest of the CoastWatch ERDDAP batch (daily jobs from collect.ERDDAP_BATCH, same yes, same grid shape): valid =
  // the grid's time; ACSPO and GOES cells hold SST and fronts only at quality level 5 (the pipeline nulls the rest),
  // so cloud is missing, never cold or front-free. Fronts: the share of cells with data that are front cells.
  {match: /^mur-sst$/, kind: {feed: 'D0001', batch: 4, name: () => 'NASA JPL MUR SST analysis, daily 0.01 degree', geometry: () => 'grid 0.04 degree (region box)',
    variables: ['analysed_sst'], max_age_hours: 72, licence: CW_PFEG, read: d => gridSummary(d, 'analysed_sst', 'sst', 2)}},
  {match: /^acspo-sst$/, kind: {feed: 'D0005', batch: 4, name: () => 'NOAA ACSPO L3S-LEO SST and thermal fronts, daily 0.02 degree',
    geometry: () => 'grid 0.04 degree (region box)', variables: ['sea_surface_temperature', 'sst_front_position'], max_age_hours: 72, licence: CW_PFEG,
    read: d => withFronts(gridSummary(d, 'sea_surface_temperature', 'sst', 2), d, 'sst_front_position')}},
  {match: /^goes-sst$/, kind: {feed: 'D0006', batch: 4, name: () => 'NOAA GOES-West hourly SST and thermal fronts, 0.02 degree',
    geometry: () => 'grid 0.04 degree (region box)', variables: ['sea_surface_temperature', 'sst_front_position'], max_age_hours: 12, licence: CW_PFEG,
    read: d => withFronts(gridSummary(d, 'sea_surface_temperature', 'sst', 2), d, 'sst_front_position')}},
  {match: /^mur-fronts$/, kind: {feed: 'D0009', batch: 4, name: () => 'MUR SST frontal edges and gradient magnitude, US West Coast daily',
    geometry: () => 'grid 0.04 degree (region box)', variables: ['magnitude_gradient', 'edges'], max_age_hours: 120, licence: CW_PFEG,
    read: d => withFronts(gridSummary(d, 'magnitude_gradient', 'gradient', 4), d, 'edges')}},
  {match: /^sardine-habitat$/, kind: {feed: 'D0177', batch: 4, name: () => 'NOAA Pacific sardine potential habitat (MODIS), daily',
    geometry: () => 'grid 0.05 degree (region box)', variables: ['potential_habitat_probability'], max_age_hours: 96, licence: CW_PFEG,
    read: d => gridSummary(d, 'potential_habitat_probability', 'probability', 3)}},
  // D0026 Del Mar mooring and D0147 Bodega Marine Laboratory seawater intake (daily jobs "mooring-del-mar" and
  // "mooring-bml", CeNCOOS ERDDAP under the same yes): the pipeline keeps each variable's newest reading per depth that
  // passed QARTOD or was not evaluated (the flag kept). Here a reading older than the limit or in the future is withheld
  // (null, listed in stale_readings); valid = the newest kept reading. Depth in metres below the surface.
  ...([['del-mar', 'D0026', 'Del Mar mooring temperature and salinity profile (daily, about 2-3 days late)', ['temperature_c', 'salinity_psu'], 120],
    ['bml', 'D0147', 'Bodega Marine Laboratory seawater intake water quality (10 min)', ['temperature_c', 'salinity_psu', 'chlorophyll_ug_l'], 12]] as const)
    .map(([id, feed, name, variables, max]) => ({match: new RegExp(`^mooring-${id}$`), kind: {feed, batch: 4, name: () => name,
      geometry: (_k: string, d: Record<string, unknown>) => `mooring ${String(d.dataset ?? id)} (${rows(d.depths).length} depths)`, variables,
      max_age_hours: max, licence: 'CeNCOOS: may be used and redistributed for free, not intended for legal use; reference CeNCOOS and NOAA',
      read: (d: Record<string, unknown>, now: number) => mooringNow(d, variables, max, now)} as Kind})),
  // D0044 VIIRS chlorophyll-a anomaly (daily job "chl-anomaly", near-real-time copy): signed mg m^-3 against the
  // 61-day composite, about 3 days behind upstream, so 120 h from the grid's day; a negative cell is a real value,
  // cloud stays out (an all-cloud day is unknown).
  {match: /^chl-anomaly$/, kind: {feed: 'D0044', batch: 4, name: () => 'NOAA-20 VIIRS chlorophyll-a anomaly (daily minus 61-day composite), near real time, 2 km',
    geometry: () => 'grid 0.04 degree (region box)', variables: ['chlor_a_diff'], max_age_hours: 120,
    licence: 'NOAA CoastWatch public data: "These data may be redistributed and used without restriction"; attribute NOAA CoastWatch',
    read: d => gridSummary(d, 'chlor_a_diff', 'chl_anomaly', 3)}},
  // D0018 IOOS Glider DAC (daily job "gliders", gliders.ioos.us ERDDAP under the same yes): each active glider's newest
  // profile inside the region (QARTOD pass or not evaluated). Here a glider whose profile is older than the limit or in
  // the future is withheld (listed in stale_gliders); valid = the newest kept profile. Values never carry a position.
  {match: /^gliders$/, kind: {feed: 'D0018', batch: 4, name: () => 'IOOS Glider DAC newest glider profiles (temperature and salinity by depth)',
    geometry: (_k, d) => `${rows(d.gliders).length} glider profile(s) inside the region`, variables: ['temperature_c', 'salinity_psu'], max_age_hours: 24,
    licence: 'IOOS Glider DAC: per deployment (NOAA public domain or CC BY 4.0); credit the operator and the IOOS Glider DAC',
    read: (d, now) => gliderNow(d, 24, now)}},
  ...MODELS.map(m => ({match: new RegExp(`^model-${m.model}$`), kind: {feed: m.feed, batch: 2, name: () => m.name,
    geometry: (_k: string, d: Record<string, unknown>) => `${rows(d.points).length} forecast points (region)`, variables: m.variables,
    max_age_hours: 36, licence: m.licence, units: modelUnits, read: (d: Record<string, unknown>, now: number) => modelNow(d, m.variables, now)} as Kind})),
  // D0107 USNO sun and moon for the local day at the harbor (daily job "astronomy"): valid = that day's local midnight;
  // current only while now is inside the day it covers (coverage_start..coverage_end, 23 h or 25 h on DST days), so
  // yesterday's events are never shown for today after midnight or a missed daily run.
  {match: /^astronomy$/, kind: {feed: 'D0107', batch: 2, name: () => 'USNO sun and moon (phase, illumination, rise and set)',
    geometry: () => 'point (region harbor)', variables: ['phase', 'illumination_pct', 'moon', 'sun'], max_age_hours: 25,
    licence: 'USNO public data (US Government work, no copyright in the US); attribute USNO',
    read: (d, now) => {
      const start = time(d.coverage_start), end = time(d.coverage_end);
      if (start === null || end === null) return {valid: null, values: null};
      if (now >= end) return {valid: start, values: null, why: `covers the local day ${String(d.date)} only, which ended ${d.coverage_end}`};
      const events = (v: unknown) => rows(v).filter(r => typeof r.event === 'string' && time(r.time) !== null).map(r => ({event: r.event, time: r.time}));
      const moon = events(d.moon), sun = events(d.sun);
      if (!moon.length && !sun.length) return {valid: start, values: null};
      const closest = typeof d.closest_phase === 'object' && d.closest_phase !== null ? d.closest_phase as Row : null;
      return {valid: start, values: {date: typeof d.date === 'string' ? d.date : null, coverage_end: d.coverage_end, phase: typeof d.phase === 'string' ? d.phase : null,
        illumination_pct: num(d.illumination_pct), closest_phase: closest && typeof closest.phase === 'string' && time(closest.time) !== null
          ? {phase: closest.phase, time: closest.time} : null, moon, sun}};
    }}},
  // D0075 CDIP real-time wave buoys in the region (daily job "wave-buoys", good-QC records of the last 6 h). Each
  // station gives its newest record with its own time; a station whose newest record is older than 6 h or dated in the
  // future is listed in stale_sites, never shown as current. valid = the newest station record kept.
  {match: /^wave-buoys$/, kind: {feed: 'D0075', batch: 2, name: () => 'CDIP real-time wave buoys (height, peak period and direction)',
    geometry: (_k, d) => `stations ${rows(d.stations).map(s => String(s.site)).join(', ') || 'none'}`, variables: ['waveHs', 'waveTp', 'waveDp', 'waveTa'],
    max_age_hours: 6, licence: 'CDIP: may be redistributed and used without restriction; data from CDIP, Scripps Institution of Oceanography',
    read: (d, now) => {
      const newest = rows(d.stations).map(s => {
        const r = rows(s.observations).map(o => ({o, t: time(o.time)})).filter(x => x.t !== null).sort((a, b) => b.t! - a.t!)[0];
        return r ? {s, r} : null;
      }).filter((x): x is {s: Row; r: {o: Row; t: number | null}} => x !== null);
      const fresh = newest.filter(x => x.r.t! <= now && now - x.r.t! <= 6 * HOUR);
      const pick = (xs: typeof newest) => xs.length ? Math.max(...xs.map(x => x.r.t!)) : null;
      if (!fresh.length) return {valid: pick(newest), values: null};
      const stations = fresh.map(({s, r}) => ({site: s.site, wmo: typeof s.wmo === 'string' ? s.wmo : null, name: typeof s.name === 'string' ? s.name : null,
        time: new Date(r.t!).toISOString(), age_hours: hours(now - r.t!), waveHs: num(r.o.waveHs), waveTp: num(r.o.waveTp), waveDp: num(r.o.waveDp), waveTa: num(r.o.waveTa)}));
      const stale = newest.filter(x => !fresh.includes(x)).map(x => String(x.s.site));
      const missing = Array.isArray(d.missing_sites) ? d.missing_sites.map(String) : [];
      return {valid: pick(fresh), values: {stations_with_data: stations.length, stations, stale_sites: [...stale, ...missing]}};
    }}},
  // D0086 NWS Coastal Waters Forecast per marine zone (daily job "coastal-forecast-<zone>"): valid = the product's issue
  // time. Current while a dated period covers now or lies ahead (the next one when now falls between the issuance and the
  // first period); values = that period and the two after it. Past the product's own expiry it stays readable but says
  // expired (NWS has issued a newer one; read once a day). A wind, gust or seas number the text omits stays null.
  {match: /^coastal-forecast-([A-Z]{3}\d{3})$/, kind: {feed: 'D0086', batch: 2, name: k => `NWS Coastal Waters Forecast, zone ${k.slice('coastal-forecast-'.length)}`,
    geometry: (k, d) => `marine zone ${k.slice('coastal-forecast-'.length)}${typeof d.zone_name === 'string' ? ` (${d.zone_name})` : ''}`,
    variables: ['wind_kt', 'gust_kt', 'seas_ft', 'headlines'], max_age_hours: 36,
    licence: 'NWS public data (US Government work, no copyright in the US); attribute NOAA National Weather Service',
    read: (d, now) => {
      const valid = time(d.issued_at);
      const periods = rows(d.periods).map(p => ({p, start: time(p.start), end: time(p.end)})).filter(x => x.start !== null && x.end !== null && x.end > x.start!)
        .sort((a, b) => a.start! - b.start!);
      const ahead = periods.filter(x => x.end! > now);
      if (!ahead.length) return {valid, values: null, why: periods.length ? `its last period ended ${new Date(periods.at(-1)!.end!).toISOString()}` : 'no dated periods'};
      const period = (x: typeof periods[number]) => ({name: typeof x.p.name === 'string' ? x.p.name : null, start: new Date(x.start!).toISOString(),
        end: new Date(x.end!).toISOString(), wind_kt_min: num(x.p.wind_kt_min), wind_kt_max: num(x.p.wind_kt_max), gust_kt: num(x.p.gust_kt),
        seas_ft_min: num(x.p.seas_ft_min), seas_ft_max: num(x.p.seas_ft_max), text: typeof x.p.text === 'string' ? x.p.text : null});
      const expires = time(d.expires_at);
      return {valid, values: {zone: typeof d.zone === 'string' ? d.zone : null, expires_at: expires === null ? null : new Date(expires).toISOString(),
        expired: expires === null ? null : now >= expires, headlines: Array.isArray(d.headlines) ? d.headlines.filter(h => typeof h === 'string') : [],
        period: period(ahead[0]!), next: ahead.slice(1, 3).map(period)}};
    }}},
  // D0099 USGS river gauges in the region (daily job "river-gauges", the last 24 h of discharge and gage height). Per
  // gauge and parameter: the newest reading with its own time and the 24 h first/min/max (a rise = an outflow pulse); a
  // parameter whose newest reading is over 6 h old or dated in the future is withheld (null), and a gauge with neither
  // is listed in stale_sites. A gauge sending no-data values (a rating being developed) gives null, never 0 ft3/s.
  {match: /^river-gauges$/, kind: {feed: 'D0099', batch: 2, name: () => 'USGS river gauges (discharge and gage height)',
    geometry: (_k, d) => `gauges ${rows(d.stations).map(s => String(s.site)).join(', ') || 'none'}`, variables: ['discharge_cfs', 'gage_height_ft'],
    max_age_hours: 6, licence: 'USGS public domain (US Government work, provisional data); attribute U.S. Geological Survey',
    read: (d, now) => {
      const reading = (p: unknown) => {
        const r = typeof p === 'object' && p !== null ? p as Row : null;
        const t = r ? time(r.time) : null;
        if (!r || t === null || num(r.value) === null) return null;
        return {t, row: {value: num(r.value), time: new Date(t).toISOString(), age_hours: hours(now - t), provisional: r.provisional === true,
          first_value: num(r.first_value), first_time: typeof r.first_time === 'string' ? r.first_time : null, min: num(r.min), max: num(r.max)}};
      };
      const gauges = rows(d.stations).map(s => {
        const all = {discharge_cfs: reading(s.discharge_cfs), gage_height_ft: reading(s.gage_height_ft)};
        const fresh = Object.fromEntries(Object.entries(all).map(([k, r]) => [k, r && r.t <= now && now - r.t <= 6 * HOUR ? r : null]));
        return {s, all, fresh};
      });
      const times = (xs: typeof gauges, key: 'all' | 'fresh') => xs.flatMap(g => Object.values(g[key]).filter(r => r !== null).map(r => r!.t));
      const kept = gauges.filter(g => times([g], 'fresh').length);
      const newest = (ts: number[]) => ts.length ? Math.max(...ts) : null;
      if (!kept.length) return {valid: newest(times(gauges, 'all')), values: null, why: 'no gauge has a reading in the last 6 h'};
      const missing = Array.isArray(d.missing_sites) ? d.missing_sites.map(String) : [];
      return {valid: newest(times(kept, 'fresh')), values: {gauges_with_data: kept.length,
        gauges: kept.map(g => ({site: g.s.site, name: typeof g.s.name === 'string' ? g.s.name : null,
          discharge_cfs: g.fresh.discharge_cfs?.row ?? null, gage_height_ft: g.fresh.gage_height_ft?.row ?? null})),
        stale_sites: [...gauges.filter(g => !kept.includes(g)).map(g => String(g.s.site)), ...missing]}};
    }}},
  // D0065 California IFCB network (daily job "ifcb-imaging"): Imaging FlowCytobot particle concentration (ROIs/mL) at
  // piers and moorings. Each site's newest bin with a value, the mean of the 24 h of bins ending there and its daily
  // means. A site with no such bin in the last 14 days (sites upload in bursts) or dated in the future is withheld into
  // stale_sites; valid = the newest kept bin. The dashboard writes 0 for a missing bin, so the pipeline keeps that null.
  {match: /^ifcb-imaging$/, kind: {feed: 'D0065', batch: 3, name: () => 'California IFCB network particle concentration (Imaging FlowCytobot)',
    geometry: (_k, d) => `IFCB sites ${rows(d.sites).map(s => String(s.site)).join(', ') || 'none'}`, variables: ['concentration', 'mean_24h'],
    max_age_hours: 14 * 24, licence: 'California IFCB network (SCCOOS): free to use and redistribute per the SCCOOS ERDDAP copy, not for legal use; attribute the network and SCCOOS',
    read: (d, now) => {
      const all = rows(d.sites).map(s => ({s, t: time(s.time)}));
      const fresh = all.filter(x => x.t !== null && x.t <= now && now - x.t <= 14 * 24 * HOUR && num(x.s.concentration) !== null);
      if (!fresh.length) {
        const dated = all.map(x => x.t).filter((t): t is number => t !== null);
        return {valid: dated.length ? Math.max(...dated) : null, values: null, why: 'no IFCB site has a bin with a value from the last 14 days'};
      }
      const missing = Array.isArray(d.missing_sites) ? d.missing_sites.map(String) : [];
      return {valid: Math.max(...fresh.map(x => x.t!)), values: {sites_with_data: fresh.length,
        sites: fresh.map(({s, t}) => ({site: String(s.site), time: new Date(t!).toISOString(), age_hours: hours(now - t!),
          concentration: num(s.concentration), mean_24h: num(s.mean_24h), bins_24h: num(s.bins_24h),
          daily: rows(s.daily).filter(r => typeof r.date === 'string').map(r => ({date: r.date, mean: num(r.mean), bins: num(r.bins)}))})),
        stale_sites: [...all.filter(x => !fresh.includes(x)).map(x => String(x.s.site)), ...missing]}};
    }}},
  // D0113 NOAA NCEI ERSST PDO index (daily job "climate-pdo", monthly, statewide). valid = the end of the newest month
  // (when its mean is complete), 45 days limit from then (NCEI posts a few days after month end). Values: that month's
  // index and the 12 months before it; a missing value stays null, never 0.
  {match: /^climate-pdo$/, kind: {feed: 'D0113', batch: 3, name: () => 'NOAA NCEI PDO index (monthly, statewide)',
    geometry: () => 'index (North Pacific, statewide)', variables: ['pdo'], max_age_hours: 45 * 24,
    licence: 'NOAA NCEI public data (US Government work, no copyright in the US); attribute NOAA NCEI',
    read: d => {
      const valid = time(d.sample_at), value = num(d.value);
      if (valid === null || typeof d.month !== 'string' || value === null) return {valid, values: null};
      return {valid, values: {month: d.month, pdo: value,
        recent: rows(d.recent).filter(r => typeof r.month === 'string').map(r => ({month: r.month, value: num(r.value)}))}};
    }}},
  // D0063 CalHABMAP pier and bay HAB sampling (daily job "hab-sampling", each site's newest weekly sample). A site whose
  // sample is over 21 days old (weekly sampling plus the lab's turnaround) or dated in the future is withheld into
  // stale_sites; valid = the newest kept sample. Not measured (NaN at the source) stays null; a counted 0 stays 0.
  {match: /^hab-sampling$/, kind: {feed: 'D0063', batch: 3, name: () => 'CalHABMAP pier and bay HAB sampling (weekly)',
    geometry: (_k, d) => `sampling sites ${rows(d.sites).map(s => String(s.site)).join(', ') || 'none'}`, variables: HAB_VARS, max_age_hours: 21 * 24,
    licence: 'SCCOOS / CalHABMAP: free to use and redistribute, not for legal use; attribute CalHABMAP and SCCOOS',
    read: (d, now) => {
      const all = rows(d.sites).map(s => ({s, t: time(s.time)})).filter(x => x.t !== null);
      const fresh = all.filter(x => x.t! <= now && now - x.t! <= 21 * 24 * HOUR);
      const newest = (xs: typeof all) => xs.length ? Math.max(...xs.map(x => x.t!)) : null;
      if (!fresh.length) return {valid: newest(all), values: null, why: 'no CalHABMAP site has a sample from the last 21 days'};
      const missing = Array.isArray(d.missing_sites) ? d.missing_sites.map(String) : [];
      return {valid: newest(fresh), values: {sites_with_data: fresh.length,
        sites: fresh.map(({s, t}) => ({site: String(s.site), time: new Date(t!).toISOString(), age_hours: hours(now - t!),
          ...Object.fromEntries(HAB_VARS.map(v => [v, num(s[v])]))})),
        stale_sites: [...all.filter(x => !fresh.includes(x)).map(x => String(x.s.site)), ...missing]}};
    }}},
  // D0077 CDIP MOP nearshore wave model at the region's reviewed sites: not a daily feed source but the live loop's
  // published nearshore.json (cdip_nearshore.py; the door passes it through nearshoreSource). Each available site gives the
  // model hour in effect now (the newest native hour at or before now, at most 3 h back); a site that errored, was issued
  // over 48 h ago or in the future, or has no hour covering now, or whose hour now has no value is listed in stale_sites. valid = the oldest issue time
  // kept. Modelled height at a MOP point, not breakers at a beach.
  {match: /^nearshore-model$/, kind: {feed: 'D0077', batch: 2, name: () => 'CDIP MOP nearshore wave model (modelled height, period and direction)',
    geometry: (_k, d) => `MOP sites ${rows(d.nearshore).map(s => String(s.id)).join(', ') || 'none'}`, variables: ['wave_ft', 'period_s', 'direction_deg'],
    units: () => ({wave_ft: 'ft', period_s: 's', direction_deg: 'degrees from, true'}), max_age_hours: 48,
    licence: 'CDIP: redistribution and use without restriction, with credit; data from CDIP, Scripps Institution of Oceanography',
    read: (d, now) => {
      const sites = rows(d.nearshore).map(s => {
        const issued = time(s.issuedAt);
        const hour = rows(s.hours).map(h => ({h, t: time(h.at)})).filter(x => x.t !== null && x.t <= now && now - x.t <= 3 * HOUR)
          .sort((a, b) => b.t! - a.t!)[0];
        // An hour with height, period and direction all null (cdip_nearshore nulls a bad-quality sample) is no data.
        const usable = hour && [hour.h.waveFt, hour.h.periodS, hour.h.directionDeg].some(v => num(v) !== null);
        const ok = s.availability === 'available' && issued !== null && issued <= now && now - issued <= 48 * HOUR && usable;
        return {s, issued, row: ok ? {id: s.id, name: typeof s.name === 'string' ? s.name : null, issued_at: new Date(issued!).toISOString(),
          time: new Date(hour.t!).toISOString(), wave_ft: num(hour.h.waveFt), period_s: num(hour.h.periodS), direction_deg: num(hour.h.directionDeg)} : null};
      });
      const kept = sites.filter(x => x.row);
      if (!kept.length) {
        const dated = sites.map(x => x.issued).filter((t): t is number => t !== null);
        return {valid: dated.length ? Math.min(...dated) : null, values: null, why: 'no MOP site has a current model hour'};
      }
      return {valid: Math.min(...kept.map(x => x.issued!)), values: {sites_with_data: kept.length, sites: kept.map(x => x.row),
        stale_sites: sites.filter(x => !x.row).map(x => String(x.s.id))}};
    }}},
  // D0036 WCOFS surface forecast: not a daily feed source but the region's published habitat-dynamics.json layer
  // wcofs-surface-forecast and its tiles (habitat_dynamics.py; the door passes them through oceanModelSource). valid = the
  // model cycle (issued_at), 36 h limit; values = the model frame in effect now (the newest populated 3-hourly frame at or
  // before now, at most 3 h back) over the region's ocean cells. Surface (0 m) only: not fish depth, bottom flow or drift.
  {match: /^ocean-model$/, kind: {feed: 'D0036', batch: 2, name: () => 'NOAA WCOFS surface forecast (temperature and currents, about 4 km)',
    geometry: () => 'grid 4 km (region box), surface 0 m', variables: OCEAN_VARS,
    units: () => ({temperature_c: 'degC', u_mps: 'm/s', v_mps: 'm/s', temperature_gradient_c_per_km: 'degC/km'}), max_age_hours: 36, licence: NOAA,
    read: (d, now) => {
      const valid = time(d.issued_at), fields = Array.isArray(d.fields) ? d.fields : [];
      const frame = rows(d.frames).map(f => ({f, t: num(f.time)})).filter(x => x.t !== null && x.t * 1000 <= now && now - x.t * 1000 <= 3 * HOUR)
        .sort((a, b) => b.t! - a.t!)[0];
      if (!frame) return {valid, values: null, why: 'no model frame covers now (3-hourly frames, at most 3 h back)'};
      const cells = (Array.isArray(frame.f.cells) ? frame.f.cells : []).filter((c): c is unknown[] => Array.isArray(c));
      const col = (name: string) => { const i = fields.indexOf(name); return cells.map(c => i < 0 ? null : num(c[i])); };
      const [t, u, v, g] = OCEAN_VARS.map(col) as [(number | null)[], (number | null)[], (number | null)[], (number | null)[]];
      const temps = t.filter((x): x is number => x !== null), grads = g.filter((x): x is number => x !== null);
      const flow = u.map((x, i) => [x, v[i]]).filter((c): c is [number, number] => c[0] !== null && c[1] !== null);
      const r = (x: number, digits: number) => Math.round(x * 10 ** digits) / 10 ** digits;
      const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
      const withData = cells.filter((_, i) => t[i] !== null || (u[i] !== null && v[i] !== null)).length;
      if (!withData) return {valid, values: null, why: 'the model frame now has no ocean cell with a value'};
      return {valid, values: {frame_time: new Date(frame.t! * 1000).toISOString(), cells_with_data: withData, cells: cells.length,
        mean_temperature_c: temps.length ? r(mean(temps), 2) : null, min_temperature_c: temps.length ? r(Math.min(...temps), 2) : null,
        max_temperature_c: temps.length ? r(Math.max(...temps), 2) : null,
        mean_u_m_s: flow.length ? r(mean(flow.map(c => c[0])), 3) : null, mean_v_m_s: flow.length ? r(mean(flow.map(c => c[1])), 3) : null,
        mean_speed_m_s: flow.length ? r(mean(flow.map(c => Math.hypot(c[0], c[1]))), 3) : null,
        max_gradient_c_per_km: grads.length ? r(Math.max(...grads), 3) : null, forecast_end: typeof d.valid_through === 'string' ? d.valid_through : null}};
    }}},
  // D0090 NOAA HRRR 3 km wind (daily job "hrrr-wind", one statewide NOMADS read): valid = the model cycle, 48 h limit (its
  // last 3-hourly step). Per region forecast point: the step in effect now (at or before now, at most 3 h back) and the
  // highest wind and gust of the next 12 h; a point with no such step or no wind value is listed in stale_points. Wind
  // turned to true north by the pipeline; a missing value stays null, never calm. Each point says which 3 km cell it read:
  // cell 'sea' or 'land' (HRRR land cover; the pipeline takes the nearest sea cell within 10 km when the nearest cell is
  // land) and cell_km, its distance; points still on a land cell (wind over land, not sea) are listed in land_points.
  {match: /^hrrr-wind$/, kind: {feed: 'D0090', batch: 3, name: () => 'NOAA HRRR 3 km wind forecast (10 m wind and gust)',
    geometry: (_k, d) => `${rows(d.points).length} forecast points (region), nearest 3 km cell`, variables: ['wind_kn', 'gust_kn', 'wind_from_deg'],
    units: () => ({wind_kn: 'kn', gust_kn: 'kn', wind_from_deg: 'degrees from, true'}), max_age_hours: 48, licence: NOAA,
    read: (d, now) => {
      const valid = time(d.cycle);
      const points = rows(d.points).map(p => {
        const hrs = rows(p.hours).map(h => ({h, t: time(h.time)})).filter(x => x.t !== null).sort((a, b) => a.t! - b.t!);
        const at = hrs.filter(x => x.t! <= now && now - x.t! <= 3 * HOUR).at(-1);
        const ahead = hrs.filter(x => x.t! > now && x.t! <= now + 12 * HOUR);
        const top = (k: string) => { const xs = ahead.map(x => num(x.h[k])).filter((v): v is number => v !== null); return xs.length ? Math.max(...xs) : null; };
        const ok = at && num(at.h.wind_kn) !== null;
        return {p, row: ok ? {name: typeof p.name === 'string' ? p.name : null, time: new Date(at!.t!).toISOString(), wind_kn: num(at!.h.wind_kn),
          gust_kn: num(at!.h.gust_kn), wind_from_deg: num(at!.h.wind_from_deg), next_12h_max_wind_kn: top('wind_kn'), next_12h_max_gust_kn: top('gust_kn'),
          cell: p.cell === 'sea' || p.cell === 'land' ? p.cell : null, cell_km: num(p.distance_km)} : null};
      });
      const kept = points.filter(x => x.row);
      if (!kept.length) return {valid, values: null, why: 'no forecast step covers now at any point (steps at most 3 h back)'};
      return {valid, values: {points_with_data: kept.length, points: kept.map(x => x.row),
        stale_points: points.filter(x => !x.row).map(x => String(x.p.name)), land_points: kept.filter(x => x.row!.cell === 'land').map(x => String(x.row!.name)),
        forecast_end: typeof d.valid_through === 'string' ? d.valid_through : null}};
    }}},
];

/** Batch feeds every region should carry; when its daily feed has none of one, an unknown layer says so. `own`: read from its own published feed, not the daily feed. */
const EXPECTED: {id: string; feed: string; batch: number; name: string; match: RegExp; why: string; own?: true}[] = [
  {id: 'buoy', feed: 'D0081', batch: 1, name: 'NDBC buoy observations', match: /^buoy-[0-9A-Za-z]+$/, why: 'no NDBC buoy in this region\'s daily feed'},
  {id: 'buoy-swell', feed: 'D0081', batch: 1, name: 'NDBC swell components (direction and period)', match: /^buoy-[0-9A-Za-z]+-swell$/, why: 'no buoy swell components in this region\'s daily feed'},
  {id: 'tides', feed: 'D0095', batch: 1, name: 'NOAA CO-OPS tide predictions', match: /^tides$/, why: 'no tide predictions in this region\'s daily feed'},
  {id: 'currents', feed: 'D0069', batch: 1, name: 'HF radar surface currents', match: /^currents$/, why: 'no HF radar currents in this region\'s daily feed'},
  {id: 'water-level', feed: 'D0094', batch: 1, name: 'NOAA CO-OPS observed water level', match: /^water-level$/, why: 'no observed water level in this region\'s daily feed (CO-OPS observes it at 7 region tide stations; collector PR #4118)'},
  {id: 'sst', feed: 'D0007', batch: 2, name: 'NOAA Geo-Polar Blended SST', match: /^sst$/, why: 'no SST grid in this region\'s daily feed'},
  {id: 'chlorophyll', feed: 'D0056', batch: 2, name: 'VIIRS merged chlorophyll', match: /^chlorophyll$/, why: 'no chlorophyll grid in this region\'s daily feed'},
  {id: 'model-ncep_gfswave016', feed: 'D0083', batch: 2, name: 'NOAA GFS-Wave forecast', match: /^model-ncep_gfswave016$/, why: 'no GFS-Wave forecast in this region\'s daily feed'},
  {id: 'model-gfs_global', feed: 'D0093', batch: 2, name: 'NOAA GFS wind forecast', match: /^model-gfs_global$/, why: 'no GFS forecast in this region\'s daily feed'},
  {id: 'astronomy', feed: 'D0107', batch: 2, name: 'USNO sun and moon', match: /^astronomy$/, why: 'no USNO sun and moon read in this region\'s daily feed'},
  {id: 'wave-buoys', feed: 'D0075', batch: 2, name: 'CDIP real-time wave buoys', match: /^wave-buoys$/, why: 'no CDIP wave buoy read in this region\'s daily feed (CDIP stations lie inside 6 regions\' bounds)'},
  {id: 'coastal-forecast', feed: 'D0086', batch: 2, name: 'NWS Coastal Waters Forecast', match: /^coastal-forecast-/, why: 'no NWS Coastal Waters Forecast in this region\'s daily feed'},
  {id: 'river-gauges', feed: 'D0099', batch: 2, name: 'USGS river gauges', match: /^river-gauges$/, why: 'no USGS river gauge read in this region\'s daily feed (no active coastal-stream gauge in or beside its bounds)'},
  {id: 'ifcb-imaging', feed: 'D0065', batch: 3, name: 'California IFCB network particle concentration', match: /^ifcb-imaging$/, why: 'no California IFCB read in this region\'s daily feed (no IFCB site uploading now in its bounds)'},
  {id: 'climate-pdo', feed: 'D0113', batch: 3, name: 'NOAA NCEI PDO index', match: /^climate-pdo$/, why: 'no NCEI PDO index read in this region\'s daily feed'},
  {id: 'hab-sampling', feed: 'D0063', batch: 3, name: 'CalHABMAP pier and bay HAB sampling', match: /^hab-sampling$/, why: 'no CalHABMAP sampling read in this region\'s daily feed (no site sampling now in its bounds)'},
  {id: 'hrrr-wind', feed: 'D0090', batch: 3, name: 'NOAA HRRR 3 km wind forecast', match: /^hrrr-wind$/, why: 'no HRRR wind read in this region\'s daily feed'},
  {id: 'ssh-anomaly', feed: 'D0307', batch: 4, name: 'NOAA CoastWatch sea level anomaly', match: /^ssh-anomaly$/, why: 'no CoastWatch sea level anomaly read in this region\'s daily feed'},
  {id: 'mur-sst', feed: 'D0001', batch: 4, name: 'NASA JPL MUR SST analysis', match: /^mur-sst$/, why: 'no MUR SST read in this region\'s daily feed'},
  {id: 'acspo-sst', feed: 'D0005', batch: 4, name: 'NOAA ACSPO L3S-LEO SST and thermal fronts', match: /^acspo-sst$/, why: 'no ACSPO SST read in this region\'s daily feed'},
  {id: 'goes-sst', feed: 'D0006', batch: 4, name: 'NOAA GOES-West hourly SST and thermal fronts', match: /^goes-sst$/, why: 'no GOES-West SST read in this region\'s daily feed'},
  {id: 'mur-fronts', feed: 'D0009', batch: 4, name: 'MUR SST frontal edges and gradient', match: /^mur-fronts$/, why: 'no MUR fronts read in this region\'s daily feed'},
  {id: 'sardine-habitat', feed: 'D0177', batch: 4, name: 'NOAA Pacific sardine potential habitat', match: /^sardine-habitat$/, why: 'no sardine habitat read in this region\'s daily feed'},
  {id: 'mooring-del-mar', feed: 'D0026', batch: 4, name: 'Del Mar mooring temperature and salinity profile', match: /^mooring-del-mar$/, why: 'no Del Mar mooring read in this region\'s daily feed (the mooring lies in southern-california and san-diego only)'},
  {id: 'mooring-bml', feed: 'D0147', batch: 4, name: 'Bodega Marine Laboratory seawater intake water quality', match: /^mooring-bml$/, why: 'no Bodega Marine Laboratory intake read in this region\'s daily feed (it lies in bodega-point-reyes only)'},
  {id: 'chl-anomaly', feed: 'D0044', batch: 4, name: 'NOAA-20 VIIRS chlorophyll-a anomaly', match: /^chl-anomaly$/, why: 'no VIIRS chlorophyll anomaly read in this region\'s daily feed'},
  {id: 'gliders', feed: 'D0018', batch: 4, name: 'IOOS Glider DAC newest glider profiles', match: /^gliders$/, why: 'no IOOS glider read in this region\'s daily feed'},
  {id: 'nearshore-model', feed: 'D0077', batch: 2, name: 'CDIP MOP nearshore wave model', match: /^nearshore-model$/, own: true, why: 'no readable published CDIP MOP nearshore feed for this region (MOP sites are reviewed for Morro Bay only)'},
  {id: 'ocean-model', feed: 'D0036', batch: 2, name: 'NOAA WCOFS surface forecast', match: /^ocean-model$/, own: true, why: 'no readable published WCOFS surface forecast for this region (habitat-dynamics.json)'},
];

/** Glider profiles inside `max` hours before now, newest first, without positions; the rest are listed as stale. */
function gliderNow(d: Record<string, unknown>, max: number, now: number) {
  const stale: string[] = [];
  const kept = rows(d.gliders).flatMap(g => {
    const t = time(g.profile_time);
    if (t === null || t > now || now - t > max * HOUR) { stale.push(String(g.dataset ?? '?')); return []; }
    return [{t, g: {dataset: String(g.dataset ?? '?'), profile_time: new Date(t).toISOString(), age_hours: hours(now - t),
      surface_temperature_c: num(g.surface_temperature_c), surface_depth_m: num(g.surface_depth_m), max_depth_m: num(g.max_depth_m),
      levels: rows(g.levels).map(l => ({depth_m: num(l.depth_m), temperature_c: num(l.temperature_c), salinity_psu: num(l.salinity_psu)}))}}];
  }).sort((a, b) => b.t - a.t);
  const dated = rows(d.gliders).map(g => time(g.profile_time)).filter((t): t is number => t !== null);
  if (!kept.length) return {valid: dated.length ? Math.max(...dated) : null, values: null, why: `no glider profile from the last ${max} h`};
  return {valid: kept[0]!.t, values: {gliders_with_data: kept.length, gliders: kept.map(k => k.g), stale_gliders: stale}};
}

const unknownLayer = (e: {id: string; feed: string; batch: number; name: string}, why: string, licence = NOAA, max = 0): IntakeLayer => ({id: e.id, feed: e.feed,
  name: e.name, batch: e.batch, geometry: 'none', variables: [], issued_at: null, valid_at: null, age_hours: null, lag_hours: null, max_age_hours: max, licence,
  state: 'unknown', why, values: null});

/** One source of the daily feed as a dated layer, checked for freshness; null when the intake does not know the source. */
export function intakeLayer(key: string, source: Source | null | undefined, now: number): IntakeLayer | null {
  const kind = KINDS.find(k => k.match.test(key))?.kind;
  if (!kind) return null;
  const data = source?.data && typeof source.data === 'object' ? source.data : null;
  const units = (data && kind.units ? kind.units(data) : data?.units ?? {}) as Record<string, unknown>;
  const max = num(source?.max_age_hours) ?? kind.max_age_hours;
  const issued = time(source?.data_retrieved_at) ?? time(source?.last_success_at) ?? time(source?.checked_at);
  const base = {id: key, feed: kind.feed, name: kind.name(key), batch: kind.batch, geometry: data ? kind.geometry(key, data) : 'none',
    variables: kind.variables.map(v => ({name: v, units: typeof units[v] === 'string' ? units[v] as string : typeof units === 'string' ? units : '-'})),
    issued_at: issued === null ? null : new Date(issued).toISOString(), max_age_hours: max, licence: typeof data?.license === 'string' ? data.license : kind.licence};
  // Tide predictions are for the future: their age is the read's age; an observation's age is its own time's. Freshness is
  // judged on the unrounded milliseconds; `hours` rounds only for display.
  const ageMs = (valid: number | null): number | null => { const from = kind.feed === 'D0095' ? issued : valid; return from === null ? null : now - from; };
  const ageOf = (valid: number | null): number | null => { const ms = ageMs(valid); return ms === null ? null : hours(ms); };
  const out = (valid: number | null, state: IntakeLayer['state'], values: Record<string, unknown> | null, why?: string): IntakeLayer => {
    const unknown = values ? Object.entries(values).filter(([, v]) => v === null).map(([k]) => k) : [];
    return {...base, valid_at: valid === null ? null : new Date(valid).toISOString(), age_hours: valid === null ? null : ageOf(valid),
      lag_hours: valid === null || issued === null || kind.feed === 'D0095' ? null : hours(issued - valid), state, ...(why ? {why} : {}), values, ...(unknown.length ? {unknown} : {})};
  };
  if (!source) return out(null, 'unknown', null, 'not in the daily feed');
  if (source.status !== 'ok' || !data) return out(null, 'unknown', null, `the pipeline's last read failed${source.issue ? `: ${source.issue}` : ''}`);
  const {valid, values, why} = kind.read(data, now);
  if (valid === null) return out(null, 'unknown', null, 'no dated data in the source');
  const ms = ageMs(valid);
  if (ms === null) return out(valid, 'unknown', null, 'no read time for the source');
  if (ms < 0) return out(valid, 'unknown', null, 'dated in the future');
  if (ms > max * HOUR) return out(valid, 'unknown', null, `older than ${max} h (${ageOf(valid)} h)`);
  if (!values) return out(valid, 'unknown', null, why ?? 'no usable values in the source');
  return out(valid, 'current', values);
}

/**
 * The live loop's published CDIP MOP nearshore feed (conditions/regions/<id>/nearshore.json, cdip_nearshore.py) as the
 * intake source `nearshore-model`: read when it was generated, 48 h model limit. undefined when it is not that region's
 * feed of schema 1 with a site list, so the layer stays unknown.
 */
export function nearshoreSource(feed: unknown, regionId: string): Source | undefined {
  const f = typeof feed === 'object' && feed !== null ? feed as Record<string, unknown> : null;
  if (!f || f.schema_version !== 1 || f.region_id !== regionId || !Array.isArray(f.nearshore)) return undefined;
  const read = typeof f.completed_at === 'string' ? f.completed_at : typeof f.generated_at === 'string' ? f.generated_at : undefined;
  return {id: 'nearshore-model', name: 'CDIP MOP nearshore wave model', status: 'ok', data_retrieved_at: read, max_age_hours: 48, data: f};
}

const obj = (v: unknown): Record<string, unknown> | null => typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null;
export const WCOFS_LAYER = 'wcofs-surface-forecast';

/**
 * The region's published WCOFS surface forecast (conditions/regions/<id>/habitat-dynamics.json layer wcofs-surface-forecast,
 * habitat_dynamics.py) and its tiles, in the manifest's tile order, as the intake source `ocean-model`: read when the
 * pipeline retrieved it, the layer's own age limit. undefined when the manifest is not that region's of schema 1 or has no
 * such forecast layer (the layer stays unknown); a source that failed, with the reason, when the layer is not ok or a
 * tile is missing or does not match the manifest (region, layer, fields, listed frame times). Tile hashes are not
 * checked here: the door reads parsed JSON from the content-named objects.
 */
export function oceanModelSource(manifest: unknown, tiles: readonly unknown[], regionId: string): Source | undefined {
  const m = obj(manifest), layer = obj(obj(m?.layers)?.[WCOFS_LAYER]);
  if (!m || m.schema_version !== 1 || m.region_id !== regionId || !layer || layer.kind !== 'forecast') return undefined;
  const fields = Array.isArray(layer.fields) ? layer.fields : [], listed = rows(layer.frames).map(f => num(f.time)).filter((t): t is number => t !== null);
  const meta = obj(obj(m.sources)?.[WCOFS_LAYER]);
  const read = typeof meta?.data_retrieved_at === 'string' ? meta.data_retrieved_at : typeof m.generated_at === 'string' ? m.generated_at : undefined;
  const base = {id: 'ocean-model', name: 'NOAA WCOFS surface forecast', data_retrieved_at: read, max_age_hours: num(layer.max_age_hours) ?? 36};
  const failed = (issue: string): Source => ({...base, status: 'failed', issue, data: null});
  if (layer.status !== 'ok' && layer.status !== 'retained') return failed(`the published layer's status is ${String(layer.status)}`);
  if (fields[0] !== 'latitude' || fields[1] !== 'longitude' || !Array.isArray(layer.tiles) || !layer.tiles.length || tiles.length !== layer.tiles.length)
    return failed('the published layer lists no readable tiles');
  const merged = new Map<number, unknown[]>();
  for (const tile of tiles) {
    const t = obj(tile);
    if (!t || t.region_id !== regionId || t.layer_id !== WCOFS_LAYER || JSON.stringify(t.fields) !== JSON.stringify(fields) || !Array.isArray(t.frames)
      || !rows(t.frames).every(f => listed.includes(num(f.time)!) && Array.isArray(f.cells))) return failed('a WCOFS tile is missing or does not match the manifest');
    for (const f of rows(t.frames)) merged.set(f.time as number, [...merged.get(f.time as number) ?? [], ...(f.cells as unknown[])]);
  }
  const through = num(layer.valid_through);
  return {...base, status: 'ok', data: {issued_at: layer.issued_at, fields, license: typeof layer.license === 'string' ? layer.license : undefined,
    valid_through: through === null ? null : new Date(through * 1000).toISOString(), frames: [...merged].map(([time, cells]) => ({time, cells}))}};
}

/**
 * The intake layers for one region's daily feed: every known source it carries (and `own`, sources read from their own
 * published feeds, by key), then one unknown layer for each batch feed it does not carry. `broader` (a draft reading its
 * broader region's feed): no layer is taken from that feed, as its stations and grid are not this region's place; each
 * expected layer is unknown with that reason.
 */
export function intakeLayers(daily: {sources?: Record<string, unknown>} | null | undefined, now: number, broader: string | null = null,
    own: Record<string, Source | undefined> = {}): IntakeLayer[] {
  if (broader) return EXPECTED.map(e => unknownLayer(e, `the broader ${broader} feed's stations and grid are not this region's own place`));
  const extra = Object.fromEntries(Object.entries(own).filter(([, s]) => s));
  // A source read from its own feed is never taken from the daily feed.
  const daySources = Object.fromEntries(Object.entries(daily?.sources ?? {}).filter(([k]) => !EXPECTED.some(e => e.own && e.match.test(k))));
  const sources: Record<string, unknown> = {...daySources, ...extra};
  const layers = Object.keys(sources).sort().map(k => intakeLayer(k, sources[k] as Source, now)).filter((l): l is IntakeLayer => l !== null);
  // Judged on the layers made, not the source keys, so an expected feed never vanishes from the door.
  for (const e of EXPECTED) if (!layers.some(l => e.match.test(l.id))) layers.push(unknownLayer(e, daily || e.own ? e.why : 'no readable daily feed'));
  return layers;
}
