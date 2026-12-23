// AGE-5128: two tabs of the guest app with its real service worker. Without Web Locks nothing orders the page's look at the
// last accepted forecast against the worker taking in a newer one, so that page may not call its first card checked.
// Its live check may: by then the page has a forecast, and keeps a warning the worker tells it of.
import {test as base, expect} from './fixtures.ts';
import {guestOrigin, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
test.use({serviceWorkers: 'allow'});

interface Watched {shown: string[]; told: number; pass?: () => void}

test.describe('two guest tabs without Web Locks', () => {
  test.beforeEach(({}, info) => { test.skip(!['phone', 'laptop'].includes(info.project.name), 'Phone and desktop widths only'); });

  // `look` is the comparison held back while the other tab takes in the warning: the first card's, the live check's or none.
  // Without messages the page's own live check has to bring the warning.
  for (const {name, look, deaf, shown} of [
    {name: 'a warning taken in after the page looked and before it drew: the first card is unrated, then warned', look: 1, deaf: false, shown: ['unrated', 'warned']},
    {name: 'the same without a message from the worker', look: 1, deaf: true, shown: ['unrated', 'warned']},
    {name: 'a warning taken in while the live check compares is not lost', look: 2, deaf: false, shown: ['unrated', 'warned']},
    {name: 'a live check brings the rating back, and a later warning still shows', look: 0, deaf: false, shown: ['unrated', 'rated', 'warned']},
  ]) test(name, async ({page, context, site}) => {
    site.locks = false;
    const trip = site.scope + '?place=morro-bay&view=trip', data = site.scope + 'data/morro-bay.json';
    const saved = (text: string) => page.evaluate(async ([url, text]) => !!navigator.serviceWorker.controller &&
      !!(await (await caches.match(url!))?.text())?.includes(text!), [data, text]);
    await context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'locks', {value: undefined}));
    await page.goto(trip);
    await expect.poll(() => saved('morro-bay'), {timeout: 30_000}).toBe(true);

    const first = await context.newPage();
    // No time passes for this page, so its own three seconds never run out: only the missing locks can make its answer late.
    await first.clock.setFixedTime(new Date());
    await first.addInitScript(({deaf, look}) => {
      const seen: Watched = {shown: [], told: 0}, ask = window.fetch, limit = AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout = ms => ms === 3000 ? new AbortController().signal : limit(ms);
      Object.assign(window, {seen});
      new MutationObserver(() => {
        const card = document.querySelector('.decision');
        if (!card) return;
        const now = card.textContent.includes('Gale Warning') ? 'warned' :
          card.querySelector('[data-do=comfort] .number')?.textContent === 'Unavailable' ? 'unrated' : 'rated';
        if (seen.shown.at(-1) !== now) seen.shown.push(now);
      }).observe(document, {childList: true, subtree: true});
      const worker = navigator.serviceWorker, listen = worker.addEventListener.bind(worker) as (type: string, run: unknown, options?: unknown) => void;
      listen('message', ({data}: MessageEvent) => { if (data?.update) seen.told++; });
      worker.addEventListener = (type: string, run: unknown, options?: unknown) => { if (!deaf || type !== 'message') listen(type, run, options); };
      // The page has read the clear copy. Hold it there until the test lets it go on.
      let looks = 0;
      window.fetch = async (url, init) => {
        const reply = await ask(url, init);
        if (!new Headers(init?.headers).has('X-SC-Accepted') || ++looks !== look) return reply;
        const copy = new Response(await reply.arrayBuffer(), reply);
        await new Promise<void>(go => { seen.pass = go; });
        return copy;
      };
    }, {deaf, look});
    const state = () => first.evaluate(() => { const {shown, told, pass} = (window as unknown as {seen: Watched}).seen; return {shown, told, held: !!pass}; });
    await first.goto(trip);
    if (look) await expect.poll(async () => (await state()).held).toBe(true);
    const before = look === 1 ? [] : shown.slice(0, -1);
    await expect.poll(async () => (await state()).shown).toEqual(before);

    // The other tab takes in the warning. The worker tells this page, which may have no trip to show it on yet.
    site.warning = 'Gale Warning';
    await expect.poll(async () => { // For three seconds the worker still shares the read it began with the first tab.
      await page.evaluate(async url => { await (await fetch(url)).text(); }, data);
      return saved('Gale Warning');
    }, {timeout: 15_000}).toBe(true);
    await expect.poll(async () => (await state()).told).toBeGreaterThan(0);
    if (look === 1) expect((await state()).shown).toEqual([]);

    if (look) await first.evaluate(() => (window as unknown as {seen: Watched}).seen.pass!());
    await expect(first.locator('.decision')).toContainText('Gale Warning');
    // Nothing may take the warning off again once the held check has drawn.
    await first.waitForTimeout(500);
    expect((await state()).shown).toEqual(shown);
  });
});
