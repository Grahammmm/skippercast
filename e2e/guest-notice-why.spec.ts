// AGE-5688: a diver at Newport Beach reads "Check the Coastal Flood Advisory" on the trip, opens the scores and finds the Warning that
// limits fishing. Its bulletin has expired, and the sentence says so. tests/test_guest_notice_why.mjs has the rule for each case.
// On the built edition with invented answers and a fixed clock. No network.
import {test, expect} from './fixtures.ts';
import {GUEST_START, guestEdition, serveGuest, sideScroll} from './guest-edition.ts';

const REGION = 'san-pedro-orange-county', ZONES = ['CAZ366', 'CAZ552', 'CAZ043'], READ = GUEST_START - 3600;
const notice = (name: string, expires = READ + 18 * 3600) => ({name, from: READ - 10800, until: READ + 32 * 3600, expires});
const WARNING = notice('Coastal Flood Warning'), ADVISORY = notice('Coastal Flood Advisory'), EXPIRED = {...WARNING, expires: READ - 1800};
const LIMIT = 'This marine alert limits the fishing outlook: Coastal Flood Warning.', ENDED = 'Bulletin expired Dec 18 at 5:30 am PT.';
const OLD_REASON = `${LIMIT} Bulletin expired Dec 18 at 5:30 am PT; check for updates before leaving.`;
const SETS = (kind: string) => `A marine alert (Coastal Flood ${kind}) sets this to 1/10.`, CHECK = ' Marine alerts need a fresh check.';

