#!/usr/bin/env node
// Text Advisor launch preflight (docs/plans/text-advisor/11-testing-rollout.md
// § Launch checklist, TA-P1). Reads a deployed SkipperCast and prints every
// launch-checklist item as PASS, FAIL or MANUAL, with what it saw or how to
// check it by hand. Read-only: GET requests only, nothing is sent, approved or
// written, and the session cookie is never printed.
//
//   SKIPPERCAST_SESSION=<the __Host-sc_session cookie value of an admin account> \
//     node scripts/advisor/preflight.mjs [--base https://skippercast.com] [--stage dark|live] [--local]
//
//   --base    the deployment (default https://skippercast.com)
//   --stage   dark: the advisor is on with ADVISOR_REPLIES_ENABLED=false (flip step 3), so replies
//             being off passes; live (default): replies must be on
//   --local   also run the golden conversations from this checkout (node --test)
//   --report  launch status: every plan row and § Owner to-do item as pass, fail, blocked or owner-only
//
// Without SKIPPERCAST_SESSION the admin items are FAIL ("no session"). The cookie
// comes from a signed-in browser: DevTools > Application > Cookies >
// __Host-sc_session (43 characters). Exit code: 0 when nothing failed, 1 when an
// item failed, 2 on a usage error. MANUAL items never fail the run.
import {existsSync, readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {join} from 'node:path';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const COOKIE = '__Host-sc_session';
const DAY = 86400000;
/** 11 § Launch checklist: the pilot species whose rules must be active and fresh. */
export const PILOT_SPECIES = ['rockfish', 'lingcod', 'cabezon', 'halibut', 'salmon', 'dungeness', 'white-seabass', 'yelloweye', 'cowcod', 'canary'];
/** The fish the private web-chat preview must have a row for (Morro Bay): a row still in `review` makes every legal answer "double-check". */
export const PREVIEW_SPECIES = ['rockfish', 'lingcod', 'halibut'];
/** The preview's region: it reads only its own rows and the jurisdiction-wide '*' rows (server/advisor/answers/rules.ts lookupRules). */
export const PREVIEW_REGION = 'morro-bay';
export const PILOT_JURISDICTION = 'california-central';
export const PILOT_CAPS = {llm: 2000, vision: 400};
export const RULES_FRESH_DAYS = 30;
export const MIN_SKIPPERS = 3;
export const RUNBOOKS = ['advisor-relay-setup', 'advisor-relay-down', 'advisor-twilio-setup', 'advisor-port-to-twilio', 'advisor-meta-app-review', 'advisor-queue-stuck'];
/** Pages the text replies link to (server/advisor/strings.ts link placeholders): a dead one is a dead link in a text. */
export const LINKED_PAGES = ['/ports/morro-bay', '/species/rockfish'];
/**
 * AGE-6621: words a texting campaign's reviewer looks for on each page (advisor-twilio-setup.md § 3), and the periods retention.ts
 * uses. A page without one of them fails. Words cannot show that the page says the right thing, so with all of them a person reads it.
 */
const RATES = [['message frequency', /\bmessage frequency\b/i], ['message and data rates', /\bmessage and data rates\b/i]];
const PRIVACY_SAYS = [['text messages', /\btext messages?\b/i], ['mobile number not sold', /\bnot (?:sell|sell or share)\b[^.]*\b(?:mobile|phone) numbers?\b/i], ['opt-in data not sold or shared', /\bnot sell or share\b[^.]*\bopt-in data\b/i], ['180 days', /\b180 days\b/], ['90 days', /\b90 days\b/], ...RATES];
const TERMS_SAYS = [['text messages', /\btext(?:s|ing| messages?)\b/i], ...RATES, ['STOP', /\bSTOP\b/], ['HELP', /\bHELP\b/], ['carriers not liable', /\bcarriers are not liable\b/i], ['privacy policy', /\bprivacy policy\b/i]];
const CHECKLIST_DOC = 'docs/plans/text-advisor/11-testing-rollout.md#launch-checklist-ta-p1';

export function parseArgs(argv) {
  const out = {base: 'https://skippercast.com', stage: 'live', local: false, help: false};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') out.base = String(argv[++i] ?? '');
    else if (a === '--stage') out.stage = String(argv[++i] ?? '');
    else if (a === '--local') out.local = true;
    else if (a === '--report') out.report = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw Error(`unknown option ${a}`);
  }
  let url;
  try { url = new URL(out.base); } catch { throw Error(`--base must be a URL: ${out.base}`); }
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') throw Error('--base must be https (or localhost)');
  out.base = url.origin;
  if (!['dark', 'live'].includes(out.stage)) throw Error('--stage must be dark or live');
  return out;
}

