// AGE-3645 (Duet task Grahammmm/duet-hermes#470): "is it open?" on the rockfish, Dungeness, salmon and lobster pages and
// /species/in-season. Bugs caught: an old "open" that outlives its last day, a new year or a missed refresh; a status with
// no source or date; two readings for one day; an answer that disagrees with the rows under it. Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.BUILD_ID = '0123456789';
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.ADVISOR_ASSETS = {};
const {default: worker} = await import('../server/index.ts');
const {pagesDeps} = await import('../server/routes/advisor.ts');
const {current, inSeasonPage, seasonStatus, SEASONS} = await import('../server/advisor/pages/season-status.ts');
const KEYS = ['rockfish', 'dungeness', 'salmon', 'lobster'], AREAS = Object.keys(SEASONS.areas), origin = 'https://skippercast.com';
const text = html => String(html).replace(/<(script|style)\b[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ').replaceAll('&#39;', "'").replace(/\s+/g, ' ');
const all = [...Object.values(SEASONS.answers), ...SEASONS.rows, ...Object.values(SEASONS.questions).flat()];
const day = (date, n) => new Date(Date.parse(date + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const STALE = 'We have no current reading for this date. Check CDFW before you go.';
const answer = (key, date) => current(SEASONS.answers[key].spans, date)?.text ?? null;
const states = (key, date) => SEASONS.rows.filter(r => r.fish === key).map(r => current(r.spans, date)?.status ?? 'check');

test('every reading has its dates, its day read and an official source, and no two hold on one day', () => {
  assert.deepEqual(Object.keys(SEASONS.answers).sort(), [...KEYS].sort());
  assert.deepEqual(Object.keys(SEASONS.questions).sort(), [...KEYS].sort());
  assert.ok(SEASONS.max_age_days <= 31);
  for (const item of all) {
    const name = item.question ?? item.label;
    assert.match(item.check, /^https:\/\/wildlife\.ca\.gov\//, name);
    assert.ok(item.spans.length, name);
    for (const [i, s] of item.spans.entries()) {
      for (const date of [s.from, s.read, ...s.through ? [s.through] : []]) assert.equal(day(date, 0), date, name);
      assert.ok(s.through === null ? i === item.spans.length - 1 : s.from <= s.through, name);
      if (i) assert.equal(s.from, day(item.spans[i - 1].through, 1), `${name}: spans follow each other with no gap or overlap`);
      assert.ok(s.sources.length && s.sources.every(u => /^https:\/\/(?:wildlife\.ca\.gov|nrm\.dfg\.ca\.gov|www\.govinfo\.gov)\//.test(u)), name);
      assert.doesNotMatch(s.text, /\bfree\b|\bsafe\b|guarantee|hot ?spot|all.clear/i, name);
      // A sentence that names its last day may not hold after it.
      for (const [, date] of s.text.matchAll(/(?:through|until) ((?:January|March|June|July|December) \d+, 202\d)/g))
        if (item.label) assert.equal(s.through === null || s.through <= new Date(date + ' 12:00 UTC').toISOString().slice(0, 10) || /at least/.test(s.text), true, `${name}: "${s.text}"`);
    }
  }
  for (const r of SEASONS.rows) {
    assert.ok(r.areas.length && r.areas.every(a => AREAS.includes(a)), r.label);
    assert.ok(r.spans.every(s => ['open', 'closed', 'check'].includes(s.status)), r.label);
    assert.equal(r.fish === null, r.where === null, r.label);
  }
  for (const q of Object.values(SEASONS.answers)) for (const s of q.spans) assert.ok(s.text.split(/\s+/).length <= 60, s.text);
});

test('each status changes on its own day, across January 1, 2027', () => {
  // Rockfish: boats close everywhere on January 1. Shore and spear stay open.
  assert.deepEqual(states('rockfish', '2026-12-31'), ['open', 'check', 'closed', 'open', 'open']);
  assert.deepEqual(states('rockfish', '2027-01-01'), ['closed', 'closed', 'closed', 'closed', 'open']);
  assert.match(answer('rockfish', '2026-12-31'), /^By boat, yes in the Northern, Mendocino and Central areas through December 31/);
  assert.match(answer('rockfish', '2027-01-01'), /^By boat, no\./);
  // Sheephead: boats close on January 1.
  const sheephead = SEASONS.rows.find(r => /sheephead/.test(r.label));
  assert.deepEqual(['2026-12-31', '2027-01-01', '2027-01-08'].map(d => current(sheephead.spans, d)?.status), ['open', 'closed', 'closed']);
  // The trap ban ends at 8:01 a.m. on January 2 and a reading changes at midnight, so every open row keeps the time all that day.
  const crab = SEASONS.rows.filter(r => r.fish === 'dungeness' && current(r.spans, '2026-12-30').status === 'open');
  assert.equal(crab.length, 3);
  for (const r of crab) {
    for (const day of ['2027-01-01', '2027-01-02']) assert.match(current(r.spans, day).text, /No crab traps until 8:01 a\.m\. on January 2, 2027/, `${r.label} ${day}`);
    assert.equal(current(r.spans, '2027-01-03').status, 'open');
    assert.doesNotMatch(current(r.spans, '2027-01-03').text, /No crab traps/, `${r.label} 2027-01-03`);
  }
  // The page itself, just before and after the hour in Pacific time.
  for (const [at, warned] of [['2027-01-02T07:59:00Z', 3], ['2027-01-02T15:00:00Z', 3], ['2027-01-02T16:02:00Z', 3], ['2027-01-03T08:01:00Z', 0]]) {
    const page = inSeasonPage('en', {}, () => Date.parse(at));
    assert.equal(new Set([...page.matchAll(/Open [^<]*No crab traps until 8:01 a\.m\. on January 2, 2027\./g)].map(m => m[0])).size, warned, at);
  }
  // Salmon: closed for 2026, then no dates. Never open.
  assert.deepEqual([states('salmon', '2026-12-31'), states('salmon', '2027-01-01')], [['closed'], ['check']]);
  assert.match(answer('salmon', '2027-01-01'), /^Not that we can confirm/);
  // Crab: open on both days, and the trap ban ends on the 2nd, not the 1st.
  const traps = date => current(SEASONS.questions.dungeness[0].spans, date).text;
  for (const date of ['2026-12-31', '2027-01-01']) { assert.match(traps(date), /^Not until 8:01 a\.m\. on January 2, 2027/); assert.match(answer('dungeness', date), /traps are banned/); }
  assert.match(traps('2027-01-02'), /look for a newer notice/);
  assert.doesNotMatch(answer('dungeness', '2027-01-02'), /are banned/);
  assert.deepEqual(states('dungeness', '2027-01-02'), ['open', 'closed', 'open', 'open']);
  assert.deepEqual(states('lobster', '2027-01-01'), ['open']);
});

test('a reading is dropped when it is too old, and its last day still counts if it was read again', () => {
  const {spans} = SEASONS.rows.find(r => r.fish === 'lobster'), limit = day('2026-12-22', SEASONS.max_age_days);
  assert.equal(current(spans, limit).status, 'open');
  assert.equal(current(spans, day(limit, 1)), null);
  assert.equal(current(spans, '2026-12-21'), null, 'nothing is known before the first day');
  const again = spans.map(s => ({...s, read: '2027-03-10'}));
  assert.deepEqual([current(again, '2027-03-17').status, current(again, '2027-03-18').status], ['open', 'closed']);
  // Long after, every card says to check, with a link, and nothing says open.
  const late = day(limit, 1);
  for (const key of KEYS) {
    const {top, questions} = seasonStatus(key, late, 'en'), words = text(`${top}${questions}`);
    assert.ok(words.includes(STALE), key);
    assert.doesNotMatch(words, /Open today|Closed today|checked Dec/, key);
    assert.match(String(top), /href="https:\/\/wildlife\.ca\.gov\//);
  }
  const page = text(inSeasonPage('en', {publicBase: origin, number: null}, () => Date.parse(late + 'T20:00:00Z')));
  assert.doesNotMatch(page, /Open today|Closed today|Open in every/);
  assert.match(page, /we have no current reading for this date/);
});

test('the day turns at midnight Pacific time', () => {
  const at = iso => text(inSeasonPage('en', {publicBase: origin, number: null}, () => Date.parse(iso)));
  const boats = page => page.match(/What is open in the Central area\?(.*?)What is open in the Southern/)[1].match(/(?:greenlings and lingcod|Rockfish and lingcod), by boat (Open|Closed) today/)[1];
  assert.equal(boats(at('2027-01-01T07:59:59Z')), 'Open');
  assert.equal(boats(at('2027-01-01T08:00:00Z')), 'Closed');
});

test('AGE-9362: the rockfish answer keeps its geographic row labels across the January rollover', () => {
  const expected = SEASONS.rows.filter(r => r.fish === 'rockfish').map(r => r.where);
  for (const lang of ['en', 'es']) for (const date of ['2026-12-31', '2027-01-01']) {
    const {top} = seasonStatus('rockfish', date, lang);
    const labels = [...String(top).matchAll(/<li><strong lang="[^"]+">([^<]+)<\/strong>/g)].map(([, label]) => text(label));
    assert.deepEqual(labels, expected, `${lang} ${date}: each answer row keeps its area`);
  }
});

test('AGE-9362: January advisor calendar does not attribute the winter boat closure to cabezon and kelp greenling', () => {
  const at = iso => () => Date.parse(iso);
  for (const [lang, label, reason] of [['en', 'Check rules', /cabezon and kelp greenling/], ['es', 'Revisa las reglas', /cabezón y la linga de algas/]]) {
    const page = inSeasonPage(lang, {}, at('2027-01-01T08:00:00Z'));
    const stateLink = 'https://fgc.ca.gov/Regulations/2027-New-and-Proposed';
    for (const id of AREAS) {
      const card = page.match(new RegExp(`<h2 id="${id}"[\\s\\S]*?</section>`))[0];
      const notice = [...card.matchAll(/<li><strong class="adv-state adv-state-unknown">([\s\S]*?)<\/li>/g)];
      assert.equal(notice.length, 1, id);
      assert.ok(notice[0][1].startsWith(label), id);
      assert.match(notice[0][1], reason, id);
      assert.ok(notice[0][1].includes(`href="${stateLink}"`), id);
      assert.doesNotMatch(card, /(?:cabezon|greenlings)[^<]*, by boat<\/strong>/i);
    }
    assert.ok(!inSeasonPage(lang, {}, at('2027-01-01T07:59:59Z')).includes(stateLink));
  }
});

test('what is in season lists every area, open first, and its short answer comes from the same rows', () => {
  const page = inSeasonPage('en', {publicBase: origin, number: null}, () => Date.parse('2026-12-22T20:00:00Z')), words = text(page);
  assert.match(words, /Open in every ocean area today: Rockfish, cabezon, greenlings and lingcod, from shore or by spear diving; California halibut; Surfperch, ocean waters\./);
  for (const id of AREAS) {
    const card = page.match(new RegExp(`<h2 id="${id}"[\\s\\S]*?</section>`))[0], seen = [...card.matchAll(/adv-state-(open|unknown|closed)"/g)].map(m => m[1]);
    assert.deepEqual(seen, [...seen].sort((a, b) => ['open', 'unknown', 'closed'].indexOf(a) - ['open', 'unknown', 'closed'].indexOf(b)), id);
    assert.equal(seen.length, SEASONS.rows.filter(r => r.areas.includes(id)).length);
    assert.equal(card.match(/checked Dec 22, 2026/g).length, seen.length, `${id}: every row shows the day it was read`);
  }
  assert.match(words.match(/What is open in the Northern area\?(.*?)What is open in the Mendocino/)[1], /Dungeness crab, Reading Rock to Cape Mendocino Closed today/);
});

test('the pages answer first, link to each other, and stay behind the public pages switch', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase(), env = {TEXT_ADVISOR_ENABLED: 'true', DB: db}, before = pagesDeps.clock;
  pagesDeps.clock = () => Date.parse('2026-12-22T20:00:00Z');
  const get = (path, vars) => worker.fetch(new Request(origin + path), {ASSETS: {fetch: async () => new Response('site', {status: 299})}, ...vars});
  try {
    const sitemap = await (await get('/sitemap-advisor.xml', env)).text();
    assert.equal((await get('/species/in-season', {DB: db})).status, 404, 'off by default');
    for (const [key, h1] of [['rockfish', 'Rockfish'], ['dungeness', 'Dungeness crab'], ['salmon', 'Chinook salmon'], ['lobster', 'California spiny lobster'], ['in-season', 'What is in season in California now?']]) {
      const response = await get(`/species/${key}`, env), page = await response.text(), words = text(page);
      assert.equal(response.status, 200, key);
      assert.ok(page.includes(`<link rel="canonical" href="${origin}/species/${key}">`), key);
      assert.match(sitemap, new RegExp(`<loc>${origin}/species/${key}</loc>\\n    <lastmod>2026-12-22</lastmod>`), key);
      assert.equal(page.match(/<h1\b/g).length, 1); assert.ok(text(page.match(/<h1[\s\S]*?<\/h1>/)[0]).trim() === h1, page.match(/<h1[\s\S]*?<\/h1>/)[0]);
      assert.ok(page.match(/<title>([^<]+)/)[1].length <= 60, key);
      assert.ok(page.match(/name="description" content="([^"]+)/)[1].length <= 155, key);
      assert.equal(page.match(/class="adv-button" href="\/\?view=places"/g).length, 1, `${key}: one planner button`);
      if (key === 'in-season') { for (const k of KEYS) assert.ok(page.includes(`href="/species/${k}"`), k); continue; }
      const {question} = SEASONS.answers[key], first = answer(key, '2026-12-22');
      assert.ok(words.indexOf(question) > 0 && words.indexOf(first) > words.indexOf(question) && words.indexOf(first) < words.indexOf('How to tell it apart'), `${key}: the answer comes first`);
      for (const q of SEASONS.questions[key]) assert.ok(page.includes(`${q.question.replaceAll("'", '&#39;')}</h2>`), q.question);
      assert.ok(page.includes('href="/species/in-season"'), key);
    }
    assert.doesNotMatch(await (await get('/species/lingcod', env)).text(), /season-title/, 'other fish have no status card');
  } finally { pagesDeps.clock = before; sql.close?.(); }
});

test('a change dated January 1, 2027 is said as past from that day', () => {
  const rows = SEASONS.rows.filter(r => r.spans.some(s => /changed? on January 1, 2027|changes on January 1, 2027/.test(s.text)));
  assert.equal(rows.length, 4);
  for (const r of rows) {
    assert.match(current(r.spans, '2026-12-31').text, /changes on January 1, 2027/, r.label);
    assert.match(current(r.spans, '2027-01-01').text, /changed on January 1, 2027/, r.label);
  }
});

// K-15: a page the rules watch found changed takes its readings with it, days before anyone reads it again.
const GROUNDFISH = 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Groundfish-Summary';
const MOVED = 'An official page changed after we read it. Check CDFW before you go.';

test('a changed page leaves no "open" standing on the readings that cite it, and no others', () => {
  const today = '2026-12-22', spans = SEASONS.answers.rockfish.spans;
  assert.ok(current(spans, today, undefined, ['https://example.org/other']), 'another page changes nothing');
  assert.equal(current(spans, today, undefined, [GROUNDFISH]), null);
  const cited = [{from: today, through: null, read: today, text: 'x', sources: ['https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=239985&inline=#page=52']}];
  assert.equal(current(cited, today, undefined, ['https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=239985']), null, 'the same document');
  const words = text(seasonStatus('rockfish', today, 'en', [GROUNDFISH]).top);
  assert.ok(words.includes(MOVED), words);
  assert.ok(!words.includes(STALE));
  const clock = () => Date.parse(today + 'T20:00:00Z'), settings = {publicBase: origin, number: null};
  const page = inSeasonPage('en', settings, clock, [GROUNDFISH]);
  for (const row of SEASONS.rows) {
    const span = current(row.spans, today);
    if (span?.sources.includes(GROUNDFISH)) assert.ok(!text(page).includes(span.text), row.label);
    else if (span) assert.ok(text(page).includes(text(span.text)), `${row.label} keeps its reading`);
  }
});

test('the public pages read the watch findings', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase(), env = {TEXT_ADVISOR_ENABLED: 'true', DB: db}, before = pagesDeps.clock;
  pagesDeps.clock = () => Date.parse('2026-12-22T20:00:00Z');
  sql.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?)')
    .run('advisor.rules.last_watch', JSON.stringify({changed_urls: [GROUNDFISH]}), '2026-12-22T14:15:00Z');
  try {
    for (const path of ['/species/in-season', '/species/rockfish']) {
      const response = await worker.fetch(new Request(origin + path), {ASSETS: {fetch: async () => new Response('site', {status: 299})}, ...env});
      assert.equal(response.status, 200, path);
      assert.ok(text(await response.text()).includes(MOVED), path);
    }
  } finally { pagesDeps.clock = before; sql.close?.(); }
});
