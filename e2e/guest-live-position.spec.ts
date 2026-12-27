// A synthetic receiver in a fresh browser. Use the packaged guest, including
// the service worker and a saved chart, with the test origin as the only host.
import {test as base, expect} from './fixtures.ts';
import {guestOrigin, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => {
    const site = await guestOrigin();
    try { await use(site); } finally { await site.close(); }
  },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
test.use({serviceWorkers:'allow'});

test('a chart fix stays out of links and tile requests and is forgotten on reload', async ({page, context, site}) => {
  const requests: string[] = [];
  context.on('request', req => requests.push(req.url()+' '+(req.postData() ?? '')));
  await context.addInitScript(() => {
    let ok: PositionCallback | undefined, fail: PositionErrorCallback | undefined;
    const receiver = {
      calls: 0,
      get on() { return Boolean(ok); },
      fix() {
        ok?.({coords:{latitude:35.219,longitude:-120.917,accuracy:18},timestamp:Date.now()} as GeolocationPosition);
      },
      deny() { fail?.({code:1} as GeolocationPositionError); },
      link: '',
    };
    Object.assign(window,{receiver});
    Object.defineProperty(navigator,'geolocation',{value:{
      watchPosition(read: PositionCallback, error: PositionErrorCallback) {
        ok=read; fail=error; return ++receiver.calls;
      },
      clearWatch(id: number) { if (id===receiver.calls) ok=fail=undefined; },
    }});
    Object.defineProperty(navigator,'share',{value:undefined});
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async (url: string) => { receiver.link=url; }}});
  });
  const status=()=>page.evaluate(() => {
    const r=(window as unknown as {receiver:{on:boolean;calls:number;link:string}}).receiver;
    return {on:r.on,calls:r.calls,link:r.link};
  });
  const locate=page.getByRole('button',{name:'Show my position'});
  const card=page.locator('.position-card');
  const chart=page.locator('#chart');
  const address=site.origin+site.scope+'?place=morro-bay&view=map&layer=species&lang=en';
  await page.goto(address);
  await expect(locate).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>Boolean(navigator.serviceWorker.controller))).toBe(true);
  expect(await status()).toEqual({on:false,calls:0,link:''});

  const check = async () => {
    await locate.click();
    await expect(card).toContainText('Finding your position');
    const start=site.requests.length;
    await page.evaluate(()=>(window as unknown as {receiver:{fix():void}}).receiver.fix());
    await expect(card).toContainText('Inside mapped protected water');
    await expect(card).toContainText('±59 ft');
    await expect(card).toContainText('Not for navigation');
    await expect(page.locator('svg[data-position] circle').last()).toBeVisible();
    await expect(chart).not.toHaveAttribute('data-focus',/.+/);
    await page.locator('[data-do="zoom:in"]:visible').first().click();
    await expect(chart).toHaveAttribute('data-private-position','');
    expect(site.requests.slice(start).filter(url=>/\.pmtiles|\/tiles\/|\/relief\.[a-f0-9]+\.js/.test(url))).toEqual([]);
  };
  await check();
  await page.locator('[data-do="saveTrip"]:visible').first().click();
  await page.locator('dialog[open] [data-do="copyPlan"]').click();
  await expect.poll(async ()=>(await status()).link).toContain('view=map');
  const link=decodeURIComponent((await status()).link);
  expect(link).not.toContain('m1-');
  await page.keyboard.press('Escape');
  await card.getByRole('button',{name:'Stop locating'}).click();
  await expect(page.locator('svg[data-position]')).toHaveCount(0);
  await expect(chart).toHaveAttribute('data-focus',/.+/);
  expect((await status()).on).toBe(false);

  await locate.click();
  await expect(card).toContainText('Finding your position');
  await page.evaluate(()=>(window as unknown as {receiver:{deny():void}}).receiver.deny());
  await expect(card).toContainText('Location is blocked');
  expect((await status()).on).toBe(false);
  await expect(chart).toBeVisible();
  // Wait for the worker's own durable response, independent of page memory.
  await expect.poll(()=>page.evaluate(async ()=>Boolean(await caches.match(new URL('data/morro-bay.json',location.href))))).toBe(true);
  site.down=true;
  await context.setOffline(true);
  await page.reload();
  await expect(locate).toBeVisible();
  expect(await status()).toEqual({on:false,calls:0,link:''});
  await expect(card).toHaveCount(0);
  await check();
  const state=await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage,location.href,history.state]));
  expect([state,link,...site.requests,...requests].join(' ')).not.toMatch(/35\.219|120\.917/);
});
