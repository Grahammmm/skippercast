// K-12: whoever deletes his account while his plan covers it reads until when he is covered, that this ends it, and what money comes back, before anything is deleted. Both places
// of the app that delete an account. /api/* is stubbed; what the real Worker answers is in tests/test_plan_close.mjs. K12_PICTURES=<folder> keeps a picture of each.
import AxeBuilder from '@axe-core/playwright';
import {test, expect} from './fixtures.ts';

const CLOSING = {en: "You're covered through May 31, 2028. Closing your account ends that at once: we stop checking your trips against your limits. We send your $77.00 back to your card. It can take 5 to 10 days.",
  es: 'Estás cubierto hasta el 31 de mayo de 2028, incluido. Si cierras tu cuenta, eso termina enseguida: dejamos de comparar tus viajes con tus límites. Te devolvemos tus $77.00 a tu tarjeta. Puede tardar de 5 a 10 días.', yes: 'a'.repeat(24)};
for (const lang of ['en', 'es'] as const) for (const place of ['alerts', 'account'] as const) test(`closing a covered account says first what ends and what comes back (${place}, ${lang})`, async ({page, v2, isMobile}) => {
  const sent: unknown[] = [];
  await page.route('**/api/session', r => r.fulfill({json: {signIn: '/#account', signedIn: true, user: {id: 'u1', display_name: 'Skipper'}, publicKey: null}}));
  await page.route('**/api/catch-log**', r => r.fulfill({json: {entries: []}, headers: {'X-SC-Catch-Log-Has-More': 'false'}}));
  await page.route('**/api/comfort', r => r.fulfill({json: {feedback: []}}));
  await page.route(/\/api\/trips(\?|$)/, r => r.fulfill({json: {trips: [], events: []}}));
  await page.route('**/api/spots', r => r.fulfill({json: {spots: []}}));
  await page.route('**/api/auth/passkeys', r => r.fulfill({json: {user: {id: 'u1', display_name: 'Skipper'}, passkeys: []}}));
  await page.route('**/api/auth/sessions', r => r.fulfill({json: {sessions: []}}));
  await page.route('**/api/privacy', r => {
    const told = r.request().postDataJSON() as {confirmed?: boolean; closing?: string} | null;
    expect(told?.confirmed).toBe(true); sent.push(told?.closing ?? null);
    return r.fulfill(told?.closing === CLOSING.yes ? {status: 503, json: {error: 'made up: kept'}} : {status: 409, json: {error: CLOSING.en, closing: CLOSING}});
  });
  if (isMobile) await page.setViewportSize({width: 375, height: 812});
  await v2.open('app', {region: 'morro-bay', ...(lang === 'es' ? {lang} : {})});
  if (isMobile) { await page.locator('.ui-sheet-handle').focus(); await page.keyboard.press('End'); await page.locator('.app-account-trigger').scrollIntoViewIfNeeded(); }
  await page.locator('.app-account-trigger').click();
  if (place === 'alerts') {
    await page.getByRole('button', {name: lang === 'es' ? /Avisos|Alertas/ : 'Saved-trip alerts'}).click();
    await page.getByText(lang === 'es' ? 'Privacidad y datos de la cuenta' : 'Privacy & account data', {exact: true}).click();
    await page.locator('[data-delete-account]').click();
  } else {
    await page.evaluate(() => { location.hash = '#account'; });
    await page.locator('.account-card summary').click(); await page.locator('#account-delete').click();
  }
  const box = page.locator('.account-confirm'), yes = box.locator('.account-destructive');
  await expect(box).not.toContainText('2028');
  // The box gives the focus to its first button, which keeps the account, just after it opens.
  await expect(box.getByRole('button').first()).toBeFocused(); await yes.focus(); await page.keyboard.press('Enter');
  await expect(box).toContainText(CLOSING[lang]); await expect(box).toHaveRole('alertdialog'); await expect(box.getByRole('button').first()).toBeFocused();
  expect(sent).toEqual([null]);
  expect(await box.evaluate(el => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth)).toBe(true);
  expect((await new AxeBuilder({page}).include('.account-confirm').analyze()).violations.map(v => v.id)).toEqual([]);
  if (process.env.K12_PICTURES && isMobile) { await box.scrollIntoViewIfNeeded(); await page.screenshot({path: `${process.env.K12_PICTURES}/close-${place}-${lang}.png`}); }
  // Keeping it sends nothing; starting again asks again.
  await page.keyboard.press('Enter'); await expect(box).toHaveCount(0); expect(sent).toEqual([null]);
  await page.locator(place === 'alerts' ? '[data-delete-account]' : '#account-delete').click(); await yes.click(); await expect(box).toContainText('2028'); await yes.click();
  await expect.poll(() => sent).toEqual([null, null, CLOSING.yes]);
});
