// Typed numbers we text first (server/advisor/contacts.ts textableNumber; the
// outbound guard's entry points): the web phone-link code, a skipper's crew
// invitation and the admin's skipper invite refuse a +1 number in one of the
// Caribbean or Atlantic NANP countries, or a non-geographic service code, with
// the same answer as a malformed number. Nothing is stored, counted or sent.
// A US number still goes through. Offline: real migrations in node:sqlite.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {TOOL_BY_NAME} = await import('../server/advisor/tools/index.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');
const {inviteSkipper} = await import('../server/advisor/admin/skippers.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const T0 = Date.parse('2026-10-05T17:00:00Z');
const KEY = Buffer.alloc(32, 7).toString('base64');
const iso = ms => new Date(ms).toISOString();
// Jamaica, the Dominican Republic, Bermuda, a premium-rate code; then a malformed number for the shared answer.
const ABROAD = ['+1 876 555 0100', '(809) 555-0100', '1-441-555-0100', '900-555-0100'];
const US = '(805) 555-0142';

function setup() {
  const {sql, db} = advisorDatabase();
  const env = {TEXT_ADVISOR_ENABLED: 'true', DB: db, ADVISOR_PHONE_KEY: KEY, ADVISOR_COLD_INVITES: 'true'};
  const add = (id, extra) => sql.prepare(`INSERT INTO advisor_contacts(id,phone_hash,phone_enc,web_session,channel,role,language,boat_id,status,last_seen_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'en',?,'active',?,?,?)`).run(id, extra.phone_hash ?? null, extra.phone_enc ?? null, extra.web_session ?? null, extra.channel, extra.role ?? 'angler',
    extra.boat_id ?? null, iso(T0), iso(T0), iso(T0));
  add('web1', {web_session: 's-web1', channel: 'web'});
  add('sk1', {phone_hash: 'h-sk1', phone_enc: 'ENC', channel: 'imessage', role: 'skipper', boat_id: 'b1'});
  sql.prepare(`INSERT INTO advisor_boats(id,slug,name,port,region,owner_contact_id,status,created_at,updated_at) VALUES('b1','sea-example','Sea Example','morro-bay','morro-bay','sk1','verified',?,?)`)
    .run(iso(T0), iso(T0));
  const row = id => sql.prepare('SELECT * FROM advisor_contacts WHERE id=?').get(id);
  const ctx = id => ({env, contact: row(id), message: {id: 'tool'}, deps: {random: () => 0.5}, db, language: 'en', settings: advisorSettings(env), now: T0});
  const counts = () => [sql.prepare('SELECT COUNT(*) AS n FROM advisor_contacts').get().n, sql.prepare('SELECT COUNT(*) AS n FROM request_limits').get().n];
  return {sql, env, ctx, counts};
}

dbTest('web link code: a Caribbean, Atlantic or premium +1 number gets the malformed-number answer and no code', async () => {
  const {ctx, counts} = setup();
  const link = phone => TOOL_BY_NAME.get('offer_text_link').run({phone}, ctx('web1'));
  const malformed = await link('call me');
  assert.deepEqual(malformed, {result: {sent: false, reason: 'not a US mobile number'}});
  const before = counts();
  for (const phone of ABROAD) assert.deepEqual(await link(phone), malformed, phone);
  assert.deepEqual(counts(), before, 'no contact stored and no daily code counted');
  const ok = await link(US);
  assert.equal(ok.result.sent, true);
  assert.equal(ok.actions[0].type, 'link_start', 'a US number still gets a code');
});

dbTest('crew invite: the boat owner cannot invite a Caribbean, Atlantic or premium +1 number', async () => {
  const {ctx, counts} = setup();
  const invite = phone => TOOL_BY_NAME.get('add_crew').run({phone}, ctx('sk1'));
  const malformed = await invite('call me');
  assert.deepEqual(malformed, {result: {added: false, reason: 'not a US mobile number'}});
  const before = counts();
  for (const phone of ABROAD) assert.deepEqual(await invite(phone), malformed, phone);
  assert.deepEqual(counts(), before);
  const ok = await invite(US);
  assert.equal(ok.result.invited, true);
  assert.equal(ok.actions[0].type, 'crew_add', 'a US number is still invited');
});

dbTest('admin skipper invite: a Caribbean, Atlantic or premium +1 number is invalid; nothing is stored or sent', async () => {
  const {env, counts} = setup();
  const sent = [];
  const deps = {send: async (...args) => { sent.push(args); return {status: 'sent', providerId: `p${sent.length}`}; }, sendsEnabled: true};
  const before = counts();
  for (const phone of ABROAD)
    assert.deepEqual(await inviteSkipper(env, {phone, by: 'admin-1', now: T0}, deps), {status: 'invalid', error: 'phone must be a US mobile number'}, phone);
  assert.deepEqual(counts(), before, 'no contact stored and no invite counted');
  assert.equal(sent.length, 0);
});
