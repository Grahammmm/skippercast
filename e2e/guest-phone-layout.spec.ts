// AGE-5688 (Duet task Grahammmm/duet-hermes#669): three layout faults a phone audit found, on the built guest edition
// with no network. A tap on "Harbor guide" opened the pier directory, larger text cut off the Shore scores, and a small
// phone held sideways lost the place name on the map.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {GUEST_START, guestEdition, serveGuest} from './guest-edition.ts';

test.use({isMobile: true, hasTouch: true, viewport: {width: 390, height: 844}});
test.beforeEach(({}, info) => test.skip(info.project.name !== 'phone', 'Phone sizes, set by each test'));

test('a tap anywhere on "Harbor guide" opens the harbor guide, at every port', async ({page}) => {
  test.slow();
  const scope = await serveGuest(page), {directory} = await guestEdition() as unknown as {directory: {ports: {id: string}[]}};
  let seen = 0;
  for (const {id} of directory.ports) {
    await page.goto(`${scope}?place=${id}&view=port`);
    await expect(page.locator('.access')).toBeVisible();
    const link = page.locator('.access a', {hasText: 'Harbor guide'});
    if (!await link.count()) continue;
    seen++;
    await link.evaluate(e => e.scrollIntoView({block: 'center'}));
    // Every tenth of the words' height, and the 44 px the link claims, belongs to this link.
    const lost = await link.evaluate(e => {
      const words = document.createRange(); words.selectNodeContents(e);
      const {left, top, height} = words.getBoundingClientRect(), box = e.getBoundingClientRect();
      const rows = [...Array.from({length: 10}, (_, i) => top + (i + .5) * height / 10), box.top + 1, box.bottom - 1];
      return {height: box.height, lost: rows.filter(y => document.elementFromPoint(left + 20, y)?.closest('a') !== e).length};
    });
    expect(lost, id).toEqual({height: 44, lost: 0});
  }
  expect(seen).toBeGreaterThanOrEqual(17);
});

const harborGuide = (page: Page) => page.locator('.access').getByRole('link', {name: 'Harbor guide', exact: true});
const pierDirectory = (page: Page) => page.locator('.access').getByRole('link', {name: 'CDFW pier and jetty directory', exact: true});

async function expectGuideTarget(link: ReturnType<typeof harborGuide>, href: string) {
  await expect(link).toHaveAttribute('href', href);
  const target = await link.evaluate(a => {
    a.scrollIntoView({block: 'center'});
    const box = a.getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2;
    return {height: box.height, misses: [-12, 0, 12].filter(offset => document.elementFromPoint(x, y + offset)?.closest('a') !== a)};
  });
  expect(target.misses).toEqual([]);
  expect(target.height).toBeGreaterThanOrEqual(44);
}

for (const [width, text] of [[320, 100], [390, 100], [768, 100], [1440, 100], [320, 200]]) {
  test(`the fishing guide separates Harbor guide and the pier directory at ${width} px, ${text}% text`, async ({page}) => {
    await page.setViewportSize({width, height: 844});
    const scope = await serveGuest(page);
    expect((await page.goto(`${scope}ports/morro-bay#questions`))?.status()).toBe(200);
    await page.locator('.reader .access').evaluate(async (access, percent) => {
      await document.fonts.ready;
      // Change just the font sizes; browser text inflation may ignore text-size-adjust.
      if (percent !== 100) {
        const sizes = [...access.querySelectorAll<HTMLElement>('a, p')].map(e => [e, parseFloat(getComputedStyle(e).fontSize)] as const);
        for (const [e, px] of sizes) e.style.fontSize = `${px * percent / 100}px`;
      }
    }, text);
    const harbor = harborGuide(page), pier = pierDirectory(page);
    await expectGuideTarget(harbor, 'https://nauticalcharts.noaa.gov/publications/coast-pilot/files/cp7/CPB7_C06_WEB.pdf#page=5');
    await expectGuideTarget(pier, 'https://wildlife.ca.gov/Fishing/Ocean/Beach-Fishing#freefishing');
    const first = (await harbor.boundingBox())!, second = (await pier.boundingBox())!;
    expect(first.y + first.height).toBeLessThanOrEqual(second.y);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

    if (text === 200) {
      await page.locator('.reader header a').first().focus();
      for (let step = 0; step < 15 && !await harbor.evaluate(a => document.activeElement === a); step++) await page.keyboard.press('Tab');
      await expect(harbor).toBeFocused();
      await expect(harbor).toHaveCSS('outline-style', 'solid');
      await page.keyboard.press('Tab');
      await expect(pier).toBeFocused();
      await expect(pier).toHaveCSS('outline-style', 'solid');
    }
  });
}

