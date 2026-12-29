// K-07b: what a tester found in the saved-trip form, at two phone sizes and in both languages: the answer to Save and a missing
// field are on the screen, last year's counts move nothing, and no English is left in Spanish. The API is stubbed: made-up trips only.
import {readFileSync} from 'node:fs';
import type {Locator, Page, Route} from '@playwright/test';
import {test, expect, type V2} from './fixtures.ts';

type Lang = 'en' | 'es';
const strings = (JSON.parse(readFileSync(new URL('../catalog/app/strings.json', import.meta.url), 'utf8')) as {strings: Record<string, Record<Lang, string>>}).strings;
const say = (id: string, lang: Lang) => strings[id]![lang];
const SIZES = [{width: 390, height: 844}, {width: 412, height: 915}];
const ORDER = ['date', 'start_hour', 'end_hour', 'species', 'boat_length_ft', 'morning_hour', 'wind_limit', 'gust_limit', 'sea_limit', 'chop_limit'];
const REASON = 'Too many active alerts.';

async function menu(page: Page, name: string) {
  await page.locator('.app-account-top-trigger').click();
  await page.locator('.app-account[data-top]').getByRole('button', {name}).click();
}

/** The alerts sheet, signed in as a made-up skipper. Each save waits for `answer`. */
async function sheet(page: Page, v2: V2, size: typeof SIZES[number], lang: Lang, boat?: unknown) {
  const posts: Record<string, unknown>[] = [], held: Route[] = [], list = {fails: false, held: null as Route[] | null, deletes: null as Route[] | null, offer: undefined as string | undefined};
  await page.setViewportSize(size);
  await page.addInitScript(saved => {
    localStorage.setItem('skippercast-profile-v1', 'boat');
    if (saved) localStorage.setItem('skippercast-boat-v1', JSON.stringify(saved));
  }, boat);
  await page.route('**/api/session', r => r.fulfill({json: {signIn: '/#account', signedIn: true, user: {display_name: 'Skipper'}, publicKey: null}}));
  await page.route('**/api/comfort', r => r.fulfill({json: {feedback: []}}));
  await page.route('**/api/catch-log**', r => r.fulfill({json: {entries: []}}));
  await page.route(/\/api\/trips(?:\?.*)?$/, r => {
    if (r.request().method() === 'POST') { held.push(r); return; }
    const late = r.request().method() === 'DELETE' ? list.deletes : list.held;
    if (late) { late.push(r); return; }
    return list.fails ? r.fulfill({status: 503, json: {error: 'No list'}}) : r.fulfill({json: {trips: posts.map((p, i) => ({id: 't' + i, ...p})), events: [], offer: list.offer}});
  });
  await v2.open('app', {region: 'morro-bay', ...(lang === 'es' ? {lang} : {})});
  await menu(page, say('accountMenu.alertsAction', lang));
  const dialog = page.getByRole('dialog', {name: say('accountMenu.alerts', lang)});
  const field = (name: string) => dialog.locator(`#save-alert [name="${name}"]`), save = dialog.locator('#save-alert [type="submit"]');
  await expect(save).toBeEnabled();
  return {dialog, field, save, posts, list, status: dialog.locator('#alert-status'), problem: dialog.locator('#trip-problem'),
    answer: async (ok: boolean, offer?: string) => {
      await expect.poll(() => held.length).toBeGreaterThan(0);
      const r = held.shift()!;
      if (ok) {
        posts.push(r.request().postDataJSON() as Record<string, unknown>);
        list.offer = offer;
      }
      await r.fulfill(ok ? {status: 201, json: {id: 'new', offer}} : {status: 400, json: {error: REASON}});
    }};
}
type Sheet = Awaited<ReturnType<typeof sheet>>;

/** The tester's trip: from the Morro Bay ramp, 6 to 13, 23 ft, wind 12, gusts 18, seas 5. */
async function fill({field}: Sheet) {
  await field('travel_mode').first().check();
  await field('launch_point').selectOption('morro-bay-public-launch');
  await field('point').selectOption('central');
  for (const [name, value] of [['start_hour', '6'], ['boat_length_ft', '23'], ['wind_limit', '12'], ['gust_limit', '18'], ['sea_limit', '5']] as const) await field(name).fill(value);
}

