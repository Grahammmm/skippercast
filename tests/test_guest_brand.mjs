import test from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import original from '../release/rebuild-a/server/edition.mjs';
import {addGuestBrand} from '../scripts/guest-brand.mjs';

const kit = new URL('../release/rebuild-a/',import.meta.url);
const {scope} = original;
const web = name => readFile(new URL('../dist/' + name,import.meta.url));
const read = path => readFile(path,'utf8');
function dimensions(png, size) {
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[size,size]);
}

test('Cast Eye masters, all three ICO frames and PNG sizes match the page links',async () => {
  for (const [name,master] of [['app-icon','q2'],['favicon','q2'],['cast-eye-reverse','q2c'],
    ['cast-eye-dark','q2-dark'],['cast-eye-mono','q2-mono']]) {
    assert.deepEqual(await web(name + '.svg'),await readFile(new URL('../scripts/cast-eye/' + master + '.svg',import.meta.url)));
  }
  const ico = await web('favicon.ico');
  assert.equal(ico.readUInt16LE(2),1);
  assert.equal(ico.readUInt16LE(4),3);
  for (const [index,n] of [16,32,48].entries()) {
    const pos = 6 + index*16, offset = ico.readUInt32LE(pos+12);
    assert.equal(ico[pos],n);
    assert.equal(ico[pos+1],n);
    const png = await web('favicon-' + n + '.png');
    dimensions(png,n);
    assert.deepEqual(ico.subarray(offset,offset + ico.readUInt32LE(pos+8)),png);
  }
  dimensions(await web('apple-touch-icon.png'),180);
});

