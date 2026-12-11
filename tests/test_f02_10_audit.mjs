// SCA-577 / F02-10. Missing counts can never be presented as zero or a
// partial total. Exercise the real SELECT and the complete bilingual response.
import assert from 'node:assert/strict';
import test from 'node:test';
import {advisorDatabase} from './_advisor_d1.mjs';

globalThis.REGIONS = {'morro-bay': {id: 'morro-bay'}};
globalThis.DEPLOYMENT = {allowed_origins: []};
const {speciesPage} = await import('../server/advisor/pages/species.ts');

for (const language of ['en', 'es']) {
  test(`F02-10: ${language} missing and partial catches never disclose a total`, async t => {
    const {sql, db} = advisorDatabase();
    try {
      sql.exec(`INSERT INTO advisor_boats(id,slug,name,landing,port,region,status,created_at,updated_at)
        VALUES ('fixture','fixture','Private Example','Landing','morro-bay','morro-bay','verified','2026-11-01','2026-11-01')`);
      const add = sql.prepare(`INSERT INTO advisor_reports(id,boat_id,region,port,report_date,trip_type,anglers,
        counts_json,source,status,verified,version,published_at,created_at,updated_at)
        VALUES (?,'fixture','morro-bay','morro-bay',?,'full-day',171,?,'text','published',1,1,?,?,?)`);
      async function render(counts) {
        sql.exec('DELETE FROM advisor_reports');
        for (const [i, [kept, released]] of counts.entries()) {
          const date = `2026-10-${29 + i}`;
          add.run(`report-${i}`, date, JSON.stringify([{label: 'lingcod', species_key: 'lingcod', kept, released}]), date, date, date);
        }
        const page = await speciesPage({DB: db}, 'lingcod', language,
          {publicBase: 'https://example.test', number: null, regionDefault: 'morro-bay'},
          {clock: () => Date.parse('2026-11-01T19:00:00Z')});
        const section = page.match(/<section [^>]*aria-labelledby="catches-title">([\s\S]*?)<\/section>/)?.[1];
        assert.ok(section);
        assert.doesNotMatch(section, /<table|Private Example|2026-10-|171|892|364/);
        return section;
      }
      const none = await render([]);
      assert.doesNotMatch(none, /\/ports\//);
      for (const counts of [[[null, null]], [[null, 0]], [[0, null]], [[0, 0]], [[0, 0], [0, null]]]) {
        assert.equal(await render(counts), none);
      }
      const one = await render([[892, 364]]);
      assert.deepEqual([...one.matchAll(/href="([^"]+)"/g)].map(m => m[1]),
        ['/ports/morro-bay' + (language === 'es' ? '?lang=es' : '')]);
      for (const counts of [[[2, 0], [null, 0]], [[0, 2], [0, null]], [[null, 1]], [[1, null]], [[2, 3], [1, 1]]]) {
        assert.equal(await render(counts), one);
      }
      if (process.argv.includes('--baseline')) t.diagnostic('NO GAP');
    } finally {
      sql.close();
    }
  });
}
