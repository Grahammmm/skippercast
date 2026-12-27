// AGE-5688: a Charter trip with no Ride comfort score says when only the marine bulletin check is missing, and offers the check.
// The built guest edition with an invented forecast. No request leaves the test.
import type {Page, TestInfo} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, serveGuest, sideScroll} from './guest-edition.ts';

const TRIP = '?place=morro-bay&view=trip&lang=en#seeDay:trip:Charter:2026-12-18:';
const MISSING = 'Marine bulletins need a fresh check.', CAUTION = 'No comfort score doesn’t mean calm water.';
const LANDING = 'Confirm the sailing and latest conditions with the landing.', SCA = 'Small Craft Advisory';
interface Feed {checked: boolean; warning?: string; hours?: number; second?: {age?: number; missing?: number[]}; down?: boolean; hold?: Promise<void>; asked: number}

/** Serve Morro Bay from `feed`, which a test changes between answers. */
async function serve(page: Page, feed: Feed): Promise<string> {
  const scope = await serveGuest(page), read = GUEST_START - 3600;
  await page.route('**' + scope + 'data/morro-bay.json', async route => {
    feed.asked++;
    const {checked, warning, hours = 12, second: {age = 0, missing = []} = {}, down} = feed, run = read - age;
    await feed.hold;
    if (down) return route.fulfill({status: 503});
    const point = {seaAt: read, windAt: read, second: {seaAt: run, windAt: run, missing}, hours: Array.from({length: hours}, (_, i) => [GUEST_START + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
    const events = warning ? [{name: warning, from: read, until: GUEST_START + 43200, expires: GUEST_START + 43200}] : [];
    return route.fulfill({json: {id: 'morro-bay', saved: read, points: {central: point, north: point, south: point}, buoys: [], tides: {}, shore: [],
      zones: ['PZZ645', 'PZZ670'].map(zone => ({zone, checked: checked ? read : null, events}))}});
  });
  return scope;
}
const ride = (page: Page) => page.locator('.decision .score').nth(1);
/** Open Ride comfort and return its sheet and reason. */
async function explain(page: Page) {
  await ride(page).click();
  const dialog = page.getByRole('dialog'), reason = dialog.locator('[data-why]').first();
  await expect(reason).toBeVisible();
  return {dialog, reason};
}
/** The heading repeats the tile's status. Only a button in the reason, if any, says Check again. */
async function unrated(page: Page, actions: number) {
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('h3').first()).toHaveText('Ride comfort Unavailable');
  await expect(dialog.getByText('Check again')).toHaveCount(actions);
  await expect(dialog.locator('button[data-do=refresh]:enabled')).toHaveCount(actions);
}
const shot = (page: Page, info: TestInfo, name: string) => page.screenshot({path: info.outputPath(name + '.png'), animations: 'disabled'});
const sizes = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}} as const;
test.beforeEach(async ({page}, info) => page.setViewportSize(sizes[info.project.name as keyof typeof sizes] ?? sizes.phone));