/** Wholly on the screen, inside the sheet, with nothing over it. */
const seen = (what: Locator) => what.evaluate(el => {
  const r = el.getBoundingClientRect(), box = el.closest('dialog')!.getBoundingClientRect();
  if (!r.height || r.top < Math.max(0, box.top) || r.bottom > Math.min(innerHeight, box.bottom) || r.left < 0 || r.right > innerWidth) return `off the screen: ${r.top} to ${r.bottom}`;
  for (const [x, y] of [[r.left + 6, r.top + 6], [r.right - 6, r.top + 6], [r.left + 6, r.bottom - 6], [r.right - 6, r.bottom - 6]] as const) {
    const top = document.elementFromPoint(x, y);
    if (!top || !el.contains(top)) return `covered at ${x}, ${y} by ${top?.id || top?.className || top?.tagName}`;
  }
  return 'seen';
});
/** Where things stand in the sheet, whatever its scroll. */
const places = (page: Page, names: string[]) => page.evaluate(all => all.map(name => {
  const el = document.querySelector(name)!;
  return Math.round(el.getBoundingClientRect().top + el.closest('dialog')!.scrollTop);
}), names);
const scrolled = (page: Page) => page.locator('dialog[open]').evaluate(el => el.scrollTop);
/** Everything a live region of the sheet says from now on. */
async function listen(page: Page) {
  await page.evaluate(() => {
    const heard: string[] = [];
    Object.assign(window, {heard});
    new MutationObserver(changes => {
      for (const region of new Set(changes.map(c => (c.target instanceof Element ? c.target : c.target.parentElement)?.closest('[role="status"], [role="alert"]')))) if (region?.textContent) heard.push(region.textContent);
    }).observe(document.querySelector('dialog[open]')!, {subtree: true, childList: true, characterData: true});
  });
  return (words: string) => page.evaluate(w => (window as unknown as {heard: string[]}).heard.filter(text => text.includes(w)).length, words);
}
const dayOf = (date: string, lang: Lang) => {
  const part = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(lang === 'es' ? 'es' : 'en-GB', {timeZone: 'UTC', ...options}).format(new Date(date + 'T12:00:00Z'));
  return `${part({weekday: 'short'})} ${part({day: 'numeric'})} ${part({month: 'short'})}`;
};

test.beforeEach(({isMobile}) => { test.skip(!isMobile, 'phone sizes, set below'); });

test('a saved boat trip offer stays out of a numbers-only draft', async ({page, v2}) => {
  const form = await sheet(page, v2, SIZES[0]!, 'en');
  const card = form.dialog.locator('#offer-card');
  await fill(form);
  await form.save.click();
  await form.answer(true, 't0');
  await expect(card.getByRole('link')).toHaveAttribute('href', '/offer?trip=t0&lang=en');
  await form.dialog.getByRole('button', {name: 'Use again'}).click();
  await expect(form.dialog.locator('#trip-limits-note')).toBeVisible();

  for (const mode of ['kayak', 'shore', 'dive', 'charter']) {
    await form.dialog.locator(`[name="travel_mode"][value="${mode}"]`).check();
    await expect(form.dialog.locator('#save-alert [name$="_limit"]')).toHaveCount(0);
    await expect(form.dialog.locator('#trip-limits-note')).toHaveCount(0);
    await expect(card).toHaveCount(0);
  }

  await form.field('travel_mode').first().check();
  await expect(card.getByRole('link')).toHaveAttribute('href', '/offer?trip=t0&lang=en');
  await expect(form.dialog.locator('#trip-limits-note')).toBeVisible();
  await expect(form.dialog.locator('#save-alert [name$="_limit"]')).toHaveCount(4);
});

for (const size of SIZES) for (const lang of ['en', 'es'] as const) {
  const at = `${size.width} px, ${lang}`;

  test(`Save is answered on the screen, once, and moves nobody who is typing (${at})`, async ({page, v2}) => {
    const form = await sheet(page, v2, size, lang), {save, status, field} = form;
    await fill(form);
    const saved = say('alerts.status.saved', lang).split('{trip}')[0]! + `${dayOf(await field('date').inputValue(), lang)}, 6:00–13:00.`;
    const heard = await listen(page);
    // Save is the last thing on the screen, as the tester had it.
    await save.evaluate(el => { const sheet = el.closest('dialog')!; sheet.scrollTop += el.getBoundingClientRect().bottom - sheet.getBoundingClientRect().bottom + 6; });
    await save.click();
    await form.answer(true);
    await expect(status).toContainText(saved);
    await expect(save).toBeFocused();
    expect([await seen(status), await seen(save)]).toEqual(['seen', 'seen']);
    expect(await heard(saved)).toBe(1);

    // Refused: the reason stands in the same place.
    await save.click();
    await expect(status).toBeEmpty();
    await form.answer(false);
    await expect(status).toHaveText(REASON);
    await expect(save).toBeFocused();
    expect([await seen(status), await seen(save)]).toEqual(['seen', 'seen']);
    expect(await heard(REASON)).toBe(1);

    // He has gone back to a box and types when the answer comes. The list can't be read again: the trip is saved all the same.
    form.list.fails = true;
    await save.click();
    const box = field('boat_length_ft');
    await box.evaluate(el => el.scrollIntoView({block: 'center'}));
    await box.fill('2');
    const before = await scrolled(page), list = page.waitForResponse(r => r.url().endsWith('/api/trips') && r.request().method() === 'GET');
    await form.answer(true);
    await expect(status).toContainText(saved);
    await list;
    await page.keyboard.type('4');
    await expect(box).toHaveValue('24');
    await expect(box).toBeFocused();
    expect(await scrolled(page)).toBe(before);
    expect(await seen(status)).toBe('seen');
    await expect(status).toContainText(saved);
  });

  test(`a missing or wrong answer is shown with its message, and putting it right does not move the next box (${at})`, async ({page, v2}) => {
    const form = await sheet(page, v2, size, lang), {save, problem, field} = form;
    const refused = async (name: string, id: string) => {
      await save.click();
      await expect(problem).toHaveText(say(id, lang));
      await expect(field(name).first()).toBeFocused();
      expect([name, await seen(field(name).first()), await seen(problem)]).toEqual([name, 'seen', 'seen']);
    };
    await refused('travel_mode', 'alerts.problem.mode');
    await field('travel_mode').first().check();
    await refused('launch_point', 'alerts.problem.launch');
    await field('launch_point').selectOption('morro-bay-public-launch');
    await refused('point', 'alerts.prefill.area');
    await field('point').selectOption('central');
    const day = await field('date').inputValue();
    for (const [name, wrong, right, id] of [['date', '', day, 'alerts.problem.date'], ['start_hour', '', '6', 'alerts.prefill.hours'], ['end_hour', '', '13', 'alerts.prefill.hours'],
      ['boat_length_ft', '', '23', 'alerts.problem.length'], ['morning_hour', '9', '4', 'alerts.problem.morning'], ['wind_limit', '31', '12', 'alerts.problem.windRange'],
      ['gust_limit', '8', '18', 'alerts.problem.gust'], ['sea_limit', '11', '5', 'alerts.problem.seaRange'], ['chop_limit', '11', '3', 'alerts.problem.chopRange']] as const) {
      if (name !== 'boat_length_ft') await field('boat_length_ft').fill('23');
      await field(name).fill(wrong);
      await refused(name, id);
      const next = [`#save-alert [name="${name}"]`, name === 'chop_limit' ? '#save-alert [type="submit"]' : `#save-alert [name="${ORDER[ORDER.indexOf(name) + 1]}"]`], before = await places(page, next);
      await field(name).fill(right);
      await expect(problem).toBeHidden();
      await expect(field(name)).not.toHaveAttribute('aria-invalid');
      expect(await places(page, next), name).toEqual(before);
      if (name === 'end_hour') await field('boat_length_ft').fill('');
    }
    expect(form.posts).toHaveLength(0);
  });

  test(`last year's counts move no box and not Save (${at})`, async ({page, v2}) => {
    const form = await sheet(page, v2, size, lang), {field} = form;
    await field('travel_mode').first().check();
    const boxes = ['wind_limit', 'gust_limit', 'sea_limit', 'chop_limit'].map(x => `#save-alert [name="${x}"]`), all = [...boxes, '#save-alert [type="submit"]'];
    const blank = await places(page, boxes);
    await field('wind_limit').fill('1');   // the line for a trip without any limit goes, below the boxes
    expect(await places(page, boxes)).toEqual(blank);
    const first = await places(page, all);
    for (const [name, values] of [['wind_limit', ['12', '7.5', '12.25', '30', '45']], ['gust_limit', ['1', '18', '17.5', '40', '']], ['sea_limit', ['5', '0.5', '10', '']], ['chop_limit', ['3', '']]] as const) for (const value of values) {
      await field(name).fill(value);
      expect(await places(page, all), `${name} ${value}`).toEqual(first);
    }
    await field('sea_limit').fill('5');
    await expect(form.dialog.locator('#trip-sea_limit-note')).toContainText(lang === 'es' ? 'ene 11 de 31' : 'Jan 11 of 31');
  });
}

