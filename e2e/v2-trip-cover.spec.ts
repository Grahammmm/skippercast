// K-11: the saved-trip sheet says what a trip will carry before it is saved, offers to replace the one in the way, and shows the small card of the offer.
// /api/* is stubbed with made-up answers; what the real Worker answers is in tests/test_trip_cover.mjs. K11_PICTURES=<folder> keeps a picture of each state.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {readableDate} from '../web/dates.ts';

const TRIP = {id: 't-one', region: 'morro-bay', point: 'avila', species: 'reef', start_hour: 6, end_hour: 13, wind_limit: 12, gust_limit: 18, sea_limit: 6, travel_mode: 'boat', launch_point: 'port-san-luis-launch', enabled: 1, targets: ['reef'], plan: null, last_assessment: null};
const inDays = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
type Answer = {status: number; json: Record<string, unknown>};
async function sheet(page: Page, v2: {open: (page: 'app', query: Record<string, string>) => Promise<unknown>}, isMobile: boolean, list: () => Record<string, unknown>, answer: (told: Record<string, unknown>) => Answer, lang = 'en') {
  const posts: Record<string, unknown>[] = [], reads: string[] = [];
  await page.addInitScript(() => { try { localStorage.setItem('skippercast-profile-v1', 'boat'); } catch { /* storage blocked */ } });
  await page.route('**/api/session', r => r.fulfill({json: {signIn: '/#account', signedIn: true, user: {id: 'u1', display_name: 'Skipper'}, publicKey: null}}));
  await page.route('**/api/catch-log**', r => r.fulfill({json: {entries: []}, headers: {'X-SC-Catch-Log-Has-More': 'false'}}));
  await page.route('**/api/comfort', r => r.fulfill({json: {feedback: []}}));
  await page.route(/\/api\/trips(\?|$)/, r => {
    if (r.request().method() === 'GET') reads.push(new URL(r.request().url()).search);
    if (r.request().method() === 'GET') return r.fulfill({json: {trips: [], events: [], ...list()}});
    if (r.request().method() === 'DELETE') return r.fulfill({json: {deleted: true}});
    const told = r.request().postDataJSON(); posts.push(told); return r.fulfill(answer(told));
  });
  if (isMobile) await page.setViewportSize({width: 375, height: 812});
  await v2.open('app', {region: 'morro-bay', ...(lang === 'es' ? {lang} : {})});
  if (isMobile) { await page.locator('.ui-sheet-handle').focus(); await page.keyboard.press('End'); await page.locator('.app-account-trigger').scrollIntoViewIfNeeded(); }
  await page.locator('.app-account-trigger').click();
  await page.getByRole('button', {name: lang === 'es' ? /Avisos|Alertas/ : 'Saved-trip alerts'}).click();
  const dialog = page.locator('dialog[open]').filter({has: page.locator('#save-alert')});
  await expect(dialog.locator('#saved-trips')).toBeVisible();
  return {dialog, posts, reads};
}
async function fill(page: Page, limits = true) {
  await page.locator('#save-alert input[value=boat]').focus(); await page.keyboard.press('Space');
  await page.locator('#save-alert select[name=launch_point]').selectOption('port-san-luis-launch');
  await page.locator('#save-alert select[name=point]').selectOption('avila');
  await page.locator('#save-alert input[name=date]').fill(inDays(3));
  if (limits) await page.locator('#save-alert input[name=wind_limit]').fill('12');
}
/** Every field and button of `at` ends inside it, and it ends inside the page. */
const fits = (page: Page, at: string) => expect.poll(() => page.locator(at).evaluate(el => { const box = el.getBoundingClientRect(); return box.right <= innerWidth && [...el.querySelectorAll('input, select, button')].every(one => one.getBoundingClientRect().right <= box.right + 1); })).toBe(true);
async function picture(page: Page, isMobile: boolean, name: string, at: string) {
  await page.locator(at).first().scrollIntoViewIfNeeded();
  if (process.env.K11_PICTURES && isMobile) await page.screenshot({path: `${process.env.K11_PICTURES}/${name}.png`});
}

