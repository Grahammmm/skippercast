// The Text Advisor's public pages (TA-W1, docs/plans/text-advisor/08-website.md
// § Public pages): the port, species and boat pages render from D1 in the real
// Worker, the chat island mounts closed on them, and axe finds nothing serious.
// D1 holds e2e/seed/advisor-pages.sql, which e2e/serve.mjs loads before the
// Worker starts (TEXT_ADVISOR_ENABLED=true for these runs only).
import {execFileSync} from 'node:child_process';
import {test, expect, checkA11y} from './fixtures.ts';

const morroMap = '/map?region=morro-bay&port=morro-bay&view=35.3667%2C-120.868%2C12';

test('the port page shows aggregate species and seasons without trip details, with the chat closed', async ({page, pageErrors}, info) => {
  expect((await page.goto('/ports/morro-bay'))?.status()).toBe(200);
  await expect(page.locator('h1')).toHaveText('Morro Bay fishing guide');
  await expect(page).toHaveTitle('Morro Bay fishing guide · SkipperCast');
  await expect(page.locator('meta[property="og:description"]')).toHaveAttribute('content', /NOAA/);
  await expect(page.getByRole('heading', {name: 'Should I go?'})).toBeVisible();
  // This run has no Worker-side forecast. Avoid repeating ten empty labels.
  await expect(page.locator('.adv-port-hours, .adv-port-days')).toHaveCount(0);
  await expect(page.locator('[data-port-day-map]')).toHaveCount(0);
  await expect(page.locator('.adv-port-lines')).toContainText('Too little information to rate the ride by hour');
  await expect(page.getByRole('region', {name: 'Next few days'})).toContainText('reliable outlook');
  const reports = page.locator('.adv-port-catches');
  await expect(reports).toContainText('Skippers reported Rockfish and Lingcod on recent trips out of Morro Bay');
  await expect(reports).not.toContainText(/45 vermilion|12 lingcod|2 released|Another boat/i);
  await expect(page.locator('main')).not.toContainText(/Sea Example|Other Example/);
  await expect(page.locator('a[href="/boats/e2e-example"]')).toHaveCount(0);
  await expect(page.getByRole('link', {name: 'Ask Fishing Friend'})).toHaveAttribute('href', '/chat.html');
  const ratings = page.locator('.adv-port-ratings div:visible');
  await expect(ratings).toHaveCount(2);
  await expect(ratings.first()).toHaveText(/Comfort–\/10/);
  await expect(ratings.last()).toHaveText(/Fishing\d+\/10/);
  const reasons = page.locator('[data-score-reason]:visible');
  // The Worker runs on the real clock: from 6 pm no window is left today, and the page says that instead.
  await expect(reasons).toHaveText([/^Comfort: No comfort score/,
    /^Fishing: (?:Marine alerts still need a fresh check|This outlook describes the last window, not the next trip)\.$/]);
  await expect(page.locator('#score-basis')).toBeHidden();
  await expect(page.locator('[data-chart] [data-points]:visible')).toHaveCount(1);
  const hour = page.getByRole('slider', {name: 'Check an hour'});
  await hour.press('Home');
  await expect(hour).toHaveAttribute('aria-valuetext', /6 AM, Fishing [\d.]+\/10$/);
  await hour.press('ArrowRight');
  await expect(hour).toHaveAttribute('aria-valuetext', /7 AM,/);
  await hour.press('End');
  await expect(hour).toHaveAttribute('aria-valuetext', /5 PM,/);
  await page.getByRole('link', {name: 'How scores work'}).press('Enter');
  await expect(page.locator('#score-basis')).toBeVisible();
  await expect(page.locator('#score-basis')).toContainText('RecFIN CTE001');
  await expect(page.getByRole('link', {name: 'NWS marine forecast and alerts'})).toBeVisible();
  await page.getByText('How we know', {exact:true}).click();
  const seasons = page.getByRole('region', {name: 'Species and seasons'});
  await expect(seasons.getByRole('listitem').filter({hasText: 'Lingcod'})).toContainText('Open today');
  await expect(seasons.getByRole('listitem').filter({hasText: 'Rockfish'})).toContainText('Under review');
  await expect(seasons.locator('li > [data-trip-for]:visible')).toHaveCount(7);
  await expect(page.locator('.adv-spot-score:visible')).toHaveCount(4);
  await expect(page.getByRole('contentinfo')).toContainText('Planning aid · not a navigation chart.');
  await expect(page.getByRole('button', {name: 'Text SkipperCast'})).toBeVisible();   // the chat island, closed
  await checkA11y(page, 'advisor-port', info.project.name);
  expect(pageErrors).toEqual([]);
  await expect(page.locator('[data-port-map]')).toHaveAttribute('href', morroMap);
  await page.evaluate(() => localStorage.setItem('skippercast-next-how-v1', 'pier'));
  await page.reload();
  await expect(ratings).toHaveCount(2);
  await expect(ratings.last()).toHaveAttribute('data-trip-for', 'pier');
  await expect(reasons.last()).toHaveAttribute('data-trip-for', 'pier');
  await expect(page.locator('.adv-spot-score:visible')).toContainText('Area estimate');
  await expect(seasons.locator('li > [data-trip-for]:visible')).toHaveCount(7);
  await expect(seasons.locator('li > [data-trip-for]:visible').first()).toHaveAttribute('data-trip-for', /pier/);
  await expect(page.locator('[data-chart] [data-trip-for]:visible')).toHaveAttribute('data-trip-for', 'pier');
  await expect(page.locator('[data-port-map]')).toHaveJSProperty('href', new URL(morroMap + '&profile=shore', page.url()).href);
  await page.getByRole('region', {name: 'Plan the trip'}).getByRole('link', {name: 'Open the Morro Bay map'}).click();
  await expect(page).toHaveURL(/\/map\?region=morro-bay&port=morro-bay/);
  await expect(page.locator('.app-chart')).toHaveAttribute('data-view', '35.36670,-120.86800,12');
});