test('the whole form in Spanish has no English in its questions, counts, messages and answer', async ({page, v2}) => {
  const form = await sheet(page, v2, SIZES[0]!, 'es'), {dialog, save, field} = form;
  // Every piece of the sheet's English that Spanish says otherwise, between the {parts}.
  const pieces = [...new Set(Object.entries(strings).filter(([id, s]) => id.startsWith('alerts.') && s.en !== s.es).flatMap(([, s]) => s.en.split(/\{\w+\}/).map(x => x.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '')).filter(x => x.length > 1 && !s.es.includes(x))))];
  expect(pieces.length).toBeGreaterThan(100);
  const english = () => dialog.evaluate((el, all) => {
    const copy = el.cloneNode(true) as Element;
    // The region's published names (areas and species) and what is marked as English are not the form's own words.
    for (const x of copy.querySelectorAll('[lang="en"], [name="point"] option:not([value=""]), [name="species"], #saved-trips')) x.remove();
    const words = [copy.textContent ?? '', ...[...copy.querySelectorAll('[aria-label], [title], [placeholder]')].flatMap(x => ['aria-label', 'title', 'placeholder'].map(a => x.getAttribute(a) ?? ''))].join(' \n ');
    return [...all.filter(x => new RegExp(`(?<![\\p{L}])${x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}])`, 'u').test(words)), ...words.match(/\b(the|and|of|with|your|for|is|not|trip|wind|limit|saved|blank)\b/gi) ?? []];
  }, pieces);
  expect(await english()).toEqual([]);
  for (const mode of [1, 2, 3, 4]) { await field('travel_mode').nth(mode).check(); expect(await english()).toEqual([]); }
  await field('travel_mode').first().check();
  await save.click();
  await expect(form.problem).toHaveText(say('alerts.problem.launch', 'es'));
  expect(await english()).toEqual([]);
  await fill(form);
  expect(await english()).toEqual([]);
  await save.click();
  await form.answer(true);
  await expect(form.status).toContainText('Viaje guardado: ');
  expect(await english()).toEqual([]);
  expect(form.posts[0]).toMatchObject({travel_mode: 'boat', launch_point: 'morro-bay-public-launch', point: 'central', start_hour: 6, end_hour: 13, boat_length_ft: 23, wind_limit: 12, gust_limit: 18, sea_limit: 5, chop_limit: null, morning_hour: 4});
  await expect(dialog.locator('#saved-trips')).toContainText('Límites guardados: viento 12 kt');
});