test('the Shelter Cove fishing guide keeps its Harbor guide without a pier directory', async ({page}) => {
  const scope = await serveGuest(page);
  expect((await page.goto(`${scope}ports/shelter-cove`))?.status()).toBe(200);
  await page.evaluate(() => document.fonts.ready);
  await expect(pierDirectory(page)).toHaveCount(0);
  await expectGuideTarget(harborGuide(page), 'https://nauticalcharts.noaa.gov/publications/coast-pilot/files/cp7/CPB7_C08_WEB.pdf#page=9');
});

/** Text alone at `percent`, as a phone's own text size setting draws it. Layout units such as em do not change. */
const enlarge = (page: Page, percent: number) => page.addInitScript(p => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`*{text-size-adjust:${p}%!important;-webkit-text-size-adjust:${p}%!important}`);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}, percent);

/** How far each score's text runs past the card, and whether the two scores share a row. */
const scores = (page: Page) => page.locator('.scores').evaluate(row => {
  const card = row.closest('.decision')!.getBoundingClientRect(), pair = [...row.querySelectorAll('.score')];
  const cut = pair.flatMap(e => [...e.children]).map(e => { const r = document.createRange(); r.selectNodeContents(e); return Math.max(0, Math.round(r.getBoundingClientRect().right - card.right)); });
  return {words: row.textContent!.replace(/\s+/g, ' ').trim(), cut: Math.max(...cut), sideBySide: pair[0]!.getBoundingClientRect().top === pair[1]!.getBoundingClientRect().top};
});

test('a doubled Trip warning can scroll fully above the fixed tabs', async ({page}) => {
  await enlarge(page, 200);
  const scope = await serveGuest(page, {warning: 'Small Craft Advisory'});
  await page.goto(`${scope}?place=morro-bay#seeDay:trip:Boat:2026-12-18:7:reef-fish`);
  const warning = page.locator('.decision .why');
  await expect(warning).toContainText('Check the harbor bar before crossing.');
  await page.evaluate(() => document.fonts.ready);
  await expect(async () => {
    const result = await warning.evaluate(node => {
      node.scrollIntoView({block: 'end'});
      const box = node.getBoundingClientRect();
      const nav = document.querySelector('.tabs')!.getBoundingClientRect();
      return {top: box.top, clearance: nav.top - box.bottom, hit: node.contains(document.elementFromPoint(box.left + box.width/2, box.bottom-4))};
    });
    expect(result.top).toBeGreaterThanOrEqual(0);
    expect(result.clearance).toBeGreaterThanOrEqual(5);
    expect(result.hit).toBe(true);
  }).toPass();
});