/** GET a path; {status, json, text} (json null when the body is not JSON), or {status: 0, error} on a network failure. */
async function get(fetcher, base, path, cookie = null, {redirect = 'follow'} = {}) {
  try {
    const response = await fetcher(base + path, {headers: {Accept: 'application/json', ...(cookie ? {Cookie: `${COOKIE}=${cookie}`} : {})}, redirect, signal: AbortSignal.timeout(20000)});
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return {status: response.status, json, text, location: response.headers.get('location')};
  } catch (error) {
    return {status: 0, error: String(error?.message ?? error).slice(0, 120)};
  }
}

const row = (id, title, status, detail, how = '') => ({id, title, status, detail, how});

const ISO_STAMP = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;

/**
 * An ISO 8601 timestamp (date, or date and time with Z / an offset) as epoch ms, or NaN.
 * Date.parse alone rolls an impossible date (2026-09-31) over to the next month, so the
 * calendar components are checked here and the timestamp is rejected when they do not exist.
 */
export function parseStamp(value) {
  const m = typeof value === 'string' ? ISO_STAMP.exec(value) : null;
  if (!m) return NaN;
  const [year, month, day, hour = 0, minute = 0, second = 0] = m.slice(1, 7).map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return NaN;
  if (hour > 23 || minute > 59 || second > 59) return NaN;
  const offset = m[7]?.match(/^([+-])(\d{2}):(\d{2})$/);
  if (offset && (Number(offset[2]) > 23 || Number(offset[3]) > 59)) return NaN;
  return Date.parse(value);
}

/** The rules check: every pilot species has non-retired rows, all active, not due, reviewed within 30 days, with an https source. */
export function judgeRules(rules, now = Date.now(), species = PILOT_SPECIES, region = null) {
  const problems = [];
  const cutoff = now - RULES_FRESH_DAYS * DAY;
  // With a region, only the rows that region's answers read count (lookupRules: its own rows, then the jurisdiction's '*').
  const reads = r => region == null || r.region === region || (r.region === '*' && r.jurisdiction === PILOT_JURISDICTION);
  for (const key of species) {
    const rows = rules.filter(r => r.species_key === key && r.status !== 'retired' && reads(r));
    if (!rows.length) { problems.push(`${key}: no row${region == null ? '' : ` for ${region}`}`); continue; }
    const bad = rows.filter(r => {
      const reviewed = parseStamp(r.reviewed_at);
      return r.status !== 'active' || r.due || !(reviewed >= cutoff && reviewed <= now) || !/^https:\/\//.test(r.source_url ?? '');
    });
    if (bad.length) problems.push(`${key}: ${bad.length} of ${rows.length} not active, due, without a valid review in the last ${RULES_FRESH_DAYS} days or without a source`);
  }
  return problems;
}

/**
 * The species the preview gate checks: PREVIEW_SPECIES (each needs a row) plus every other species that has a row the
 * preview region reads. The friend answers for any fish a visitor names (copper, cabezon, salmon, crab ...), so a
 * Central '*' row left in `review` would still make that fish "double-check" on every day.
 */
export function previewSpecies(rules, region = PREVIEW_REGION) {
  const reads = r => r.status !== 'retired' && (r.region === region || (r.region === '*' && r.jurisdiction === PILOT_JURISDICTION));
  const others = [...new Set(rules.filter(reads).map(r => r.species_key))].filter(k => !PREVIEW_SPECIES.includes(k)).sort();
  return [...PREVIEW_SPECIES, ...others];
}

/**
 * Every checklist item, in the order of 11 § Launch checklist. `fetcher` is
 * fetch (tests pass a fake); `root` is the checkout for the local file checks.
 */