test('the length he typed for his boat is filled in and can be changed; a guessed length and every limit stay out', async ({page, v2, context}) => {
  await context.addInitScript(() => localStorage.setItem('skippercast-limits-v1', JSON.stringify({boat: {wind: 12, gust: 15, seas: 5}})));
  const saved = {schema_version: 1, boat: {name: '23 ft boat', loa_ft: 23}, length_from: 'typed', preset: null, lookup: null};
  const form = await sheet(page, v2, SIZES[0]!, 'en', saved), {field} = form;
  await field('travel_mode').first().check();
  await expect(field('boat_length_ft')).toHaveValue('23');
  for (const name of ['wind_limit', 'gust_limit', 'sea_limit', 'chop_limit']) await expect(field(name)).toHaveValue('');
  await fill(form);
  await field('boat_length_ft').fill('24');
  await form.save.click();
  await form.answer(true);
  await expect.poll(() => form.posts[0]?.boat_length_ft).toBe(24);
  for (const guess of [{length_from: 'preset', preset: 'console'}, {length_from: 'lookup', lookup: {boat: {loa_ft: 23}}}, {length_from: undefined}]) {
    const other = await context.newPage();
    const next = await sheet(other, {open: async (_: string, params: Record<string, string>) => { await other.goto('/map?' + new URLSearchParams(params)); }} as unknown as V2, SIZES[0]!, 'en', {...saved, ...guess});
    await next.field('travel_mode').first().check();
    await expect(next.field('boat_length_ft')).toHaveValue('');
    await other.close();
  }
});

/** The boat's own ways to be saved, and what the trip form then holds. The sheet is closed again. */
async function boats(page: Page, v2: V2) {
  const {dialog, field} = await sheet(page, v2, SIZES[0]!, 'en');
  await page.route('**/api/boat/lookup', r => r.fulfill({json: {boat: {name: 'Made-up 26', loa_ft: 26, hull: 'deep-v', layout: 'walkaround'}, confidence: 'high', notes: '', sources: []}}));
  const reloads = async (act: () => Promise<unknown>) => { const loaded = page.waitForEvent('load'); await act(); await loaded; };
  /** What the trip form then holds, and what the saved boat says of its length. */
  const length = async () => {
    await menu(page, say('accountMenu.alertsAction', 'en'));
    await field('travel_mode').first().check();
    const from = await page.evaluate(() => (JSON.parse(localStorage.getItem('skippercast-boat-v1')!) as {length_from?: string}).length_from ?? 'unknown');
    const value = await field('boat_length_ft').inputValue();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    return [from, value];
  };
  const loa = page.locator('#boat-form [name="loa_ft"]'), beam = page.locator('#boat-form [name="beam_ft"]');
  const yourBoat = async (act: () => Promise<unknown>) => {
    await menu(page, say('accountMenu.exactBoat', 'en'));
    await act();
    await reloads(() => page.locator('#boat-save').click());
  };
  await page.keyboard.press('Escape');
  return {length, loa, beam, yourBoat, reloads};
}

test('a preset length stays a guess through "Your boat" until he types it', async ({page, v2}) => {
  const {length, loa, beam, yourBoat, reloads} = await boats(page, v2);
  await page.locator('.app-account-top-trigger').click();
  await reloads(() => page.locator('.app-account[data-top] [data-preset="console"]').click());
  expect((await length())[1]).toBe('');
  await yourBoat(() => beam.fill('8'));
  expect(await length(), 'saved without touching the length').toEqual(['preset', '']);
  await yourBoat(() => loa.fill('24'));
  expect(await length()).toEqual(['typed', '24']);
  await yourBoat(() => beam.fill('8.5'));
  expect(await length(), 'still his own').toEqual(['typed', '24']);
});

test('a looked-up length, or one saved without a mark, stays a guess through "Your boat" until he types it', async ({page, v2}) => {
  const {length, loa, beam, yourBoat} = await boats(page, v2);
  await yourBoat(async () => {
    await page.locator('#boat-query').fill('Made-up 26');
    await page.locator('#boat-lookup').click();
    await expect(loa).toHaveValue('26');
  });
  expect(await length()).toEqual(['lookup', '']);
  await yourBoat(() => beam.fill('9'));
  expect(await length(), 'a later save without a lookup').toEqual(['lookup', '']);
  await yourBoat(() => loa.fill('26.5'));
  expect(await length()).toEqual(['typed', '26.5']);
  // Saved before the mark was kept: unknown, and saving it again does not make it his.
  await page.evaluate(() => localStorage.setItem('skippercast-boat-v1', JSON.stringify({schema_version: 1, boat: {name: 'Old', loa_ft: 22}, query: '', lookup: null})));
  await yourBoat(() => beam.fill('8'));
  expect(await length()).toEqual(['unknown', '']);
});