test('port facts, mode choices and species links reflow with double-size text', async ({page, pageErrors}) => {
  await page.setViewportSize({width: 320, height: 780});
  for (const lang of ['en', 'es']) {
    await page.goto('/ports/morro-bay?lang=' + lang);
    await page.evaluate(async () => {
      document.documentElement.style.fontSize = '200%';
      await document.fonts.ready;
    });
    const choice = page.locator('[data-trip-choice] select');
    await choice.press('Home');
    await choice.press('ArrowDown');
    await expect(choice).toHaveValue('boat');
    await expect(page.locator('.adv-spots [data-trip-for]:visible')).toHaveCount(1);
    await page.locator('.adv-evidence summary').press('Enter');
    await expect(page.locator('.adv-evidence')).toHaveAttribute('open', '');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    expect(await page.locator('.adv-port-ratings dt, .adv-port-facts dt, .adv-seasons li')
      .evaluateAll(nodes => nodes.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.textContent))).toEqual([]);
  }
  expect(pageErrors).toEqual([]);
});

test('the map keeps a newer profile after a pier choice on this device', async ({page}) => {
  const profile = (name: string) => page.locator('[aria-label="Profile"] button', {hasText: name});
  const storedProfile = () => page.evaluate(() => localStorage.getItem('skippercast-profile-v1'));
  await page.goto('/ports/morro-bay');
  await page.evaluate(() => localStorage.setItem('skippercast-next-how-v1', 'pier'));
  await page.reload();
  const link = page.locator('[data-port-map]');
  await expect(link).toHaveAttribute('href', /profile=shore$/);
  await link.click();
  await expect(profile('Shore')).toHaveAttribute('aria-pressed', 'true');
  expect(await storedProfile()).toBe('shore');
  for (const name of ['Boat', 'Spear']) {
    await profile(name).click();
    await expect(profile(name)).toHaveAttribute('aria-pressed', 'true');
    expect(await storedProfile()).toBe(name.toLowerCase());
    await page.goto('/ports/morro-bay');
    await expect(link).toHaveAttribute('href', morroMap);
    await link.click();
    await expect(profile(name)).toHaveAttribute('aria-pressed', 'true');
    expect(await storedProfile()).toBe(name.toLowerCase());
    expect(await page.evaluate(() => localStorage.getItem('skippercast-next-how-v1'))).toBe('pier');
  }
});

