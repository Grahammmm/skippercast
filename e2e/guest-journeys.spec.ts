// AGE-5688 (Duet task Grahammmm/duet-hermes#306): the AAA journeys of the guest edition, at phone (390 px) and desktop
// (1440 px) width, so that parallel fixes cannot silently break each other. Each test walks one journey end to end on the
// built edition with a synthetic saved forecast and no network (e2e/guest-edition.ts):
//   1. first visit: the place picker, its modes and ports, and no sideways scroll;
//   2. plan a shore trip: Shore → Morro Bay opens the shore day (breakers, shore conditions, shore rules), and without a
//      land alert check it says so and shows no score;
//   3. plan a boat trip: the boat-day planner routes the first leg around mapped boundaries, and with no weather routing
//      the share is blocked ("Comparison only. No schedule or sharing.");
//   4. plan a charter: Charter → Morro Bay says ask the landing, and its card leads to the port's charter contacts and back;
//      an earlier boat link leaves no party or boat in the address of a charter page; Share there hands on the guide
//      alone, and a departure still to come is shared from Trip;
//   5. open a shared link: a boat plan opens as it was sent, shows a Gale Warning issued since, and asks to recheck once
//      its departure has passed; a withheld boat profile, served as a private draft, keeps the party and rental gear;
//   6. Spanish first screen (?lang=es);
//   7. no boat is named and every earlier boat address is gone, until its owner approves in writing;
//   8. the share picture carries the day's warnings, including a land-zone High Surf Warning at a harbor without a bar.
// Assertions name what a person sees (roles and visible words), not layout, so restyling does not break them.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, serveBoatRouting, serveDraftBoats, serveGuest, sharedGuestURL, sideScroll, withheldBoats} from './guest-edition.ts';
import type {GuestBulletins} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};
const DAY = '2026-12-18';

async function recordPicture(page: Page) {
  // The accessible name is written separately; capture what the canvas actually draws too.
  await page.addInitScript(() => {
    const drawn = new WeakMap<HTMLCanvasElement, string[]>(), draw = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      drawn.set(this.canvas, [...drawn.get(this.canvas) ?? [], args[0]]);
      return draw.apply(this, args);
    };
    Object.assign(window, {drawnOn: (canvas: HTMLCanvasElement) => (drawn.get(canvas) ?? []).join(' ')});
  });
}

