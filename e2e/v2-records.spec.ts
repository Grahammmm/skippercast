// K-10: what a person reads before a trip or the account is deleted. /api/* is stubbed with made-up answers; the real Worker's are in
// tests/test_records.mjs. The admin's holds are in admin.spec.ts.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';

const AREA = {region: 'morro-bay'}, soon = (days: number) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const WORDS = {
  en: {open: 'Saved-trip alerts', dialog: 'Trip alerts', del: 'Delete', cancel: 'Cancel', ask: 'Delete this trip from your list?', stays: 'stays for four years after the trip',
    privacy: 'Privacy & account data', account: 'Delete my account and records', yes: 'Yes, delete my account', kept: 'Two records stay, under a random number and without your name or address.', any: 'After an accident we may keep these, and our record of any trip, for longer.'},
  es: {open: 'Alertas de viajes guardados', dialog: 'Alertas de viaje', del: 'Eliminar', cancel: 'Cancelar', ask: '¿Eliminar este viaje de tu lista?', stays: 'queda guardado cuatro años después del viaje',
    privacy: 'Privacidad y datos de la cuenta', account: 'Eliminar mi cuenta y mis registros', yes: 'Sí, eliminar mi cuenta', kept: 'Quedan dos registros, con un número al azar y sin tu nombre ni tu dirección.', any: 'Después de un accidente podemos guardar estos registros, y el de cualquier viaje, más tiempo.'},
};
async function open(page: Page, v2: {open: (name: 'app', options: Record<string, string>) => Promise<unknown>}, lang: 'en' | 'es', isMobile: boolean) {
  const trip = {region: 'morro-bay', point: 'central', species: 'reef', start_hour: 6, end_hour: 13, wind_limit: 12, gust_limit: 18, sea_limit: 6, enabled: 1, targets: ['reef'], plan: null};
  let trips = [{...trip, id: 'checked', date: soon(1), record_stays: true}, {...trip, id: 'early', date: soon(9), record_stays: false}, {...trip, id: 'stale', date: soon(3), record_stays: false}];
  const deleted: string[] = [];
  await page.addInitScript(() => { try { localStorage.setItem('skippercast-profile-v1', 'boat'); } catch { /* storage blocked */ } });
  await page.route('**/api/session', r => r.fulfill({json: {signIn: '/#account', signedIn: true, user: {display_name: 'Skipper'}, publicKey: null}}));
  await page.route('**/api/catch-log**', r => r.fulfill({json: {entries: []}, headers: {'X-SC-Catch-Log-Has-More': 'false'}}));
  await page.route('**/api/comfort', r => r.fulfill({json: {feedback: []}}));
  await page.route('**/api/trips', r => {
    if (r.request().method() === 'DELETE') { const {id, confirmed} = r.request().postDataJSON() as {id: string; confirmed: boolean}; if (id !== 'early' && confirmed !== true) return r.fulfill({status: 409, json: {error: 'A record of this stays.', record_stays: true}}); deleted.push(id); trips = trips.filter(t => t.id !== id); return r.fulfill({json: {deleted: true}}); }
    return r.fulfill({json: {trips, events: [], records_stay: true}});
  });
  await page.route('**/api/privacy', r => r.fulfill({json: {deleted: true, signedIn: false}}));
  await v2.open('app', {...AREA, lang});
  if (isMobile) { await page.locator('.ui-sheet-handle').focus(); await page.keyboard.press('End'); await page.locator('.app-account-trigger').scrollIntoViewIfNeeded(); }
  await page.locator('.app-account-trigger').click();
  await page.getByRole('button', {name: WORDS[lang].open}).click();
  return {deleted, dialog: page.locator('#trip-alerts')};
}

for (const lang of ['en', 'es'] as const) test(`before a checked trip or the account is deleted the sheet says what stays (${lang})`, async ({page, pageErrors, v2, isMobile}) => {
  const w = WORDS[lang], {deleted, dialog} = await open(page, v2, lang, isMobile), checked = dialog.locator('[data-delete-trip="checked"]'), box = dialog.getByRole('alertdialog');
  await checked.focus(); await page.keyboard.press('Enter');
  await expect(box).toContainText(w.ask); await expect(box).toContainText(w.stays);
  await expect(box.getByRole('button', {name: w.cancel})).toBeFocused();
  await v2.a11y(`trip-delete-${lang}`, '.account-confirm');
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(box).toHaveCount(0); await expect(checked).toBeFocused(); expect(deleted).toEqual([]);
  await page.keyboard.press('Enter');
  await box.getByRole('button', {name: w.del, exact: true}).click();
  await expect(checked).toHaveCount(0); expect(deleted).toEqual(['checked']);
  // Nothing of a trip that was never checked stays, so nothing is asked.
  await dialog.locator('[data-delete-trip="early"]').click();
  await expect(dialog.locator('[data-delete-trip]')).toHaveCount(1); expect(deleted).toEqual(['checked', 'early']);
  // Checked since the list was read: the server says no, and the app asks the same question.
  const stale = dialog.locator('[data-delete-trip="stale"]'); await stale.focus(); await page.keyboard.press('Enter');
  await expect(box).toContainText(w.stays); await expect(box.getByRole('button', {name: w.cancel})).toBeFocused(); await expect(dialog.locator('#alert-status')).toBeEmpty();
  await page.keyboard.press('Escape'); await expect(box).toHaveCount(0); await expect(stale).toBeFocused(); expect(deleted).toHaveLength(2);
  await page.keyboard.press('Enter'); await box.getByRole('button', {name: w.del, exact: true}).click();
  await expect(dialog.locator('[data-delete-trip]')).toHaveCount(0); expect(deleted).toEqual(['checked', 'early', 'stale']);

  await dialog.getByText(w.privacy).click();
  await dialog.getByRole('button', {name: w.account}).click();
  await expect(box).toContainText(w.kept); await expect(box).toContainText(w.stays); await expect(box).toContainText(w.any);
  await v2.a11y(`account-delete-${lang}`, '.account-confirm');
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const [sent] = await Promise.all([page.waitForRequest(r => r.url().endsWith('/api/privacy') && r.method() === 'DELETE'), box.getByRole('button', {name: w.yes}).click()]);
  expect(sent.postDataJSON()).toEqual({confirmed: true});
  expect(pageErrors).toEqual([]);
});