test('changing this visit’s trip idea filters spots and opens the matching map without changing onboarding', async ({page}) => {
  await page.goto('/ports/morro-bay');
  const mode = page.getByRole('combobox', {name: 'Plan for'});
  const spots = page.getByRole('region', {name: 'Spots from here'});
  await expect(mode).toHaveValue('all');
  await expect(spots.getByRole('link', {name: 'Morro Bay North T-Pier'})).toBeVisible();
  await mode.selectOption('kayak');
  await expect(page.locator('.adv-trip')).toContainText('Bayshore Bluffs Park');
  await expect(spots.getByRole('link', {name: 'Bayshore Bluffs Park'})).toBeVisible();
  await expect(spots.getByRole('link', {name: 'Morro Bay North T-Pier'})).toHaveCount(0);
  await expect(page.locator('[data-port-map]')).toHaveAttribute('href', /profile=kayak$/);
  expect(await page.evaluate(() => localStorage.getItem('skippercast-profile-v1'))).toBeNull();
  await mode.selectOption('all');
  await expect(page.locator('[data-port-map]')).toHaveAttribute('href', morroMap);
  expect(await page.evaluate(() => localStorage.getItem('skippercast-next-how-v1'))).toBeNull();
  await page.evaluate(() => localStorage.setItem('skippercast-next-how-v1', 'pier'));
  await page.reload();
  await expect(mode).toHaveValue('pier');
  await expect(page.locator('.adv-trip [data-trip-for="pier"]')).toBeVisible();
  await expect(page.locator('.adv-trip [data-trip-for="all boat"]')).toBeHidden();
});

