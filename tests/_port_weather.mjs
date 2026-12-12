import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const iso = ms => new Date(ms).toISOString();

// Synthetic hourly values at the central point only. The three sample hours in
// the captured forecast otherwise miss noon and have no second afternoon block.
export function planningWeather(now) {
  const intel = read('./fixtures/feeds/intelligence.json'), daily = read('./fixtures/feeds/daily-latest.json');
  const point = intel.forecast.requested_points.findIndex(([id]) => id === 'central');
  const values = {wind_speed_10m: 4, wind_gusts_10m: 6, precipitation: 0, temperature_2m: 66, weather_code: 0, visibility: 16000,
    wave_height: 1, wave_period: 10, wind_wave_height: 0.3, wind_wave_period: 6, swell_wave_height: 1,
    swell_wave_period: 10, swell_wave_direction: 270, secondary_swell_wave_height: 0};
  for (const model of Object.values(intel.forecast.models)) {
    if (!model?.data?.[point]) continue;
    model.meta.last_run_initialisation_time = now / 1000 - 3600;
    const times = Array.from({length: 80}, (_, i) => now / 1000 + i * 3600);
    model.data[point].hourly = {time: times, ...Object.fromEntries(Object.entries(values).map(([k, value]) => [k, times.map(() => value)]))};
  }
  const sources = daily.sources;
  for (const zone of ['PZZ645', 'PZZ670']) sources['alerts-' + zone] = {status: 'ok', checked_at: iso(now), data: {alerts: []}};
  sources['buoy-46215'].data.observations = [{time: iso(now - 3600000), WTMP: 15}];
  sources.tides.data_retrieved_at = iso(now);
  sources.tides.data.predictions = [{time: iso(now + 3600000), type: 'H'}, {time: iso(now + 7200000), type: 'L'}];
  const deps = {clock: () => now, feeds: async url => url.endsWith('intelligence.json') ? intel : daily};
  return {intel, sources, deps, air: intel.forecast.models.gfs_global.data[point], wave: intel.forecast.models.ncep_gfswave016.data[point]};
}