test('an older request never changes the answer of a newer save', async ({page, v2}) => {
  const form = await sheet(page, v2, SIZES[0]!, 'en'), {status, list, save, dialog, field} = form, trips = dialog.locator('#saved-trips');
  const saved = say('alerts.status.saved', 'en').split('{trip}')[0]!, late = {status: 503, json: {error: 'Too late'}};
  const settled = async () => { await page.waitForTimeout(300); };
  const saves = async (ok: boolean) => {
    await save.click();
    await form.answer(ok);
    await expect(status).toContainText(ok ? saved : REASON);
  };
  // The first list is still open when the save succeeds; then it fails, or arrives without the new trip.
  for (const end of [late, {json: {trips: [], events: []}}]) {
    const first: Route[] = [];
    list.held = first;
    await page.reload();
    await menu(page, say('accountMenu.alertsAction', 'en'));
    await expect.poll(() => first.length).toBe(1);
    await fill(form);
    list.held = null;
    await saves(true);
    await expect(trips).toContainText('6:00–13:00');
    await first[0]!.fulfill(end);
    await settled();
    await expect(status).toContainText(saved);
    await expect(trips).toContainText('6:00–13:00');
  }
  const remove = trips.getByRole('button', {name: /^Delete/}).first();
  const deletes: Route[] = [];
  // The delete is done, but the list after it fails when the next save has been answered.
  list.deletes = null;
  const after: Route[] = [];
  list.held = after;
  await remove.click();
  await expect.poll(() => after.length).toBe(1);
  list.held = null;
  await saves(true);
  await after[0]!.fulfill(late);
  await settled();
  await expect(status).toContainText(saved);
  // Without a newer save, a failure is still said.
  list.deletes = deletes;
  await remove.click();
  await expect.poll(() => deletes.length).toBe(1);
  await deletes[0]!.fulfill(late);
  await expect(status).toHaveText('Too late');
  // While the account is being deleted there is no newer save: that answer must be heard.
  let account: Route | undefined;
  await page.route('**/api/privacy', r => { account = r; });
  await field('boat_length_ft').fill('24');
  await dialog.getByText(say('alerts.privacy.summary', 'en'), {exact: true}).click();
  await dialog.locator('[data-delete-account]').click();
  await dialog.getByRole('button', {name: say('alerts.confirmYes', 'en')}).click();
  await expect.poll(() => !!account).toBe(true);
  await expect(save).toBeDisabled();
  await account!.fulfill(late);
  await expect(status).toHaveText('Too late');
  await expect(save).toBeEnabled();
});

/** The account's deletion, held until it is refused, and the ways to it. */
async function account(page: Page, dialog: Locator) {
  const asked: Route[] = [];
  await page.route('**/api/privacy', r => { asked.push(r); });
  const button = dialog.locator('[data-delete-account]'), yes = dialog.getByRole('button', {name: say('alerts.confirmYes', 'en')});
  return {asked, button, yes, unfold: () => dialog.getByText(say('alerts.privacy.summary', 'en'), {exact: true}).click(),
    refuse: async () => { await expect.poll(() => asked.length).toBeGreaterThan(0); await asked.shift()!.fulfill({status: 503, json: {error: 'Account kept'}}); }};
}

test('a save, a trip deletion and an account deletion wait for each other, so each failure is heard', async ({page, v2}) => {
  const form = await sheet(page, v2, SIZES[0]!, 'en'), {dialog, save, status, list} = form, all = await account(page, dialog);
  const remove = dialog.locator('#saved-trips').getByRole('button', {name: /^Delete/}).first();
  await fill(form);
  await save.click();
  await form.answer(true);
  await all.unfold();
  // The question already stands open when he saves: it can't be confirmed, not even by a click that gets through.
  await all.button.click();
  await save.click();
  await expect(save).toBeDisabled();
  await expect(all.yes).toBeDisabled();
  await expect(remove).toBeDisabled();
  await all.yes.dispatchEvent('click');
  await dialog.getByRole('button', {name: say('alerts.cancel', 'en'), exact: true}).click();
  await expect(all.button).toBeDisabled();
  await form.answer(false);
  await expect(status).toHaveText(REASON);
  expect(all.asked).toHaveLength(0);
  await expect(all.button).toBeEnabled();
  // A trip's deletion is open: neither of the others starts, and its failure is said.
  const deletes: Route[] = list.deletes = [];
  await remove.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => deletes.length).toBe(1);
  await expect(save).toBeDisabled();
  await expect(all.button).toBeDisabled();
  await deletes[0]!.fulfill({status: 503, json: {error: 'Trip kept'}});
  await expect(status).toHaveText('Trip kept');
  await expect(remove).toBeFocused();
  // The account's deletion is open: the same.
  await all.button.click();
  await all.yes.click();
  await expect(save).toBeDisabled();
  await expect(remove).toBeDisabled();
  await all.refuse();
  await expect(status).toHaveText('Account kept');
  // A request asked while Save was open, and refused after it, does not take the place of Save's answer.
  let mark: Route | undefined;
  await page.route('**/api/events/ack', r => { mark = r; });
  await page.unroute('**/api/trips');
  let post: Route | undefined;
  await page.route('**/api/trips', r => { if (r.request().method() === 'POST') post = r; else void r.fulfill({json: {trips: [], events: [{id: 7, kind: 'day-before', status: 'pending', message: 'Made up'}]}}); });
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await menu(page, say('accountMenu.alertsAction', 'en'));
  await dialog.locator('#alert-history summary').click();
  await fill(form);
  await save.click();
  await dialog.getByRole('button', {name: say('alerts.markRead', 'en')}).click();
  await expect.poll(() => !!post && !!mark).toBe(true);
  await post!.fulfill({status: 400, json: {error: REASON}});
  await expect(status).toHaveText(REASON);
  await mark!.fulfill({status: 503, json: {error: 'Not marked'}});
  await page.waitForTimeout(300);
  await expect(status).toHaveText(REASON);
});