test('a good-day watch is opt-in, reversible and local to one port and this browser', async ({page, pageErrors}) => {
  await page.clock.install({time: Date.now() - 60_000});
  const watch = page.getByRole('checkbox', {name: 'Tell me when Morro Bay looks good'});
  const result = page.locator('[data-watch-result]');
  const status = page.locator('[data-port-watch] [role=status]');
  const preference = () => page.evaluate(() => localStorage.getItem('skippercast-port-watch-v1.morro-bay'));
  const sent: string[] = [];
  page.on('request', request => { if (/\/api\/(?:trips|push|alerts|subscriptions)\b/.test(request.url())) sent.push(request.url()); });
  await page.goto('/ports/morro-bay');
  await expect(watch).toBeVisible();
  await expect(watch).not.toBeChecked();
  expect(await preference()).toBeNull();
  await expect(result).toBeHidden();
  await page.clock.pauseAt(Number(await result.getAttribute('data-until')) - 1000);
  await watch.check();
  expect(await preference()).toBe('1');
  await expect(result).toBeVisible();
  await expect(result).toContainText('No calmer day');
  await expect(status).toContainText('No calmer day');
  await page.clock.runFor(1001);
  await expect(result).toContainText('Refresh to check');
  await expect(status).toContainText('Refresh to check');
  // Even without weather, daylight changes the hourly score. Keep the
  // forecast link and the dated seasonal number after the hours expire.
  await expect(page.locator('.adv-today a[href*="zoneid=PZZ645"]')).toBeVisible();
  await expect(page.locator('[data-port-expired] span:visible')).toHaveText(/Fishing · \d+\/10 · Seasonal reference/);
  await expect(page.locator('[data-port-forecast]')).toHaveCount(0);
  await page.reload();
  await expect(watch).toBeChecked();
  await expect(result).toBeVisible();
  await page.goto('/ports/noyo-harbor');
  await expect(page.getByRole('checkbox', {name: /Tell me when Noyo Harbor/})).not.toBeChecked();
  await expect(result).toBeHidden();
  await page.goto('/ports/morro-bay?lang=es');
  await page.getByRole('checkbox', {name: /Avísame/}).uncheck();
  await expect(result).toBeHidden();
  expect(await preference()).toBeNull();
  expect(sent).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('an open or restored tab retires all favorable weather even without a saved watch', async ({page, pageErrors}) => {
  const body = execFileSync(process.execPath, ['e2e/port-outlook.mjs'], {encoding: 'utf8'});
  await page.route('**/ports/morro-bay', route => route.fulfill({body, contentType: 'text/html'}));
  const now = Date.parse('2026-09-28T19:17:00Z');
  await page.clock.install({time: now - 1000});
  await page.clock.pauseAt(now);
  // At five knots, reaching the far end and returning can use both hours.
  await page.addInitScript(() => localStorage.setItem('skippercast-cruise-v1', '{"knots":5}'));
  await page.goto('/ports/morro-bay');
  const next = page.locator('.adv-today + [aria-labelledby="next-days-title"]');
  await expect(next).toBeInViewport();
  await expect(next.locator('[data-port-day-map]').first()).toHaveAttribute('href', morroMap + '&day=2026-09-29');
  await expect(page.locator('[data-port-watch] input')).not.toBeChecked();
  await expect(page.locator('.adv-port-verdict:visible')).toHaveText('Calmer at this point');
  await expect(page.locator('.adv-port-lines')).toContainText('Wind and waves look manageable');
  await expect(page.locator('.adv-mini')).toHaveText('Nice');
  const run = page.locator('[data-port-run]');
  await expect(run).toContainText(/15–60 min each way at 5 knots.*round trip/);
  await expect(page.locator('[data-run-idea]')).toBeHidden();
  await expect(page.locator('[data-run-slow]')).toBeVisible();
  const forecast = page.locator('.adv-port-ratings, .adv-port-facts, .adv-trip, [aria-labelledby="water-title"], .adv-mini, [aria-labelledby="next-days-title"]').filter({visible: true});
  await expect(forecast).toHaveCount(6);
  await page.locator('[data-trip-choice] select').selectOption('kayak');
  await expect(next.locator('[data-port-day-map]').first()).toHaveAttribute('href', new URL(morroMap + '&day=2026-09-29&profile=kayak', page.url()).href);
  const end = Number(await page.locator('[data-watch-result]').getAttribute('data-until'));
  await page.clock.fastForward(end - now + 1);
  for (const restored of [false, true]) {
    if (restored) await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true})));
    await expect(page.locator('[data-port-expired] a')).toBeVisible();
    await expect(page.locator('[data-port-expired] span:visible')).toHaveText(/Fishing · \d\/10 · Seasonal reference.*2026-09/);
    await expect(page.locator('#score-basis')).toHaveCount(0);
    await expect(page.locator('.adv-port-hours, [data-chart]')).toHaveCount(0);
    await expect(page.locator('.adv-spot-score, .adv-seasons [data-trip-for]')).toHaveCount(0);
    await expect(run).toHaveCount(0);
    await expect(forecast).toHaveCount(0);
    await expect(page.locator('main')).not.toHaveText(/Wind and waves look manageable/, {useInnerText: true});
    await expect(page.locator('.adv-cautions a[href="https://www.weather.gov/marine/"]')).toBeVisible();
    await expect(page.locator('.adv-spots select')).toBeVisible();
  }
  expect(pageErrors).toEqual([]);
});

