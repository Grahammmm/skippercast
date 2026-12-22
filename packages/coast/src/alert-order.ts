// The one order for a list of alerts, wherever a surface leads with some of them (AGE-5688). A feed lists alerts by
// zone and issue time, so its first can be a Small Craft Advisory with a Gale Warning behind it. Erasable syntax only.

/** Warnings, then advisories, then watches (NWSI 10-315, p. 23), then statements. */
export const alertOrder = (event: string): number => /warning\s*$/i.test(event) ? 0 :
  /advisory\s*$/i.test(event) ? 1 : /watch\s*$/i.test(event) ? 2 : 3;

/**
 * What an alert warns of, most serious first, in the order of the NWS hazard map
 * (https://www.weather.gov/help-map, read 2026-12-22): a Tsunami Warning is 1, a Special Marine Warning 21, a Storm
 * Warning 32, a Tsunami Advisory 33, a Tsunami Watch 34, a Gale Warning 48. Hazards not listed here come last.
 */
const HAZARDS = [/tsunami warning/i, /tornado|extreme wind/i, /hurricane|typhoon|storm surge/i, /special marine/i, /storm/i, /tsunami/i, /gale/i,
  /small craft/i, /hazardous seas/i];
const strength = (event: string): number => {
  const at = HAZARDS.findIndex(hazard => hazard.test(event));
  return at < 0 ? HAZARDS.length : at;
};
/** A Tsunami Advisory or Watch ranks among the warnings, as NWS ranks it: a Small Craft Advisory never hides one. */
const kind = (event: string): number => /tsunami (?:advisory|watch)\s*$/i.test(event) ? 0 : alertOrder(event);

/** Most serious first: by kind, then by the hazard. Equal alerts keep their order in a stable sort. */
export const bySeriousness = (a: {readonly event: string}, b: {readonly event: string}): number =>
  kind(a.event) - kind(b.event) || strength(a.event) - strength(b.event);
