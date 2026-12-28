// In-memory D1 for advisor tests: node:sqlite with every committed migration
// applied in journal order, behind the subset of the D1 API the Worker uses
// (prepare/bind/first/all/run, batch as one transaction). Same adapter as
// tests/test_accounts.mjs, with RETURNING support in first(). Not a test file
// itself (no test_ prefix), so `node --test tests/test_*.mjs` does not run it.
import {readFileSync} from 'node:fs';

let DatabaseSync = null, reason = '';
try { ({DatabaseSync} = await import('node:sqlite')); } catch (e) { reason = `node:sqlite is unavailable in Node ${process.version} (${e.code || e.message}); needs Node 22.13+`; }
/** null when node:sqlite works, else why the database tests skip. */
export const sqliteUnavailable = DatabaseSync ? null : reason;

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
export const journal = () => JSON.parse(read('../drizzle/meta/_journal.json'));
export const migrationSql = tag => read(`../drizzle/${tag}.sql`);

/**
 * {sql, db}: the raw DatabaseSync for assertions and the D1-shaped adapter for code under test. Everyone in it has agreed to the
 * terms (AGE-6621), because most tests are about what comes after; `agreed: false` is the real start of a person who texts us
 * (tests/test_advisor_failure_modes.mjs).
 */
export function advisorDatabase(options = {}) {
  // The fleet restore walk passes a disposable copy of a migrated fixture, including its triggers.
  const file = typeof options === 'string' ? options : null;
  const sql = new DatabaseSync(file ?? ':memory:');
  if (file) sql.exec('PRAGMA journal_mode=MEMORY; PRAGMA synchronous=OFF');
  else {
    for (const {tag} of [...journal().entries].sort((a, b) => a.idx - b.idx)) sql.exec(migrationSql(tag));
    if (options.agreed ?? true) sql.exec("CREATE TRIGGER test_agreed AFTER INSERT ON advisor_contacts BEGIN UPDATE advisor_contacts SET terms_agreed_at='2020-01-01T00:00:00.000Z' WHERE id=NEW.id; END");
  }
  const db = {
    prepare(query) {
      let args = []; const statement = sql.prepare(query);
      return {
        bind(...a) { args = a; return this; },
        async first() { return statement.get(...args) || null; },
        async all() { return {results: statement.all(...args)}; },
        async run() { const info = statement.run(...args); return {meta: {changes: Number(info.changes)}}; },
      };
    },
    async batch(queries) {
      sql.exec('BEGIN');
      try { const out = []; for (const q of queries) out.push(await q.run()); sql.exec('COMMIT'); return out; }
      catch (e) { sql.exec('ROLLBACK'); throw e; }
    },
  };
  return {sql, db};
}

/** What fleet_operators.consent_scope_json holds once an owner said yes in writing to a page for the boat (server/fleet/display.ts hasPageSql). Who recorded it, and when, stand beside it; that it names a boat stands on the boat (page_yes_operator_id). */
export const WRITTEN_YES = JSON.stringify({scope: ['profile'], note: 'Signed form (synthetic).', written_on: '2026-09-01', written_how: 'signed paper'});
/** An owner who said yes for an advisor boat: a made-up operator, and the registry vessel `yes-<boat id>` the boat is linked to. */
export function sayYes(sql, boat, at = '2026-09-01T00:00:00Z') {
  sql.prepare(`INSERT INTO fleet_operators(id,region,slug,name,consent_status,consent_scope_json,consent_recorded_by,created_at,updated_at,consent_recorded_at) VALUES(?,'CA',?,?,'content-sharing',?,'admin-example',?,?,'2026-09-01T00:00:00Z')`)
    .run(`owner-${boat}`, `owner-${boat}`, `Owner of ${boat}`, WRITTEN_YES, at, at);
  sql.prepare(`INSERT INTO fleet_vessels(id,region,slug,name,name_norm,operator_id,page_yes_operator_id,port_id,status,profile_status,first_seen_at,last_seen_at,created_at,updated_at)
      VALUES(?,'CA',?,?,?,?,?,'morro-bay','active','listed',?,?,?,?)`).run(`yes-${boat}`, `yes-${boat}`, `Example ${boat}`, `EXAMPLE ${boat}`, `owner-${boat}`, `owner-${boat}`, at, at, at, at);
  sql.prepare('UPDATE advisor_boats SET fleet_vessel_id=? WHERE id=?').run(`yes-${boat}`, boat);
}
/** Every registry boat without an operator gets a made-up one who said yes in writing. */
export function ownersSaidYes(sql, at = '2026-09-01T00:00:00Z') {
  for (const {id} of sql.prepare('SELECT id FROM fleet_vessels WHERE operator_id IS NULL').all()) {
    sql.prepare(`INSERT INTO fleet_operators(id,region,slug,name,consent_status,consent_scope_json,consent_recorded_by,created_at,updated_at,consent_recorded_at) VALUES(?,'CA',?,?,'content-sharing',?,'admin-example',?,?,'2026-09-01T00:00:00Z')`)
      .run(`owner-${id}`, `owner-${id}`, `Owner of ${id}`, WRITTEN_YES, at, at);
    sql.prepare('UPDATE fleet_vessels SET operator_id=?,page_yes_operator_id=? WHERE id=?').run(`owner-${id}`, `owner-${id}`, id);
  }
}

/**
 * Regulation files (import-rules.mjs regulationFiles) as if a person had reviewed each of them by `now`: for a test that replays a
 * day before the files' own dates. The importer itself never moves a date.
 */
export function reviewedBy(files, now) {
  const by = date => date && Date.parse(date) > now ? new Date(now).toISOString() : date;
  return files.map(({jurisdiction, data}) => ({jurisdiction, data: {...data, reviewed_at: by(data.reviewed_at),
    sources: Object.fromEntries(Object.entries(data.sources ?? {}).map(([id, s]) => [id, {...s, reviewed_at: by(s.reviewed_at)}]))}}));
}

/** A minimal R2 bucket: put/list(prefix, cursor, limit)/delete(keys). */
export function fakeBucket(keys = []) {
  const store = new Set(keys);
  return {
    store,
    async list({prefix = '', cursor, limit = 1000} = {}) {
      const all = [...store].filter(k => k.startsWith(prefix)).sort(), start = cursor ? Number(cursor) : 0;
      const page = all.slice(start, start + limit), truncated = start + limit < all.length;
      return {objects: page.map(key => ({key})), truncated, cursor: truncated ? String(start + limit) : undefined};
    },
    async delete(k) { for (const key of [].concat(k)) store.delete(key); },
  };
}
