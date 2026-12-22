// When does a tide list have a hole in it? The guest app has the same rule (scripts/guest/088-tide-fade.patch);
// tests/test_tide_gap_real.mjs holds the two together.
type Turn = readonly [at: number, kind: 'H' | 'L', feet: number];
const HOUR = 3600, LUNAR_DAY = 24.84 * HOUR;

/** Is the long wait before turns[i] a real one? In the south the smaller tide of the day sometimes shrinks away, which leaves about 17
 * hours between turns. It shrinks over days, so the same tide on the days around it is tiny and heading for nothing. A lost tide has
 * neighbours of its own size. The range to the power 2/3 changes evenly from day to day; carry it to the day of the gap. */
export function tideFades(turns: readonly Turn[], i: number) {
  const a = turns[i - 1]!, b = turns[i]!, wait = (b[0] - a[0]) / HOUR;
  if (a[1] === b[1] || wait < 16 || wait > 18) return false;
  const near: [day: number, size: number][] = [];
  for (const side of [-1, 1]) for (let k = 1, found = 0; k <= 3 && found < 2; k++) {
    const day = side * k, from = a[0] + day * LUNAR_DAY + 1.5 * HOUR, to = b[0] + day * LUNAR_DAY - 1.5 * HOUR;
    if (turns[0]![0] > from || turns.at(-1)![0] < to) break;
    const pair = turns.filter(([at]) => at > from && at < to);
    if (pair.length === 2) { near.push([day, Math.abs(pair[0]![2] - pair[1]![2]) ** (2 / 3)]); found++; }
  }
  if (near.length < 2 || !near.some(([, size]) => size <= 0.7 ** (2 / 3))) return false;
  return near.reduce((sum, [x, size]) => sum + size * near.reduce((w, [z]) => z === x ? w : w * z / (z - x), 1), 0) <= 0.3;
}

/** May a turn between `from` and `to` be missing? Highs and lows alternate about every six hours and one lost pair leaves at
 * least 16; in NOAA's lists nothing falls between 10 and 16. Times are epoch seconds. An empty list is not a hole. */
export function tideHole(turns: readonly Turn[], from: number, to: number) {
  const wait = 12 * HOUR;
  return turns.length > 0 && (turns[0]![0] - from > wait || to - turns.at(-1)![0] > wait || turns.some(([at, kind], i) => {
    const prior = turns[i - 1];
    return prior && at > from && prior[0] < to && (kind === prior[1] || (at - prior[0] > wait && !tideFades(turns, i)));
  }));
}