test('guest branding keeps install identity, noindex, saved guides and original icon addresses',async t => {
  const dist = await mkdtemp(join(tmpdir(),'cast-eye-'));
  t.after(() => rm(dist,{recursive:true,force:true}));
  const root = join(dist,'client',scope), entry = join(dist,'server/edition.mjs');
  await mkdir(join(dist,'server'));
  await cp(new URL('server/edition.mjs',kit),entry);
  await cp(new URL('client'+scope,kit),root,{
    recursive:true,
    filter:path=>!path.split('/').at(-1).includes('.') || /\.(html|webmanifest)$/.test(path) ||
      /\/art\/(mark\.svg|icon-192\.png|icon-512\.png|mask-512\.png)$/.test(path)
  });
  const oldManifest = await read(join(root,'app.webmanifest'));
  // Copying text into a quoted attribute must not break out of it or
  // encode an existing entity a second time.
  const sample = join(root,'species/white-seabass.html');
  await writeFile(sample, (await read(sample))
    .replace('<title>', '<title>"Sample" &amp; ')
    .replace('<summary><h3>', '<summary><h3>What does "A &amp; B" mean? '));
  await addGuestBrand(dist);
  const edition = (await import(pathToFileURL(entry))).default;
  assert.deepEqual(edition.staticFiles.slice(0,original.staticFiles.length),original.staticFiles);
  assert.equal(edition.scope,scope);
  const chart=await read(join(root,'coverage.html'));
  assert.equal(chart.split('art/coasts/small/ivory-').length-1,39);
  assert.equal(chart.split('art/coasts/small/').length-1,39);
  assert.equal(await read(join(root,'app.webmanifest')),oldManifest);
  // Fresh requests from the original guest manifest and saved pages
  // get the same artwork as new installs, at their existing URLs.
  const legacy = JSON.parse(oldManifest);
  assert.deepEqual(legacy.icons.map(icon=>icon.src),
    ['icon-192.png','icon-512.png','mask-512.png'].map(name=>scope+'art/'+name));
  for (const [name,approved] of Object.entries({
    'mark.svg':'app-icon.svg', 'icon-192.png':'app-icon-192.png',
    'icon-512.png':'app-icon-512.png', 'mask-512.png':'app-icon-maskable-512.png'
  })) {
    const key = 'art/'+name;
    assert.equal(edition.staticFiles.filter(entry=>entry===key).length,1);
    const bytes = await readFile(join(root,key));
    assert.ok(bytes.equals(await web(approved)),name+' must serve Cast Eye');
    const icon = legacy.icons.find(row=>row.src===scope+key);
    if (icon) dimensions(bytes,Number(icon.sizes.split('x')[0]));
  }
  assert.match(edition.html,/<meta name="robots" content="noindex,nofollow,noarchive">/);
  assert.match(edition.html,/<title>SkipperCast · Fishing forecasts, tides and maps<\/title>/);
  assert.doesNotMatch(edition.html,/Central Coast|California fishing windows/);
  assert.ok(edition.html.includes(scope + 'cast-eye.webmanifest'));
  assert.ok(edition.html.includes(scope + 'art/cast-eye-touch.png'));
  // Drawing waits for the loading shell, so a phone never opens on an empty background (F29).
  const [head,body] = edition.html.split('</head>');
  assert.equal(head.split('<link rel="expect" href="#root" blocking="render">').length,2);
  assert.match(body,/<div id="root"><main class="splash"><h1>/);
  const schema = JSON.parse(edition.html.match(/<script type="application\/ld\+json">([^<]+)<\/script>/)[1]);
  assert.equal(schema.find(r=>r['@type']==='Organization').logo,'https://skippercast.com/app-icon-512.png');
  const installed = JSON.parse(await read(join(root,'cast-eye.webmanifest')));
  assert.deepEqual([installed.id,installed.start_url,installed.scope],[scope,scope,scope]);
  assert.deepEqual(installed.icons.map(i=>i.purpose),['any','any','any','maskable','monochrome']);
  const main = JSON.parse(await web('manifest.webmanifest'));
  for (const [i,icon] of installed.icons.entries()) {
    assert.ok(icon.src.startsWith(scope));
    const key = icon.src.slice(scope.length), bytes = await readFile(join(root,key));
    assert.ok(edition.staticFiles.includes(key));
    assert.ok(edition.sw.includes("'/" + key + "'"));
    assert.deepEqual(bytes,await web(main.icons[i].src.slice(1)));
    if (icon.type==='image/png') dimensions(bytes,Number(icon.sizes.split('x')[0]));
  }
  const descriptions = new Set();
  for (const path of original.staticFiles.filter(key=>!key.includes('.'))) {
    const html = await read(join(root,path+'.html'));
    assert.ok(html.includes('art/cast-eye-reverse.svg'),path);
    assert.ok(html.includes('https://skippercast.com/skippercast-preview.jpg'),path);
    assert.ok(html.includes('noindex'),path);
    const tags = key => [...html.matchAll(new RegExp('<meta property="og:' + key + '" content="([^"]+)">','g'))].map(m=>m[1]);
    if (/^(ports|species)\//.test(path)) {
      const title = html.match(/<title>([^<]+)<\/title>/)[1];
      const text = html.match(/<meta name="description" content="([^"]+)"/)?.[1] ?? html.match(/<summary><h3>([^<]+)<\/h3>/)[1];
      assert.deepEqual(tags('title'),[title.replaceAll('"','&quot;')],path);
      assert.deepEqual(tags('description'),[text.replaceAll('"','&quot;')],path);
      assert.ok(!descriptions.has(text),path);
      descriptions.add(text);
    } else {
      assert.deepEqual(tags('title'),[],path);
      assert.deepEqual(tags('description'),[],path);
    }
    assert.doesNotMatch(html,/art\/mark\.svg/);
    // The rules page has no date, area or species choice, so no link offers one.
    assert.doesNotMatch(html,/date and area|rules\?species/);
    if (path.startsWith('species/')) assert.match(html,new RegExp('href="'+scope+'rules">Official rules <svg'),path);
  }
  const quoted = await read(sample);
  assert.match(quoted,/property="og:title" content="&quot;Sample&quot; &amp; White seabass/);
  assert.match(quoted,/property="og:description" content="What does &quot;A &amp; B&quot; mean\?/);
});
