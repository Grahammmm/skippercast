// K-09: sign-in by email link in the account panel, and the terms tick in the saved-trip sheet. /api/* is stubbed with made-up answers
// (the real Worker's are in tests/test_email_sign_in.mjs); the passkey is a virtual authenticator's, made here and thrown away.
import {generateKeyPairSync, randomBytes} from 'node:crypto';
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';

const AREA = {region: 'morro-bay'};
test.beforeEach(async ({page}) => {
  await page.addInitScript(() => {
    try { localStorage.setItem('skippercast-profile-v1', 'boat'); } catch { /* storage blocked */ }
    Object.defineProperty(PublicKeyCredential, 'isConditionalMediationAvailable', {value: async () => false});
  });
});

async function stub(page: Page, {signedIn = false, link = true, email = null as string | null, stopped = false} = {}) {
  const state = {signedIn, email, asked: 0, posts: [] as unknown[], status: 202};
  await page.route('**/api/session', r => r.fulfill({json: {signIn: '/#account', signedIn: state.signedIn, ...(state.signedIn ? {user: {display_name: 'Skipper'}, publicKey: null} : {}), ...(link ? {email_link: true} : {})}}));
  await page.route('**/api/email-link', r => {
    if (r.request().method() === 'GET') { state.asked++; return r.fulfill({json: {available: true, ...(state.signedIn ? {email: state.email, ...(stopped ? {stopped} : {})} : {})}}); }
    state.posts.push(r.request().postDataJSON());
    return r.fulfill({status: state.status, json: state.status === 202 ? {sent: true} : {error: 'made up'}});
  });
  await page.route('**/api/auth/passkeys', r => r.fulfill({json: {passkeys: [{id: 'p1', created_at: '2026-10-01T00:00:00Z', last_used_at: null}]}}));
  await page.route('**/api/auth/sessions', r => r.fulfill({json: {sessions: [{current: true, created_at: '2026-12-01T00:00:00Z', expires_at: 1900000000, device: 'Safari on iPhone'}]}}));
  await page.route('**/api/catch-log**', r => r.fulfill({json: {entries: []}, headers: {'X-SC-Catch-Log-Has-More': 'false'}}));
  await page.route('**/api/trips', r => r.fulfill({json: {trips: [], events: []}}));
  await page.route('**/api/spots', r => r.fulfill({json: {spots: []}}));
  return state;
}
const openPanel = (page: Page) => page.evaluate(() => { location.hash = '#account'; });

test('a new person asks for a link with the keyboard; a wrong address is said and nothing is sent', async ({page, pageErrors, v2}) => {
  const state = await stub(page);
  await v2.open('app', AREA);
  await openPanel(page);
  const card = page.locator('.account-card'), input = card.getByLabel('Email address'), note = card.locator('#account-email-status');
  await expect(input).toBeFocused();
  await v2.a11y('account-email', '.account-card');
  await page.keyboard.type('pat@');
  await page.keyboard.press('Enter');
  await expect(note).toHaveText('Check the email address and try again.');
  await expect(note).toHaveAttribute('role', 'status');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(input).toBeFocused();
  expect(state.posts).toEqual([]);
  await page.keyboard.type('example.com');
  await page.keyboard.press('Enter');
  await expect(note).toContainText('Check your email.');
  await expect(input).not.toHaveAttribute('aria-invalid', 'true');
  expect(state.posts).toEqual([{email: 'pat@example.com', lang: 'en'}]);
  state.status = 429;
  await page.keyboard.press('Enter');
  await expect(note).toHaveText('Too many requests. Wait 15 minutes and try again.');
  // The passkey ways are still there, and nothing scrolls sideways.
  await expect(card.locator('#account-create')).toBeEnabled();
  await expect(card.locator('#account-signin')).toBeEnabled();
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(pageErrors).toEqual([]);
});

test('where the site has no sender the panel is as it was and asks nothing', async ({page, v2}) => {
  const state = await stub(page, {link: false});
  await v2.open('app', AREA);
  await openPanel(page);
  await expect(page.locator('#account-name')).toBeFocused();
  await expect(page.locator('.account-card')).not.toContainText('Email');
  expect(state.asked).toBe(0);
});

