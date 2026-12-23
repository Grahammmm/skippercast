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