for (const lang of ['en', 'es'] as const) {
  const es = lang === 'es';
  test(`P04: a replacement asks what stays, even after a late check (${lang})`, async ({page, v2, pageErrors, isMobile}) => {
    const {dialog, posts} = await sheet(page, v2, isMobile, () => ({
      trips: [{...TRIP, date: inDays(2), cover: 'free', record_stays: !es}], next_trip: {cover: 'free', in_the_way: [TRIP.id]},
    }), body => body.confirmed === true ? {status: 201, json: {id: 'new'}} : {status: 409, json: {error: 'Record stays', record_stays: true}}, lang);
    await fill(page);
    const submit = dialog.locator('#save-alert button[type=submit]'), question = dialog.getByRole('alertdialog');
    await submit.click();
    await expect(question).toContainText(es ? 'cuatro años' : 'four years');
    expect(posts.length).toBe(es ? 1 : 0);
    await page.keyboard.press('Escape'); await expect(question).toHaveCount(0); await expect(submit).toBeFocused();
    expect(posts.some(post => post.confirmed)).toBe(false);
    await submit.click();
    await question.getByRole('button', {name: es ? 'Reemplazarlo y guardar este viaje' : 'Replace it and save this trip'}).click();
    await expect(dialog.locator('#alert-status')).toContainText(es ? 'Viaje guardado' : 'Trip saved');
    expect(posts.filter(post => post.confirmed)).toEqual([expect.objectContaining({replace: [TRIP.id], confirmed: true, carries: 'warnings'})]);
    expect(pageErrors).toEqual([]);
  });
  test(`what a trip will carry is said before it is saved, and the one in the way can be replaced (${lang})`, async ({page, v2, pageErrors, isMobile}) => {
    let trips: unknown[] = [], next: Record<string, unknown> = {cover: 'first free trip', in_the_way: []}, offer: string | undefined;
    const {dialog, posts, reads} = await sheet(page, v2, isMobile, () => ({trips, next_trip: next, ...(offer ? {offer} : {})}), told => ({status: 201, json: {id: 't-new', ...(told.carries === 'warnings' ? {offer: 't-new'} : {})}}), lang);
    const carries = dialog.locator('#trip-carries'), save = dialog.locator('#save-alert button[type=submit]');
    await expect(carries).toHaveCount(0);
    await fill(page, false);
    await expect(carries).toHaveCount(0); // no limit yet: numbers only, as the form says
    await dialog.locator('input[name=wind_limit]').fill('12');
    await expect(carries).toContainText(es ? 'Este es tu viaje gratis con vigilancia completa.' : 'This is your free watched trip.');
    await picture(page, isMobile, `app-1-first-${lang}`, '#trip-carries');
    const status = dialog.locator('#alert-status'), purpose = dialog.getByText(es ? 'Estas alertas evalúan' : 'These alerts assess'), said = es ? 'Viaje guardado' : 'Trip saved';
    await expect(purpose).toBeVisible();
    trips = [{...TRIP, id: 't-first', date: inDays(2), cover: 'first free trip'}]; next = {cover: 'free', in_the_way: []};
    await save.focus(); await page.keyboard.press('Enter');
    await expect(carries).toContainText(es ? 'Para este viaje solo verás avisos oficiales' : 'official warnings, entrance restrictions and "could not check" only');
    await expect(save).toHaveText(es ? 'Guardar solo con avisos oficiales' : 'Save with warnings only');
    await expect(dialog.locator('#offer-card')).toHaveCount(0);
    await expect(purpose).toHaveCount(0); // it is not true of such a trip
    // "Trip saved" is of the one before: it goes when he begins the next.
    await expect(status).toContainText(said);
    await dialog.locator('input[name=date]').fill(inDays(4)); await expect(status).toHaveText('');
    expect(posts[0]).toMatchObject({carries: 'first'});
    await v2.a11y(`trip-carries-${lang}`, '#save-alert');
    await picture(page, isMobile, `app-2-after-the-first-${lang}`, '#trip-carries');
    trips = [...trips, {...TRIP, date: inDays(4), cover: 'free'}]; next = {cover: 'free', in_the_way: ['t-one']}; offer = 't-new';
    await save.focus(); await page.keyboard.press('Enter');
    expect(posts[1]).toMatchObject({carries: 'warnings'}); expect(posts[1]).not.toHaveProperty('replace');
    // The card comes with the save, and its words with it.
    const card = dialog.locator('#offer-card');
    await expect(card.getByRole('link')).toHaveAttribute('href', `/offer?trip=t-new&lang=${lang}`);
    await expect(card.locator('form')).toHaveAttribute('action', `/offer/not-now?lang=${lang}`);
    await expect(card).not.toContainText('$'); await expect(card.locator('p')).toHaveText(es ? 'Podemos vigilar tus viajes según tus límites.' : 'You can have your trips watched against your limits.');
    await expect.poll(() => reads.at(-1)).toBe('?saved=t-new');
    await dialog.locator('input[name=date]').fill(inDays(5)); await expect(status).toHaveText('');
    await v2.a11y(`offer-card-${lang}`, '#offer-card');
    await picture(page, isMobile, `app-3-card-${lang}`, '#offer-card');
    // Both trips by their day.
    const days = [4, 5].map(n => readableDate(inDays(n), lang, 'America/Los_Angeles'));
    await expect(carries).toContainText(es ? `Ya tienes uno para el ${days[0]}, 6:00–13:00. Este es para el ${days[1]}.` : `You already have one on ${days[0]}, 6:00–13:00. This one is on ${days[1]}.`);
    await expect(save).toHaveText(es ? 'Reemplazarlo y guardar este viaje' : 'Replace it and save this trip');
    await picture(page, isMobile, `app-4-in-the-way-${lang}`, '#trip-carries');
    await expect(dialog.locator('#saved-trips [data-cover]')).toHaveCount(2);
    await picture(page, isMobile, `app-5-list-${lang}`, '#saved-trips [data-cover]');
    // An answer without an offer takes the card away.
    offer = undefined; await dialog.locator('#saved-trips button').first().click(); await expect(card).toHaveCount(0);
    await save.focus(); await page.keyboard.press('Enter');
    await expect.poll(() => posts.length).toBe(3); expect(posts[2]).toMatchObject({carries: 'warnings', replace: ['t-one']});
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(pageErrors).toEqual([]);
  });
}

