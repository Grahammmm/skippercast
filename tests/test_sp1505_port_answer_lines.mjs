// The old port renderer stripped only the self-link from private Advisor text.
// The public boundary now withholds all of that prose, even during a feed outage.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
await import('./fixtures/sp1505_port_answer_lines/bootstrap.mjs');
const {advisorDatabase, sqliteUnavailable} = await import('./_advisor_d1.mjs');
if (sqliteUnavailable) throw Error(sqliteUnavailable);
const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const fixture = read('./fixtures/sp1505_port_answer_lines/cases.json');
const colon = read('./fixtures/sp1505_port_answer_lines/colon_whitespace.json');
const fill = s => s.replaceAll('{url}', fixture.url).replaceAll('{other}', fixture.other);
const NOW = Date.parse(fixture.now);
Object.assign(globalThis, {
  REGIONS: {[fixture.port]: read(`../regions/${fixture.port}/region.json`)},
  DEPLOYMENT: read('../deployments/production.json'),
  SHELLS: {'/': '/index.sp1505.html'}, BUILD_ID: 'sp1505-synthetic', ADVISOR_ASSETS: {},
});
const {portPage} = await import('../server/advisor/pages/port.ts');

for (const [label, fixtureRows] of [['before a newline', fixture.a4], ['after a colon and newline', colon.a4]]) {
  for (const language of ['en', 'es']) {
    test(`portPage withholds stored ${language} daily answer ${label} even during feed outage`, async t => {
      const {sql, db} = advisorDatabase();
      t.after(() => sql.close());
      sql.prepare('INSERT INTO advisor_daily_answers(key,text_en,text_es,inputs_hash,generated_at) VALUES(?,?,?,?,?)')
        .run(`${fixture.port}:${fixture.date}`, fill(fixtureRows.en.stored), fill(fixtureRows.es.stored), 'synthetic-hash', fixture.now);
      const deps = {clock: () => NOW, feeds: async () => { throw Error('synthetic outage'); }};
      const {body: page} = await portPage({DB: db}, fixture.port, language, {publicBase: fixture.base, number: null}, deps);
      assert.ok(page.includes('id="today-title"'));
      assert.ok(!page.includes(fill(fixtureRows[language].shown)), 'the formerly displayed private sentence is absent');
      assert.ok(!page.includes('?s=txt'), 'the private self-link is absent too');
      assert.match(page, language === 'en' ? /No recent verified catches/ : /No hay capturas recientes verificadas/);
    });
  }
}
