// What went wrong in the browser tests' SQL endpoint (e2e/worker.mjs), as a fixed word for the CI log.
// e2e/admin.spec.ts fails a few times a week on a 500 from that endpoint and no log says why. The error
// text itself never leaves here: it can quote the statement or a row value, which is also why e2e/d1.ts
// drops it. Add a word when the log shows `other` for a failure someone had to look up.
const KINDS = [
  ['database busy', /SQLITE_BUSY|database is locked/i],
  ['constraint', /SQLITE_CONSTRAINT|constraint failed/i],
  ['missing table or column', /no such (table|column)/i],
  ['SQL syntax', /syntax error|incomplete input/i],
  ['connection lost', /Network connection lost|disconnected|ECONNRESET|EPIPE|socket hang up|fetch failed/i],
  ['runtime gone', /no Miniflare instance|poisoned|disposed/i],
  ['timeout', /timed? ?out/i],
];

/** The kind of a failed SQL call: one of the words above, else `other (<error class>)`. */
export function sqlFailureKind(error) {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const known = KINDS.find(([, pattern]) => pattern.test(text));
  if (known) return known[0];
  const name = error instanceof Error ? error.name : typeof error;
  return `other (${/^[A-Za-z]{1,40}$/.test(name) ? name : 'unnamed'})`;
}
