// May a turn be missing from a tide list? In the south the smaller tide of the day sometimes fades out, which leaves about 17 hours
// between turns, as long as one lost pair does. The list alone cannot tell them apart, so the real ones are named, from NOAA's own
// predictions (scripts/build_tide_fades.mjs). A gap that is not on the list, or after its last year, may always be a lost tide.
// The guest app has the same rule and list (scripts/guest/088-tide-fade.patch); tests/test_tide_gap_real.mjs compares them.
import fades from '../../../catalog/tide-fades.json' with {type: 'json'};
type Turn = readonly [at: number, kind: 'H' | 'L', feet: number];
const HOUR = 3600, START = Date.UTC(2026, 0, 1) / 1000, SLACK = 10;

/** Is the wait before turns[i] one that NOAA itself predicts at this station? */
export function tideFades(turns: readonly Turn[], i: number, station?: string | null) {
  const from = turns[i - 1]![0], listed = station && Object.hasOwn(fades.stations, station) ? fades.stations[station as keyof typeof fades.stations] : '';
  return turns[i]![0] - from < 18 * HOUR && listed.split(' ').some(t => Math.abs(parseInt(t, 36) - (from - START) / 60) <= SLACK);
}

/** May a turn between `from` and `to` be missing? Highs and lows alternate about every six hours and one lost pair leaves at
 * least 16; in NOAA's lists nothing falls between 10 and 16. Times are epoch seconds. An empty list is not a hole. */
export function tideHole(turns: readonly Turn[], from: number, to: number, station?: string | null) {
  const wait = 12 * HOUR;
  return turns.length > 0 && (turns[0]![0] - from > wait || to - turns.at(-1)![0] > wait || turns.some(([at, kind], i) => {
    const prior = turns[i - 1];
    return prior && at > from && prior[0] < to && (kind === prior[1] || (at - prior[0] > wait && !tideFades(turns, i, station)));
  }));
}