for (const [name, warning, advice, score] of [['no advisory', undefined, LANDING, '9/10'], ['a known advisory', SCA, `Ask your captain about the ${SCA} before traveling.`, '1/10']] as const) {
  test(`with ${name}, a missing bulletin check is named until a complete answer arrives`, async ({page, v2}, info) => {
    const feed: Feed = {checked: false, warning, asked: 0}, scope = await serve(page, feed);
    await page.goto(scope + TRIP + '10:reef-fish');
    await expect(ride(page)).toContainText('Unavailable');
    const advisory = page.locator('.decision .why');
    await expect(advisory).toContainText(advice);
    expect(await sideScroll(page)).toBe(false);
    await shot(page, info, 'trip');
    const {dialog, reason} = await explain(page), again = reason.getByRole('button', {name: 'Check again'});
    await expect(reason).toHaveText(new RegExp(`^${MISSING} ${CAUTION} ${advice}\\s+Check again$`));
    await unrated(page, 1);
    for (const part of [reason, again]) await expect(part).toBeInViewport({ratio: 1});
    await expect(dialog.getByRole('button', {name: 'Marine bulletins'})).toBeVisible();
    expect(await dialog.evaluate(e => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
    await v2.a11y('guest ride check', 'dialog');
    await shot(page, info, 'reason');

    // A slow answer: nothing is rated and nothing known is lost while it is on its way.
    let release = () => {};
    feed.hold = new Promise<void>(done => { release = done; });
    feed.checked = true;
    const asked = feed.asked;
    await again.click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => feed.asked).toBe(asked + 1);
    await expect(ride(page)).toContainText('Unavailable');
    await expect(advisory).toContainText(advice);
    await explain(page);
    await expect(reason).toContainText(MISSING);
    await unrated(page, 1);
    await shot(page, info, 'waiting');
    release();
    // The open sheet takes the answer by itself.
    await expect(dialog.locator('h3').first()).toContainText('Ride comfort ' + score);
    await expect(dialog).not.toContainText(MISSING);
    await expect(reason.getByRole('button')).toHaveCount(0);
    await shot(page, info, 'checked');
    await page.keyboard.press('Escape');
    await expect(ride(page)).toContainText(score);
    await expect(ride(page)).not.toContainText('Recheck');
    if (warning) await expect(advisory).toContainText(advice);
    expect(feed.asked).toBe(asked + 1);
  });
}

test('missing weather, a lost signal and a completed trip are not blamed on the bulletins', async ({page, context}) => {
  const feed: Feed = {checked: false, hours: 3, asked: 0}, scope = await serve(page, feed);
  const unblamed = async (words: string) => {
    await expect(ride(page)).toContainText('Unavailable');
    const {dialog, reason} = await explain(page);
    await expect(reason).toHaveText(`${CAUTION} ${words}`);
    await expect(dialog).not.toContainText(MISSING);
    await unrated(page, 0);
    await page.keyboard.press('Escape');
  };
  // The forecast stops at 10 am.
  await page.goto(scope + TRIP + '10:reef-fish');
  await unblamed(LANDING);
  // A full forecast needs the check. A failed one leaves a saved copy, and so does a lost signal.
  Object.assign(feed, {hours: 12});
  await page.reload();
  const {reason} = await explain(page);
  await expect(reason).toContainText(MISSING);
  await context.setOffline(true);
  await expect(reason).toHaveText(`${CAUTION} ${LANDING}`);
  await page.keyboard.press('Escape');
  await unblamed(LANDING);
  await context.setOffline(false);
  // The same trip once its three hours have passed.
  await page.clock.setFixedTime(new Date((GUEST_START + 3.5 * 3600) * 1000));
  await page.goto('about:blank');
  await page.goto(scope + TRIP + '7:reef-fish');
  await unblamed('Choose a future departure to compare conditions.');
});

test('an old or incomplete second forecast is named, without a check that cannot help', async ({page, context, v2}, info) => {
  const feed: Feed = {checked: true, second: {age: 18 * 3600}, asked: 0}, scope = await serve(page, feed);
  await page.goto(scope + TRIP + '10:reef-fish');
  await expect(ride(page)).toContainText('9/10');
  for (const [name, second, words] of [['old', {age: 18 * 3600 + 1}, 'The second forecast is too old to compare.'],
    ['gap', {missing: [GUEST_START + 4 * 3600]}, 'We don’t have full readings from both forecasts for this time.']] as const) {
    Object.assign(feed, {checked: true, second});
    await page.reload();
    await expect(ride(page)).toContainText('Unavailable');
    const {dialog, reason} = await explain(page);
    await expect(reason).toHaveText(`${words} ${CAUTION} ${LANDING}`);
    await expect(reason).toBeInViewport({ratio: 1});
    await unrated(page, 0);
    expect(await dialog.evaluate(e => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
    await v2.a11y('guest ride check ' + name, 'dialog');
    await shot(page, info, name);
    // Offline, the open sheet goes back to the advice alone.
    await context.setOffline(true);
    await expect(reason).toHaveText(`${CAUTION} ${LANDING}`);
    await context.setOffline(false);
    // Without the bulletin check too, neither is given as the one reason.
    feed.checked = false;
    await page.reload();
    await explain(page);
    await expect(reason).toHaveText(`${CAUTION} ${LANDING}`);
    await unrated(page, 0);
  }
});

test('a recheck that fails keeps the score away and says the copy is saved', async ({page}, info) => {
  const feed: Feed = {checked: false, warning: SCA, asked: 0}, scope = await serve(page, feed);
  await page.goto(scope + TRIP + '10:reef-fish');
  const {reason} = await explain(page);
  feed.down = true;
  await reason.getByRole('button', {name: 'Check again'}).click();
  await expect(page.locator('.decision')).toContainText('Offline forecast');
  await expect(ride(page)).toContainText('Unavailable');
  await expect(page.locator('.decision .why')).toContainText(SCA);
  await expect(page.locator('[data-do=refresh]:visible').first()).toContainText('Check again');
  // The trip offers the check here, so the sheet does not.
  await explain(page);
  await unrated(page, 0);
  await shot(page, info, 'failed');
});
