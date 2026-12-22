// The one order for a list of alerts, wherever a surface leads with some of them (AGE-5688). A feed lists alerts by
// zone and issue time, so its first can be a Small Craft Advisory with a Gale Warning behind it. Erasable syntax only.

/** Warnings, then advisories, then watches (NWSI 10-315, p. 23), then statements. */
export const alertOrder = (event: string): number => /warning\s*$/i.test(event) ? 0 :
  /advisory\s*$/i.test(event) ? 1 : /watch\s*$/i.test(event) ? 2 : 3;

const strength = (event: string): number => /hurricane|typhoon/i.test(event) ? 0 : /storm/i.test(event) ? 1 : /gale/i.test(event) ? 2 :
  /small craft/i.test(event) ? 3 : /hazardous seas/i.test(event) ? 4 : 5;

/** Most serious first: by kind, then by the wind it warns of. Equal alerts keep their order in a stable sort. */
export const bySeriousness = (a: {readonly event: string}, b: {readonly event: string}): number =>
  alertOrder(a.event) - alertOrder(b.event) || strength(a.event) - strength(b.event);