test('an answer that comes after the sheet closed is said once when it opens again, to the same person only', async ({page, v2}) => {
  const form = await sheet(page, v2, SIZES[0]!, 'en'), {dialog, save, status, list} = form, all = await account(page, dialog);
  const trips = dialog.locator('#saved-trips'), saved = say('alerts.status.saved', 'en').split('{trip}')[0]!;
  let user = 'made-up-1';
  await page.route('**/api/session', r => r.fulfill({json: {signIn: '/#account', signedIn: true, user: {id: user, display_name: 'Skipper'}, publicKey: null}}));
  const close = async () => { await page.keyboard.press('Escape'); await expect(page.locator('#trip-alerts')).toHaveCount(0); };
  const open = async () => { await menu(page, say('accountMenu.alertsAction', 'en')); await expect(trips).not.toBeEmpty(); };
  const reopen = async () => { await close(); await open(); };
  /** Ends the held request with the sheet closed; the page has the answer when this returns. */
  const ends = async (path: string, end: () => Promise<unknown>) => { const got = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() !== 'GET'); await end(); await (await got).finished(); await page.waitForTimeout(100); };
  const send = async () => { await fill(form); await save.click(); await expect(save).toBeDisabled(); };
  await reopen();

  // A refused Save. The list can't be read when he comes back: that does not take its place.
  await send();
  await close();
  await ends('/api/trips', () => form.answer(false));
  list.fails = true;
  await menu(page, say('accountMenu.alertsAction', 'en'));
  await expect(status).toHaveText(REASON);
  await page.waitForTimeout(300);
  await expect(status).toHaveText(REASON);
  expect(await seen(status)).toBe('seen');
  list.fails = false;
  await reopen();
  await page.waitForTimeout(300);
  await expect(status).toBeEmpty();

  // He is back before the answer: Save still waits, nothing else starts, and the answer and the trip come to this sheet.
  await send();
  await reopen();
  await expect(save).toBeDisabled();
  await all.unfold();
  await expect(all.button).toBeDisabled();
  await form.answer(true);
  await expect(status).toContainText(saved);
  await expect(trips).toContainText('6:00–13:00');
  await expect(save).toBeEnabled();

  // A new Save clears it.
  await send();
  await expect(status).toBeEmpty();
  await form.answer(true);
  await expect(status).toContainText(saved);

  // The account's deletion fails.
  await all.button.click();
  await all.yes.click();
  await close();
  await ends('/api/privacy', all.refuse);
  await open();
  await expect(status).toHaveText('Account kept');

  // A trip's deletion fails.
  const deletes: Route[] = list.deletes = [];
  await trips.getByRole('button', {name: /^Delete/}).first().click();
  await expect.poll(() => deletes.length).toBe(1);
  await close();
  await ends('/api/trips', () => deletes[0]!.fulfill({status: 503, json: {error: 'Trip kept'}}));
  await open();
  await expect(status).toHaveText('Trip kept');

  // Someone else has signed in: not said to them, and not to the first person after them.
  await send();
  await close();
  await ends('/api/trips', () => form.answer(false));
  for (user of ['made-up-2', 'made-up-1']) {
    await open();
    await page.waitForTimeout(300);
    await expect(status).toBeEmpty();
    await close();
  }
});

/** Signed in as a made-up skipper with one saved trip, and the ways to start, end and hear the three requests. */
async function answers(page: Page, v2: V2) {
  const form = await sheet(page, v2, SIZES[0]!, 'en'), {dialog, save, status, list, posts} = form, all = await account(page, dialog);
  const trips = dialog.locator('#saved-trips'), deletes: Route[] = [], who = {id: 'made-up-1' as string | null};
  await page.route('**/api/session', r => r.fulfill({json: who.id ? {signIn: '/#account', signedIn: true, user: {id: who.id, display_name: 'Skipper'}, publicKey: null} : {signIn: '/#account', signedIn: false, user: null, publicKey: null}}));
  const close = async () => { await page.keyboard.press('Escape'); await expect(page.locator('#trip-alerts')).toHaveCount(0); };
  const open = async () => {
    await menu(page, say('accountMenu.alertsAction', 'en'));
    if (who.id) await expect(trips).not.toBeEmpty(); else await expect(dialog.getByText(say('alerts.out.title', 'en'), {exact: true})).toBeVisible();
  };
  await fill(form);
  await save.click();
  await form.answer(true);
  await close();
  await open();
  const start = {
    save: async () => { await fill(form); await save.click(); await expect(save).toBeDisabled(); },
    trip: async () => { list.deletes = deletes; await trips.getByRole('button', {name: /^Delete/}).click(); await expect.poll(() => deletes.length).toBe(1); },
    account: async () => { await all.unfold(); await all.button.click(); await all.yes.click(); await expect.poll(() => all.asked.length).toBe(1); },
  };
  /** The page has the answer when this returns. */
  const end = async (request: keyof typeof start, ok: boolean) => {
    const got = page.waitForResponse(r => /\/api\/(trips|privacy)$/.test(r.url()) && r.request().method() !== 'GET');
    if (request === 'save') await form.answer(ok);
    else {
      if (ok) { posts.length = 0; if (request === 'account') who.id = null; }
      await (request === 'trip' ? deletes : all.asked).shift()!.fulfill(ok ? {json: {deleted: true}} : {status: 503, json: {error: request === 'trip' ? 'Trip kept' : 'Account kept'}});
    }
    await (await got).finished();
    await page.waitForTimeout(100);
  };
  return {close, open, start, end, status, trips, who, deleted: say('alerts.status.deleted', 'en')};
}

