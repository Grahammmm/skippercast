// Diagnostics for the browser tests' SQL endpoint. Error text and SQL may both quote fixture data,
// so only fixed classifications and public schema identifiers can leave this module.
const KINDS = [
  ['database busy', /SQLITE_(?:BUSY|LOCKED)|database (?:table )?is locked/i],
  ['constraint', /SQLITE_CONSTRAINT|constraint failed/i],
  ['missing table or column', /no such (table|column)/i],
  ['SQL syntax', /syntax error|incomplete input/i],
  ['connection lost', /Network connection lost|disconnected|ECONNRESET|EPIPE|socket hang up|fetch failed/i],
  ['runtime gone', /no Miniflare instance|poisoned|disposed|Durable Object reset/i],
  ['timeout', /timed? ?out|ETIMEDOUT/i],
  ['runtime internal error', /internal error; reference\s*=/i],
];

const TABLES = new Set([
  'users', 'fleet_vessels', 'fleet_reviews', 'fleet_trips', 'fleet_segments', 'fleet_segment_labels',
  'fleet_vessel_facts', 'fleet_operators', 'fleet_page_requests',
]);

/** Identify fleet fixture statements in batch order, without logging columns, literals or arbitrary identifiers. */
export function sqlStatementLabel(sql) {
  const statement = /^\s*(UPDATE|INSERT\s+INTO|DELETE\s+FROM|SELECT\b[\s\S]*?\bFROM)\s+([a-z_]\w*)\b/i.exec(sql);
  if (!statement) return 'unlabelled SQL';
  const table = statement[2].toLowerCase();
  return TABLES.has(table) ? `${statement[1].split(/\s+/, 1)[0].toUpperCase()} ${table}` : 'unlabelled SQL';
}

// An error's name is a writable property and can hold anything, so only these exact names reach the log.
// The second line is every value `typeof` can return.
const NAMES = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError', 'AbortError', 'TimeoutError',
  'string', 'number', 'bigint', 'boolean', 'symbol', 'undefined', 'object', 'function',
]);

/** The kind of a failed SQL call: one of the words above, else `other (<error class>)` or `other (unnamed)`. */
export function sqlFailureKind(error) {
  // Never throws: the endpoint calls this before it sends its 500, and a log line must not cost the reply.
  try {
    // Miniflare can wrap the SQLite reason, or pass an error-shaped value across a runtime boundary.
    // Inspect the fields independently, including nested causes, but never log any of them verbatim.
    let d1Error = false;
    for (let part = error, depth = 0; part != null && depth < 4; part = part.cause, depth++) {
      for (const text of [part, part.name, part.message, part.code]) {
        if (typeof text !== 'string') continue;
        const known = KINDS.find(([, pattern]) => pattern.test(text));
        if (known) return known[0];
        if (/\bD1_ERROR\b/i.test(text)) d1Error = true;
      }
    }
    if (d1Error) return 'D1 error (unclassified)';
    if (error && Object.getPrototypeOf(error) === null) return 'other (unnamed)';
    const name = error instanceof Error ? error.name : typeof error;
    return `other (${NAMES.has(name) ? name : 'unnamed'})`;
  } catch {
    return 'other (unnamed)';
  }
}
