// AGE-3645: partner fishing reports on place pages (server/partner-reports.ts, docs/partners.md). Invented partners only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase} from './_advisor_d1.mjs';
import {planningWeather} from './_port_weather.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.BUILD_ID = '0123456789';
globalThis.SHELLS = {};
const {default: worker} = await import('../server/index.ts');
const {pagesDeps} = await import('../server/routes/advisor.ts');
const {partnerReports, partnerFaults, partnerCards, excerptOf, REPORT_MAX_DAYS, EXCERPT_MAX} = await import('../server/partner-reports.ts');
const today = '2026-09-28', now = Date.parse('2026-09-28T19:00:00Z');
const fixture = () => read('./fixtures/partners.json').partners;
const change = edit => { const list = fixture(); edit(list[0]); return list; };

test('the published list has no partner until one is approved, and every record is complete', () => {
  const {partners} = read('../catalog/partners.json'), date = new Date().toISOString().slice(0, 10);
  const ports = new Set(read('../catalog/home-ports.json').ports.map(p => p.id));
  assert.equal(partners.length, 0, 'the first real partner replaces this line in a reviewed PR (docs/partners.md)');
  for (const p of partners) {
    assert.deepEqual(partnerFaults(p, date).filter(f => f !== 'permission ended'), [], p.id);
    assert.ok(p.places.every(id => ports.has(id)), p.id);
  }
});

test('the newest report shows on its own places only, within the agreed length', () => {
  const [report, ...rest] = partnerReports('morro-bay', today, fixture());
  assert.equal(rest.length, 0);
  assert.equal(report.date, '2026-09-26');
  assert.ok(report.excerpt.length <= 120 && report.excerpt.endsWith('…'), report.excerpt);
  assert.equal(partnerReports('port-san-luis', today, fixture()).length, 1);
  assert.deepEqual(partnerReports('monterey', today, fixture()), []);
  assert.deepEqual(partnerReports('morro-bay', today), [], 'the real list is empty');
});

test('no complete, current permission: nothing shows', () => {
  const cases = {
    'no permission': p => { delete p.permission; }, 'no date': p => { delete p.permission.granted_on; }, 'not a date': p => { p.permission.granted_on = '2026-02-30'; },
    'granted later': p => { p.permission.granted_on = '2026-09-29'; }, 'nobody named': p => { p.permission.by = ' '; },
    'a private contact': p => { p.permission.by = 'owner@tackle.example'; }, 'ended': p => { p.permission.ends_on = '2026-09-27'; },
    'no length': p => { delete p.permission.max_characters; }, 'too long': p => { p.permission.max_characters = EXCERPT_MAX + 1; },
    'no source': p => { delete p.receive; }, 'no feed address': p => { delete p.receive.url; }, 'unsafe site': p => { p.site = 'javascript:alert(1)'; },
  };
  for (const [name, edit] of Object.entries(cases)) assert.deepEqual(partnerReports('morro-bay', today, change(edit)), [], name);
  assert.deepEqual(partnerReports('morro-bay', today, [null, 'x', {}]), []);
  assert.equal(partnerReports('morro-bay', today, change(p => { p.permission.ends_on = today; })).length, 1, 'the last agreed day still counts');
});

test('a report hides after 14 days, and a future date never shows', () => {
  const on = date => change(p => { p.reports = [{date, text: 'Report.'}]; });
  assert.equal(REPORT_MAX_DAYS, 14);
  assert.equal(partnerReports('morro-bay', today, on('2026-09-14')).length, 1);
  for (const date of ['2026-09-13', '2026-09-29', 'yesterday']) assert.deepEqual(partnerReports('morro-bay', today, on(date)), [], date);
});

test('the card escapes the partner’s words and links to their own site with a followed link', () => {
  const card = edit => partnerCards(partnerReports('morro-bay', today, change(edit))).map(c => c.value).join('');
  const page = card(p => { p.name = 'Bait & <b>Co</b>'; p.reports[1].text = '<script>x</script> bite'; });
  assert.ok(page.includes('Report from Bait &amp; &lt;b&gt;Co') && !page.includes('<script'));
  assert.match(page, /<a class="adv-button" href="https:\/\/www\.tackle\.example\/reports\/26">/);
  assert.doesNotMatch(page, /\brel=|nofollow|sponsored/);
  assert.match(card(p => { p.reports[1].url = 'https://elsewhere.example/'; }), /href="https:\/\/www\.tackle\.example\/">Visit Example Tackle</);
  assert.equal(excerptOf('one two three', 9), 'one two…');
});

test('the port page shows the block with a permission and nothing without one', async () => {
  const {sql, db} = advisorDatabase();
  Object.assign(pagesDeps, {clock: () => now, feeds: planningWeather(now).deps.feeds});
  const page = async (partners, path = '/ports/morro-bay') => {
    pagesDeps.partners = partners;
    const response = await worker.fetch(new Request(`https://skippercast.com${path}`), {DB: db, PUBLIC_PAGES_ENABLED: 'true'});
    assert.equal(response.status, 200);
    return response.text();
  };
  try {
    const shown = await page(fixture());
    assert.match(shown, /Report from Example Tackle<\/h2>[\s\S]*datetime="2026-09-26">September 26, 2026<[\s\S]*Shared with permission/);
    assert.match(await page(fixture(), '/ports/morro-bay?lang=es'), /<section class="adv-card" lang="en" aria-labelledby="partner-0">/);
    for (const none of [undefined, change(p => { delete p.permission; }), change(p => { p.reports = p.reports.slice(0, 1); p.reports[0].date = '2026-09-01'; })])
      assert.doesNotMatch(await page(none), /Report from|Example Tackle|partner-0/);
  } finally { sql.close(); for (const key of Object.keys(pagesDeps)) delete pagesDeps[key]; }
});