export async function runPreflight({base, cookie = null, stage = 'live', local = false, fetcher = fetch, root = ROOT, now = Date.now(), runGolden = null, sink = []} = {}) {
  const out = sink; // --report passes its own array so rows already checked survive a check that throws
  const add = (...a) => out.push(row(...a));

  // 1. Deployed.
  const health = await get(fetcher, base, '/api/health');
  if (health.status === 200 && health.json?.build) add('1', 'Deployed', 'pass', `build ${health.json.build}`);
  else add('1', 'Deployed', 'fail', `GET /api/health: ${health.status || health.error}`);
  add('1', 'The deployed build is the main commit with every Text Advisor PR', 'manual', '', 'Actions > Deploy to Cloudflare: the last run is green on the merge commit');

  // 2. Advisor on (public health), relay up.
  const pub = await get(fetcher, base, '/api/advisor/health');
  const on = pub.status === 200 && pub.json?.enabled === true;
  add('2', 'Advisor switched on (ENABLE_ADVISOR, TEXT_ADVISOR_ENABLED)', on ? 'pass' : 'fail',
    on ? `channel ${pub.json.channel}, vision ${(pub.json.providers ?? []).join(',')}` : `GET /api/advisor/health: ${pub.status || pub.error} (404 while TEXT_ADVISOR_ENABLED is off)`);

  // Admin health (needs an admin session).
  const admin = cookie ? await get(fetcher, base, '/api/admin/health', cookie) : null;
  const ah = admin?.status === 200 ? admin.json : null;
  const adminWhy = !cookie ? 'no session (set SKIPPERCAST_SESSION)' : `GET /api/admin/health: ${admin.status || admin.error}${admin.status === 404 ? ' (not an admin, or the advisor is off)' : ''}`;

  // A pilot scope left from the preview: texters outside it would get no answer at all.
  if (ah) {
    const scope = ah.beta ? [...(ah.beta.regions ?? []), ...(ah.beta.langs ?? [])] : ['not reported by this build'];
    add('2', 'Open to every region and language (ADVISOR_BETA_REGIONS and ADVISOR_BETA_LANGS unset)', scope.length ? 'fail' : 'pass', scope.length ? scope.join(', ') : 'no limit');
    add('2', 'The old web chat is still private (ADVISOR_WEB_INVITE set)', ah.texting?.web_chat_private === true ? 'pass' : 'fail',
      ah.texting?.web_chat_private === true ? 'invite set' : ah.texting ? 'open to everyone: it has no consent or 18+ step yet' : 'not reported by this build');
  } else add('2', 'Open to every region and language', 'fail', adminWhy);

  // 3. Relay, or Twilio (AGE-6621): only the channel in use has to work.
  const relay = ah?.relay ?? pub.json?.relay ?? null, twilio = on && pub.json.channel === 'twilio';
  if (twilio) {
    add('3', 'Twilio keys set, and replies come from the number people text (TWILIO_FROM is ADVISOR_NUMBER)', ah?.texting?.twilio && ah.texting.same_number ? 'pass' : 'fail',
      ah ? `keys ${ah.texting?.twilio ?? 'not reported'}, same number ${ah.texting?.same_number ?? 'not reported'}` : adminWhy);
    add('3', 'relay-check.mjs --twilio PASS; exactly one reply each to HELP, AYUDA, STOP and ALTO', 'manual', '', 'node scripts/advisor/relay-check.mjs --twilio --to <your mobile> (advisor-twilio-setup.md § 5 and § 7)');
  } else if (relay) add('3', 'Relay up now', relay.state === 'up' ? 'pass' : 'fail', `state ${relay.state}, checked ${relay.checked_at}${ah?.relay ? `, failures ${ah.relay.failures}` : ''}`);
  else add('3', 'Relay up now', 'fail', on ? 'no relay state yet (BLUEBUBBLES_URL unset, channel not bluebubbles, or no cron tick since the deploy)' : 'advisor off');
  if (!twilio) add('3', 'relay-check.mjs PASS on three consecutive days; no advisor_relay_down in 72 h', 'manual', '', 'node scripts/advisor/relay-check.mjs (advisor-relay-setup.md § 11); Workers Logs filter advisor_relay_down');

  // 4. Secrets and variables visible from outside.
  const vcf = await get(fetcher, base, '/contact.vcf');
  add('4', 'ADVISOR_NUMBER set (contact card served)', vcf.status === 200 ? 'pass' : 'fail', `GET /contact.vcf: ${vcf.status || vcf.error}`);
  const text = await get(fetcher, base, '/text', null, {redirect: 'manual'});
  const sms = text.status >= 300 && text.status < 400 && /^sms:/.test(text.location ?? '');
  add('4', '/text deep link redirects to sms:', sms ? 'pass' : 'fail', `GET /text: ${text.status || text.error}`);
  if (ah) {
    if (ah.meta?.configured || ah.social_enabled !== false) add('4', 'Meta secrets set', ah.meta?.configured ? 'pass' : 'fail', ah.meta?.configured ? 'configured' : 'META_* not set');
    else add('4', 'Meta secrets set', 'manual', 'not set', 'not needed for texting; set them before ADVISOR_SOCIAL_ENABLED (flip step 4)');
    // Without the key every question gets the "warming up" text, so being listed in the chain is not enough.
    add('4', 'ANTHROPIC_API_KEY set (Claude answers texts and reads photos)', (ah.vision ?? []).some(v => v.name === 'claude' && v.configured === true) ? 'pass' : 'fail',
      (ah.vision ?? []).map(v => `${v.name}${v.configured ? '' : ' (no key)'}${v.down_until ? ' (down)' : ''}`).join(', ') || 'none');
    for (const [name, field, bad] of [['ADVISOR_PHONE_KEY', 'phone_key', 'not set, or not 32 bytes in base64: no text can be stored'], ['ADVISOR_WEBHOOK_TOKEN', 'webhook_token', 'not set']])
      add('4', `${name} set`, ah.texting?.[field] === true ? 'pass' : 'fail', ah.texting ? (ah.texting[field] ? 'set' : bad) : 'not reported by this build');
    // The links in texts start with it, and so does the address Twilio's signature is checked against: with another one, links are dead and every text is refused.
    add('4', 'Texts use this site\'s address (ADVISOR_PUBLIC_BASE unset, or the same)', ah.texting?.public_base === base ? 'pass' : 'fail', ah.texting?.public_base ?? 'not reported by this build');
    add('4', 'Instagram webhook secrets (for the inbox, after App Review)', ah.inbox?.webhook_ready ? 'pass' : 'manual', ah.inbox?.webhook_ready ? 'set' : 'not set: needed only for TA-O5');
  } else add('4', 'Secrets seen by the admin health', 'fail', adminWhy);
  add('4', 'Every secret and variable in Owner to-do, D and E is set', 'manual', '', 'gh secret list; gh variable list');

  // 5. Replies and the queue.
  if (ah) {
    const want = stage === 'dark' ? false : true;
    add('5', `Replies ${want ? 'on' : 'off (dark stage)'} (ADVISOR_REPLIES_ENABLED)`, ah.replies_enabled === want ? 'pass' : 'fail', `replies_enabled ${ah.replies_enabled}`);
    const count = value => Number.isInteger(value) && value >= 0 ? value : 'missing or invalid';
    const {stale_queued, held_outbound, failed_today} = ah.queue ?? {};
    add('5', 'Queue healthy (no stale queued, no held outbound)', stale_queued === 0 && held_outbound === 0 ? 'pass' : 'fail',
      `stale queued ${count(stale_queued)}, held outbound ${count(held_outbound)}, failed today ${count(failed_today)}`);
  } else add('5', 'Replies and queue', 'fail', adminWhy);

  // 6. Rules.
  if (cookie) {
    const rules = await get(fetcher, base, `/api/admin/rules?jurisdiction=${PILOT_JURISDICTION}`, cookie);
    if (rules.status === 200 && Array.isArray(rules.json?.rules)) {
      const problems = judgeRules(rules.json.rules, now);
      add('6', `Rules for the pilot species active and reviewed in the last ${RULES_FRESH_DAYS} days`, problems.length ? 'fail' : 'pass', problems.length ? problems.join('; ') : `${PILOT_SPECIES.length} species ok`);
      const keys = previewSpecies(rules.json.rules);
      const preview = judgeRules(rules.json.rules, now, keys, PREVIEW_REGION);
      add('6', `Rules the private preview reads (${PREVIEW_REGION}: every row it reads; ${PREVIEW_SPECIES.join(', ')} required) active and reviewed`, preview.length ? 'fail' : 'pass', preview.length ? preview.join('; ') : `${keys.length} species ok`);
    } else add('6', 'Rules', 'fail', `GET /api/admin/rules: ${rules.status || rules.error}`);
  } else add('6', 'Rules', 'fail', adminWhy);
  add('6', 'The owner read each pilot row against its CDFW page', 'manual', '', 'Admin > Rules: open the source link, then "Checked, no change" or edit');

  // 7. Wording reviews.
  add('7', 'Wording reviewed by the owner (system, daily and caption prompts, strings, cues, profile copy)', 'manual', '', 'Owner to-do, G; ANTHROPIC_API_KEY=... node scripts/advisor/eval.mjs');

  // 8. Caps.
  if (ah?.caps) {
    const ok = ah.caps.llm?.limit === PILOT_CAPS.llm && ah.caps.vision?.limit === PILOT_CAPS.vision;
    add('8', `Global caps ${PILOT_CAPS.llm} LLM / ${PILOT_CAPS.vision} vision a day`, ok ? 'pass' : 'fail', `llm ${ah.caps.llm?.used}/${ah.caps.llm?.limit}, vision ${ah.caps.vision?.used}/${ah.caps.vision?.limit}`);
  } else add('8', 'Global caps', 'fail', adminWhy);
  add('8', 'Per-contact caps 40 messages / 30 LLM calls a day', 'manual', '', 'gh variable list: ADVISOR_DAILY_MESSAGES_PER_CONTACT and ADVISOR_DAILY_LLM_PER_CONTACT unset (defaults) or 40 and 30');

  // 9. Golden conversations.
  if (local) {
    const result = runGolden ? runGolden(root) : spawnSync(process.execPath, ['--test', '--test-name-pattern', 'golden conversation', join(root, 'tests/test_advisor_engine.mjs')], {cwd: root, encoding: 'utf8'});
    const passed = /# pass (\d+)/.exec(result.stdout ?? '')?.[1], failed = /# fail (\d+)/.exec(result.stdout ?? '')?.[1];
    add('9', 'Golden conversations 1-9 green (this checkout)', result.status === 0 && Number(passed) > 0 ? 'pass' : 'fail', `pass ${passed ?? '-'}, fail ${failed ?? '-'}`);
  } else add('9', 'Golden conversations 1-9 green', 'manual', '', 'node scripts/advisor/preflight.mjs --local, or CI on main (tests/test_advisor_engine.mjs)');

  // 10. Admin.
  add('10', 'The owner has the admin role', ah ? 'pass' : 'fail', ah ? 'the session reads /api/admin/health' : adminWhy);
  add('10', 'Approve one seeded review on production; the admin-test text arrives', 'manual', '', 'Owner to-do, H');

  // 11. Skippers.
  if (cookie) {
    const boats = await get(fetcher, base, '/api/admin/boats', cookie);
    if (boats.status === 200 && Array.isArray(boats.json?.boats)) {
      const verified = boats.json.boats.filter(b => b.status === 'verified');
      const pages = [];
      for (const b of verified) pages.push([b.slug, (await get(fetcher, base, `/boats/${encodeURIComponent(b.slug)}`)).status]);
      const missing = pages.filter(([, s]) => s !== 200).map(([slug, s]) => `${slug} ${s}`);
      add('11', `At least ${MIN_SKIPPERS} verified boats, each with its page`, verified.length >= MIN_SKIPPERS && !missing.length ? 'pass' : 'fail',
        `${verified.length} verified${missing.length ? `; pages failing: ${missing.join(', ')}` : ''}; consent given on ${verified.filter(b => b.consent === 'given').length}`);
    } else add('11', 'Skippers', 'fail', `GET /api/admin/boats: ${boats.status || boats.error}`);
  } else add('11', 'Skippers', 'fail', adminWhy);

  // 12. Instagram and Facebook.
  if (ah?.social_enabled === false) add('12', 'Publishing quota visible on health', 'manual', 'ADVISOR_SOCIAL_ENABLED is off', 'not needed for texting; check it before flip step 4');
  else if (ah?.meta) {
    const ok = ah.meta.configured && ah.meta.quota_total != null && !ah.meta.error;
    add('12', 'Publishing quota visible on health', ok ? 'pass' : 'fail', ok ? `${ah.meta.quota_usage}/${ah.meta.quota_total}` : `configured ${ah.meta.configured}, error ${ah.meta.error ?? '-'}`);
  } else add('12', 'Publishing quota', 'fail', adminWhy);
  add('12', 'Profile (name, bio, link, highlights) live; one test post published and deleted', 'manual', '', '09 § Instagram profile; advisor-meta-app-review.md is later');

  // 13. Media job.
  if (ah?.media_jobs) add('13', 'Media job keeping up (nothing pending)', ah.media_jobs.pending === 0 ? 'pass' : 'fail', `pending ${ah.media_jobs.pending}`);
  else add('13', 'Media job', 'fail', adminWhy);
  add('13', 'Last advisor-media run green; a Story image rendered from a test board; ffmpeg on the runner', 'manual', '', 'Actions > advisor-media; docs/operations/runners.md');

  // 14. Runbooks.
  const missingRunbooks = RUNBOOKS.filter(name => !existsSync(join(root, `docs/operations/runbooks/${name}.md`)));
  add('14', 'Runbooks present', missingRunbooks.length ? 'fail' : 'pass', missingRunbooks.length ? `missing: ${missingRunbooks.join(', ')}` : RUNBOOKS.join(', '));

  // 15. Privacy.
  const privacy = await get(fetcher, base, '/privacy.html'), terms = await get(fetcher, base, '/terms.html');
  for (const [title, path, page, says] of [['Privacy page: its texting section says what Twilio requires, and how long messages are kept', '/privacy.html', privacy, PRIVACY_SAYS], ['Terms page: its texting section says what Twilio requires', '/terms.html', terms, TERMS_SAYS]]) {
    const words = String(page.text ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    const missing = says.filter(([, pattern]) => !pattern.test(words)).map(([name]) => name);
    add('15', title, page.status === 200 && !missing.length ? 'manual' : 'fail', `GET ${path}: ${page.status || page.error}${page.status !== 200 ? '' : missing.length ? `, missing: ${missing.join(', ')}` : ', every word is there'}`,
      'read the section yourself, against advisor-twilio-setup.md § 3: words alone do not show what it says');
  }
  add('15', 'SEND ME MY DATA link and FORGET ME + DELETE tested end to end from the owner\'s phone', 'manual', '', 'Owner to-do, H');

  // 16. Threat model (TA-C5).
  let threat = '';
  try { threat = readFileSync(join(root, 'docs/legal/threat-model.md'), 'utf8'); } catch { /* missing */ }
  add('16', 'Threat model has the Text Advisor section (TA-C5)', /Text Advisor/.test(threat) ? 'pass' : 'fail', /Text Advisor/.test(threat) ? 'present' : 'docs/legal/threat-model.md has no Text Advisor section');

  // 17. Legal copy.
  const draft = /Draft — pending review by counsel/.test(privacy.text ?? '');
  add('17', 'Privacy notice approved by the owner and counsel', 'manual', draft ? 'the notice still carries the draft banner' : '', 'Owner to-do, F');

  // 18. Release.
  add('18', 'CHANGELOG line and a release tag', 'manual', '', 'tag the launch commit with the next free version (docs/operations/release-process.md)');

  // 19. The pages replies link to (PUBLIC_PAGES_ENABLED, or the advisor fully public).
  const closed = [], button = [];
  for (const path of LINKED_PAGES) {
    const page = await get(fetcher, base, path);
    if (page.status !== 200) closed.push(`${path} ${page.status || page.error}`);
    else if (/href="sms:[^>]*data-advisor-cta/.test(page.text ?? '')) button.push(path);
  }
  add('19', 'Pages that text replies link to are public', closed.length ? 'fail' : 'pass', closed.length ? closed.join(', ') : LINKED_PAGES.join(', '));
  // While replies are off the pages hide the number, so nobody texts one that does not answer.
  if (!closed.length && stage === 'dark') add('19', 'Those pages hide the number until replies are on', button.length ? 'fail' : 'pass', button.length ? `shown on ${button.join(', ')}` : 'hidden');
  else if (!closed.length) add('19', 'Those pages show the "Text SkipperCast" button', button.length === LINKED_PAGES.length ? 'pass' : 'fail',
    button.length === LINKED_PAGES.length ? 'found' : `no sms: button on ${LINKED_PAGES.filter(p => !button.includes(p)).join(', ')}`);
  return out;
}

export function formatResults(results) {
  const lines = results.map(r => `${r.status.toUpperCase().padEnd(6)} ${r.id.padStart(2)}  ${r.title}${r.detail ? ` — ${r.detail}` : ''}${r.status === 'manual' && r.how ? `\n            how: ${r.how}` : ''}`);
  const count = s => results.filter(r => r.status === s).length;
  lines.push('', `${count('pass')} pass, ${count('fail')} fail, ${count('manual')} manual. Checklist: ${CHECKLIST_DOC}`);
  return lines.join('\n');
}

// ---- --report: one launch-status view (plan: 11 § Launch checklist and § Owner to-do) ----
export const PLAN_DOC = 'docs/plans/text-advisor/11-testing-rollout.md';
/** The golden conversations the plan numbers 1-9; fewer passing tests than this cannot be "1-9 green". */
export const MIN_GOLDEN = 9;
/** What a passing row does NOT prove; printed beside it. */
export const LIMITS = {
  9: 'proves the golden-conversation tests pass in THIS checkout; not that the deployed build matches it, nor how the live model behaves',
  11: 'proves enough boats are verified and their pages answer 200; not that invitations were sent or accepted, consent, the 3-5 upper bound, or that a boat is a real skipper',
};
/** Rows whose automatic check cannot complete the plan's requirement: the owner step (matched in § Owner to-do) always stays. */
const OWNER_STEP = {11: /^Invite \d/};
const MAX_SKIPPERS = 5;
const RANK = {fail: 0, blocked: 1, 'owner-only': 2, pass: 3};
const plain = s => s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`]/g, '').replace(/\s+/g, ' ').trim();
const shortName = s => { const t = plain(s).replace(/^B\d+\.\s*/, '').split(/:\s|;\s|\(| — /)[0].trim(); return t.length > 60 ? `${t.slice(0, 60).replace(/\s\S*$/, '')}…` : t; };

/** Long names written in this script (variable names in the by-hand steps) may stay readable; any other long token is masked. */
const OWN_NAMES = new Set(readFileSync(fileURLToPath(import.meta.url), 'utf8').match(/[A-Za-z0-9_-]{32,}/g) ?? []);
const SENSITIVE = '[\\w.-]*(?:password|passwd|secret|token|api_?key|cookie|session|authorization|bearer|phone|account|_id|pageid|sid)';
const PHONE = [/\+\d[\d\s().-]{6,}\d/g, /\(\d{3}\)\s*\d{3}[-.\s]?\d{4}/g, /\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/g, /\b\d{9,}\b/g];
/** Mask the session value, the cookie assignment, phone numbers and long account numbers, and long secret-shaped tokens. Names in `names` (variable names quoted from the plan) stay readable. */
export function redact(text, cookie = null, names = new Set()) {
  let s = String(text ?? '');
  if (cookie) s = s.split(cookie).join('[redacted]');
  s = s.replace(new RegExp(`${COOKIE}=[^\\s;,]+`, 'g'), `${COOKIE}=[redacted]`);
  for (const re of PHONE) s = s.replace(re, '[redacted]');
  return s.replace(/[A-Za-z0-9_-]{32,}/g, m => (names.has(m) ? m : '[redacted]'));
}
/** For error text from a check that threw or failed: also mask every NAME=value and the value of any secret-shaped name or Bearer/Basic credential, keeping the rest of the explanation. */
export function redactError(text, cookie = null) {
  const s = redact(text, cookie).replace(/\b(?:Bearer|Basic)\s+\S+/gi, 'credential [redacted]')
    .replace(new RegExp(`(${SENSITIVE})\\s*[:=]\\s*("[^"]*"|'[^']*'|[^\\s,;]+)`, 'gi'), '$1=[redacted]').replace(/([\w.-]+)=(?!\[redacted\])("[^"]*"|'[^']*'|[^\s,;]+)/g, '$1=[redacted]');
  return s.replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]');
}

