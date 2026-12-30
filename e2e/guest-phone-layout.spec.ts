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
    // Desktop WebKit can ignore text-size-adjust. Read all sizes first so a
    // child's inherited font is doubled exactly once. Leave layout units alone.
    const size = await place.evaluate(async name => {
      await document.fonts.ready;
      const nodes = document.querySelectorAll<HTMLElement>('.top *, .map-page *, .tabs *');
      const sizes = Array.from(nodes, el => [el, parseFloat(getComputedStyle(el).fontSize)] as const);
      const before = parseFloat(getComputedStyle(name).fontSize);
      for (const [el, px] of sizes) el.style.setProperty('font-size', px * 2 + 'px', 'important');
      return before;
    });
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