test.describe('guest AAA journeys', () => {
  let scope = '';

  test.beforeEach(async ({page}, info) => {
    const size = SIZES[info.project.name];
    test.skip(!size, 'Phone and desktop widths only');
    await page.setViewportSize(size);
    scope = await serveGuest(page);
  });

  test('first visit: choose how and where to fish', async ({page}) => {
    await page.goto(scope);
    await expect(page.getByRole('heading', {level: 1, name: 'Plan a fishing trip'})).toBeVisible();
    await expect(page.getByRole('searchbox', {name: 'Beach, pier, island, town or port'})).toBeVisible();
    const modes = page.getByRole('group', {name: 'Fishing from'});
    for (const mode of ['Shore', 'Spearfishing', 'Boat', 'Charter']) await expect(modes.getByRole('button', {name: mode, exact: true})).toBeVisible();
    await expect(modes.getByRole('button', {name: 'Boat', exact: true})).toHaveAttribute('aria-pressed', 'true');
    for (const port of ['Santa Cruz', 'Monterey', 'Morro Bay', 'Port San Luis']) await expect(page.getByRole('button', {name: port, exact: true})).toBeVisible();
    await expect(page.getByRole('link', {name: 'Terms'})).toBeVisible();
    expect(await sideScroll(page)).toBe(false);
  });

  test('a shore trip without a land alert check says so and shows no score', async ({page}) => {
    await page.goto(scope + `?place=morro-bay#seeDay:trip:Shore:${DAY}:7:surfperch`);
    await expect(page.getByRole('heading', {level: 1, name: 'Check the coast'})).toBeVisible();
    await expect(page.getByRole('main')).toContainText('Coastal flood and surf alerts were not checked. See weather.gov before going to the shore.');
    await expect(page.getByRole('main')).not.toContainText(/Shore comfort\s*\d/);
    expect(await sideScroll(page)).toBe(false);
  });

  test('a town boat card shows only a current saved forecast time', async ({page}, info) => {
    const es = info.project.name === 'laptop';
    const now = new Date(GUEST_START * 1000);
    await page.clock.setFixedTime(now);
    const day = new Intl.DateTimeFormat('sv-SE', {timeZone: 'America/Los_Angeles', dateStyle: 'short'}).format(now);
    const saved = GUEST_START - 9 * 60;
    const region = 'santa-cruz-monterey-bay';
    const url = scope + `?view=places&lang=${es ? 'es' : 'en'}#coast:g1659184:Boat:${day}:10`;
    let state: 'fresh' | 'stale' | 'missing' = 'fresh';
    await page.route('**' + scope + `data/${region}.json*`, route => {
      if (state === 'missing') return route.fulfill({status: 503});
      const time = state === 'stale' ? saved - 48 * 3600 : saved;
      const point = {seaAt: time, windAt: time, hours: Array.from({length: 12}, (_, i) =>
        [GUEST_START + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
      return route.fulfill({json: {id: region, saved: time,
        points: {'santa-cruz-outer': point}, zones: [], shore: [], buoys: [], tides: {}}});
    });
    await page.goto(url);
    await expect(page.getByRole('heading', {level: 1, name: 'Moss Landing'})).toBeVisible();
    const card = page.locator('[data-forecast]'), stamp = card.locator('[data-forecast-saved]');
    await expect(stamp).toBeVisible();
    await expect(stamp).toHaveText(es ? 'Pronóstico · 18 dic 06:51 PT' : 'Forecast · Dec 18 6:51 am PT');
    expect(await sideScroll(page)).toBe(false);

    state = 'stale';
    await page.reload();
    await expect(card).toContainText(es ? 'Se necesita un pronóstico actualizado.' : 'A fresh forecast is needed.');
    await expect(stamp).toHaveCount(0);

    state = 'missing';
    await page.reload();
    await expect(card).toContainText(es ? 'Pronóstico no disponible.' : 'Forecast unavailable.');
    await expect(stamp).toHaveCount(0);
  });

  test('plan a shore trip', async ({page}) => {
    scope = await serveGuest(page, {warning: null});
    await page.goto(scope);
    await page.getByRole('group', {name: 'Fishing from'}).getByRole('button', {name: 'Shore', exact: true}).click();
    await page.getByRole('button', {name: 'Morro Bay', exact: true}).click();
    await expect(page).toHaveURL(new RegExp(`place=morro-bay.*#seeDay:trip:Shore:${DAY}:`));
    await expect(page.getByRole('heading', {level: 1, name: 'Check the breakers'})).toBeVisible();
    await expect(page.getByRole('heading', {name: 'Shore conditions'})).toBeVisible();
    await expect(page.getByRole('group', {name: 'Departure date'}).getByRole('button', {pressed: true})).toHaveCount(1);
    await expect(page.getByText(/^Dec 18 · Shore · /)).toBeVisible();
    await expect(page.getByRole('navigation', {name: 'Main'}).getByRole('button', {name: 'Trip'})).toBeVisible();
    expect(await sideScroll(page)).toBe(false);
  });

  test('plan a boat trip: a routed leg, and no share while weather routing is unavailable', async ({page}) => {
    await page.goto(scope + '?place=morro-bay');
    await page.getByRole('button', {name: /^Plan a boat day/}).click();
    const plan = page.getByRole('dialog', {name: 'Plan a boat day'});
    await expect(plan).toBeVisible();
    await expect(plan.getByRole('combobox', {name: 'Launch'})).toHaveValue(/.+/);
    await expect(plan.getByRole('combobox', {name: 'Back by'})).toBeVisible();
    await expect(plan.getByText('Planning estimate · Not for navigation')).toBeVisible();
    // The first leg is routed clear of the mapped boundaries, and the planner says by how much.
    await expect(plan.getByText(/Offshore start to A adds \d+(\.\d)? nm to keep clear of mapped boundaries\./)).toBeVisible();
    await expect(plan.getByText('No harbor or bar route.', {exact: false})).toBeVisible();
    // The synthetic forecast has no weather-routing feed: the plan is a comparison only and sharing is withheld.
    await expect(plan.getByText('Comparison only. No schedule or sharing.')).toBeVisible();
    await plan.getByRole('button', {name: /^Show .+ on map$/}).click();
    await expect(page.getByRole('main')).toContainText('Not for navigation');
    await page.getByRole('button', {name: 'Share or save map'}).click();
    const blocked = page.getByRole('dialog', {name: 'Comparison only'});
    await expect(blocked).toBeVisible();
    await expect(blocked).toContainText('No schedule or sharing.');
    await expect(blocked).toContainText('Weather routing unavailable');
    await expect(blocked.getByRole('button', {name: /Copy link|^Share /})).toHaveCount(0);
    await expect(blocked.getByRole('button', {name: 'Choose a new departure'})).toBeVisible();
  });

  test('a new plan from Spot A keeps the comparison window and then an explicit return', async ({page}, info) => {
    const es = info.project.name === 'laptop';
    const day = new Intl.DateTimeFormat('sv-SE', {timeZone: 'America/Los_Angeles', dateStyle: 'short'}).format(GUEST_START * 1000);
    scope = await serveGuest(page, {warning: null});
    await page.goto(scope + `?place=morro-bay&lang=${es ? 'es' : 'en'}&view=map&layer=species#seeDay:map:Boat:${day}:13:halibut`);
    const dialog = page.getByRole('dialog');
    const spot = page.locator('#spots [data-do="pin:A"]').first();
    const open = async () => {
      await spot.click();
      await expect(dialog).toContainText(es ? '13:00 – 16:00 PT' : '1 pm – 4 pm PT');
      await dialog.getByRole('button', {name: es ? /^Planea un día en lancha/ : /^Plan a boat day/}).click();
    };
    const back = dialog.getByRole('combobox', {name: es ? 'Límite de regreso' : 'Back by'});
    const period = dialog.locator('[data-day-period]');
    const decision = dialog.locator('[data-day-output] .score-cap').first();
    const daylight = es ? 'Parte de este horario queda fuera de las horas de luz.' : 'Part of this window is outside daylight.';
    await open();
    await expect(back).toHaveValue('16');
    await expect(period).toHaveText(es ? '13:00–16:00' : '1 pm–4 pm');
    await expect(decision).toContainText(es ? 'Solo para comparar. Sin horario ni opción de compartir.' : 'Comparison only. No schedule or sharing.');
    await expect(decision).toContainText(es ? 'No hay datos para ajustar la ruta al tiempo a esta hora.' : 'Weather routing unavailable for this hour.');
    await expect(decision).not.toContainText(daylight);
    await expect(dialog.locator('[data-share-route]')).toHaveCount(0);
    const initial = await decision.innerText();
    await back.selectOption('18');
    await expect(decision).toContainText(daylight);
    await back.selectOption('16');
    await expect(decision).toHaveText(initial);
    await back.selectOption('18');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await open();
    await expect(back).toHaveValue('18');
    await expect(decision).toContainText(daylight);
    await expect(dialog.locator('[data-share-route]')).toHaveCount(0);
  });

  test('a Spot A plan still warns about a gale starting exactly at return', async ({page}) => {
    const day = new Intl.DateTimeFormat('sv-SE', {timeZone: 'America/Los_Angeles', dateStyle: 'short'}).format(GUEST_START * 1000);
    const saved = GUEST_START - 3600, returnAt = GUEST_START + 9 * 3600;
    const point = {seaAt:saved, windAt:saved, hours:Array.from({length:12}, (_, i) => [GUEST_START + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
    await page.route('**' + scope + 'data/morro-bay.json*', route => route.fulfill({json:{id:'morro-bay', saved,
      points:{central:point, north:point, south:point}, buoys:[], tides:{}, zones:['PZZ645','PZZ670'].map(zone => ({zone, checked:saved,
        events:[{name:'Gale Warning', from:returnAt, until:returnAt + 7200, expires:returnAt + 7200}]}))}}));
    await page.goto(scope + `?place=morro-bay&lang=en&view=map&layer=species#seeDay:map:Boat:${day}:13:halibut`);
    await page.locator('#spots [data-do="pin:A"]').first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', {name: /^Plan a boat day/}).click();
    await expect(dialog.getByRole('combobox', {name: 'Back by'})).toHaveValue('16');
    await expect(dialog.locator('[data-day-output] .score-cap').first()).toContainText('Gale Warning from 4:00 pm');
    await expect(dialog.locator('[data-share-route]')).toHaveCount(0);
  });

  test('plan a charter: ask the landing, then find local charters and come back to the same day', async ({page}) => {
    await page.goto(scope);
    await page.getByRole('group', {name: 'Fishing from'}).getByRole('button', {name: 'Charter', exact: true}).click();
    await page.getByRole('button', {name: 'Morro Bay', exact: true}).click();
    await expect(page).toHaveURL(new RegExp(`#seeDay:trip:Charter:${DAY}:`));
    await expect(page.getByRole('heading', {level: 1, name: 'Ask the landing'})).toBeVisible();
    await expect(page.getByRole('heading', {name: 'Before you board'})).toBeVisible();
    await page.getByRole('button', {name: /^Find local charters/}).click();
    await expect(page).toHaveURL(/view=port.*#seeDay:port:Charter:/);
    const port = page.url();
    await page.getByRole('link', {name: 'Find local charters'}).click();
    await expect(page).toHaveURL(new RegExp(`boats/near-morro-bay#from=morro-bay:Charter:${DAY}:`));
    await expect(page.getByRole('heading', {level: 1, name: 'Morro Bay charters'})).toBeVisible();
    await expect(page.getByRole('link', {name: /^Morro Bay Landing/})).toHaveAttribute('href', 'https://morrobaylanding.com/');
    await expect(page.getByRole('button', {name: 'Share'})).toBeVisible();
    expect(await sideScroll(page)).toBe(false);
    // Another port keeps the day and hour of the outing.
    await page.getByRole('link', {name: 'See charters in other ports'}).click();
    await expect(page.getByRole('heading', {level: 1, name: 'Charters by port'})).toBeVisible();
    await expect(page.locator('a.card')).toHaveCount(18);
    expect(await sideScroll(page)).toBe(false);
    await page.getByRole('link', {name: /^Dana Point/}).click();
    await expect(page).toHaveURL(new RegExp(`boats/near-dana-point#from=dana-point:Charter:${DAY}:`));
    await page.goBack();
    await page.goBack();
    await page.getByRole('navigation', {name: 'Charter guide'}).getByRole('link', {name: /Morro Bay/}).click();
    await expect(page.getByRole('heading', {level: 1, name: 'Morro Bay'})).toBeVisible();
    await expect(page).toHaveURL(port);
  });

  test('a charter page shares a plain link and offers a fish the next port has', async ({page, context}) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const [earlier] = await withheldBoats();
    await page.goto(scope + `boats/all#from=dana-point:Charter:${DAY}:7:lobster&adults=3&resume=${earlier!.id}&day=1`);
    await expect(page.getByRole('link', {name: /^Newport Beach/})).toHaveAttribute('href', new RegExp(`#from=newport-beach:Charter:${DAY}:7:lobster$`));
    await expect(page.getByRole('link', {name: /^Morro Bay/})).toHaveAttribute('href', new RegExp(`#from=morro-bay:Charter:${DAY}:7:reef-fish$`));
    // Nothing of the outing, or of an earlier boat link, goes along.
    await page.getByRole('button', {name: 'Share'}).click();
    await expect(page.getByRole('status')).toHaveText('Guide link copied. No trip or date included.');
    expect(new URL(await page.evaluate(() => navigator.clipboard.readText())).pathname).toBe(scope + 'boats/all');
    expect(await page.evaluate(() => navigator.clipboard.readText())).not.toContain('#');
  });

  test('a charter guide shares only the guide, and the departure is shared from Trip', async ({page, browser}, info) => {
    // Keep what each page would hand on inside the page. Nothing is sent.
    const phone = info.project.name === 'phone';
    const keep = (native: boolean) => {
      const handed: unknown[] = [];
      Object.assign(window, {handed});
      Object.defineProperty(navigator, 'clipboard', {value: {writeText: async (url: string) => { handed.push({url}); }}});
      Object.defineProperty(navigator, 'share', {value: native ? async (data: ShareData) => { handed.push(data); } : undefined});
    };
    await page.addInitScript(keep, phone);
    const handed = () => page.evaluate(() => (window as unknown as {handed: ShareData[]}).handed);
    // Another person's browser: no history, nothing saved.
    const friend = async (link: string) => {
      const context = await browser.newContext({viewport: SIZES[info.project.name], hasTouch: phone, isMobile: phone, serviceWorkers: 'block'});
      const other = await context.newPage();
      await serveGuest(other);
      await other.goto(link);
      return other;
    };
    const outing = `Charter:${DAY}:10:dungeness`, guide = scope + 'boats/near-port-san-luis';

    // Friday 10 am, a charter for crab, from Trip to the guide.
    await page.goto(scope + `?place=port-san-luis#seeDay:trip:${outing}`);
    await page.getByRole('button', {name: /^Find local charters/}).click();
    await page.getByRole('link', {name: 'Find local charters'}).click();
    await expect(page).toHaveURL(new RegExp(guide + '#from=port-san-luis:' + outing + '$'));
    const share = page.getByRole('button', {name: 'Share guide'}), invite = page.getByRole('region', {name: 'Inviting a friend?'});
    await expect(share).toHaveAccessibleDescription('Share guide sends only this page, never a trip or date.');
    await expect(page.getByText('Share guide sends only this page, never a trip or date.')).toBeInViewport();
    await expect(invite).toContainText('Port San Luis · Avila Beach · Fri, Dec 18 · 10 am PT · Charter');
    await expect(invite).toContainText('This is the departure you have open. To send it, open the trip and choose Share there. Your friend gets the same port, day, time, style and fish.');

    // The guide goes alone, and a friend who opens it gets the ordinary next trip.
    await share.click();
    const plain = new URL(guide, page.url()).href;
    expect(await handed()).toEqual([phone ? {title: 'Port San Luis · Avila Beach charters · SkipperCast', url: plain} : {url: plain}]);
    await expect(page.getByRole('status')).toHaveText(phone ? '' : 'Guide link copied. No trip or date included.');
    let other = await friend(plain);
    await expect(other.getByRole('button', {name: 'Share guide'})).toBeVisible();
    await expect(other.getByRole('heading', {name: 'Inviting a friend?'})).toBeHidden();
    await other.getByRole('navigation', {name: 'Charter guide'}).getByRole('link', {name: /Port San Luis/}).click();
    await other.getByRole('navigation', {name: 'Main'}).getByRole('button', {name: 'Trip'}).click();
    await expect(other).toHaveURL(new RegExp(`#seeDay:trip:Boat:${DAY}:7:reef-fish$`));
    await other.context().close();

    // Opening the trip shares nothing by itself. Its own Share names the choices first.
    const open = invite.getByRole('link', {name: 'Open trip to share'});
    for (const control of [share, open]) {
      const box = (await control.boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    }
    await open.click();
    await expect(page).toHaveURL(new RegExp('place=port-san-luis.*#seeDay:trip:' + outing + '$'));
    await expect(page.getByRole('heading', {level: 1, name: 'Ask the landing'})).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await handed()).toEqual([]);
    await page.getByRole('button', {name: 'Share or save trip'}).click();
    const sheet = page.getByRole('dialog', {name: 'Share this trip'});
    await expect(sheet).toContainText('Port San Luis · Dec 18');
    await expect(sheet).toContainText('10 am – 1 pm PT · Charter · Dungeness crab');
    await expect(sheet).toContainText('Anyone with the link can see these choices.');
    await sheet.getByRole('button', {name: 'Copy link'}).click();
    await expect(sheet.getByText('Link copied')).toBeVisible();
    const tripLink = new URL((await handed())[0]!.url!);
    expect(tripLink.origin).toBe(new URL(page.url()).origin);
    expect(tripLink.searchParams.get('place')).toBe('port-san-luis');
    expect(tripLink.searchParams.get('card')).toBe(`Charter.${DAY}.10.dungeness`);
    expect(tripLink.hash).toBe('#seeDay:trip:' + outing);
    other = await friend(await sharedGuestURL(tripLink));
    await expect(other).toHaveURL(new RegExp('place=port-san-luis.*#seeDay:trip:' + outing + '$'));
    await expect(other.getByRole('heading', {level: 1, name: 'Ask the landing'})).toBeVisible();
    await expect(other.getByText(/^Dec 18 · Charter · /)).toBeVisible();
    await other.context().close();

    // Back finds the guide as it was, and Share there is still the guide alone.
    await sheet.getByRole('button', {name: 'Close'}).click();
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(guide + '#from=port-san-luis:' + outing + '$'));
    await expect(invite).toBeVisible();
    await share.click();
    expect((await handed()).at(-1)!.url).toBe(plain);
  });

  test('a charter guide offers a trip to share only for its own port, a fish it has and a departure still to come', async ({page}) => {
    const guide = scope + 'boats/near-port-san-luis', from = (rest: string, port = 'port-san-luis') => `#from=${port}:${rest}`;
    const invite = page.locator('#trip'), open = async (hash: string, path = guide) => {
      await page.goto('about:blank');
      await page.goto(path + hash);
      await expect(page.getByRole('button', {name: 'Share guide'})).toBeVisible();
    };
    // A departure and a party this browser kept from before never count.
    await open('');
    await page.evaluate(day => {
      localStorage.setItem('rebuild-a-guest-plan-v1', JSON.stringify({place: 'port-san-luis', mode: 'Charter', target: 'dungeness', day, slot: 10}));
      sessionStorage.setItem('example-party', 'adults=3');
    }, DAY);
    for (const hash of ['', '#boats', '#adults=3&resume=example-a&day=1', from(`Charter:${DAY}:10:dungeness`, 'morro-bay'), from('Charter:2026-12-17:10:dungeness'),
      from('Charter:2026-12-25:10:dungeness'), from('Charter:2026-12-32:10:dungeness'), from('Charter:2026-02-30:10:dungeness'), from(`Charter:${DAY}:11:dungeness`),
      from(`Pier:${DAY}:10:dungeness`), from(`Charter:${DAY}:10:lobster`), from(`Charter:${DAY}:10:example`), from(`Charter:${DAY}:10`), from(`Charter:${DAY}:10:dungeness:x`),
      from(`Charter:${DAY}:10:dungeness`) + '&from=port-san-luis:Charter:2026-12-19:10:dungeness', '#from=%', '#seeDay:trip:Charter:' + DAY + ':10:dungeness']) {
      await open(hash);
      await expect(invite, hash).toBeHidden();
      await expect(page.getByText('Share guide sends only this page, never a trip or date.'), hash).toBeVisible();
    }
    // The list of ports has no departure of its own.
    await open(from(`Charter:${DAY}:10:dungeness`), scope + 'boats/all');
    await expect(page.getByText('Share guide sends only this page, never a trip or date.')).toBeVisible();
    await expect(invite).toHaveCount(0);

    // An earlier link keeps its outing here. Its party goes nowhere.
    await open(from(`Charter:${DAY}:10:dungeness`) + '&adults=3&resume=example-a');
    await expect(invite).toContainText('Port San Luis · Avila Beach · Fri, Dec 18 · 10 am PT · Charter');
    await expect(invite.getByRole('link')).toHaveAttribute('href', new RegExp(`\\?place=port-san-luis#seeDay:trip:Charter:${DAY}:10:dungeness$`));
    expect(await sideScroll(page)).toBe(false);
    // The offer ends when the departure hour begins in California, also on a page left open and on Back.
    const at = async (time: string) => {
      await page.clock.setFixedTime(new Date(time));
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    };
    await at('2026-12-18T17:59:00Z');
    await expect(invite).toBeVisible();
    await at('2026-12-18T18:00:00Z');
    await expect(invite).toBeHidden();
    await page.getByRole('link', {name: 'See charters in other ports'}).click();
    await expect(page.getByRole('heading', {level: 1, name: 'Charters by port'})).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('button', {name: 'Share guide'})).toBeVisible();
    await expect(invite).toBeHidden();
    // Late on Friday evening in California it is already Saturday in UTC.
    await page.clock.setFixedTime(new Date('2026-12-19T07:30:00Z'));
    for (const [day, name] of [[DAY, ''], ['2026-12-19', 'Sat, Dec 19'], ['2026-12-24', 'Thu, Dec 24'], ['2026-12-25', '']]) {
      await open(from(`Boat:${day}:7:dungeness`));
      if (name) await expect(invite).toContainText(`Port San Luis · Avila Beach · ${name} · 7 am PT · Boat`);
      else await expect(invite, day).toBeHidden();
    }
    // A new address in the same tab is judged again.
    await page.evaluate(hash => { location.hash = hash; }, from('Charter:2026-12-19:13:reef-fish'));
    await expect(invite).toContainText('Port San Luis · Avila Beach · Sat, Dec 19 · 1 pm PT · Charter');
    await page.evaluate(hash => { location.hash = hash; }, from('Charter:2026-12-19:13:reef-fish', 'dana-point'));
    await expect(invite).toBeHidden();
  });

  test('Before you board names the charter help each place has, in both languages, and keeps the outing', async ({page}) => {
    const outing = `Charter:${DAY}:10:halibut`;
    // A region lists no contacts of its own. Its Port screen asks for a port first.
    for (const [lang, place, row, next] of [
      ['en', 'santa-barbara', /^Find local charters\s*See port services$/, 'Find local charters'],
      ['es', 'santa-barbara', /^Buscar barcos de pesca de la zona\s*Ver servicios del puerto$/, 'Buscar barcos de pesca de la zona'],
      ['en', 'area-morro-bay', /^Choose a port\s*Find local charters$/, 'Choose a port'],
      ['es', 'area-morro-bay', /^Elige un puerto\s*Buscar barcos de pesca de la zona$/, 'Elige un puerto'],
    ] as const) {
      await page.goto('about:blank');
      await page.goto(scope + `?place=${place}&lang=${lang}#seeDay:trip:${outing}`);
      const card = page.locator('section.card').filter({has: page.getByRole('heading', {name: lang === 'en' ? 'Before you board' : 'Antes de embarcar'})});
      await expect(card).toContainText(lang === 'en' ? 'Ask the landing about check-in, gear and the return forecast.' : 'Consulta con el embarcadero sobre el registro, el equipo y el pronóstico para el regreso.');
      await expect(card).not.toContainText(/fleet|profile|fare|flota|ficha|tarifa/i);
      expect(await sideScroll(page), place).toBe(false);
      const trip = page.url();
      await card.getByRole('button', {name: row}).click();
      await expect(page).toHaveURL(new RegExp(`place=${place}&view=port.*#seeDay:port:${outing}$`));
      // The next step has the name the card gave.
      const step = page.getByRole('main').getByRole(place.startsWith('area-') ? 'button' : 'link', {name: next, exact: true});
      await expect(step).toBeVisible();
      await page.goBack();
      await expect(page).toHaveURL(trip);
      await expect(card).toBeVisible();
      await page.goForward();
      await step.click();
      if (place.startsWith('area-')) {
        await page.getByRole('button', {name: 'Morro Bay', exact: true}).click();
        await expect(page).toHaveURL(new RegExp(`place=morro-bay.*:${outing}$`));
      } else await expect(page).toHaveURL(new RegExp(`boats/near-${place}#from=${place}:${outing}$`));
    }
  });

  // Earlier boat links put the party and the chosen boats after the outing. No charter page reads them now.
  const OUTING = 'from=morro-bay%3ACharter%3A2026-12-24%3A10%3Ahalibut';
  const PARTY = 'adults=3&rod=1&rods=2&tackle=1&kits=1&day=1&ride=45&limit=5&resume=example-a&kept=example-b.1.0.0';
  for (const guide of ['near-morro-bay', 'all']) {
    const onward = guide === 'all' ? 'a[data-port="morro-bay"]' : 'a[href*="view=port"]';
    const carried = guide === 'all' ? '#from=morro-bay:Charter:2026-12-24:10:halibut' : '#seeDay:port:Charter:2026-12-24:10:halibut';

    test(`boats/${guide} takes an earlier party and boat out of its address and keeps the outing`, async ({page}) => {
      const here = scope + 'boats/' + guide, sent: string[] = [];
      const address = () => page.evaluate(() => location.pathname + location.search + location.hash);
      const entries = () => page.evaluate(() => history.length);
      const saved = () => page.evaluate(() => JSON.stringify([{...localStorage}, {...sessionStorage}, document.cookie]));
      const link = page.locator(onward).first();
      // Keep what the page would hand to a share sheet. Nothing is sent.
      await page.addInitScript(() => Object.defineProperty(navigator, 'share', {value: async (data: ShareData) => { Object.assign(window, {shared: data.url}); }}));
      await page.goto(here);
      await page.evaluate(() => { localStorage.setItem('example-trip', 'adults=3'); sessionStorage.setItem('example-tab', 'resume'); });
      const before = await saved();
      await page.goto('about:blank');
      const count = await entries();
      page.on('request', request => sent.push(request.method() + ' ' + request.url() + ' ' + (request.postData() ?? '')));

      // Arrival replaces this entry, so Back still leaves the page. The rest of the address keeps its spelling.
      await page.goto(here + '#' + OUTING + '&' + PARTY);
      await expect.poll(address).toBe(here + '#' + OUTING);
      expect(await entries()).toBe(count + 1);
      await expect(link).toHaveAttribute('href', new RegExp(carried + '$'));
      await page.getByRole('button', {name: 'Share'}).click();
      expect(await page.evaluate(() => (window as unknown as {shared: string}).shared)).toBe(new URL(here, page.url()).href);

      // A new link in the same tab, then two at once, so that the first of them is only seen on Back.
      const later = 'from=morro-bay:Shore:2026-12-25:7:surfperch';
      await page.evaluate(hash => { location.hash = hash; }, PARTY + '&' + later + '&area=Morro+Bay');
      await expect.poll(address).toBe(here + '#' + later + '&area=Morro+Bay');
      await expect(link).toHaveAttribute('href', /Shore:2026-12-25:7:surfperch$/);
      await page.evaluate(() => { location.hash = 'adults=4&note=1'; location.hash = 'adults=5&note=2'; });
      await expect.poll(address).toBe(here + '#note=2');
      expect(await entries()).toBe(count + 4);
      for (const hash of ['#note=1', '#' + later + '&area=Morro+Bay', '#' + OUTING]) {
        await page.goBack();
        await expect.poll(address).toBe(here + hash);
      }
      await expect(link).toHaveAttribute('href', new RegExp(carried + '$'));

      // Leave by a link and come back to this entry.
      await page.locator('a[href*="/boats/"]').first().click();
      await expect(page).not.toHaveURL(new RegExp(here + '(#|$)'));
      await page.goBack();
      await expect.poll(address).toBe(here + '#' + OUTING);
      await expect(link).toHaveAttribute('href', new RegExp(carried + '$'));
      expect(await saved()).toBe(before);
      for (const request of sent) {
        expect(request).toMatch(/^GET /);
        expect(request).not.toMatch(/example-[ab]|adults|resume|kept/);
      }
    });

    test(`boats/${guide} without a usable outing drops the party, keeps the rest and offers plain links`, async ({page}) => {
      const plain = await (async () => { await page.goto(scope + 'boats/' + guide); return page.locator(onward).first().getAttribute('href'); })();
      for (const [hash, kept] of [
        ['', ''], ['#' + PARTY, ''], ['#adults=3&adults=4&%61dults=5&adults', ''], ['#share', '#share'],
        ['#area=Morro+Bay&' + PARTY + '&note=%C3%B1', '#area=Morro+Bay&note=%C3%B1'],
        ['#from=morro-bay:Charter:2026-12-24:11:halibut&adults=3', '#from=morro-bay:Charter:2026-12-24:11:halibut'],
        [`#${OUTING}&resume=example-a&${OUTING}`, `#${OUTING}&${OUTING}`],
      ] as const) {
        await page.goto('about:blank');
        await page.goto(scope + 'boats/' + guide + hash);
        await expect(page.getByRole('button', {name: 'Share'})).toBeVisible();
        expect(await page.evaluate(() => location.href), hash).toBe(new URL(scope + 'boats/' + guide + kept, page.url()).href);
        await expect(page.locator(onward).first()).toHaveAttribute('href', plain!);
      }
    });

    test(`boats/${guide} left before its script arrives has a clean address on Back`, async ({page}) => {
      let waiting = true;
      await page.route('**/boats/charters-*.js', route => waiting ? undefined : route.fallback());
      await page.goto(scope + 'boats/' + guide + '#' + OUTING + '&' + PARTY, {waitUntil: 'commit'});
      await page.locator('a[href*="/boats/"]').first().click({noWaitAfter: true});
      await expect(page).not.toHaveURL(new RegExp('boats/' + guide + '#'));
      waiting = false;
      await page.goBack();
      await expect.poll(() => page.evaluate(() => location.hash)).toBe('#' + OUTING);
      await expect(page.locator(onward).first()).toHaveAttribute('href', new RegExp(carried + '$'));
    });
  }

  test('a withheld boat profile still works as a private draft: the party and gear come back', async ({page}) => {
    await serveDraftBoats(page);
    // A boat guide link as "Share boat" hands it on, with 3 adults and 1 rod rental.
    await page.goto(scope + `boats/endeavor#adults=3&rods=1&from=morro-bay%3ACharter%3A${DAY}%3A7%3Areef-fish`);
    const estimate = page.getByRole('region', {name: 'Trip estimate'});
    await expect(estimate.getByRole('heading', {name: 'Estimate for 3 adults'})).toBeVisible();
    await estimate.getByRole('spinbutton', {name: /^Quote in USD/}).fill('300');
    await expect(page.getByRole('spinbutton', {name: 'Adults'})).toHaveValue('3');
    await expect(page.getByRole('checkbox', {name: /^Rod & reel/})).toBeChecked();
    await expect(page.getByRole('combobox', {name: 'Rod rentals'})).toHaveValue('1');
    await expect(estimate).toContainText('in extras');
    await expect(estimate).toContainText('Confirm seats, fees and changes with the operator.');
    // The way back keeps the same party.
    await expect(page.getByRole('link', {name: /Morro Bay boats/})).toHaveAttribute('href', /adults=3&rods=1/);
    await expect(page.getByRole('link', {name: 'Check trips with the operator'})).toHaveAttribute('href', /^https:\/\//);
    await expect(page.getByText('The captain decides whether to sail and where to fish.')).toBeVisible();
    await expect(page.getByRole('link', {name: 'Port forecast'})).toHaveAttribute('href', /place=morro-bay&view=port/);
  });

  test('open a shared boat plan: as sent, under a new Gale Warning, and after its departure', async ({page, context}) => {
    const bulletins: GuestBulletins = {warning: null};
    scope = await serveGuest(page, bulletins);
    await serveBoatRouting(page);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    // Share a real plan, so that the link below is one the edition made itself.
    await page.goto(scope + `?place=morro-bay#seeDay:trip:Boat:${DAY}:10:reef-fish`);
    await page.getByRole('button', {name: /^Plan a boat day/}).click();
    await page.getByRole('dialog', {name: 'Plan a boat day'}).getByRole('button', {name: 'Share this plan'}).click();
    const sheet = page.getByRole('dialog', {name: 'Share this boat plan'});
    const order = (await sheet.getByText(/ · Morro Bay Public Launch · 12 kt$/).innerText()).split(' · ')[0]!;
    expect(order).toMatch(/^[ABC]( → [ABC])*$/);
    await sheet.getByRole('button', {name: 'Copy link'}).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('plan=v1-');
    const link = new URL(await page.evaluate(() => navigator.clipboard.readText()));
    expect(link.origin).toBe(new URL(page.url()).origin);
    expect(link.hash).toBe(`#seeDay:map:Boat:${DAY}:10:reef-fish`);
    const open = async () => {
      await page.goto('about:blank');
      await page.goto(await sharedGuestURL(link));
    };
    const recheck = page.getByRole('dialog', {name: 'Recheck the stops'});
    const main = page.getByRole('main'), route = main.getByText(order, {exact: true});

    // While it is current, the link opens the same stops, with no caution.
    await open();
    await expect(route).toBeVisible();
    await expect(main).toContainText('Weather used on all legs');
    await expect(main).not.toContainText('Draft');
    await expect(recheck).toHaveCount(0);

    // A Gale Warning issued after it was sent: the stops are a draft under the warning, and cannot be shared on.
    bulletins.warning = 'Gale Warning';
    await open();
    await expect(route).toBeVisible();
    await expect(main).toContainText('Draft · Gale Warning');
    await page.getByRole('button', {name: 'Share or save map'}).click();
    const blocked = page.getByRole('dialog', {name: 'Comparison only'});
    await expect(blocked).toContainText('Gale Warning');
    await expect(blocked.getByRole('button', {name: /Copy link|^Share /})).toHaveCount(0);

    // The same link, half an hour after its 10 am departure: no stops, only the way to a new plan.
    bulletins.warning = null;
    await page.clock.setFixedTime(new Date((GUEST_START + 3.5 * 3600) * 1000));
    await open();
    await expect(recheck).toBeVisible();
    await expect(recheck).toContainText('This plan has expired or the stops are no longer available. Choose a new plan for the current conditions.');
    await expect(route).toHaveCount(0);
    await expect(page.getByRole('group', {name: 'Ranked fishing spots'}).getByRole('button')).toHaveCount(0);
  });

  test('hiding a restored boat route keeps its return when reopening from Spot A', async ({page, context}) => {
    scope = await serveGuest(page, {warning: null});
    await serveBoatRouting(page);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const day = new Intl.DateTimeFormat('sv-SE', {timeZone: 'America/Los_Angeles', dateStyle: 'short'}).format(GUEST_START * 1000);
    await page.goto(scope + `?place=morro-bay&lang=en#seeDay:trip:Boat:${day}:10:reef-fish`);
    const planner = page.getByRole('dialog', {name: 'Plan a boat day'});
    const back = planner.getByRole('combobox', {name: 'Back by'});
    await page.getByRole('button', {name: /^Plan a boat day/}).click();
    await back.selectOption('16');
    await planner.getByRole('button', {name: 'Share this plan'}).click();
    const sheet = page.getByRole('dialog', {name: 'Share this boat plan'});
    await sheet.getByRole('button', {name: 'Copy link'}).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toMatch(/plan=v1-\d+-16-/);
    const shared = await sharedGuestURL(new URL(await page.evaluate(() => navigator.clipboard.readText())));
    await page.keyboard.press('Escape');
    const edit = page.getByRole('button', {name: /^Edit stop order/});
    await edit.click();
    await back.selectOption('14');
    await expect(back).toHaveValue('14');
    await page.keyboard.press('Escape');

    // A history traversal restores the shared course in the same document,
    // so the earlier in-memory choice would still exist without this fix.
    await page.evaluate(address => {
      history.pushState(null, '', address);
      dispatchEvent(new PopStateEvent('popstate'));
    }, shared);
    await expect(edit).toBeVisible();
    await edit.click();
    await expect(back).toHaveValue('16');
    await planner.getByRole('button', {name: 'Hide route'}).click();
    await expect(edit).toHaveCount(0);
    const openSpotPlan = async () => {
      await page.locator('#spots [data-do="pin:A"]').first().click();
      await page.getByRole('dialog', {name: 'Spot A'}).getByRole('button', {name: /^Plan a boat day/}).click();
    };
    await openSpotPlan();
    await expect(back).toHaveValue('16');
    await page.keyboard.press('Escape');
    await openSpotPlan();
    await expect(back).toHaveValue('16');
    await back.selectOption('15');
    await page.keyboard.press('Escape');
    await openSpotPlan();
    await expect(back).toHaveValue('15');
  });

  test('Spanish first screen (?lang=es)', async ({page}) => {
    await page.goto(scope + '?lang=es');
    await expect(page.locator('html')).toHaveAttribute('lang', 'es');
    await expect(page.getByRole('heading', {level: 1, name: 'Planea una salida de pesca'})).toBeVisible();
    await expect(page.getByRole('searchbox', {name: 'Playa, muelle, isla, ciudad o puerto'})).toBeVisible();
    const modes = page.getByRole('group', {name: '¿Cómo vas a pescar?'});
    await expect(modes.getByRole('button')).toHaveCount(4);
    await expect(modes.getByRole('button', {name: 'Lancha', exact: true})).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', {name: 'English', exact: true})).toBeVisible();
    await expect(page.getByRole('link', {name: 'Términos'})).toBeVisible();
    // No English left on the first screen's headings and controls.
    await expect(page.getByText('Plan a fishing trip')).toHaveCount(0);
    expect(await sideScroll(page)).toBe(false);
  });

  test('no boat is named on Port, Trip or the charter guide, and every earlier boat address is gone', async ({page}) => {
    const boats = await withheldBoats(), names = [...new Set(boats.map(b => b.name))];
    expect(boats).toHaveLength(33);
    // The ports that had boats, opened the way an earlier boat page sent a visitor back.
    for (const [port, title] of [['morro-bay', 'Morro Bay'], ['port-san-luis', 'Port San Luis'], ['marina-del-rey', 'Marina del Rey'], ['long-beach', 'Long Beach'],
      ['newport-beach', 'Newport Beach'], ['dana-point', 'Dana Point'], ['oceanside', 'Oceanside']] as const) {
      for (const path of [`?place=${port}&view=port#seeDay:port:Charter:${DAY}:7:reef-fish!resume=${boats[0]!.id}&day=1&adults=3`, `?place=${port}#seeDay:trip:Charter:${DAY}:7:reef-fish`,
        `boats/near-${port}#adults=3&resume=${boats[0]!.id}&day=1&from=${port}:Charter:${DAY}:7:reef-fish`]) {
        // A new document each time, as a saved link opens.
        await page.goto('about:blank');
        await page.goto(scope + path);
        await expect(page.getByRole('heading', {level: 1})).toHaveText(path.startsWith('?') && !path.includes('view=port') ? /\S/ : new RegExp('^' + title));
        if (path.includes('view=port')) await expect(page.getByRole('link', {name: 'Find local charters'})).toHaveAttribute('href', new RegExp(`boats/near-${port}#from=${port}:Charter:${DAY}:7:reef-fish$`));
        // Links and pictures by address, then every visible word by name.
        const markup = await page.content();
        for (const {id} of boats) expect(markup.includes(`boats/${id}"`) || markup.includes(`boats/${id}#`) || markup.includes(`boats/${id}-`), `${path} → ${id}`).toBe(false);
        const words = await page.locator('body').innerText();
        for (const name of names) expect(new RegExp(`(?<![\\w-])${name.replaceAll('.', '\\.')}(?![\\w-])`).test(words), `${path} → ${name}`).toBe(false);
        expect(await sideScroll(page), path).toBe(false);
      }
    }
    const open = await page.evaluate(async ({scope, ids}) => {
      const found: string[] = [];
      for (const id of ids) for (const path of [id, id + '.html', id + '-boat.webp', id + '-mini.webp'])
        if ((await fetch(scope + 'boats/' + path)).status !== 404) found.push(path);
      return found;
    }, {scope, ids: boats.map(b => b.id)});
    expect(open).toEqual([]);
  });

  test('the share picture carries the day’s warnings', async ({page}) => {
    await page.goto(scope + `?place=morro-bay#seeDay:trip:Boat:${DAY}:7:reef-fish`);
    await page.getByRole('button', {name: 'Share or save trip'}).click();
    const sheet = page.getByRole('dialog', {name: 'Share this trip'});
    await expect(sheet.getByRole('button', {name: 'Copy link'})).toBeVisible();
    await sheet.locator('summary').filter({hasText: 'Share an image'}).click();
    const picture = sheet.getByRole('img', {name: /^Morro Bay\. /});
    await expect(picture).toBeVisible();
    const words = await picture.getAttribute('aria-label') ?? await picture.getAttribute('alt') ?? '';
    // What the picture says, read from its text alternative: the day, the mode, and every warning the Trip screen gives.
    expect(words).toContain('Boat trip');
    expect(words).toContain('Check before you go.');
    expect(words).toContain('Marine alerts need a fresh check.');
    expect(words).toContain('Check local conditions and current rules.');
    await expect(sheet.getByRole('status').filter({hasText: /1080 × 1350 · PNG/})).toBeVisible();
    await expect(sheet.getByRole('button', {name: 'Download PNG'})).toBeEnabled();
  });

  test('an active Gale Warning is on a shared trip and drawn on its picture', async ({page}) => {
    await recordPicture(page);
    scope = await serveGuest(page, {warning: 'Gale Warning'});
    // The inner Gale Warning and the beach advisory overlap the harbor trip.
    // The outer gale ends before departure and the statement ends at departure.
    await page.route('**' + scope + 'data/morro-bay.json', route => {
      const checked = GUEST_START - 3600, event = (name: string, until: number) => ({name, from: checked, until, expires: until});
      const zones = ['PZZ645', 'PZZ670'].map(zone => ({zone, checked, events: [
        event('Gale Warning', GUEST_START + (zone === 'PZZ645' ? 3600 : -600)), event('Marine Weather Statement', GUEST_START)
      ]}));
      const shore = [{zone: 'CAZ340', checked, events: [event('High Surf Advisory', GUEST_START + 3600)]}];
      const point = {seaAt: checked, windAt: checked, second: {seaAt: checked, windAt: checked, missing: []},
        hours: Array.from({length: 12}, (_, i) => [GUEST_START + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
      return route.fulfill({json: {id: 'morro-bay', saved: checked, points: {central: point}, zones, shore, buoys: [], tides: {}}});
    });
    const caution = 'The Gale Warning and High Surf Advisory make this a poor time to head out by boat.';
    await page.goto(scope + `?place=morro-bay#seeDay:trip:Boat:${DAY}:7:reef-fish`);
    await expect(page.getByRole('main')).toContainText(caution);
    await page.getByRole('button', {name: 'Share or save trip'}).click();
    const sheet = page.getByRole('dialog', {name: 'Share this trip'});
    await sheet.locator('summary').filter({hasText: 'Share an image'}).click();
    for (const [format, size] of [['Post · 4:5', '1080 × 1350'], ['Story · 9:16', '1080 × 1920']] as const) {
      await sheet.getByRole('button', {name: format}).click();
      await expect(sheet.getByRole('status').filter({hasText: `${size} · PNG`})).toBeVisible();
      const picture = sheet.getByRole('img', {name: /^Morro Bay\. /});
      await expect(picture).toHaveAccessibleName(new RegExp(`Marine alert\\. ${caution}`));
      const words = await picture.evaluate(canvas => (window as unknown as {drawnOn(c: Element): string}).drawnOn(canvas));
      expect(words, format).toContain('Marine alert');
      expect(words, format).toContain(caution);
      for (const text of ['Alerts now', 'Dec 18 at 6:00 am PT', 'High Surf Advisory', 'Marine Weather Statement', 'Check the harbor bar before crossing.']) {
        expect(words, format).toContain(text);
        await expect(picture).toHaveAccessibleName(new RegExp(text));
      }
      expect(words.match(/Gale Warning/g), format).toHaveLength(1);
      await expect(picture).not.toHaveAccessibleName(/Gale Warning.*Gale Warning/);
    }
  });

  test('Monterey Boat shows its High Surf Warning on Trip, in the alert sheet, and on the picture', async ({page}) => {
    await recordPicture(page);
    await page.route('**' + scope + 'data/monterey-point-sur.json', route => {
      const checked = GUEST_START - 3600, until = GUEST_START + 4 * 3600;
      const zones = ['PZZ565', 'PZZ576', 'PZZ535'].map(zone => ({zone, checked, events: []}));
      const shore = [{zone: 'CAZ530', checked, events: [{name: 'High Surf Warning', from: GUEST_START, until, expires: until,
        office: 'MTR', surf: 'Breaking waves of 25 to 30 ft.'}]}];
      return route.fulfill({json: {id: 'monterey-point-sur', saved: checked, points: {}, zones, shore, buoys: [], tides: {}}});
    });
    for (const [lang, warning, during, noAlert, close, share, summary] of [
      ['en', 'High Surf Warning', 'During this trip', 'No listed alert overlaps this window.', 'Close', 'Share or save trip', 'Share an image'],
      ['es', 'Aviso de fuerte oleaje', 'Durante esta salida', 'Ninguna alerta de la lista coincide con este horario.', 'Cerrar', 'Compartir o guardar la salida', 'Compartir una imagen'],
    ]) {
      await page.goto(scope + `?place=monterey&lang=${lang}#seeDay:trip:Boat:${DAY}:7:reef-fish`);
      const line = page.getByRole('button', {name: new RegExp(warning)}).and(page.locator('.decision .why'));
      await expect(line).toBeVisible();
      await line.click();
      const alerts = page.getByRole('dialog');
      await expect(alerts.getByRole('heading', {name: during})).toBeVisible();
      await expect(alerts.getByText(warning, {exact: true})).toBeVisible();
      await expect(alerts.getByText(noAlert, {exact: true})).toHaveCount(0);
      await alerts.getByRole('button', {name: close, exact: true}).click();
      await page.getByRole('button', {name: share}).click();
      const sheet = page.getByRole('dialog');
      await sheet.locator('summary').filter({hasText: summary}).click();
      await expect(sheet.getByRole('status').filter({hasText: /1080 × 1350 · PNG/})).toBeVisible();
      const picture = sheet.getByRole('img', {name: /^Monterey\. /});
      await expect(picture).toHaveAccessibleName(new RegExp(warning));
      const words = await picture.evaluate(canvas => (window as unknown as {drawnOn(c: Element): string}).drawnOn(canvas));
      expect(words).toContain(warning);
      expect(await sideScroll(page)).toBe(false);
    }
  });
});