/** Holds the reload the app plans after an account's deletion, which a slow computer would lose a race against. */
async function holdReload(page: Page) {
  await page.evaluate(() => {
    const held = new Map<unknown, () => void>(), later = window.setTimeout.bind(window), clear = window.clearTimeout.bind(window);
    window.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms !== 1200 || !String(run).includes('reload')) return later(run, ms, ...rest);
      const id = later(() => {}, 1);
      held.set(id, run);
      return id;
    }) as typeof window.setTimeout;
    window.clearTimeout = (id?: number) => { held.delete(id); clear(id); };
    Object.assign(window, {heldReloads: held});
  });
  type Held = {heldReloads: Map<number, () => void>};
  // The app plans it once it has worked through the answer, together with what it does when the page goes.
  const due = () => page.waitForFunction(() => (window as unknown as Held).heldReloads.size > 0);
  return {
    planned: async () => { await due(); return page.evaluate(() => [...(window as unknown as Held).heldReloads.keys()]); },
    release: async () => { await due(); await page.evaluate(() => { for (const run of (window as unknown as Held).heldReloads.values()) run(); }); },
  };
}

// Every request, by its answer, by where the sheet is when the answer comes: what he sees, once.
for (const request of ['save', 'trip', 'account'] as const) for (const ok of [true, false]) for (const at of ['open', 'closed', 'closed and open again'] as const) {
  test(`one answer: ${{save: 'Save', trip: "a trip's deletion", account: "the account's deletion"}[request]}, ${ok ? 'yes' : 'no'}, sheet ${at}`, async ({page, v2}) => {
    const {close, open, start, end, status, trips, deleted} = await answers(page, v2), rows = trips.getByRole('button', {name: /^Delete/});
    await start[request]();
    if (at !== 'open') await close();
    if (at === 'closed and open again') { await open(); await expect(rows).toHaveCount(1); }
    const loaded = request === 'account' && ok ? page.waitForEvent('load') : null, reload = await holdReload(page);
    await end(request, ok);
    if (loaded && at === 'closed') { await reload.release(); await loaded; }
    if (at === 'closed') await open();

    if (!ok) await expect(status).toHaveText({save: REASON, trip: 'Trip kept', account: 'Account kept'}[request]);
    else if (request === 'save') await expect(status).toContainText(say('alerts.status.saved', 'en').split('{trip}')[0]!);
    else if (request === 'account') await expect(status).toHaveText(deleted);
    else await expect(trips).toHaveText(say('alerts.none', 'en'));
    if (request !== 'trip' || !ok) expect(await seen(status)).toBe('seen');
    if (request !== 'account' || !ok) await expect(rows).toHaveCount(ok ? {save: 2, trip: 0}[request as 'save' | 'trip'] : 1);

    // Said once: neither the next sheet nor the page after the reload says it again.
    if (loaded && at !== 'closed') { expect(await reload.planned()).toHaveLength(1); await reload.release(); await loaded; } else await close();
    await open();
    await page.waitForTimeout(300);
    await expect(status).toBeEmpty();
  });
}

// The session can be gone before the deletion's answer: the sheet that opened then is a signed-out one.
test("one answer: the account's deletion, yes, sheet closed and open again, already signed out", async ({page, v2}) => {
  const {close, open, start, end, status, who, deleted} = await answers(page, v2), loaded = page.waitForEvent('load');
  await start.account();
  await close();
  who.id = null;
  await open();
  await expect(status).toBeEmpty();
  const reload = await holdReload(page);
  await end('account', true);
  await expect(status).toHaveText(deleted);
  expect(await seen(status)).toBe('seen');
  expect(await reload.planned()).toHaveLength(1); // 1.2 seconds to read it
  await reload.release();
  await loaded;
  await open();
  await page.waitForTimeout(300);
  await expect(status).toBeEmpty();
});

test("one answer: the account's deletion, no, sheet closed and open again, already signed out", async ({page, v2}) => {
  const {close, open, start, end, status, who} = await answers(page, v2);
  await start.account();
  await close();
  who.id = null;
  await open();
  await end('account', false);
  await page.waitForTimeout(300);
  await expect(status).toBeEmpty(); // nobody is signed in: the reason waits for the person who asked
  await close();
  who.id = 'made-up-1';
  await open();
  await expect(status).toHaveText('Account kept');
});

test('the mark of a finished account deletion is out of storage as soon as the reloaded page starts', async ({page, v2}) => {
  const {close, open, start, end, status, deleted} = await answers(page, v2);
  const stored = () => page.evaluate(() => JSON.stringify({...sessionStorage}));
  // What the reloaded page finds, before any of its own code.
  await page.addInitScript(() => { (window as unknown as {found: string}).found = JSON.stringify({...sessionStorage}); });
  const before = JSON.parse(await stored()), loaded = page.waitForEvent('load');
  await start.account();
  await close();
  await end('account', true);
  await loaded;
  expect(JSON.parse(await page.evaluate(() => (window as unknown as {found: string}).found))).toEqual({...before, 'skippercast-account-deleted-v1': '1'});
  await expect.poll(async () => JSON.parse(await stored())).toEqual(before);
  await open(); // and still said, from that page's memory
  await expect(status).toHaveText(deleted);
});

