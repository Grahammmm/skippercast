// The guest's real service worker must reopen the saved trip, including an
// explicitly requested download. Only the two daily data replies are simulated.
import {test as base,expect} from './fixtures.ts';
import {guestOrigin,type GuestOrigin} from './guest-edition.ts';

const test=base.extend<{site:GuestOrigin}>({
  site:async({},use)=>{const site=await guestOrigin();try{await use(site);}finally{await site.close();}},
  baseURL:async({site},use)=>{await use(site.origin);}
});
test.use({serviceWorkers:'allow'});

const visits={
  fail:'a failed first rules download leaves the saved trip available',
  saved:'the saved rules and gaps reopen offline and a failed refresh keeps the earlier copy',
  refresh:'J402: reading while an update is in progress keeps the unchanged rule and the two status lines',
  reading:'J402: keep reading a saved rule through loss of signal and a newer warning in another tab',
  moved:'J402: moving to Copy link during a slow refresh keeps keyboard focus there',
};
for(const [visit,title] of Object.entries(visits)){
  test(title,async({page,context,site})=>{
    const fail=visit==='fail';
    const now=Date.now(),checked=new Date(now-3600000).toISOString();
    const date=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles'});
    const today=date.format(now),day=date.format(now+3*86400000);
    const requests:string[]=[];
    let lost=fail;
    site.daily=(url:URL)=>{
      const q=url.searchParams,part=q.get('part');
      if(!part || !['regulations','mpa-boundaries'].includes(part))return new Response(null,{status:404});
      requests.push(q.get('region')+'/'+part);
      if(lost)return new Response(null,{status:503});
      const head={part,schema_version:1,region_id:'morro-bay'};
      const stamp={data_retrieved_at:checked,checked_at:checked,status:'unchanged',source_status:'ok'};
      const regulations={checks:{sample:stamp},valid_from:today,valid_through:day,reviewed_at:checked,
        species:{halibut:{name:'California halibut',season:'Season in this sample',size:'Sample',bag:'Sample',windows:[{start:today,end:day}]}}};
      const geometry={type:'Polygon',coordinates:[[[-121,35],[-120,35],[-120,36],[-121,35]]]};
      const geojson={type:'FeatureCollection',features:[{type:'Feature',properties:{NAME:'Example protected area'},geometry}]};
      const sources={[part]:{status:'ok',data_retrieved_at:checked,url:'https://example.invalid/?geometry=-122,34,-120,36',data:{geojson}}};
      return Response.json({...head,...(part==='regulations'?{regulations}:{sources})});
    };
    // Use one server reply for page requests and worker requests alike.
    await page.route('**/api/daily?*',route=>route.continue());
    await page.goto(site.scope+'?place=morro-bay&lang=en#seeDay:trip:Boat:'+day+':10:halibut');
    await page.waitForFunction(()=>navigator.serviceWorker.controller?.state==='activated');
    await expect(page.locator('.snapshot[data-saved="true"]')).toBeVisible({timeout:25000});
    const address=page.url();
    await page.locator('[data-do="saveTrip"]:visible').first().click();
    const box=page.locator('dialog[open] [data-pack]'),status=box.locator('[data-pack-status]');
    const offer=page.locator('dialog[open] [data-do="pinRules"]');
    await expect(offer).toHaveText(/Save trip with offline rules.*[0-9]+ KB/);
    expect(requests).toEqual([]);
    // The saved-at caption is part of the rule text. Give the unchanged-copy
    // visit two distinct saves in the same displayed minute, even on a slow VM.
    const minute=Math.floor(now/60000)*60000;
    if(visit==='refresh')await page.clock.setFixedTime(minute+5000);
    await offer.click();
    await expect(status).toContainText(fail?'They aren’t saved':'Offline rules saved',{timeout:20000});
    expect(requests.sort()).toEqual(['morro-bay/mpa-boundaries','morro-bay/regulations']);
    await expect(page.locator('.snapshot')).toContainText('Trip & map saved offline');
    if(visit==='refresh'){
      // A guest can start reading while the new file is still on the way.
      const action=box.locator('[data-pack-save]'),heading=box.locator('summary').filter({hasText:'California halibut'});
      await heading.click();
      const rule=box.getByText('Season in this sample',{exact:false});
      await expect(rule).toBeVisible();
      const text=await box.locator('[data-pack-reading]').textContent();
      const original=await heading.elementHandle();
      const regions=await box.locator('[role=status]').elementHandles();
      expect(regions).toHaveLength(2);
      let release!:()=>void;
      const wait=new Promise<void>(done=>{release=done;});
      site.hold=path=>path.startsWith('/api/daily?')?wait:undefined;
      try{
        await action.focus();
        await page.keyboard.press('Enter');
        await expect(status).toContainText('Saving rules');
        await expect(action).toBeFocused();
        await expect(rule).toBeVisible();
        await heading.focus();
        await page.clock.setFixedTime(minute+35000);
      }finally{site.hold=null;release();}
      await expect(status).toContainText('Offline rules saved',{timeout:20000});
      expect(requests).toHaveLength(4);
      await expect(rule).toBeVisible();
      expect(await box.locator('[data-pack-reading]').textContent()).toBe(text);
      await expect(heading).toBeFocused();
      expect(await original.evaluate(node=>node===document.activeElement && node.isConnected)).toBe(true);
      for(const region of regions)expect(await region.evaluate(node=>node.isConnected)).toBe(true);
      await expect(heading).toBeInViewport();
      return;
    }
    if(visit==='reading'||visit==='moved'){
      const heading=box.locator('details summary').filter({hasText:'California halibut'});
      const rule=box.getByText('Season in this sample',{exact:false});
      await heading.focus();
      await page.keyboard.press('Enter');
      await expect(rule).toBeVisible();
      const y=await heading.evaluate(el=>{el.scrollIntoView({block:'center'});return el.getBoundingClientRect().top;});
      const sameRule=async()=>{
        await expect(rule).toBeVisible();
        await expect(heading).toBeFocused();
        await expect.poll(()=>heading.evaluate(el=>el.getBoundingClientRect().top).then(top=>Math.abs(top-y))).toBeLessThan(3);
      };
      if(visit==='reading'){
        await context.setOffline(true);
        await expect(box.locator('[data-pack-offline]')).toBeVisible();
        await sameRule();
        await context.setOffline(false);
        await expect(box.locator('[data-part]')).toHaveCount(6);
        await expect(box.locator('[data-pack-offline]')).toHaveCount(0);
        await sameRule();
      }
      const peer=await context.newPage();
      await peer.goto(address);
      await expect(peer.locator('.decision .scores')).toBeVisible();
      if(visit==='moved'){
        // Hold local reads in the first tab. Leave the worker and the second tab running.
        await page.evaluate(()=>{
          const keys=caches.keys.bind(caches);
          const gate=new Promise<void>(done=>window.addEventListener('finish-reading',()=>done(),{once:true}));
          caches.keys=async()=>{await gate;return keys();};
        });
      }
      // Cover the selected departure even when the suite starts near midnight.
      site.forecast=pack=>{
        for(const zone of pack.zones)for(const e of zone.events)e.until=e.expires=e.from+5*86400;
        return pack;
      };
      site.warning='Gale Warning';
      const feed=site.scope+'data/morro-bay.json';
      await expect.poll(async()=>{
        await peer.evaluate(async url=>{await (await fetch(url)).text();},feed);
        return page.evaluate(async url=>(await (await caches.match(url))?.text())?.includes('Gale Warning'),feed);
      },{timeout:15000}).toBe(true);
      await expect(page.locator('.decision')).toContainText('Gale Warning');
      const copy=page.locator('dialog[open] [data-do=copyPlan]');
      if(visit==='moved'){
        await expect(box).toBeAttached();
        await expect(box.locator('[data-part]')).toHaveCount(0);
        await copy.focus();
        await page.evaluate(()=>{window.dispatchEvent(new Event('finish-reading'));});
      }
      await expect(box.locator('[data-part=alerts]')).toContainText('Gale Warning');
      await expect(rule).toBeVisible();
      if(visit==='reading')await sameRule();
      else await expect(copy).toBeFocused();
      expect(requests).toHaveLength(2);
      await page.keyboard.press('Escape');
      await expect(page.locator('dialog[open]')).toHaveCount(0);
      await page.locator('[data-do="saveTrip"]:visible').first().click();
      await expect(box.locator('[data-part=alerts]')).toContainText('Gale Warning');
      await expect(heading).toBeVisible();
      await expect(rule).toBeHidden();
      return;
    }
    if(!fail){
      lost=true;
      await box.locator('[data-pack-save]').click();
      await expect(status).toContainText('Still here');
    }
    const saved=await box.locator('[data-pack-state]').innerText();
    await page.close();
    site.down=true;
    await context.setOffline(true);
    const again=await context.newPage();
    await again.goto(address);
    await expect(again.locator('.decision .scores')).toBeVisible();
    await again.locator('[data-do="saveTrip"]:visible').first().click();
    const pane=again.locator('dialog[open] [data-pack]');
    if(fail){
      await expect(pane).toContainText(/(aren’t saved|not saved|Not saved|Save offline rules)/);
      await expect(pane.locator('[data-pack-remove]')).toHaveCount(0);
      return;
    }
    await expect(pane.locator('[data-part]')).toHaveCount(6);
    await expect(pane.locator('[data-pack-state]')).toHaveText(saved,{useInnerText:true});
    await expect(pane.locator('[data-pack-summary]')).toContainText(/Not complete.*Missing:.*closure lines/s);
    await expect(pane.locator('[data-part="closures"]')).toContainText('Missing');
    await expect(pane).toContainText(/File in effect .*Saved /s);
    await expect(pane).toContainText('Season in this sample');
    await expect(pane).toContainText('Example protected area');
    await pane.locator('[data-pack-remove]').click();
    await expect(pane.locator('[data-pack-status]')).toContainText('Your trip, forecast and chart are still here');
    await expect(again.locator('[data-do="forgetPin"]')).toBeVisible();
  });
}
