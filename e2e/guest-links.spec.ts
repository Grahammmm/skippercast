// AGE-5688 (Duet task Grahammmm/duet-hermes#424): three things a guest's link must do, on the built edition with no
// network: a region map has a usable opening, an unknown place says so, and retired trip examples stay retired.
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test, expect} from './fixtures.ts';
import type {Page} from '@playwright/test';
import {GUEST_START, guestEdition, serveDraftBoats, serveGuest, sharedGuestURL} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};

test.describe('guest links', () => {
  let scope = '';
  test.beforeEach(async ({page}, info) => {
    const size = SIZES[info.project.name];
    test.skip(!size, 'Phone and desktop widths only');
    await page.setViewportSize(size);
    scope = await serveGuest(page);
  });

  // Keep the map still while the real log controls arrive after first paint.
  async function openRegion(page: Page,id: string) {
    const held=Promise.withResolvers<void>();
    await page.route('**/trip-log.*.js',async route=>{await held.promise;await route.fallback();});
    await page.goto(scope+'?place=area-'+id+'&view=map',{waitUntil:'domcontentloaded'});
    const chart=page.locator('#chart'),panel=page.locator('#key-panel'),log=panel.locator('#log-bar');
    await expect(chart).toHaveAttribute('data-span',/^\d+$/);
    await expect(log).toHaveCount(0);
    const first=await chart.getAttribute('data-focus'),height=await panel.evaluate(el=>el.clientHeight);
    held.resolve();
    await expect(log).toBeVisible();
    await expect.poll(()=>panel.evaluate(el=>el.clientHeight)).toBeGreaterThan(height);
    return first!;
  }

  // On the two channel charts the full set of outlines spans more than half the
  // region. At double scale they cannot all fit. Check every nearby outline,
  // including any crossing an edge, and require the entire set on Fit region.
  async function clearance(page: Page,id: string,frame: number[],fit=false) {
    const {exclusions}=JSON.parse(await readFile(join(import.meta.dirname,'..','dist/client',scope,'maps',id+'.closed.json'),'utf8'));
    const rings=(exclusions.rings as number[][]).map(ring=>{
      const xs=ring.filter((_,i)=>i%2===0),ys=ring.filter((_,i)=>i%2===1);
      return {west:Math.min(...xs),east:Math.max(...xs),south:Math.max(...ys)};
    });
    // Six outlines cross the original Santa Barbara close-up and three the northern islands.
    const count=fit?rings.length:id==='santa-barbara-channel'?6:id==='channel-islands-north'?3:rings.length;
    expect(count).toBeGreaterThan(0);
    await expect.poll(()=>page.locator('#chart').evaluate((canvas,{origin,rings,count})=>{
      const [x,y]=canvas.dataset.focus!.split(',').map(Number);
      const mpp=40075016.686/524288/Math.cosh(Math.PI*(1-2*(origin+y)/524288));
      const scale=canvas.clientWidth*mpp/Number(canvas.dataset.span);
      const south=Math.max(...rings.map(r=>r.south));
      const bottom=canvas.getBoundingClientRect().top+canvas.clientHeight/2+(south-y)*scale;
      const half=canvas.clientWidth/2,visible=rings.filter(r=>(r.east-x)*scale>=-half && (r.west-x)*scale<=half);
      if(visible.length<count)return -Infinity;
      return Math.min(document.querySelector('#key-panel')!.getBoundingClientRect().top-bottom,
        ...visible.flatMap(r=>[half+(r.west-x)*scale,half-(r.east-x)*scale]));
    },{origin:frame[1],rings,count}),{timeout:3000}).toBeGreaterThan(fit?-.1:2); // Fit can touch the source chart edge.
  }

  for (const id of ['san-diego', 'point-reyes-pigeon']) test(`the ${id} region map opens on the whole region`, async ({page}) => {
    const {frame} = JSON.parse(await readFile(join(import.meta.dirname, '..', 'dist/client', scope, 'maps', id + '.json'), 'utf8'));
    await openRegion(page,id);
    const chart = page.locator('#chart');
    await expect(chart).toHaveAttribute('data-focus', [frame[2] / 2, frame[3] / 2].map(n => n.toFixed(2)).join(','));
    // The same view "Fit region" gives, and it stays put when the window changes size.
    const span = await chart.getAttribute('data-span');
    await page.locator('[data-do="zoom:reset"]').click();
    await expect(chart).toHaveAttribute('data-span', span!);
  });

  for (const id of ['channel-islands-north','cambria-san-simeon','santa-barbara-channel','south-big-sur-san-simeon']) {
    test(`the wide ${id} chart opens legibly and can still fit the region`,async ({page},info)=>{
      const {frame}=JSON.parse(await readFile(join(import.meta.dirname,'..','dist/client',scope,'maps',id+'.json'),'utf8'));
      await openRegion(page,id);
      const chart=page.locator('#chart');
      await expect(chart).toHaveAttribute('data-span',/^\d+$/);
      const opening=Number(await chart.getAttribute('data-span'));
      if(info.project.name==='phone')await clearance(page,id,frame);
      await page.locator('[data-do="zoom:reset"]').click();
      await expect(chart).toHaveAttribute('data-focus',[frame[2]/2,frame[3]/2].map(n=>n.toFixed(2)).join(','));
      const full=Number(await chart.getAttribute('data-span'));
      if(info.project.name==='phone')expect(opening).toBeLessThan(full/2);
      else expect(opening).toEqual(full);
      if(info.project.name==='phone')await clearance(page,id,frame,true);
    });
  }

  test('the South Big Sur closure stays above the late map controls on a short phone',async ({page},info)=>{
    test.skip(info.project.name!=='phone');
    const id='south-big-sur-san-simeon',root=join(import.meta.dirname,'..','dist/client',scope,'maps');
    const {frame}=JSON.parse(await readFile(join(root,id+'.json'),'utf8'));
    await page.setViewportSize({width:320,height:568});
    const first=await openRegion(page,id);
    const chart=page.locator('#chart');
    await expect(chart).not.toHaveAttribute('data-focus',first);
    await clearance(page,id,frame);
    const focus=await chart.getAttribute('data-focus');
    await chart.press('ArrowRight');
    await expect(chart).not.toHaveAttribute('data-focus',focus!);
    const moved=await chart.getAttribute('data-focus');
    // A late panel resize after the pan must not restore the original camera.
    await page.locator('#log-bar').evaluate(bar=>bar.style.display='none');
    await expect(page.locator('#log-bar')).toBeHidden();
    await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    await expect(chart).toHaveAttribute('data-focus',moved!);
  });

  test('the reef map key explains the gold letter separately from orange rock and covers depth gaps',async ({page})=>{
    await page.goto(scope+'?place=morro-bay&view=map');
    await expect(page.locator('#spots [data-do="pin:A"]')).toBeVisible();
    await page.locator('#map-info').click();
    const key=page.locator('.sheet-content');
    await expect(key).toContainText('Gold marks');
    await expect(key).toContainText('first stop');
    await expect(key).toContainText('Dark teal');
    await expect(key).toContainText('Darker blue');
    await expect(key).toContainText('Stripes');
    await expect(key).toContainText('historical restrictions');
  });

  test('the Spanish map key describes the water without boat letters for shore trips',async ({page})=>{
    await page.goto(scope+'?place=morro-bay&view=map&lang=es#seeDay:map:Shore:2026-12-19:7:surfperch');
    await expect(page.locator('#chart')).toHaveAttribute('data-span',/^\d+$/);
    await page.locator('#map-info').click();
    const key=page.locator('.sheet-content');
    await expect(key).toContainText('El azul claro');
    await expect(key).toContainText('sin ajuste por marea');
    await expect(key).not.toContainText('A, B');
  });

  test('a port map still opens at the port', async ({page}) => {
    await page.goto(scope + '?place=san-diego&view=map');
    await expect(page.locator('#chart')).toHaveAttribute('data-span', /^\d{1,5}$/);
    expect(Number(await page.locator('#chart').getAttribute('data-span'))).toBeLessThan(50000);
  });

  for (const preview of [true, false]) test(`${preview ? 'starting over from a fragmentless preview resets' : 'comparing ports keeps'} the outing`, async ({page}) => {
    const day = '2026-12-19', jump = `#seeDay:trip:Shore:${day}:13:surfperch`;
    const warning = 'Coastal Flood Warning', saved = GUEST_START - 3600;
    const {directory} = await guestEdition();
    await page.route('**' + scope + 'data/*.json', route => {
      const region = new URL(route.request().url()).pathname.split('/').at(-1)?.replace('.json', '');
      const area = directory.areas.find(p => p.region === region);
      if (!area) return route.fallback();
      const hours = Array.from({length: 48}, (_, i) => [GUEST_START + i * 3600, 4, 6, 90, 2, 10, 2, 9, 15000]);
      const points = Object.fromEntries([area, ...directory.ports.filter(p => p.region === region)]
        .map(p => [p.point, {seaAt: saved, windAt: saved, hours, coast: hours.map(([t]) => [t, 4, 6, 0])}]));
      return route.fulfill({json: {id: region, saved, points, buoys: [], tides: {}, zones: [], shore: region === 'morro-bay'
        ? [{zone: 'CAZ340', checked: saved, events: [{name: warning, from: GUEST_START, until: GUEST_START + 48 * 3600, expires: GUEST_START + 48 * 3600}]}] : []}});
    });
    const link = new URL(`https://skippercast.com/?place=morro-bay&lang=en${preview ? `&card=Shore.${day}.13.surfperch` : jump}`);
    const target = preview ? new URL(await sharedGuestURL(link)) : new URL(scope + link.search + link.hash, link.origin);
    await page.goto(target.pathname + target.search + target.hash);
    const port = page.getByRole('button', {name: preview ? /^Plan my own trip · Change place, Morro Bay$/ : 'Change place, Morro Bay'});
    await expect(port).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${jump}$`));
    await expect(page.locator('.decision').first()).toContainText(warning);
    await port.click();
    await page.locator('#search').fill('Monterey');
    await page.locator('#directory [data-do="choose:monterey"]').click();
    await expect(page.getByRole('button', {name: 'Change place, Monterey'})).toBeVisible();
    await expect(page).toHaveURL(preview ? /#seeDay:trip:Boat:2026-12-18:7:reef-fish$/ : new RegExp(`${jump}$`));
    await expect(page.locator('.decision').first()).not.toContainText(warning);
    if (preview) {
      await page.goBack();
      await page.goBack();
      await expect(port).toBeVisible();
      await expect(page.locator('.decision').first()).toContainText(warning);
    }
  });

  test('an unknown place says so and does not open the last port', async ({page}) => {
    await page.goto(scope);
    await page.getByRole('button', {name: 'Monterey', exact: true}).click();
    await expect(page).toHaveURL(/place=monterey/);
    await page.goto(scope + '?place=unknown');
    const notice = page.getByText('We couldn’t find that place. Choose one below.');
    await expect(notice).toBeVisible();
    await expect(page.getByRole('heading', {level: 1, name: 'Plan a fishing trip'})).toBeVisible();
    await page.getByRole('button', {name: 'Morro Bay', exact: true}).click();
    await expect(page).toHaveURL(/place=morro-bay/);
    await expect(notice).toHaveCount(0);
    await page.goto(scope + '?place=unknown&lang=es');
    await expect(page.getByText('No encontramos ese lugar. Elige uno de la lista.')).toBeVisible();
  });

  test('a withheld draft keeps the party but drops a retired example from an old link', async ({page}) => {
    await serveDraftBoats(page);
    await page.goto(scope + 'boats/avenger#day=1&adults=3');
    await expect(page.getByRole('spinbutton', {name: 'Adults'})).toHaveValue('3');
    await expect(page).toHaveURL(/boats\/avenger#adults=3$/);
    await expect(page.locator('#sample, [data-day]')).toHaveCount(0);
  });
});