test('a save that would carry less than he was told says so and saves nothing', async ({page, v2, isMobile}) => {
  let next: Record<string, unknown> = {cover: 'first free trip', in_the_way: []};
  const {dialog, posts} = await sheet(page, v2, isMobile, () => ({next_trip: next}), () => { next = {cover: 'free', in_the_way: []}; return {status: 409, json: {error: 'made up', carries: 'warnings', in_the_way: []}}; });
  await fill(page);
  await expect(dialog.locator('#trip-carries')).toContainText('This is your free watched trip.');
  await dialog.locator('#save-alert button[type=submit]').click();
  await expect(dialog.locator('#alert-status')).toContainText('Nothing was saved.');
  await expect(dialog.locator('#trip-carries')).toContainText('only');
  expect(posts).toHaveLength(1);
});

for (const lang of ['en', 'es'] as const) for (const who of ['exempt', 'member'] as const) test(`${who}: told only of a trip after the last day of cover, and nothing where there are no limits (${lang})`, async ({page, v2, isMobile}) => {
  const es = lang === 'es'; let next: Record<string, unknown> | undefined = {cover: who, in_the_way: [], last_day: inDays(10)};
  const {dialog, posts} = await sheet(page, v2, isMobile, () => next ? {next_trip: next} : {}, () => ({status: 201, json: {id: 't-new'}}), lang), save = dialog.locator('#save-alert button[type=submit]'), carries = dialog.locator('#trip-carries');
  await fill(page);
  await expect(dialog.locator('#trip-carries')).toHaveCount(0);
  await dialog.locator('input[name=date]').fill(inDays(12));
  await expect(carries).toContainText(who === 'member' ? (es ? 'Tu cobertura dura hasta el' : 'Your cover runs through') : es ? 'Todo es gratis para ti hasta el' : 'Everything is free for you through');
  await expect(carries).toContainText(readableDate(inDays(10), lang, 'America/Los_Angeles'));
  await v2.a11y(`trip-ends-${who}-${lang}`, '#save-alert');
  await picture(page, isMobile, `app-6-cover-ends-${who}-${lang}`, '#trip-carries');
  // Overnight out of the last day counts as after it.
  await dialog.locator('input[name=date]').fill(inDays(10)); await expect(carries).toHaveCount(0);
  await dialog.locator('input[name=start_hour]').fill('20'); await dialog.locator('input[name=end_hour]').fill('4'); await expect(carries).toHaveCount(1);
  next = undefined; await save.click(); await expect.poll(() => posts.length).toBe(1); expect(posts[0]).toMatchObject({carries: 'ends', last_day: inDays(10)});
  await expect(dialog.locator('#trip-carries')).toHaveCount(0);
  if (!es) await expect(save).toHaveText('Save this fishing window');
});