for (const how of ['loads the page signed in and out again', 'is signed in when the page starts', 'is signed in when a sheet opens', 'is signed in when a sheet opens without its region'] as const) test(`a finished account deletion is not said after someone else ${how}`, async ({page, v2}) => {
  const {close, open, start, end, status, who, deleted} = await answers(page, v2), loaded = page.waitForEvent('load');
  const trigger = page.locator('.app-account-top-trigger');
  await start.account();
  await close();
  const reload = await holdReload(page);
  await end('account', true);
  if (how === 'is signed in when the page starts') who.id = 'made-up-2';
  if (how === 'is signed in when a sheet opens without its region') await page.route('**/regions/morro-bay/region.json', r => r.fulfill({status: 503, body: ''}));
  await reload.release();
  await loaded;
  if (how === 'loads the page signed in and out again') {
    for (who.id of ['made-up-2', null]) { await page.reload(); await expect(trigger).toHaveAttribute('title', who.id ? 'Skipper' : say('accountMenu.signIn', 'en')); }
  } else if (how === 'is signed in when the page starts') await expect(trigger).toHaveAttribute('title', 'Skipper');
  else {
    await expect(trigger).toHaveAttribute('title', say('accountMenu.signIn', 'en'));
    who.id = 'made-up-2';
    if (how === 'is signed in when a sheet opens') { await open(); await page.waitForTimeout(300); await expect(status).toBeEmpty(); }
    else {
      await menu(page, say('accountMenu.alertsAction', 'en'));
      await expect(page.locator('#trip-alerts')).toHaveText(say('alerts.err.region', 'en'));
    }
    await close();
  }
  who.id = null;
  await open();
  await page.waitForTimeout(300);
  await expect(status).toBeEmpty();
  await expect(page.getByText(deleted)).toHaveCount(0);
});

test('a sheet opened between the account deletion and the reload says it, with time to read it, and not again', async ({page, v2}) => {
  const {close, open, start, end, status, deleted} = await answers(page, v2), loaded = page.waitForEvent('load');
  await start.account();
  await close();
  const reload = await holdReload(page);
  await end('account', true);
  const [first, ...more] = await reload.planned();
  expect(first).toBeDefined();
  expect(more).toEqual([]);
  await open();
  await expect(status).toHaveText(deleted);
  // The first plan is dropped and its time starts again, so he can read it.
  await expect.poll(async () => { const now = await reload.planned(); return now.length === 1 && now[0] !== first; }).toBe(true);
  await reload.release();
  await loaded;
  await open();
  await page.waitForTimeout(300);
  await expect(status).toBeEmpty();
});

test('a finished account deletion is said once, also when he reloads the page himself before we do', async ({page, v2}) => {
  const {close, open, start, end, status, deleted} = await answers(page, v2);
  await start.account();
  await close();
  const reload = await holdReload(page);
  await end('account', true);
  expect(await reload.planned()).toHaveLength(1);
  await page.reload();
  await open();
  await expect(status).toHaveText(deleted);
  await page.reload();
  await open();
  await page.waitForTimeout(300);
  await expect(status).toBeEmpty();
});

test('a finished account deletion is said once, also when he comes back to a page the browser kept', async ({page, v2}) => {
  const {close, open, start, end, status, deleted} = await answers(page, v2), loaded = page.waitForEvent('load');
  await start.account();
  await close();
  const reload = await holdReload(page);
  await end('account', true);
  expect(await reload.planned()).toHaveLength(1);
  // He leaves and comes back before our reload: the kept page goes on where it was.
  await page.evaluate(() => { for (const kind of ['pagehide', 'pageshow']) dispatchEvent(new PageTransitionEvent(kind, {persisted: true})); });
  let said = 0;
  await open();
  await page.waitForTimeout(300);
  if (await status.textContent() === deleted) said++;
  await reload.release();
  await loaded;
  for (let i = 0; i < 2; i++) {
    await open();
    await page.waitForTimeout(300);
    if (await status.textContent() === deleted) said++;
    await page.reload();
  }
  expect(said).toBe(1);
});

test('an account deletion that still waits in storage is dropped when someone is signed in', async ({page, v2}) => {
  const {close, open, status, who} = await answers(page, v2);
  // A page the browser kept: it left its mark for the next page, and none has taken it.
  await page.evaluate(() => sessionStorage.setItem('skippercast-account-deleted-v1', '1'));
  await close();
  who.id = 'made-up-2';
  await open();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('skippercast-account-deleted-v1'))).toBeNull();
  await close();
  who.id = null;
  await page.reload();
  await open();
  await page.waitForTimeout(300);
  await expect(status).toBeEmpty();
});

for (const how of ['blocked', 'full'] as const) test(`${how} storage stops neither the account deletion nor the reload`, async ({page, v2, pageErrors}) => {
  const {close, open, start, end, status} = await answers(page, v2);
  const refuse = (kind: string) => {
    if (kind === 'blocked') Object.defineProperty(window, 'sessionStorage', {get() { throw new DOMException('Denied', 'SecurityError'); }});
    else Storage.prototype.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); };
  };
  await page.evaluate(refuse, how);
  await page.addInitScript(refuse, how); // the reloaded page starts all the same
  const loaded = page.waitForEvent('load');
  await start.account();
  await close();
  await end('account', true);
  await loaded;
  await open();
  await expect(status).toBeEmpty();
  expect(pageErrors).toEqual([]);
});
