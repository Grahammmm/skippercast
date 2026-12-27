// K-19: the box of the Thursday weekend letter in the account panel, and the page behind the letter's unsubscribe link. /api/* is stubbed with made-up
// answers (the real Worker's are in tests/test_weekend_email.mjs); the unsubscribe page is the email module's own, with our words.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {unsubscribePage} from '../server/shared/email/unsubscribe.ts';
import {mark} from '../server/shared/email/postmark.ts';
import type {Mailer} from '../server/shared/email/postmark.ts';
import {WEEKEND_COPY, WEEKEND_VERSION} from '../web/weekend-copy.ts';

const AREA = {region: 'morro-bay'}, PORTS = [{id: 'morro-bay', name: 'Morro Bay'}, {id: 'port-san-luis', name: 'Port San Luis · Avila Beach'}];
async function stub(page: Page, weekend: unknown, email: string | null = 'pat@example.com') {
  const state = {posts: [] as unknown[], status: 200};
  await page.route('**/api/session', r => r.fulfill({json: {signIn: '/#account', signedIn: true, user: {display_name: 'Skipper'}, publicKey: null, email_link: true}}));
  await page.route('**/api/email-link', r => r.fulfill({json: {available: true, email, ...(weekend ? {weekend} : {})}}));
  await page.route('**/api/weekend-email', r => { state.posts.push(r.request().postDataJSON()); return r.fulfill({status: state.status, json: {}}); });
  await page.route('**/api/auth/passkeys', r => r.fulfill({json: {passkeys: [{id: 'p1', created_at: '2026-10-01T00:00:00Z', last_used_at: null}]}}));
  await page.route('**/api/auth/sessions', r => r.fulfill({json: {sessions: [{current: true, created_at: '2026-12-01T00:00:00Z', expires_at: 1900000000, device: 'Safari on iPhone'}]}}));
  await page.route('**/api/catch-log**', r => r.fulfill({json: {entries: []}, headers: {'X-SC-Catch-Log-Has-More': 'false'}}));
  await page.route('**/api/trips', r => r.fulfill({json: {trips: [], events: []}}));
  await page.route('**/api/spots', r => r.fulfill({json: {spots: []}}));
  return state;
}
const openPanel = (page: Page) => page.evaluate(() => { location.hash = '#account'; });

for (const lang of ['en', 'es'] as const) test(`the box is unticked, and is ticked, saved and unticked with the keyboard (${lang})`, async ({page, pageErrors, v2}) => {
  const state = await stub(page, {on: false, port: null, version: WEEKEND_VERSION, ports: PORTS}), copy = WEEKEND_COPY[lang].panel;
  await v2.open('app', lang === 'es' ? {...AREA, lang} : AREA);
  await openPanel(page);
  const card = page.locator('.account-card'), box = card.getByRole('checkbox', {name: copy.box}), port = card.getByLabel(copy.port, {exact: true}), note = card.locator('#account-weekend-status');
  await expect(box).not.toBeChecked();
  await expect(card).toContainText(copy.note);
  await v2.a11y('account-weekend', '.account-card');
  await box.focus();
  await page.keyboard.press('Space');
  await expect(box).toBeChecked();
  await page.keyboard.press('Enter');
  await expect(note).toHaveText(copy.pick);
  await expect(port).toBeFocused();
  await expect(port).toHaveAttribute('aria-invalid', 'true');
  expect(state.posts).toEqual([]);
  await port.selectOption('morro-bay');
  await page.keyboard.press('Tab');
  await expect(card.getByRole('button', {name: copy.save, exact: true})).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(note).toHaveText(copy.on('Morro Bay'));
  await box.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');
  await expect(note).toHaveText(copy.off);
  expect(state.posts).toEqual([{on: true, port: 'morro-bay', version: WEEKEND_VERSION, lang}, {on: false}]);
  state.status = 500;
  await page.keyboard.press('Enter');
  await expect(note).toHaveText(copy.failed);
  const size = await box.boundingBox();
  expect(size!.width).toBeLessThan(40);
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(pageErrors).toEqual([]);
});

test('a tick from before shows; an address taken off by the link says so; and without the letter or an address there is no box', async ({page, pageErrors, v2}) => {
  await stub(page, {on: true, port: 'port-san-luis', version: WEEKEND_VERSION, ports: PORTS});
  await v2.open('app', AREA);
  await openPanel(page);
  await expect(page.locator('#account-weekend')).toBeChecked();
  await expect(page.locator('#account-weekend-port')).toHaveValue('port-san-luis');
  for (const [weekend, email] of [[{unsubscribed: true}, 'pat@example.com'], [null, 'pat@example.com'], [null, null]] as const) {
    await page.unrouteAll();
    await stub(page, weekend, email);
    await v2.open('app', AREA);
    await openPanel(page);
    await expect(page.locator('#account-email')).toBeVisible();
    await expect(page.locator('#account-weekend')).toHaveCount(0);
    await expect(page.locator('.account-card').getByText(WEEKEND_COPY.en.panel.unsubscribed)).toHaveCount(weekend ? 1 : 0);
  }
  expect(pageErrors).toEqual([]);
});

for (const lang of ['en', 'es'] as const) test(`the page behind the link: nothing happens until its button is pressed (${lang})`, async ({page, v2}) => {
  const words = WEEKEND_COPY[lang].leave, who = 'a'.repeat(64), linkKey = 'made-up-link-key', stored: string[] = [];
  const mail = {linkKey, db: {prepare: () => ({bind: (...values: string[]) => ({run: async () => { stored.push(values[0]!); }})})}, bulk: {words, removals: {bucket: {put: async () => ({})}, where: 'skippercast'}, notNoted: async () => {}}} as unknown as Mailer;
  await page.route('**/email/unsubscribe/**', async route => {
    const request = route.request(), answer = await unsubscribePage(mail, request.url().split('/').at(-1)!, new Request(request.url(), {method: request.method()}), Date.now());
    await route.fulfill({status: answer.status, contentType: 'text/html; charset=utf-8', body: (await answer.text()).replace('<html lang="en">', `<html lang="${lang}">`)});
  });
  await page.goto(`/email/unsubscribe/${lang}/${who}.${await mark(linkKey, 'unsubscribe', who)}`);
  await expect(page.getByRole('heading', {name: words.heading})).toBeVisible();
  await v2.a11y('weekend-unsubscribe');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(stored).toEqual([]);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', {name: words.button})).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText(words.done)).toBeVisible();
  expect(stored).toEqual([who]);
});
