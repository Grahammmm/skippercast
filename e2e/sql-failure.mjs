// Diagnostics for the browser tests' SQL endpoint. Nothing here prints raw SQL or an error message:
// either can contain account identifiers or row values. Only fixed vocabulary reaches the CI log.
const KINDS = [
  ['database busy', /SQLITE_BUSY|database is locked/i],
  ['constraint', /SQLITE_CONSTRAINT|constraint failed/i],
  ['missing table or column', /no such (table|column)/i],
  ['SQL syntax', /syntax error|incomplete input/i],
  ['connection lost', /Network connection lost|disconnected|ECONNRESET|EPIPE|UND_ERR_SOCKET|socket hang up|fetch failed/i],
  ['runtime gone', /no Miniflare instance|poisoned|disposed/i],
  ['timeout', /timed? ?out|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT/i],
  ['Miniflare proxy reply mismatch', /message\?\.id === id/],
  ['runtime assertion', /\b(?:ERR_ASSERTION|AssertionError)\b/],
  ['Miniflare runtime error', /\bMiniflareCoreError\b/],
  ['D1 error', /\bD1_ERROR\b/],
];

// An error's name is a writable property and can hold anything, so only these exact names reach the log.
// The second line is every value `typeof` can return.
const NAMES = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError', 'AbortError', 'TimeoutError',
  'string', 'number', 'bigint', 'boolean', 'symbol', 'undefined', 'object', 'function',
]);

/** A response from the local SQL endpoint may only contribute one of these fixed diagnostics. */
export function isSqlFailureKind(value) {
  return KINDS.some(([kind]) => value === kind) || value === 'other (unnamed)'
    || [...NAMES].some(name => value === `other (${name})`);
}

/** The kind of a failed SQL call: one of the words above, else `other (<error class>)` or `other (unnamed)`. */
export function sqlFailureKind(error) {
  // Never throws: the endpoint calls this before it sends its 500, and a log line must not cost the reply.
  try {
    // Binding errors can wrap the useful SQLite code or proxy error, sometimes as a plain object.
    const details = [];
    for (let current = error, depth = 0; current != null && depth < 4; current = current.cause, depth++) {
      details.push(current.name, current.code, current.message, current);
    }
    const known = KINDS.find(([, pattern]) => details.some(part => typeof part === 'string' && pattern.test(part)));
    if (known) return known[0];
    const name = error instanceof Error ? error.name : typeof error;
    if (name === 'object' && error !== null && Object.getPrototypeOf(error) === null) return 'other (unnamed)';
    return `other (${NAMES.has(name) ? name : 'unnamed'})`;
  } catch {
    return 'other (unnamed)';
  }
}

// Static words from the fleet fixtures and their public schema, never identifiers from the input.
const SQL_WORDS = new Map(`SELECT FROM WHERE AND IS NULL AS INSERT INTO VALUES UPDATE SET CREATE TABLE
  users role id region slug name name_norm port_id status profile_status first_seen_at last_seen_at created_at updated_at
  fleet_vessels fleet_reviews kind subject_id candidate_json proposal_json score opened_at decided_by decision_json cls
  fleet_trips vessel_id mmsi departed_at returned_at local_date season distance_nm max_offshore_nm fishing_min source rights
  classifier_version computed_at fleet_segments trip_id seq started_at ended_at mean_sog straightness heading_var
  fleet_segment_labels label labeller basis fleet_operators operator_id length_ft passengers_max booking_url phone_business
  fleet_vessel_facts value_json value_key source_id source_url method confidence retrieved_at superseded_at
  fleet_page_requests due_at pinned_json json_extract json_type pin`.split(/\s+/).map(word => [word.toUpperCase(), word]));

/** A bounded SQL shape: quoted tokens, numbers and unknown words are always masked. */
export function sqlStatementShape(sql) {
  // Consume comments and quoted spans (including malformed/unclosed ones) before looking at words.
  const tokens = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|[xX]?'(?:''|[^'])*(?:'|$)|"(?:""|[^"])*(?:"|$)|`(?:``|[^`])*(?:`|$)|\[[^\]]*(?:\]|$)|[\p{L}\p{N}_$]+|\S/gu;
  const shape = [];
  for (const [token] of sql.matchAll(tokens)) {
    if (token.startsWith('--') || token.startsWith('/*')) continue;
    if (shape.length === 120) { shape.push('…'); break; }
    shape.push(SQL_WORDS.get(token.toUpperCase()) ?? ('(),=*'.includes(token) ? token : '?'));
  }
  return shape.join(' ') || '(empty statement)';
}