for (const lang of ['en', 'es'] as const) test(`the last day has changed since he read it: the new one stands there before he can save again (${lang})`, async ({page, v2, isMobile}) => {
  const day = (n: number) => readableDate(inDays(n), lang, 'America/Los_Angeles'); let last = inDays(10), hold: Promise<void> | null = null, go = () => {}, broken = false;
  const {dialog, posts} = await sheet(page, v2, isMobile, () => ({next_trip: {cover: 'member', in_the_way: [], last_day: inDays(10)}}), told => told.last_day === last ? {status: 201, json: {id: 't-new'}} : {status: 409, json: {error: 'made up', carries: 'ends', last_day: last}}, lang);
  const save = dialog.locator('#save-alert button[type=submit]'), carries = dialog.locator('#trip-carries');
  await fill(page); await dialog.locator('input[name=date]').fill(inDays(12)); await expect(carries).toContainText(day(10));
  // The list that would tell him is slow, then can't be read at all: the answer to the save has the day.
  await page.route(/\/api\/trips(\?|$)/, async r => { if (r.request().method() !== 'GET') return r.fallback(); await hold; return broken ? r.fulfill({status: 503, json: {error: 'made up'}}) : r.fallback(); });
  last = inDays(11); broken = true; hold = new Promise(done => { go = done; });
  await save.click(); await expect(carries).toContainText(day(11)); await expect(carries).not.toContainText(day(10)); await expect(dialog.locator('#alert-status')).toContainText(lang === 'es' ? 'No se guardó nada.' : 'Nothing was saved.');
  await expect(save).toBeDisabled(); go(); await expect(save).toBeEnabled(); await expect(carries).toContainText(day(11));
  await picture(page, isMobile, `app-7-new-last-day-${lang}`, '#trip-carries');
  await save.click(); await expect.poll(() => posts.length).toBe(2); expect(posts.map(p => [p.carries, p.last_day])).toEqual([['ends', inDays(10)], ['ends', inDays(11)]]);
});

test('a save says what stood above the button, also when nothing did', async ({page, v2, isMobile}) => {
  // Without a coverage decision, the form sends no acknowledgement. The server refuses to use the free trip until it is shown and acknowledged.
  let next: Record<string, unknown> | undefined;
  const {dialog, posts} = await sheet(page, v2, isMobile, () => next ? {next_trip: next} : {}, told => { next = {cover: 'first free trip', in_the_way: []}; return told.carries === 'first' ? {status: 201, json: {id: 't-new'}} : {status: 409, json: {error: 'made up', carries: 'first'}}; });
  const save = dialog.locator('#save-alert button[type=submit]'); await fill(page); await save.click();
  await expect(dialog.locator('#alert-status')).toContainText('Nothing was saved.'); await expect(dialog.locator('#trip-carries')).toContainText('This is your free watched trip.');
  await expect(save).toBeEnabled(); await save.click(); await expect.poll(() => posts.length).toBe(2);
  expect(posts[0]).not.toHaveProperty('carries');
  expect(posts[1]).toMatchObject({carries: 'first'});
});

