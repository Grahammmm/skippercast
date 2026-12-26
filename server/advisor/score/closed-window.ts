type Notes = {area_notes: string | null};

/**
 * The closed window a row names only in words (area_notes "Closed window: MM-DD to MM-DD." or with full dates, written by
 * scripts/advisor/ca-rules-catalog.mjs), and whether the row is boat-only ("Mode: boat."). Null when it names none.
 */
export function closedWindow(row: Notes): {from: string; to: string; boat: boolean} | null {
  const notes = row.area_notes ?? '';
  const m = /Closed window: (\d{2}-\d{2}|\d{4}-\d{2}-\d{2}) to (\d{2}-\d{2}|\d{4}-\d{2}-\d{2})\./.exec(notes);
  return m && m[1]!.length === m[2]!.length ? {from: m[1]!, to: m[2]!, boat: /\bMode: boat\./.test(notes)} : null;
}

/** True when `date` (YYYY-MM-DD) falls in the row's named closed window; a recurring window may wrap the year end. */
export function closedOn(row: Notes, date: string): boolean {
  const w = closedWindow(row);
  if (!w) return false;
  const d = w.from.length === 10 ? date : date.slice(5);
  return w.from <= w.to ? d >= w.from && d <= w.to : d >= w.from || d <= w.to;
}

/** For best bets, the note supplies the window only when there are no season bounds or all-year zero bag. */
export function noteOnlyWindow(row: Notes & {season_open: string | null; season_close: string | null; bag_limit: number | null}) {
  return row.season_open === null && row.season_close === null && row.bag_limit !== 0 ? closedWindow(row) : null;
}