test('after a passkey sign-in an account without an address is asked once; "Not now" goes on', async ({page, pageErrors, v2}) => {
  const state = await stub(page), id = randomBytes(16);
  const {privateKey} = generateKeyPairSync('ec', {namedCurve: 'P-256'}), cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const {authenticatorId} = await cdp.send('WebAuthn.addVirtualAuthenticator', {options: {protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true}});
  await cdp.send('WebAuthn.addCredential', {authenticatorId, credential: {credentialId: id.toString('base64'), isResidentCredential: true, rpId: 'localhost',
    privateKey: privateKey.export({type: 'pkcs8', format: 'der'}).toString('base64'), userHandle: randomBytes(16).toString('base64'), signCount: 0}});
  await page.route('**/api/auth/login/options', r => r.fulfill({json: {challenge: randomBytes(32).toString('base64url'), rpId: 'localhost', allowCredentials: [], userVerification: 'preferred', timeout: 60000}}));
  await page.route('**/api/auth/login/verify', r => { state.signedIn = true; return r.fulfill({json: {signedIn: true}}); });
  await v2.open('app', AREA);
  await openPanel(page);
  const card = page.locator('.account-card');
  await card.locator('#account-signin').click();
  await expect(card.locator('#account-title')).toHaveText('Add your email?');
  await expect(card.locator('#account-title')).toBeFocused();
  await v2.a11y('account-email-ask', '.account-card');
  await card.getByLabel('Email address').fill('pat@example.com');
  await page.keyboard.press('Enter');
  await expect(card.locator('#account-email-status')).toContainText('Check your email.');
  expect(state.posts).toEqual([{email: 'pat@example.com', lang: 'en', add: true}]);
  const loaded = page.waitForEvent('load');
  await card.getByRole('button', {name: 'Not now'}).click();
  await loaded;
  await expect(page.locator('.account-card')).toHaveCount(0);
  // With an address there is no question.
  state.signedIn = false; state.email = 'pat@example.com';
  await v2.open('app', AREA);
  await openPanel(page);
  const again = page.waitForEvent('load');
  await card.locator('#account-signin').click();
  await again;
  await expect(page.locator('.account-card')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('the signed-in panel in Spanish shows the address, and says what is kept after deletion', async ({page, pageErrors, v2}) => {
  await stub(page, {signedIn: true, email: 'pat@example.com'});
  await v2.open('app', {...AREA, lang: 'es'});
  await openPanel(page);
  const card = page.locator('.account-card');
  await expect(card).toContainText('Puedes iniciar sesión con pat@example.com.');
  await expect(card.locator('#account-email-send')).toHaveText('Enviarme un enlace a esta dirección');
  await card.locator('summary').click();
  await expect(card).toContainText('queda guardado cuatro años después del viaje');
  await v2.a11y('account-email-signed-in', '.account-card');
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(pageErrors).toEqual([]);
});

for (const [lang, words, not] of [['en', "Our emails don't reach pat@example.com.", 'You can sign in with'], ['es', 'Nuestros correos no llegan a pat@example.com.', 'Puedes iniciar sesión con']] as const) test(`an address that sends mail back is said in the panel, with the form for another one (${lang})`, async ({page, pageErrors, v2}) => {
  const state = await stub(page, {signedIn: true, email: 'pat@example.com', stopped: true});
  await v2.open('app', lang === 'es' ? {...AREA, lang} : AREA);
  await openPanel(page);
  const card = page.locator('.account-card');
  await expect(card).toContainText(words);
  await expect(card).not.toContainText(not);
  await v2.a11y('account-email-stopped', '.account-card');
  await card.locator('#account-email').fill('new@example.com');
  await page.keyboard.press('Enter');
  await expect(card.locator('#account-email-status')).toContainText(lang === 'es' ? 'Revisa tu correo.' : 'Check your email.');
  expect(state.posts).toEqual([{email: 'new@example.com', lang, add: true}]);
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(pageErrors).toEqual([]);
});

for (const [lang, label, kept, unclear, out, gone, many, done, line] of [
  ['en', 'Write to this address again', 'Enter another address below.', 'Wait a few minutes', 'signed out', 'no longer has this address', 'Wait 24 hours', 'Done. We\'ll write to pat@example.com again.', 'You can sign in with pat@example.com.'],
  ['es', 'Volver a escribir a esta dirección', 'Escribe otra dirección abajo.', 'Espera unos minutos', 'sesión se cerró', 'ya no tiene esta dirección', 'Espera 24 horas', 'Listo. Volveremos a escribir a pat@example.com.', 'Puedes iniciar sesión con pat@example.com.'],
] as const) test(`the owner of a stopped address turns our emails on again (${lang})`, async ({page, pageErrors, v2}) => {
  await stub(page, {signedIn: true, email: 'pat@example.com', stopped: true});
  const answers: [number, object][] = [[200, {result: 'kept'}], [200, {result: 'unclear'}], [503, {error: 'made up'}], [401, {error: 'made up'}], [404, {error: 'made up'}], [429, {error: 'made up'}], [200, {result: 'lifted'}]]; let asked = 0;
  await page.route('**/api/email-link/again', r => { const [status, json] = answers[asked++]!; return r.fulfill({status, json}); });
  await v2.open('app', lang === 'es' ? {...AREA, lang} : AREA);
  await openPanel(page);
  const card = page.locator('.account-card'), button = card.getByRole('button', {name: label}), note = card.locator('#account-email-again-status');
  await button.focus();
  for (const words of [kept, unclear, unclear, out, gone, many]) { await page.keyboard.press('Enter'); await expect(note).toContainText(words); await expect(button).toBeFocused(); }
  await v2.a11y('account-email-again', '.account-card');
  await page.keyboard.press('Enter');
  await expect(note).toContainText(done);
  await expect(note).toBeFocused();
  await expect(card.locator('#account-email-again')).toBeHidden();
  await expect(card.locator('#account-email-line')).toContainText(line);
  expect(asked).toBe(7);
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(pageErrors).toEqual([]);
});

test('the saved-trip sheet asks for the terms before it saves a trip, and only once', async ({page, pageErrors, v2, isMobile}) => {
  await stub(page, {signedIn: true});
  let ticked = false; const saved: unknown[] = [], ticks: unknown[] = [];
  await page.route('**/api/trips', r => {
    if (r.request().method() === 'POST') { saved.push(1); return r.fulfill({status: 201, json: {id: 't1'}}); }
    return r.fulfill({json: {trips: [], events: [], ...(ticked ? {} : {terms_needed: 'stand-in-1'})}});
  });
  await page.route('**/api/terms', r => { ticks.push(r.request().postDataJSON()); ticked = true; return r.fulfill({status: 201, json: {accepted: true}}); });
  await v2.open('app', AREA);
  if (isMobile) { await page.locator('.ui-sheet-handle').focus(); await page.keyboard.press('End'); await page.locator('.app-account-trigger').scrollIntoViewIfNeeded(); }
  await page.locator('.app-account-trigger').click();
  await page.getByRole('button', {name: 'Saved-trip alerts'}).click();
  const dialog = page.getByRole('dialog', {name: 'Trip alerts'}), box = dialog.getByRole('checkbox');
  await expect(dialog.getByRole('heading', {name: 'Accept the terms first'})).toBeVisible();
  await v2.a11y('trip-terms', '.app-terms');
  await dialog.getByRole('button', {name: 'Save this fishing window'}).click();
  await expect(dialog.locator('#alert-status')).toContainText('Tick the box under');
  await expect(box).toBeFocused();
  expect(saved).toEqual([]);
  await page.keyboard.press('Enter');
  await expect(dialog.locator('#accept-terms [role=status]')).toHaveText('Tick the box first.');
  expect(ticks).toEqual([]);
  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');
  await expect(dialog.locator('#accept-terms')).toHaveCount(0);
  expect(ticks).toEqual([{version: 'stand-in-1', lang: 'en'}]);
  await expect(dialog.locator('#alert-status')).toHaveText('Thank you. You can save trips now.');
  await expect(dialog.locator('#save-alert input').first()).toBeFocused();
  // The form asks how he goes, and what each way needs (e2e/trip-form-seen.spec.ts).
  await dialog.getByRole('radio', {name: 'From shore'}).check();
  await dialog.locator('select[name=point]').selectOption('avila');
  await dialog.getByRole('button', {name: 'Save this fishing window'}).click();
  await expect.poll(() => saved.length).toBe(1);
  expect(pageErrors).toEqual([]);
});