test('missing weather still retires a recent bite without a watch, by timer or on restore', async ({page, pageErrors}) => {
  const now = Date.now() - 60_000;
  await page.clock.install({time: now - 1000});
  await page.clock.pauseAt(now);
  for (const restored of [false, true]) {
    await page.clock.setSystemTime(now);
    await page.goto('/ports/morro-bay');
    await expect(page.locator('[data-port-watch] input')).not.toBeChecked();
    await expect(page.locator('.adv-port-verdict:visible')).toHaveText('No forecast available');
    const bite = page.getByText('Lingcod would be worth checking first.');
    await expect(bite).toBeVisible();
    const fish = page.locator('.adv-seasons li').filter({hasText: 'Lingcod'});
    await expect(fish).toContainText('Open today');
    const end = Number(await page.locator('[data-watch-result]').getAttribute('data-until'));
    if (restored) {
      await page.clock.setSystemTime(end + 1); // suspended, no timer tick
      await expect(bite).toBeVisible();
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true})));
    } else await page.clock.fastForward(end - now + 1);
    await expect(bite).toHaveCount(0);
    await expect(fish).toContainText('Check the rules');
    await expect(fish.getByRole('link')).toHaveAttribute('href', '/species/lingcod#rules');
    await expect(page.locator('.adv-seasons .adv-state-review').first()).toHaveText('Under review');
    await expect(page.locator('.adv-seasons')).not.toContainText(/today|\/10/i);
    await expect(page.locator('[data-port-forecast]')).toHaveCount(0);
    await expect(page.locator('.adv-today a[href*="zoneid=PZZ645"]')).toBeVisible();
    await expect(page.locator('.adv-cautions a[href="https://www.weather.gov/marine/"]')).toBeVisible();
    await expect(page.locator('.adv-spots select')).toBeVisible();
  }
  expect(pageErrors).toEqual([]);
});

test('blocked storage leaves a usable port page without claiming the watch was saved', async ({page, pageErrors}) => {
  await page.addInitScript(() => Object.defineProperty(window, 'localStorage', {
    get() { throw new DOMException('Unavailable', 'SecurityError'); },
  }));
  await page.goto('/ports/morro-bay');
  const watch = page.getByRole('checkbox', {name: 'Tell me when Morro Bay looks good'});
  await watch.click();
  await expect(watch).not.toBeChecked();
  await expect(page.locator('[data-port-watch] [role=status]')).toContainText('couldn’t save');
  await expect(page.locator('[data-watch-result]')).toBeHidden();
  await expect(page.locator('[data-port-map]')).toHaveAttribute('href', morroMap);
  expect(pageErrors).toEqual([]);
});

test('the species page shows the cues, the rules card and recent catches', async ({page, pageErrors}, info) => {
  expect((await page.goto('/species/lingcod'))?.status()).toBe(200);
  await expect(page.locator('h1')).toHaveText('Lingcod');
  await expect(page.getByRole('region', {name: 'How to tell it apart'})).toContainText('huge head and mouth');
  const rules = page.locator('#rules');
  await expect(rules).toContainText('Minimum size');
  await expect(rules.getByRole('link', {name: 'CDFW Ocean Sport Fishing Regulations'})).toHaveAttribute('href', 'https://wildlife.ca.gov/Fishing/Ocean/Regulations');
  const recent = page.getByRole('region', {name: 'Recent catches, last 14 days'});
  await expect(recent.getByRole('link', {name: 'Morro Bay'})).toHaveAttribute('href', '/ports/morro-bay');
  await expect(recent.getByRole('table')).toHaveCount(0);
  await expect(recent).not.toContainText(/Sea Example|Other Example|Kept|Released|Boats/);
  await checkA11y(page, 'advisor-species', info.project.name);

  await page.goto('/species/rockfish?lang=es');
  await expect(page.locator('html')).toHaveAttribute('lang', 'es');
  await expect(page.locator('#rules')).toContainText('En revisión');
  await expect(page.getByRole('link', {name: 'Morro Bay'})).toHaveAttribute('href', '/ports/morro-bay?lang=es');
  await checkA11y(page, 'advisor-species-es', info.project.name);
  if (info.project.name === 'phone') {
    await page.setViewportSize({width: 320, height: 760});
    for (const path of ['/species/rockfish?lang=es', '/species/bronzespotted']) {
      if (!page.url().endsWith(path)) await page.goto(path);
      await page.evaluate(async () => {
        document.documentElement.style.fontSize = '200%';
        await document.fonts.ready;
      });
      await expect(page.locator('h1')).toBeVisible();
      await expect(page.locator('.adv-lang')).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBe(320);
    }
  }
  expect(pageErrors).toEqual([]);
});