for (const lang of ['en', 'es'] as const) test(`the home page's button carries the trip through the sign-in to the form (${lang})`, async ({page, v2, pageErrors, isMobile}) => {
  const es = lang === 'es'; let signedIn = false, by: string | undefined = 'email';
  await page.route('**/api/session', r => r.fulfill({json: {signIn: '/#account', signedIn, user: signedIn ? {id: 'u1', display_name: 'Skipper'} : null, publicKey: null, ...(by ? {watch_by: by} : {})}}));
  await page.route('**/api/trips', r => r.fulfill(r.request().method() === 'POST' ? {status: 201, json: {id: 't-new'}} : {json: {trips: [], events: [], next_trip: {cover: 'first free trip', in_the_way: []}}}));
  await page.route('**/api/comfort', r => r.fulfill({json: {feedback: []}})); await page.route('**/api/catch-log**', r => r.fulfill({json: {entries: []}}));
  if (isMobile) await page.setViewportSize({width: 375, height: 812});
  await v2.open('landing', es ? {lang} : {});
  const card = page.locator('.landing-watch'), go = card.locator('button[type=submit]');
  await expect(go).toHaveText(es ? 'Avísame por correo si esto cambia' : 'Email me if this changes');
  await expect(card.locator('select[name=port] option')).toHaveText(['Morro Bay', 'Port San Luis · Avila Beach']);
  await expect(card.locator('select[name=how]')).toHaveValue('');
  await card.locator('select[name=port]').selectOption('port-san-luis'); await card.locator('input[name=date]').fill(inDays(5));
  await card.locator('select[name=start]').selectOption('5'); await card.locator('select[name=end]').selectOption('11'); await card.locator('select[name=how]').selectOption('boat');
  // The longest port's name is not cut off: the text, the padding and the arrow have room in the field.
  expect(await card.locator('select[name=port]').evaluate((el: HTMLSelectElement) => { const style = getComputedStyle(el), pen = document.createElement('canvas').getContext('2d')!; pen.font = style.font; return Math.max(...[...el.options].map(o => pen.measureText(o.text).width)) + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + 24 <= el.clientWidth; })).toBe(true);
  await fits(page, '.landing-watch'); await v2.a11y(`landing-watch-${lang}`, '.landing-watch');
  await picture(page, isMobile, `home-1-button-${lang}`, '.landing-watch button[type=submit]');
  await go.focus(); await page.keyboard.press('Enter');
  const out = page.locator('dialog[open]').filter({has: page.locator('#trip-alerts')});
  await expect(page).toHaveURL(/region=morro-bay/); await expect(out.locator('a[href$="#account"]').first()).toBeVisible();
  // Back from the sign-in, in a new page of the same browser.
  signedIn = true; await page.goto('/map?region=morro-bay' + (es ? '&lang=es' : '') + '#alerts');
  const form = page.locator('#save-alert');
  await expect(form.locator('input[value=boat]')).toBeChecked(); await expect(form.locator('select[name=launch_point]')).toHaveValue('port-san-luis-launch'); await expect(form.locator('select[name=point]')).toHaveValue('avila');
  await expect(form.locator('[name=date]')).toHaveValue(inDays(5)); await expect(form.locator('[name=start_hour]')).toHaveValue('5'); await expect(form.locator('[name=end_hour]')).toHaveValue('11'); await expect(form.locator('[name=wind_limit]')).toHaveValue('');
  await form.locator('[name=wind_limit]').fill('12'); await form.locator('button[type=submit]').click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('skippercast-watch-draft-v1'))).toBeNull();
  // Without the server's word there is no card.
  by = undefined; await v2.open('landing', {}); await expect(page.locator('#landing-app')).not.toBeEmpty(); await page.waitForTimeout(1500); await expect(page.locator('.landing-watch')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

for (const lang of ['en', 'es'] as const) test(`a port that is not covered yet takes an email, never a trip (${lang})`, async ({page, v2, pageErrors, isMobile}) => {
  const es = lang === 'es', asked: unknown[] = []; let mail = true, limits = true;
  await page.route('**/api/session', r => r.fulfill({json: {signIn: '/#account', signedIn: false, user: null, publicKey: null, ...(mail ? {email_link: true} : {}), ...(limits ? {watch_by: 'email'} : {})}}));
  await page.route('**/api/port-news', r => { asked.push(r.request().postDataJSON()); return r.fulfill(asked.length === 1 ? {status: 429, json: {error: 'made up'}} : {status: 202, json: {sent: true}}); });
  if (isMobile) await page.setViewportSize({width: 375, height: 812});
  const choose = async (name: string) => { await page.locator('.port-input input').first().fill(name); await page.locator('.port-input-option').first().click(); await expect(page.locator('.landing-step')).toBeVisible(); };
  await v2.open('landing', es ? {lang} : {}); await choose('Morro Bay'); await page.waitForTimeout(1500); await expect(page.locator('.landing-news')).toHaveCount(0);
  await page.locator('.landing-step-back').click(); await choose('San Diego');
  const form = page.locator('.landing-news'); await expect(form.locator('h2')).toHaveText(es ? 'Avísame cuando esto cubra San Diego' : 'Tell me when this covers San Diego');
  await fits(page, '.landing-news'); await v2.a11y(`landing-news-${lang}`, '.landing-news'); await picture(page, isMobile, `home-2-other-port-${lang}`, '.landing-news button');
  await form.locator('input').fill('pat@example.com'); await page.keyboard.press('Enter'); await expect(form.locator('[role=status]')).toContainText(es ? 'No funcionó' : "didn't work");
  await form.locator('input').focus(); await page.keyboard.press('Enter'); await expect(form.locator('[role=status]')).toContainText(es ? 'Revisa tu correo' : 'Check your mail');
  await picture(page, isMobile, `home-3-other-port-sent-${lang}`, '.landing-news [role=status]');
  expect(asked).toEqual(Array(2).fill({email: 'pat@example.com', port: 'san-diego', lang}));
  // Without a sender, and while the free limits don't count, the page is as it was.
  for ([mail, limits] of [[false, true], [true, false]] as const) { await v2.open('landing', {}); await choose('San Diego'); await page.waitForTimeout(1500); await expect(page.locator('.landing-news')).toHaveCount(0); await expect(page.locator('.landing-watch')).toHaveCount(limits ? 1 : 0); }
  expect(pageErrors).toEqual([]);
});

for (const lang of ['en', 'es'] as const) test(`the planner leads to the form with his trip in it where the form has something to say, and saves nothing itself (${lang})`, async ({page, v2, pageErrors, isMobile}) => {
  const es = lang === 'es', posts: Record<string, unknown>[] = [], date = inDays(3); let next: Record<string, unknown> | undefined = {cover: 'first free trip', in_the_way: []};
  const wp = (id: string, name: string, latitude: number, longitude: number) => ({id: 'user:' + id, name, category: 'reef', latitude, longitude});
  await page.addInitScript(draft => { try {
    localStorage.setItem('skippercast-profile-v1', 'boat'); localStorage.setItem('skippercast-cruise-v1', JSON.stringify({knots: 15}));
    localStorage.setItem('skippercast-limits-v1', JSON.stringify({boat: {wind: 11, gust: 16, seas: 4.5}})); localStorage.setItem('skippercast.export.v1.morro-bay', JSON.stringify(draft));
  } catch { /* storage blocked */ } }, {ids: ['user:11111111-1111-4111-8111-111111111111', 'user:22222222-2222-4222-8222-222222222222'], userWaypoints: [wp('11111111-1111-4111-8111-111111111111', 'North Reef', 35.43, -121.1), wp('22222222-2222-4222-8222-222222222222', 'Second Reef', 35.4, -121.05)], rankedPlan: null, name: 'Mine', date, avoidScope: 'map', layers: {waypoints: true, outlines: false, alignments: false, exclusions: false}});
  await page.route('**/api/session', r => r.fulfill({json: {signIn: '/#account', signedIn: true, user: {id: 'u1', display_name: 'Skipper'}, publicKey: null}}));
  await page.route('**/api/catch-log**', r => r.fulfill({json: {entries: []}, headers: {'X-SC-Catch-Log-Has-More': 'false'}})); await page.route('**/api/comfort', r => r.fulfill({json: {feedback: []}}));
  await page.route(/\/api\/trips(\?|$)/, r => {
    if (r.request().method() === 'GET') return r.fulfill({json: {trips: [], events: [], ...(next ? {next_trip: next} : {})}});
    const told = r.request().postDataJSON(); posts.push(told);
    return r.fulfill(!next || told.carries ? {status: 201, json: {id: 't-new'}} : {status: 409, json: {error: 'made up', carries: 'first'}});
  });
  if (isMobile) await page.setViewportSize({width: 375, height: 812});
  await page.goto(`/map?region=morro-bay&presentation=chart${es ? '&lang=es' : ''}#export`);
  const plan = page.locator('#planner-alert'), save = plan.locator('#planner-save-alert'), said = plan.locator('#planner-alert-status'), go = plan.locator('#planner-alert-form');
  await expect(plan.locator('#planner-alert-preview')).toContainText(es ? '2 paradas' : '2 stops'); await expect(go).toHaveCount(0);
  await save.focus(); await page.keyboard.press('Enter');
  await expect(said).toHaveText(es ? /^No se guardó nada: este sería tu viaje gratis con vigilancia completa\./ : /^Nothing was saved: this would be your free watched trip\./);
  await expect(go).toHaveText(es ? 'Abrir el formulario con este viaje' : 'Open the form with this trip'); expect(posts).toHaveLength(1); expect(posts[0]).not.toHaveProperty('carries');
  await v2.a11y(`planner-to-form-${lang}`, '#planner-alert'); await picture(page, isMobile, `planner-1-refused-${lang}`, '#planner-alert-form');
  await go.focus(); await page.keyboard.press('Enter');
  const form = page.locator('#save-alert'), carries = page.locator('#trip-carries');
  await expect(form.locator('input[value=boat]')).toBeChecked(); await expect(form.locator('[name=date]')).toHaveValue(date); await expect(form.locator('[name=start_hour]')).toHaveValue('7'); await expect(form.locator('[name=end_hour]')).toHaveValue('13');
  for (const [name, value] of [['wind_limit', '11'], ['gust_limit', '16'], ['sea_limit', '4.5']] as const) await expect(form.locator(`[name=${name}]`)).toHaveValue(value);
  await expect(form.locator('[name=point]')).toHaveValue(String(posts[0]!.point)); await expect(carries).toContainText(es ? 'Este es tu viaje gratis con vigilancia completa.' : 'This is your free watched trip.');
  await expect(page.locator('#trip-planned')).toHaveText(es ? /^Este es tu viaje del planificador\./ : /^This is your trip from the planner\./);
  await v2.a11y(`form-from-planner-${lang}`, '#trip-alerts'); await picture(page, isMobile, `planner-2-form-${lang}`, '#trip-planned');
  // Closed without a save, the planner is there with his stops, and the focus on its button.
  await page.keyboard.press('Escape'); await expect(form).toHaveCount(0); await expect(save).toBeFocused(); await expect(said).toHaveText(''); await expect(go).toHaveCount(0); await expect(plan.locator('#planner-alert-preview')).toContainText(es ? '2 paradas' : '2 stops');
  await page.keyboard.press('Enter'); await go.click();
  await form.locator('[name=launch_point]').selectOption('port-san-luis-launch'); await form.locator('[name=start_hour]').fill('6'); await form.locator('button[type=submit]').click();
  await expect.poll(() => posts.length).toBe(3); expect(posts[2]).toMatchObject({carries: 'first', travel_mode: 'boat', date, start_hour: 6, end_hour: 13, wind_limit: 11, gust_limit: 16, sea_limit: 4.5, launch_point: 'port-san-luis-launch'});
  const sent = posts[2]!.plan as {spots: unknown; legs: unknown; window: unknown}, was = posts[0]!.plan as typeof sent; expect([sent.spots, sent.legs]).toEqual([was.spots, was.legs]); expect(sent.window).toEqual({depart: '06:00', return_by: '13:00', hours: [6, 7, 8, 9, 10, 11, 12]});
  await expect(page.locator('#alert-status')).toContainText(es ? 'Viaje guardado' : 'Trip saved'); await expect(page.locator('#trip-planned')).toHaveCount(0);
  // Without the limits the planner saves it itself, as ever.
  next = undefined; await page.keyboard.press('Escape'); await save.click(); await expect.poll(() => posts.length).toBe(4); await expect(said).toHaveText(es ? /^Viaje guardado/ : /^Trip saved with this plan/); await expect(go).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(pageErrors).toEqual([]);
});