test('the fishing reason says when the bulletin behind its limit has expired', async ({page}, info) => {
  const outside: string[] = [];
  page.on('request', request => { if (new URL(request.url()).origin !== new URL(info.project.use.baseURL!).origin) outside.push(request.url()); });
  await page.route('**/*', route => route.abort('blockedbyclient')); // the routes below answer the edition's own files
  const scope = await serveGuest(page), {directory} = await guestEdition(), area = directory.areas.find(a => a.region === REGION)!;
  const point = {windAt: READ, seaAt: READ, second: {windAt: READ, seaAt: READ, missing: []}, hours: Array.from({length: 80}, (_, i) => [READ + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000]), coast: Array.from({length: 80}, (_, i) => [READ + i * 3600, 4, 6, 0])};
  let shore: object[][] = [], late = false;
  await page.route('**' + scope + 'data/' + REGION + '.json', route => route.fulfill({json: {id: REGION, saved: READ, buoys: [], tides: {}, shore: ZONES.map((zone, i) => ({zone, checked: late && i === 1 ? READ - 21601 : READ, events: shore[i] ?? []})),
    points: Object.fromEntries([area, ...directory.ports.filter(p => p.region === REGION)].map(p => [p.point, point])), zones: area.zones.map(zone => ({zone, checked: READ, events: []}))}}));
  const decision = page.locator('.decision').first(), sheet = page.getByRole('dialog');
  const cases = [
    {name: 'expired', shore: [[ADVISORY], [EXPIRED]], trip: 'Check the Coastal Flood Advisory', why: OLD_REASON, comfort: SETS('Advisory') + CHECK, detail: `Coastal Flood Warning. ${ENDED} Recheck. Limit 1/10.`},
    {name: 'current', shore: [[EXPIRED], [WARNING]], trip: 'Check the Coastal Flood Warning', why: LIMIT, comfort: SETS('Warning') + CHECK, detail: 'Coastal Flood Warning. Limit 1/10.'},
    {name: 'alone', shore: [[], [EXPIRED]], trip: 'Check the Coastal Flood Warning', why: OLD_REASON, comfort: `${SETS('Warning')} ${ENDED}${CHECK}`, detail: `Coastal Flood Warning. ${ENDED} Recheck. Limit 1/10.`},
    // The Warning still runs, but its zone was last checked over 6 hours ago. The current Advisory is enough for dive comfort.
    {name: 'stale', shore: [[ADVISORY], [WARNING]], late: true, trip: 'Check the Coastal Flood Warning', why: LIMIT + CHECK, comfort: SETS('Advisory') + CHECK + ' Check the Coastal Flood Warning', detail: `Coastal Flood Warning.${CHECK} Limit 1/10.`},
    {name: 'recheck', shore: [[], [WARNING]], late: true, trip: 'Check the Coastal Flood Warning', why: LIMIT + CHECK, comfort: SETS('Warning') + CHECK, detail: `Coastal Flood Warning.${CHECK} Limit 1/10.`},
  ];
  // Dive comfort under "How scores work" gives the same end, and gives it without the reasons too.
  // The text here has no space where the line breaks.
  const rule = sheet.locator('details.spot-score p', {hasText: 'sets dive comfort to 1/10.'}), RULE = 'sets dive comfort to 1/10.';
  const rules: Record<string, string> = {expired: `Coastal Flood Advisory ${RULE}${CHECK.trim()}`, current: `Coastal Flood Warning ${RULE}${CHECK.trim()}`, alone: `Coastal Flood Warning ${RULE}${ENDED}${CHECK}`,
    stale: `Coastal Flood Advisory ${RULE}${CHECK.trim()}`, recheck: `Coastal Flood Warning ${RULE}${CHECK.trim()}`};
  const limit = sheet.locator('details.spot-score .score-cap').last(), wide = () => sheet.evaluate(el => el.scrollWidth - el.clientWidth);
  const visit = async (now: typeof cases[number]) => {
    shore = now.shore;
    late = !!now.late;
    await page.goto('about:blank');
    await page.goto(scope + '?place=newport-beach&lang=en#seeDay:trip:Spearfishing:2026-12-18:10:kelp-bass');
    await expect(decision).toContainText(now.trip);
    await decision.locator('.scores button').first().click();
    await expect(sheet).toContainText(/Fishing outlook\s*1\/10/);
  };
  for (const now of cases) {
    await visit(now);
    await expect(sheet.locator('[data-why]').last()).toHaveText(now.why);
    await expect(sheet.locator('[data-why]').first()).toContainText(now.comfort);
    expect(await sideScroll(page)).toBe(false);
    expect(await wide()).toBeLessThanOrEqual(1);
    await page.screenshot({path: info.outputPath(now.name + '-scores.png'), animations: 'disabled'});
    // One tap deeper, the limit names the same notice.
    await sheet.getByText('How scores work').click();
    await expect(limit).toHaveText(now.detail);
    await expect(rule).toHaveText(rules[now.name]);
    await rule.scrollIntoViewIfNeeded();
    await page.screenshot({path: info.outputPath(now.name + '-dive.png'), animations: 'disabled'});
    await limit.scrollIntoViewIfNeeded();
    expect(await wide()).toBeLessThanOrEqual(1);
    await page.screenshot({path: info.outputPath(now.name + '-details.png'), animations: 'disabled'});
    await page.keyboard.press('Escape');
    // The alert list has the same words for that bulletin. One that still runs has no end there.
    await page.locator('[data-do="warnings"]').first().click();
    await expect(sheet).toContainText(now.late ? 'Coastal Flood Warning' : ENDED);
    if (now.late) await expect(sheet).not.toContainText('Bulletin expired');
  }
  // Without the file with the reasons the rules open at once, and the limit names no notice.
  let lost = 0;
  await page.route('**' + scope + 'reasons.*.js', route => { lost++; return route.abort(); });
  for (const now of [cases[0], cases[2], cases[3]]) {
    await visit(now);
    await expect(limit).toHaveText('Marine alert in this window. Limit 1/10.');
    await expect(rule).toHaveText(rules[now.name]);
  }
  await expect.poll(() => lost).toBeGreaterThan(0);
  await expect(sheet.locator('[data-why]')).toHaveCount(0);
  await limit.scrollIntoViewIfNeeded();
  await page.screenshot({path: info.outputPath('without-reasons.png'), animations: 'disabled'});
  expect(outside).toEqual([]);
});