for (const width of [320, 360, 393, 412]) for (const percent of [100, 200])
  test(`the Shore scores fit at ${width} px with ${percent}% text while a coastal alert is on`, async ({page}) => {
    await page.setViewportSize({width, height: 800});
    await enlarge(page, percent);
    const scope = await serveGuest(page, {warning: null});
    await page.route('**/data/morro-bay.json', async route => {
      const alert = {name: 'High Surf Advisory', from: GUEST_START - 7200, until: GUEST_START + 43200, expires: GUEST_START + 43200};
      const point = {seaAt: GUEST_START - 3600, windAt: GUEST_START - 3600, hours: Array.from({length: 12}, (_, i) => [GUEST_START + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
      await route.fulfill({json: {id: 'morro-bay', saved: GUEST_START - 3600, points: {central: point, north: point, south: point}, buoys: [], zones: [],
        shore: [{zone: 'CAZ340', checked: GUEST_START - 3600, events: [alert]}], tides: {}}});
    });
    await page.goto(`${scope}?place=morro-bay#seeDay:trip:Shore:2026-12-18:7:surfperch`);
    await expect(page.locator('.scores')).toContainText(/Shore comfort[\s\S]*Unavailable[\s\S]*Coastal alert/);
    // The page draws again when its fonts and later answers arrive, so measure a card that has stopped changing.
    await page.evaluate(() => document.fonts.ready);
    let last = '';
    await expect(async () => {
      const now = JSON.stringify(await scores(page)), same = now === last;
      last = now;
      expect(same).toBe(true);
    }).toPass({intervals: [400]});
    const {words, cut, sideBySide} = await scores(page);
    expect(cut, words).toBe(0);
    if (percent === 100) expect(sideBySide, 'one row at normal text size').toBe(true);
  });

for (const [width, height] of [[480, 320], [568, 320], [640, 360], [667, 375], [740, 360]] as const)
  test(`the map names the place on a phone held sideways at ${width} x ${height}`, async ({page}) => {
    await page.setViewportSize({width, height});
    const scope = await serveGuest(page);
    for (const [id, lang] of [['morro-bay', 'en'], ['port-san-luis', 'en'], ['morro-bay', 'es']] as const) {
      await page.goto(`${scope}?place=${id}&view=map&lang=${lang}`);
      await expect(page.locator('#chart')).toBeVisible();
      const head = await page.locator('.top .place').evaluate(place => {
        const name = place.querySelector('span')!, arrow = [...place.querySelectorAll('svg')].pop()!.getBoundingClientRect();
        const share = document.querySelector('.share-plan')!;
        return {name: name.textContent, hidden: name.scrollWidth - Math.round(name.getBoundingClientRect().width), arrowOver: Math.max(0, Math.round(arrow.right - share.getBoundingClientRect().left)), label: share.getAttribute('aria-label')};
      });
      expect(head.label).toBe(lang === 'en' ? 'Share or save map' : 'Compartir o guardar el mapa');
      expect(head.arrowOver, id).toBe(0);
      if (id === 'morro-bay') expect(head.hidden, head.name!).toBeLessThanOrEqual(0);
      // The room for the name must not come out of the words on the other buttons.
      const tight = await page.locator('.map-tools button').evaluateAll(buttons => buttons.filter(b => b.scrollWidth > b.clientWidth + 1 || b.getBoundingClientRect().right > innerWidth).map(b => b.textContent!.trim()));
      expect(tight, `${id} ${lang}`).toEqual([]);
    }
  });

// Read inherited sizes before changing any of them. Desktop WebKit can ignore
// text-size-adjust, but this doubles text without doubling layout units.
const enlargeMap = (page: Page, wideScale = false) => page.locator('.top .place span').evaluate(async (name, wide) => {
  await document.fonts.ready;
  const nodes = document.querySelectorAll<HTMLElement>('.top *, .map-page *, .tabs *');
  const sizes = Array.from(nodes, el => [el, parseFloat(getComputedStyle(el).fontSize)] as const);
  const before = parseFloat(getComputedStyle(name).fontSize);
  for (const [el, px] of sizes) el.style.setProperty('font-size', px * 2 + 'px', 'important');
  // Reproduce the smaller gap next to CI's wider scale font.
  if (wide) document.querySelector<HTMLElement>('.scale')!.style.minWidth = '102px';
  // The chart's ResizeObserver schedules a draw after these layout writes.
  await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  return before;
}, wideScale);

// At double text size the port was cut off after a turn. Giving it a fixed
// extra width alone squeezed Lancha and Spearfishing out of their buttons.
for (const width of [480, 568]) test(`turning a large-text map keeps the place, time and zoom controls at ${width} px`, async ({page}) => {
  const scope = await serveGuest(page);
  for (const [lang, mode] of [['en', 'Boat'], ['es', 'Boat'], ['en', 'Spearfishing'], ['es', 'Shore'], ['en', 'Charter']] as const) {
    await page.setViewportSize({width: 320, height: width});
    const fish = mode === 'Shore' ? 'surfperch' : 'reef-fish';
    await page.goto(`${scope}?place=morro-bay&view=map&lang=${lang}#seeDay:map:${mode}:2026-12-18:10:${fish}`);
    await expect(page.locator('#chart')).toBeVisible();
    await page.setViewportSize({width, height: 320});
    const place = page.locator('.top .place span');
    await expect(place).toHaveText('Morro Bay');
    await expect(page.locator('#legend')).toBeVisible();
    const size = await enlargeMap(page);
    await expect(place).toHaveCSS('font-size', `${2 * size}px`);
    const cut = await page.locator('.top .place span, .map-tools button, .tabs button').evaluateAll(nodes =>
      nodes.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.textContent!.trim()));
    expect(cut, `${lang} ${mode}`).toEqual([]);
    const missed = await page.locator('.top button, .map-tools button, .map-buttons button, .tabs button').evaluateAll(buttons =>
      buttons.filter(el => {
        const {left, top, width: w, height: h} = el.getBoundingClientRect();
        return w < 44 || h < 44 || !el.contains(document.elementFromPoint(left + w / 2, top + h / 2));
      }).map(el => el.getAttribute('data-do')));
    expect(missed, `${lang} ${mode}`).toEqual([]);
    const north = await page.locator('.north').boundingBox(), scale = await page.locator('.scale').boundingBox();
    expect(north!.y + north!.height).toBeLessThanOrEqual(scale!.y);
    const zoom = await page.locator('.map-buttons').boundingBox(), key = await page.locator('#key-panel').boundingBox();
    expect(zoom!.y + zoom!.height).toBeLessThanOrEqual(key!.y);
  }
});

const tripDay = new Date(GUEST_START * 1000).toLocaleDateString('sv-SE', {timeZone: 'America/Los_Angeles'});
const j421Address = (scope: string, mode: string, lang: string, fish: string) =>
  `${scope}?place=morro-bay&view=map&lang=${lang}#seeDay:map:${mode}:${tripDay}:10:${fish}`;
const reachablePins = (page: Page) => page.locator('#spots button').evaluateAll(buttons => buttons.filter(button => {
  const {left, top, width, height} = button.getBoundingClientRect();
  return width >= 44 && height >= 44 && button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
}).map(button => button.getAttribute('data-do')));

for (const [width, lang, mode, fish, letters, wideScale] of [[480, 'en', 'Boat', 'reef-fish', ['A', 'C'], false],
  [568, 'es', 'Shore', 'surfperch', ['S', 'P'], false], [480, 'en', 'Boat', 'reef-fish', ['A', 'C'], true]] as const)
  for (const early of [true, false]) test(`J421 ${mode}: ranked targets after turning ${early ? 'before' : 'after'} map.js${wideScale ? ' with a wider scale' : ''}`, async ({page}) => {
    const scope = await serveGuest(page);
    const chart = page.locator('#chart'), title = page.locator('#sheet-title');
    const ready = () => expect(chart).toHaveAttribute('data-tiles', /^(overview|detail)$/);
    const address = j421Address(scope, mode, lang, fish);
    const portrait = {width: 320, height: width}, landscape = {width, height: 320};
    const mapFrame = () => chart.evaluate(el => ({span: Number(el.dataset.span), center: el.dataset.focus}));
    const drawnWidth = () => chart.evaluate(el => (el as HTMLCanvasElement).width);

    for (const letter of letters) {
      await page.setViewportSize(portrait);
      let release!: () => void, requested = false;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const mapModule = /\/map\.[a-f0-9]{16}\.js$/;
      if (early) await page.route(mapModule, async route => {
        requested = true;
        await pending;
        await route.fallback();
      });
      try {
        await page.goto(address, {waitUntil: 'domcontentloaded'});
        if (early) await expect.poll(() => requested).toBe(true);
        else await ready();
        await page.setViewportSize(landscape);
      } finally { release(); }
      await ready();
      if (early) await page.unroute(mapModule);
      await expect(page.locator('#legend')).toBeVisible();
      await enlargeMap(page, wideScale);
      await expect.poll(() => reachablePins(page)).toEqual(expect.arrayContaining(letters.map(key => `pin:${key}`)));
      const opening = await mapFrame();
      expect(opening.span).toBeGreaterThan(0);
      expect(opening.span).toBeLessThan(50000);
      await expect(page.locator('.top .place span')).toHaveText('Morro Bay');
      await expect(page.locator('#scale')).toHaveText(/^≈ /);

      // Tap the measured center without scrolling or moving the target first.
      const box = (await page.locator(`#spots [data-do="pin:${letter}"]`).boundingBox())!;
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await expect(title).toHaveText(mode === 'Boat' ? `Spot ${letter}` : new RegExp(`^${letter} · `));
      await page.keyboard.press('Escape');
      await expect(page.locator('#sheet')).toBeHidden();
      if (letter !== letters.at(-1)) {
        // Let the first card's local depth requests finish before replacing its page.
        await page.waitForLoadState('networkidle');
        continue;
      }

      await page.locator('#key-panel [data-do="pin:list"]').tap();
      await expect(title).toHaveText(mode === 'Boat' ? 'Find a spot' : 'Lugares de orilla');
      for (const key of mode === 'Boat' ? ['A', 'B', 'C'] : letters)
        await expect(page.locator(`#sheet [data-do="pin:${key}"]`)).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('#sheet')).toBeHidden();

      const selected = await mapFrame();
      await page.locator('[data-do="zoom:in"]').tap();
      await expect.poll(async () => (await mapFrame()).span).toBeLessThan(selected.span);
      // Deliberately move away from the letters. Rotation must not restore them.
      for (let i = 0; i < 8; i++) await chart.press('ArrowRight');
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      await expect.poll(async () => (await mapFrame()).center).not.toBe(selected.center);
      await expect.poll(() => reachablePins(page)).toEqual([]);
      const chosen = await mapFrame(), across = await drawnWidth();
      await page.setViewportSize(portrait);
      await expect.poll(drawnWidth).toBeLessThan(across);
      await expect.poll(mapFrame).toEqual(chosen);
      await page.setViewportSize(landscape);
      await expect.poll(drawnWidth).toBe(across);
      await expect.poll(mapFrame).toEqual(chosen);
      await expect.poll(() => reachablePins(page)).toEqual([]);
    }
  });

for (const [width, height] of [[390, 844], [1440, 900]]) test(`J421 keeps ordinary Boat pins at ${width} px`, async ({page}) => {
  const scope = await serveGuest(page);
  await page.setViewportSize({width, height});
  await page.goto(j421Address(scope, 'Boat', 'en', 'reef-fish'));
  await expect.poll(() => reachablePins(page)).toEqual(expect.arrayContaining(['pin:A', 'pin:B', 'pin:C']));
  await expect(page.locator('#scale')).toHaveText(/^≈ /);
  await expect(page.locator('#key-panel [data-do="pin:list"]')).toBeVisible();
});

for (const [width, height] of [[390, 844], [412, 839], [460, 844]] as const)
  for (const lang of ['en', 'es']) test(`Morro Bay map actions fit at ${width} px in ${lang} at 100% and 200% text`, async ({page}) => {
    await page.setViewportSize({width, height});
    const scope = await serveGuest(page, {warning: 'Small Craft Advisory'});
    await page.goto(`${scope}?place=area-morro-bay&view=map&lang=${lang}`);
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    await expect(page.locator('#chart')).toHaveAttribute('data-span', /^\d+$/);
    const place = page.locator('button.place');
    await expect(place).toBeVisible();
    await expect(place).toContainText('Morro Bay & Avila');
    const warning = page.locator('.map-clock .map-notice');
    await expect(warning).toHaveText(lang === 'en' ? 'Small Craft Advisory' : 'Advertencia para embarcaciones pequeñas');
    const panel = page.locator('.map-sheet');
    const logActions = panel.locator('.log-row button');
    await expect(logActions).toHaveText(['Catch', 'Blank trip', 'My log']);
    await page.evaluate(() => document.fonts.ready);

    const actions = panel.locator('button:visible, a[href]:visible');
    for (const percent of [100, 200]) {
      if (percent === 200) await panel.evaluate(sheet => {
        // Read all sizes first to double inherited sizes only once, without zooming the layout.
        const nodes = [sheet, ...sheet.querySelectorAll('*')].filter(el => el instanceof HTMLElement);
        const before = nodes.map(el => parseFloat(getComputedStyle(el).fontSize));
        nodes.forEach((el, i) => { el.style.fontSize = `${2 * before[i]}px`; });
      });
      else expect(await logActions.evaluateAll(buttons => new Set(buttons.map(el => el.getBoundingClientRect().top)).size)).toBe(1);

      await expect.poll(() => panel.evaluate(sheet => sheet.scrollWidth - sheet.clientWidth)).toBeLessThanOrEqual(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      await expect(warning).toBeInViewport({ratio: 1});
      await actions.first().focus();
      const count = await actions.count();
      expect(count).toBeGreaterThan(3);
      for (let i = 0; i < count; i++) {
        if (i) await page.keyboard.press('Tab');
        const action = actions.nth(i);
        // Tab through the existing controls without activating any of them.
        await expect(action).toBeFocused();
        const fit = await action.evaluate(el => {
          el.scrollIntoView({block: 'nearest'});
          const panel = el.closest('.map-sheet')!.getBoundingClientRect(), box = el.getBoundingClientRect();
          const label = document.createRange(); label.selectNodeContents(el);
          const left = Math.max(panel.left, 0), right = Math.min(panel.right, innerWidth);
          const top = Math.max(panel.top, 0), bottom = Math.min(panel.bottom, innerHeight);
          const outside = (r: DOMRect) => Math.max(left - r.left, r.right - right, top - r.top, r.bottom - bottom);
          return {label: el.textContent!.trim(), overshoot: Math.max(outside(box), ...Array.from(label.getClientRects(), outside)),
            hit: el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))};
        });
        expect(fit.overshoot, `${percent}%: ${fit.label}`).toBeLessThanOrEqual(1);
        expect(fit.hit, `${percent}%: ${fit.label}`).toBe(true);
      }
    }
  });