test('the boat page shows the registry boat with counted links, for a verified boat only', async ({page, pageErrors}, info) => {
  expect((await page.goto('/boats/e2e-example'))?.status()).toBe(200);
  await expect(page.locator('h1')).toHaveText('Sea Example');
  await expect(page.getByRole('region', {name: 'Official warnings'})).toBeVisible();
  // Nothing he or a customer texted us: no reports, no link of his own.
  for (const gone of ['Verified boat', 'vermilion', 'Virg']) await expect(page.getByText(gone)).toHaveCount(0);
  await expect(page.locator('a[href^="https://example.com"]')).toHaveCount(0);
  await checkA11y(page, 'advisor-boat', info.project.name);
  for (const path of ['/boats/e2e-other-example', '/boats/no-such-boat']) expect((await page.goto(path))?.status(), path).toBe(404);
  expect(pageErrors).toEqual([]);
});

// FE-55: the pages and the web chat load the v2 tokens and fonts (web/tokens.css), and the v2
// masthead links to the chat while the advisor is on (these runs set TEXT_ADVISOR_ENABLED).
test('the advisor pages and the chat use the v2 tokens and fonts', async ({page, pageErrors}) => {
  for (const path of ['/ports/morro-bay', '/chat.html']) {
    await page.goto(path);
    const look = await page.evaluate(async () => {
      await document.fonts.ready;
      const root = getComputedStyle(document.documentElement), body = getComputedStyle(document.body);
      return {bg: root.getPropertyValue('--bg').trim(), body: body.backgroundColor, font: body.fontFamily, sans: document.fonts.check('15px "DM Sans"')};
    });
    expect(look.bg, path).toBe('#07131d');
    expect(look.body, path).toBe('rgb(7, 19, 29)');
    expect(look.font, path).toMatch(/^"DM Sans"/);
    expect(look.sans, path).toBe(true);
  }
  expect(pageErrors).toEqual([]);
});

test('the v2 masthead links to the web chat while the advisor is on', async ({page, pageErrors}, info) => {
  test.skip(info.project.name !== 'laptop', 'the masthead is the desktop shell');
  await page.goto('/map?ui=v2&region=morro-bay');
  const entry = page.locator('.app-masthead').getByRole('link', {name: 'Ask SkipperCast'});
  await expect(entry).toHaveAttribute('href', '/chat.html');
  await entry.click();
  await expect(page).toHaveURL(/\/chat\.html$/);
  await expect(page.locator('h1')).toHaveText('Text SkipperCast');
  expect(pageErrors).toEqual([]);
});

test('with the port switch off the sitemap lists the species pages and no port; the pages\' JSON-LD WebPage names its own canonical, and only on indexable pages', async ({page, request}) => {
  const sitemap = await request.get('/sitemap-advisor.xml');
  expect(sitemap.status()).toBe(200);
  const xml = await sitemap.text();
  expect(xml).toContain('<loc>https://skippercast.com/species/lingcod</loc>');
  // This run has PUBLIC_PAGES_ENABLED off. tests/test_page_guard.mjs checks that the six launch ports are listed when it is on.
  expect(xml).not.toContain('https://skippercast.com/ports/');
  const robots = await request.get('/robots.txt');
  expect(robots.status()).toBe(200);
  expect((await robots.text()).split('\n')).toEqual(expect.arrayContaining([
    'Sitemap: https://skippercast.com/sitemap.xml', 'Sitemap: https://skippercast.com/sitemap-advisor.xml',
  ]));
  for (const path of ['/ports/morro-bay', '/species/lingcod']) {   // the port page is noindex while its switch is off
    await page.goto(path);
    const web = JSON.parse(await page.locator('script[type="application/ld+json"]').first().textContent() ?? '[]').find((n: {'@type': string}) => n['@type'] === 'WebPage');
    const noindex = await page.locator('meta[name="robots"][content="noindex"]').count();
    expect(noindex, path).toBe(path.startsWith('/ports/') ? 1 : 0);
    if (noindex) { expect(web).toBeUndefined(); continue; }
    expect(web.url).toBe(await page.locator('link[rel="canonical"]').getAttribute('href'));
    expect(web.name).toBe(await page.title());
  }
});
