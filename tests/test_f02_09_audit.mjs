// SCA-613 / F02-09: a statewide cap must not hide a species' older in-window catch.
// CI qualifies the fixture; `node tests/test_f02_09_audit.mjs --baseline` also
// prints a read-only receipt from the checkout's unmodified recentCatches.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

// Synthetic build bindings; no deployment configuration or external I/O.
globalThis.REGIONS = {'morro-bay': {id: 'morro-bay'}, 'southern-california': {id: 'southern-california'}};
globalThis.DEPLOYMENT = {allowed_origins: []};
const {recentCatches} = await import('../server/advisor/pages/species.ts');
const {exactSpecies} = await import('../server/advisor/answers/resolve.ts');
const {countLines} = await import('../server/advisor/pages/render.ts');

const key = 'vermilion', from = '2026-01-01', to = '2026-01-14';
const target = [
  {species_key: key, label: 'fixture-key-only', kept: 2, released: 1},
  {species_key: 'rockfish', label: 'colorados', kept: 3, released: 4},
];
const other = {species_key: 'lingcod', label: 'lingcod', kept: 9, released: 8};
const olderCatch = 'morro-bay';

async function replay({busy = true, speciesFirst = false} = {}) {
  const sql = new DatabaseSync(':memory:');
  try {
    sql.exec(`CREATE TABLE advisor_boats (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE advisor_reports (id INTEGER PRIMARY KEY, boat_id TEXT, port TEXT,
        report_date TEXT, counts_json TEXT, status TEXT, verified INTEGER, source TEXT NOT NULL DEFAULT 'text',
        published_at TEXT DEFAULT '2026-01-14 12:00:00', updated_at TEXT DEFAULT '2026-01-14 12:00:00');`);
    const boat = sql.prepare('INSERT INTO advisor_boats VALUES (?, ?)');
    const report = sql.prepare(`INSERT INTO advisor_reports
      (boat_id, port, report_date, counts_json, status, verified) VALUES (?, ?, ?, ?, ?, ?)`);
    const add = (id, port, date, lines, status = 'published', verified = 1) =>
      report.run(id, port, date, JSON.stringify(lines), status, verified);
    boat.run('fixture-verified', 'verified');
    boat.run('fixture-unverified', 'pending');
    // Only one eligible in-window target in the busy case. The unrelated line
    // in that same report must not create another port link either.
    add('fixture-verified', olderCatch, from, [target[0], other]);
    add('fixture-verified', 'san-diego', '2025-12-31', target);
    add('fixture-verified', 'san-diego', '2026-01-15', target);
    add('fixture-verified', 'san-diego', to, target, 'draft');
    add('fixture-verified', 'san-diego', to, target, 'published', 0);
    add('fixture-unverified', 'san-diego', to, target);
    add('fixture-verified', 'unknown-port', to, target);
    add('fixture-verified', 'san-diego', to, [{...target[0], kept: 0, released: 0}]);
    add('fixture-verified', 'san-diego', to, [{...target[0], kept: '7', released: null}]);
    add('fixture-verified', 'san-diego', to, ['broken', {}, null]);
    sql.exec("INSERT INTO advisor_reports(boat_id,port,report_date,counts_json,status,verified) VALUES ('fixture-verified','san-diego','2026-01-13','broken','published',1)");
    add('fixture-verified', 'san-diego', '2026-01-12', target);
    sql.exec("UPDATE advisor_reports SET source='external' WHERE report_date='2026-01-12'");
    if (busy) {
      for (let i = 0; i < 500; i++) {
        const id = `fixture-padding-${i}`;
        boat.run(id, 'verified');
        add(id, 'san-diego', to, [other]);
      }
    } else {
      add('fixture-verified', 'port-san-luis', to, [target[1]]);
    }
    if (speciesFirst) {
      // Reference projection only: SQLite excludes unrelated reports before
      // the real SELECT runs; the real eligibility checks and aggregation stay intact.
      sql.function('has_target', json => Number(countLines(json).some(c =>
        c.species_key === key || exactSpecies(c.label)?.key === key)));
      sql.exec(`ALTER TABLE advisor_reports RENAME TO fixture_reports;
        CREATE VIEW advisor_reports AS SELECT * FROM fixture_reports WHERE has_target(counts_json);`);
    }
    sql.exec('PRAGMA query_only = ON');
    const selected = [];
    const db = {prepare(query) {
      assert.match(query.trim(), /^SELECT\b/i);
      const statement = sql.prepare(query);
      return {bind: (...args) => ({all: async () => {
        const results = statement.all(...args);
        selected.push(results.length);
        return {results};
      }})};
    }};
    const catches = await recentCatches(db, key, from, to, Date.parse('2026-01-14T12:00:00Z'));
    return {catches, selected};
  } finally {
    sql.close();
  }
}

const expectBusyCatch = catches => assert.deepEqual(catches, [olderCatch]);

test('F02-09: sparse control preserves keys and exact labels on the inclusive bounds', async () => {
  const {catches} = await replay({busy: false});
  assert.deepEqual(catches, [olderCatch, 'port-san-luis']);
});

test('F02-09: the real busy query retains the older catch without disclosing trip details', async () => {
  const {catches, selected} = await replay();
  expectBusyCatch(catches);
  assert.ok(selected.reduce((a, b) => a + b, 0) < 500, 'unrelated rows are collapsed before transfer');
});

test('F02-09: species-first control retains the older catch and excludes unrelated species', async () => {
  expectBusyCatch((await replay({speciesFirst: true})).catches);
});

if (process.argv.includes('--baseline')) {
  test('F02-09 read-only baseline receipt (synthetic SQLite, not live D1)', async t => {
    const {catches, selected} = await replay();
    try {
      expectBusyCatch(catches);
      t.diagnostic(`NO GAP: selected=${JSON.stringify(selected)}; catches=${JSON.stringify(catches)}`);
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      t.diagnostic(`GAP: selected=${JSON.stringify(selected)}; catches=${JSON.stringify(catches)}; expected=${JSON.stringify([olderCatch])}`);
    }
  });
}