/** Read the readiness table and the § Owner to-do items from the plan; throws naming a row it cannot read. */
export function parsePlan(md) {
  const section = title => { const m = new RegExp(`^## ${title}.*$`, 'm').exec(md); return m ? md.slice(m.index + m[0].length).split(/^## /m)[0] : ''; };
  const rows = [];
  // Every line of the table is examined (indented rows and rows without an opening pipe included): a line that is not a row fails the run naming it.
  let fence = false, state = 'before';
  for (const line of section('Launch checklist').split('\n')) {
    if (/^\s*```/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    if (state === 'before' && /^\s*\|?\s*#\s*\|/.test(line)) state = 'table';
    else if (state === 'before') continue;
    else if (!line.trim()) { state = 'after'; continue; }
    else if (state === 'after' && !line.includes('|')) continue;
    if (state === 'after' || !line.includes('|')) throw Error(`readiness table row could not be parsed: ${plain(line).slice(0, 90)}`);
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
    if (cells[0] === '#' || /^:?-+:?$/.test(cells[0])) continue;
    if (cells.length !== 4 || !/^\d{1,2}$/.test(cells[0]) || !cells[1] || !cells[2]) throw Error(`readiness table row could not be parsed: ${plain(line).slice(0, 90)}`);
    if (rows.some(r => r.id === cells[0])) throw Error(`readiness row ${cells[0]} appears twice`);
    rows.push({id: cells[0], name: shortName(cells[1]), byHand: plain(/by hand:\s*(.*)$/.exec(cells[2])?.[1] ?? '')});
  }
  if (!rows.length) throw Error(`no readiness rows parsed from ${PLAN_DOC} (§ Launch checklist table)`);
  const owner = [];
  let sec = '', n = 0;
  for (const line of section('Owner to-do').split('\n')) {
    const h = /^### ([A-Z])\./.exec(line);
    if (h) { sec = h[1]; n = 0; continue; }
    const m = /^- \[( |x)\] (.+)$/.exec(line);
    if (!m) continue;
    const id = /^B\d+(?=\.)/.exec(m[2])?.[0] ?? `${sec}${++n}`;
    owner.push({id, name: shortName(m[2]), step: `${m[1] === 'x' ? '(ticked in the plan, not verified) ' : ''}${plain(m[2])}${m[2].endsWith(':') ? ' (commands follow in the plan)' : ''}`});
  }
  if (!owner.length) throw Error(`no § Owner to-do items parsed from ${PLAN_DOC}`);
  return {rows, owner, names: new Set([...OWN_NAMES, ...md.match(/[A-Za-z0-9_-]{32,}/g) ?? []])};
}

/** Fold the preflight results into one state per plan row: fail > blocked > owner-only > pass. */
export function buildReport({rows, owner, names}, results, {thrown = null, cookie = null} = {}) {
  const lastId = results.at(-1)?.id;
  const why = thrown ? `a check threw: ${redactError(thrown, cookie).slice(0, 160)}` : null;
  const done = rows.map(r => {
    const parts = results.filter(x => x.id === r.id).map(x => {
      let state = x.status === 'manual' ? 'owner-only' : x.status === 'fail' && /^no session/.test(x.detail) ? 'blocked' : x.status, detail = x.status === 'fail' ? redactError(x.detail, cookie) : x.detail;
      // The check only needs one passing test; the plan needs nine conversations. Judged here so --local keeps its behaviour.
      if (r.id === '9' && state === 'pass' && Number(/^pass (\d+)/.exec(x.detail)?.[1]) < MIN_GOLDEN) { state = 'fail'; detail += `; the plan needs at least ${MIN_GOLDEN} passing`; }
      return {state, text: state === 'owner-only' ? `by hand: ${x.how}${detail ? ` (${detail})` : ''}` : `check ${x.title}${detail ? ` (${detail})` : ''}`};
    });
    if (why && r.id === lastId) parts.push({state: 'fail', text: `this row may be incomplete, ${why}`});
    else if (why && !parts.length) parts.push({state: 'fail', text: `not checked, ${why}`});
    else if (!parts.length && !r.byHand) parts.push({state: 'fail', text: 'no preflight check covers this row'});
    // The plan names a by-hand step this row has not reported: the row is not done until a person does it.
    if (r.byHand && !parts.some(p => p.state === 'owner-only')) parts.push({state: 'owner-only', text: `by hand: ${r.byHand}`});
    // The plan's owner step this row depends on (e.g. invitations): a passing subcheck never completes it, and evidence against the 3-5 bound fails the row.
    const verified = Number(/^(\d+) verified/.exec(results.find(x => x.id === r.id && x.status === 'pass')?.detail ?? '')?.[1]);
    if (OWNER_STEP[r.id] && verified > MAX_SKIPPERS) parts.push({state: 'fail', text: `${verified} verified boats, the plan says ${MIN_SKIPPERS}-${MAX_SKIPPERS} invited`});
    if (OWNER_STEP[r.id] && !parts.some(p => p.state === 'fail')) {
      const o = owner.find(i => OWNER_STEP[r.id].test(i.name));
      parts.push(o ? {state: 'owner-only', text: `by hand (${o.id}): ${o.step}`} : {state: 'fail', text: `the plan's owner step for this row was not found in § Owner to-do`});
    }
    const state = parts.reduce((w, p) => (RANK[p.state] < RANK[w] ? p.state : w), 'pass');
    const limit = state !== 'fail' && LIMITS[r.id] && parts.some(p => p.state === 'pass') ? ` ; does not prove: ${LIMITS[r.id]}` : '';
    return {id: r.id, name: r.name, state, text: parts.map(p => `[${p.state}] ${p.text}`).join(' ; ') + limit};
  });
  const items = owner.map(o => ({id: o.id, name: o.name, state: 'owner-only', text: `by hand: ${o.step}`}));
  const ordered = [...done.filter(r => r.state !== 'owner-only'), ...done.filter(r => r.state === 'owner-only'), ...items];
  return {names, rows: ordered, unplanned: [...new Set(results.map(x => x.id))].filter(id => !rows.some(r => r.id === id))};
}

export function formatReport({rows, unplanned, names}, cookie = null) {
  const count = s => rows.filter(r => r.state === s).length;
  const bad = count('fail') + count('blocked');
  const lines = rows.map(r => `${r.state.toUpperCase().padEnd(10)} ${r.id.padStart(3)}  ${r.name} :: ${r.text}`);
  lines.push('', `${count('pass')} pass, ${count('fail')} fail, ${count('blocked')} blocked, ${count('owner-only')} owner-only (plan rows and Owner to-do items).`);
  if (unplanned.length) lines.push(`Checks ran for rows not in the plan table (ignored): ${unplanned.join(', ')}`);
  lines.push(bad ? 'NOT READY: fix the fail and blocked lines first.' : count('owner-only') ? 'NOT READY: only owner-only steps remain; they are G\'s.' : 'READY');
  return redact(lines.join('\n'), cookie, names);
}

/** The --report run: {text, exitCode}. Throws (naming the row) when the plan cannot be parsed. */
export async function launchStatus({base, cookie = null, root = ROOT, ...rest} = {}) {
  const plan = parsePlan(readFileSync(join(root, PLAN_DOC), 'utf8'));
  const sink = [];
  let thrown = null;
  try { await runPreflight({base, cookie, root, sink, ...rest}); } catch (error) { thrown = `${error?.name ?? 'Error'}: ${error?.message ?? error}`; }
  const report = buildReport(plan, sink, {thrown, cookie});
  return {text: formatReport(report, cookie), exitCode: report.rows.some(r => r.state === 'fail' || r.state === 'blocked') ? 1 : 0};
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (error) { console.error(error.message); return 2; }
  if (args.help) { console.log('SKIPPERCAST_SESSION=... node scripts/advisor/preflight.mjs [--base <url>] [--stage dark|live] [--local] [--report]'); return 0; }
  const cookie = (process.env.SKIPPERCAST_SESSION ?? '').trim() || null;
  if (cookie && !/^[\w-]{43}$/.test(cookie)) { console.error('SKIPPERCAST_SESSION must be the 43-character __Host-sc_session value'); return 2; }
  if (args.report) {
    try {
      const {text, exitCode} = await launchStatus({base: args.base, cookie, stage: args.stage, local: args.local});
      console.log(`Text Advisor launch status: ${args.base} (stage ${args.stage})\n`);
      console.log(text);
      return exitCode;
    } catch (error) { console.error(`Text Advisor launch status: ${redact(error.message, cookie)}`); return 1; }
  }
  const results = await runPreflight({base: args.base, cookie, stage: args.stage, local: args.local});
  console.log(`Text Advisor preflight: ${args.base} (stage ${args.stage})\n`);
  console.log(formatResults(results));
  return results.some(r => r.status === 'fail') ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(await main());
